/**
 * Tests e2e pour l'authentification (AppModule + DB reelle).
 *
 * Bootstrap : @nestjs/testing Test.createTestingModule + AppModule
 * - ThrottlerModule est override avec une limite tres haute pour eviter
 *   les interferences entre tests (sauf le test de rate-limit isole).
 * - La ValidationPipe et cookie-parser sont appliques manuellement
 *   car main.ts n'est pas execute.
 *
 * Prerequis : Postgres tourne, migrations appliquees, seed effectue.
 * Variables lues depuis process.env (dotenv injecte par le harness).
 */

import 'reflect-metadata';
import jsQR from 'jsqr';
import sharp from 'sharp';
import { TOTP, URI } from 'otpauth';
import { Test } from '@nestjs/testing';
import { CanActivate, ExecutionContext, ValidationPipe, type INestApplication } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { JwtService } from '@nestjs/jwt';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest') as (app: unknown) => import('supertest').SuperTest<import('supertest').Test>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cookieParser = require('cookie-parser') as () => import('express').RequestHandler;
import { AppModule } from '../app.module';
import { MailService, PasswordResetNotDelivered } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

/** Guard no-op qui laisse passer toutes les requetes (bypass throttler pour tests). */
class NoopThrottlerGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Constantes issues de l'environnement
// ---------------------------------------------------------------------------

const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@facturation.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface HttpResponse {
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  status: number;
}

function extractCookie(res: HttpResponse, name: string): string | null {
  const setCookieHeader = res.headers['set-cookie'] as string[] | string | undefined;
  if (!setCookieHeader) return null;

  const cookies = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const cookie of cookies) {
    const [pair] = cookie.split(';');
    const [key, value] = pair.split('=');
    if (key?.trim() === name) return value?.trim() ?? null;
  }
  return null;
}

async function scanPairing(api: ReturnType<typeof request>, auth: string) {
  const { body } = await api.post('/auth/totp/setup').set('Authorization', auth)
    .expect(201).expect('Cache-Control', 'no-store');
  const { qr, setup } = body as { qr: string; setup: string };
  const png = Buffer.from(qr.split(',')[1], 'base64');
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  if (!decoded) throw new Error('QR illisible');
  const otp = URI.parse(decoded.data);
  if (!(otp instanceof TOTP)) throw new Error('QR incompatible');
  expect([otp.issuer, otp.algorithm, otp.digits, otp.period]).toEqual(['Lussier Facturation', 'SHA1', 6, 30]);
  return { setup, otp };
}

async function buildApp(bypassThrottler = false): Promise<{ app: INestApplication; authService: AuthService }> {
  const builder = Test.createTestingModule({
    imports: [AppModule],
  });

  if (bypassThrottler) {
    // Remplace le ThrottlerGuard par un no-op pour eviter les interferences
    builder.overrideGuard(ThrottlerGuard).useClass(NoopThrottlerGuard);
  }

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();

  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.init();

  const authService = moduleRef.get<AuthService>(AuthService);
  return { app, authService };
}

// ---------------------------------------------------------------------------
// Suite principale (throttler bypass)
// ---------------------------------------------------------------------------

describe('Auth e2e', () => {
  let app: INestApplication;
  let authService: AuthService;

  let memberEmail: string;
  const memberPassword = 'MemberPass123!';

  beforeAll(async () => {
    const built = await buildApp(true);
    app = built.app;
    authService = built.authService;

    // Creer un utilisateur MEMBER pour les tests de role
    memberEmail = `e2e-member-${Date.now()}@example.com`;
    await authService.createUser({
      email: memberEmail,
      name: 'Test Member',
      password: memberPassword,
      role: 'MEMBER',
    });
  }, 30_000);

  afterAll(async () => {
    await app.close();
  });

  // -------------------------------------------------------------------------
  // POST /auth/login
  // -------------------------------------------------------------------------

  it('laisse un appairage abandonné, expiré ou ouvert dans une autre session sans effet', async () => {
    const email = `abandon-${Date.now()}@example.invalid`;
    const password = 'Fictif-abandon-82';
    const user = await authService.createUser({ email, password, name: 'Test 82', role: 'ADMIN' });
    const db = app.get(PrismaService).client;
    const api = request(app.getHttpServer());
    const login = async () => {
      const { body } = await api.post('/auth/login').send({ email, password }).expect(200);
      return 'Bearer ' + (body as { accessToken: string }).accessToken;
    };
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await api.post('/auth/totp/setup').expect(401);
      const first = await login();
      const { setup, otp } = await scanPairing(api, first);
      const second = await login();
      const confirm = (auth: string) => api.post('/auth/totp/confirm')
        .set('Authorization', auth).send({ setup, code: otp.generate(), currentPassword: password });
      await confirm(second).expect(400);
      clock.mockReturnValue(Date.now() + 601_000);
      await confirm(first).expect(400);
      await api.get('/auth/totp').set('Authorization', first).expect(200, { enabled: false });
      await login();
    } finally {
      clock.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  }, 30_000);

  it('exige le mot de passe actuel et le nouveau code sans modifier la session en cas de refus', async () => {
    const email = `confirmation-${Date.now()}@example.invalid`;
    const password = 'Fictif-confirmation-82';
    const user = await authService.createUser({ email, password, name: 'Test 82', role: 'MEMBER' });
    const db = app.get(PrismaService).client;
    const api = request(app.getHttpServer());
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const { body } = await api.post('/auth/login').send({ email, password }).expect(200);
      const auth = 'Bearer ' + (body as { accessToken: string }).accessToken;
      const { setup, otp } = await scanPairing(api, auth);
      const confirm = (currentPassword?: string) => api.post('/auth/totp/confirm')
        .set('Authorization', auth).send({ setup, code: otp.generate(), currentPassword });
      for (const value of [undefined, '', 'Fictif-incorrect-82']) {
        const refused = await confirm(value).expect(400);
        expect(refused.body).not.toHaveProperty('codes');
        expect(extractCookie(refused, 'refresh_token')).toBeNull();
        await api.get('/auth/totp').set('Authorization', auth).expect(200, { enabled: false });
        const state = await db.user.findUniqueOrThrow({
          where: { id: user.id },
          select: {
            totpSecret: true, totpLastCounter: true, recoveryHashes: true,
            authSessions: { select: { revokedAt: true } },
          },
        });
        expect(state).toEqual({
          totpSecret: null, totpLastCounter: null, recoveryHashes: [],
          authSessions: [{ revokedAt: null }],
        });
      }
      await confirm(password).expect(201);
      await api.get('/auth/totp').set('Authorization', auth).expect(200, { enabled: true });
    } finally {
      clock.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  }, 30_000);

  it('lie le TOTP, les secours et leur rotation au compte, même après réinitialisation', async () => {
    const email = `totp-${Date.now()}@example.invalid`;
    let password = 'Test-totp-82';
    const user = await authService.createUser({ email, password, name: 'Test 82', role: 'MEMBER' });
    const db = app.get(PrismaService).client;
    const api = request(app.getHttpServer());
    const mail = jest.spyOn(app.get(MailService), 'sendPasswordReset').mockResolvedValue(undefined);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const login = (code?: string) => api.post('/auth/login').send({ email, password, code });
    const sessions = () => db.authSession.count({ where: { userId: user.id } });
    try {
      const initial = await login().expect(200);
      const auth = 'Bearer ' + (initial.body as { accessToken: string }).accessToken;
      const { setup, otp } = await scanPairing(api, auth);
      expect(otp.label).toBe(email);
      const first = otp.generate();
      const wrong = first === '000000' ? '111111' : '000000';
      const confirm = (code: string) => api.post('/auth/totp/confirm')
        .set('Authorization', auth).send({ setup, code, currentPassword: password });
      await confirm(wrong).expect(400);
      await api.get('/auth/totp').set('Authorization', auth).expect(200, { enabled: false });
      const enabled = await confirm(first).expect(201).expect('Cache-Control', 'no-store');
      const { codes } = enabled.body as { codes: string[] };
      expect(new Set(codes).size).toBe(10);
      await confirm(first).expect(409);
      await api.post('/auth/totp/setup').set('Authorization', auth).expect(409);
      await api.get('/auth/totp').set('Authorization', auth).expect(200, { enabled: true });
      await api.get('/auth/me').set('Authorization', auth).expect(200, user);
      const stored = await db.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.totpSecret?.includes(otp.secret.base32)).toBe(false);
      expect(stored.recoveryHashes.some((hash) => codes.includes(hash))).toBe(false);
      expect(mail).not.toHaveBeenCalled();

      const pending = await login().expect(401);
      expect((pending.body as { code: string }).code).toBe('TOTP_REQUIRED');
      expect(extractCookie(pending, 'refresh_token')).toBeNull();
      expect(pending.body).not.toHaveProperty('accessToken');
      expect(pending.body).not.toHaveProperty('resumeProof');
      await login(wrong).expect(401);
      await login(first).expect(401);
      clock.mockReturnValue(Date.now() + 30_000);
      // Deux fenêtres distinctes peuvent produire les mêmes six chiffres.
      while (otp.generate() === first) clock.mockReturnValue(Date.now() + 30_000);
      await login(first).expect(401);
      expect(await sessions()).toBe(1);
      const valid = otp.generate();
      await login(valid).expect(200);
      await login(valid).expect(401);

      const concurrent = await Promise.all([login(codes[0]), login(codes[0])]);
      expect(concurrent.map((r) => r.status).sort()).toEqual([200, 401]);
      await login(codes[0]).expect(401);
      const rotate = (code: string) => api.post('/auth/totp/recovery-codes')
        .set('Authorization', auth).send({ code });
      await rotate(valid).expect(400);
      await login(codes[1]).expect(200);
      clock.mockReturnValue(Date.now() + 30_000);
      const rotated = await rotate(otp.generate()).expect(201).expect('Cache-Control', 'no-store');
      const next = (rotated.body as { codes: string[] }).codes;
      await login(codes[2]).expect(401);
      expect(mail).not.toHaveBeenCalled();

      await api.post('/auth/password-reset/request').send({ email }).expect(204);
      password = 'Test-nouveau-82';
      await api.post('/auth/password-reset/confirm')
        .send({ token: mail.mock.calls[0][1], password }).expect(204);
      await api.get('/auth/totp').set('Authorization', auth).expect(401);
      await login().expect(401);
      await login(next[0]).expect(200);
      await login(next[0]).expect(401);
      clock.mockReturnValue(Date.now() + 30_000);
      await login(otp.generate()).expect(200);
    } finally {
      clock.mockRestore();
      mail.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  }, 30_000);

  it('réinitialise un compte admissible et révoque sa session mémorisée à la confirmation', async () => {
    const email = `reset-${Date.now()}@example.invalid`;
    const password = 'Fictif-initial-81';
    const nextPassword = 'Fictif-modifie-81';
    const user = await authService.createUser({ email, name: 'Essai 81', password, role: 'MEMBER' });
    const db = app.get(PrismaService).client;
    const mail = jest.spyOn(app.get(MailService), 'sendPasswordReset').mockResolvedValue(undefined);
    const api = request(app.getHttpServer());
    const ask = (address: string) => api.post('/auth/password-reset/request').send({ email: address });
    const confirm = (token: string) => api.post('/auth/password-reset/confirm').send({ token, password: nextPassword });
    const login = (value: string, rememberMe = false) =>
      api.post('/auth/login').send({ email, password: value, rememberMe });
    try {
      const session = await login(password, true).expect(200);
      const absent = await ask('inconnu@example.invalid').expect(204);
      expect(mail).toHaveBeenCalledTimes(0);
      const known = await ask(email).expect(204);
      expect(known.text).toBe(absent.text);
      await ask(email).expect(204);
      expect(mail).toHaveBeenCalledTimes(1);
      const firstToken = mail.mock.calls[0][1];
      await login(password).expect(200);
      await db.user.update({ where: { id: user.id }, data: { resetExpiresAt: new Date(0) } });
      await confirm(firstToken).expect(400);
      await ask(email).expect(204);
      const token = mail.mock.calls[1][1];
      await api.post('/auth/password-reset/confirm').send({ token, password: 'court' }).expect(400);
      await confirm(token).expect(204);
      await confirm(token).expect(400);
      await login(password).expect(401);
      await api.get('/auth/me').set('Authorization', `Bearer ${session.body.accessToken}`).expect(401);
      await api.post('/auth/refresh').set('X-Session-Resume', session.body.resumeProof)
        .set('Cookie', `refresh_token=${extractCookie(session, 'refresh_token')}`).expect(401);
      await login(nextPassword).expect(200);
    } finally {
      mail.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  });

  it('permet une nouvelle demande après un refus certain et conserve un lien incertain', async () => {
    const email = `reprise-${Date.now()}@example.invalid`;
    const user = await authService.createUser({ email, name: 'Reprise', password: 'Essai-fictif', role: 'MEMBER' });
    const db = app.get(PrismaService).client;
    const mail = jest.spyOn(app.get(MailService), 'sendPasswordReset')
      .mockRejectedValueOnce(new PasswordResetNotDelivered()).mockRejectedValue(new Error());
    const release = jest.spyOn(authService, 'releasePasswordReset');
    const ask = () => request(app.getHttpServer()).post('/auth/password-reset/request').send({ email }).expect(204);
    try {
      const refused = await ask();
      expect(release).toHaveBeenCalledTimes(1);
      await release.mock.results[0].value;
      const unknown = await ask();
      expect(unknown.text).toBe(refused.text);
      expect(mail).toHaveBeenCalledTimes(2);
      await authService.releasePasswordReset(mail.mock.calls[0][1]);
      await ask();
      expect(mail).toHaveBeenCalledTimes(2);
      await request(app.getHttpServer()).post('/auth/password-reset/confirm')
        .send({ token: mail.mock.calls[1][1], password: 'Modifie-fictif' }).expect(204);
    } finally {
      release.mockRestore();
      mail.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  });

  it('préserve le lien pour la même adresse et l’efface au changement ou à la désactivation', async () => {
    const email = `edition-${Date.now()}@example.invalid`;
    const newEmail = `nouvelle-${email}`;
    const user = await authService.createUser({ email, name: 'Édition', password: 'Initial-fictif', role: 'MEMBER' });
    const db = app.get(PrismaService).client;
    const mail = jest.spyOn(app.get(MailService), 'sendPasswordReset').mockResolvedValue(undefined);
    const api = request(app.getHttpServer());
    try {
      const admin = await api.post('/auth/login').send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }).expect(200);
      const edit = (fields: object) => api.patch(`/users/${user.id}`)
        .set('Authorization', `Bearer ${admin.body.accessToken}`).send(fields).expect(200);
      const ask = (address: string) => api.post('/auth/password-reset/request').send({ email: address }).expect(204);
      const confirm = (token: string) => api.post('/auth/password-reset/confirm').send({ token, password: 'Modifie-fictif' });
      const reservation = () => db.user.findUniqueOrThrow({
        where: { id: user.id }, select: { resetTokenHash: true, resetExpiresAt: true },
      });
      const cleared = { resetTokenHash: null, resetExpiresAt: null };
      await ask(email);
      const initial = await reservation();
      expect(initial.resetExpiresAt).toBeInstanceOf(Date);
      await edit({ email: email.toUpperCase(), name: 'Nouveau nom' });
      expect(await reservation()).toEqual(initial);
      await confirm(mail.mock.calls[0][1]).expect(204);

      await ask(email);
      await edit({ email: newEmail });
      expect(await reservation()).toEqual(cleared);
      await confirm(mail.mock.calls[1][1]).expect(400);

      await ask(newEmail);
      await edit({ isActive: false });
      expect(await reservation()).toEqual(cleared);
      await edit({ isActive: true });
      await confirm(mail.mock.calls[2][1]).expect(400);
    } finally {
      mail.mockRestore();
      await db.user.delete({ where: { id: user.id } });
    }
  });

  it.each([
    ['ascii', 'a'.repeat(72)],
    ['unicode', 'é'.repeat(36)],
  ])('refuse 73 octets puis accepte 72 avec le même lien (%s)', async (suffix, valid) => {
    const email = `octets-${suffix}-${Date.now()}@example.invalid`;
    const user = await authService.createUser({ email, name: 'Essai', password: 'Initial-fictif', role: 'MEMBER' });
    const mail = jest.spyOn(app.get(MailService), 'sendPasswordReset').mockResolvedValue(undefined);
    const api = request(app.getHttpServer());
    try {
      await api.post('/auth/password-reset/request').send({ email }).expect(204);
      const token = mail.mock.calls[0][1];
      const confirm = (password: string) => api.post('/auth/password-reset/confirm').send({ token, password });
      const refused = await confirm(valid + 'a').expect(400);
      expect(refused.body.message).toBe('Le nouveau mot de passe doit contenir au maximum 72 octets UTF-8.');
      await confirm(valid).expect(204);
      await confirm(valid).expect(400);
    } finally {
      mail.mockRestore();
      await app.get(PrismaService).client.user.delete({ where: { id: user.id } });
    }
  });

  describe('Rester connecté', () => {
    const day = 86_400_000;
    const jwt = new JwtService();
    const claims = (token: string) => jwt.decode(token) as { iat: number; exp: number; sid: string };
    const cookie = (response: HttpResponse) => extractCookie(response, 'refresh_token')!;
    const renew = (response: import('supertest').Response) => request(app.getHttpServer())
      .post('/auth/refresh').set('Cookie', `refresh_token=${cookie(response)}`)
      .set('X-Session-Resume', response.body.resumeProof);
    const me = (response: import('supertest').Response) => request(app.getHttpServer())
      .get('/auth/me').set('Authorization', `Bearer ${response.body.accessToken}`);

    it('conserve la durée glissante habituelle sans consentement', async () => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const ttl = authService.refreshTtlSeconds;
      try {
        const initial = await request(app.getHttpServer()).post('/auth/login')
          .send({ email: memberEmail, password: memberPassword, rememberMe: false }).expect(200);
        clock.mockReturnValue(now + Math.floor(ttl / 2) * 1000);
        const next = await renew(initial).expect(200);
        for (const response of [initial, next]) {
          const { exp, iat } = claims(cookie(response));
          expect(exp - iat).toBe(ttl);
          expect(response.headers['set-cookie'][0]).toContain(`Max-Age=${ttl}`);
          expect(response.body.sessionEndsInMs).toBeUndefined();
        }
        expect(claims(cookie(next)).exp).toBeGreaterThan(claims(cookie(initial)).exp);
      } finally {
        clock.mockRestore();
      }
    });

    it('fixe la limite après le TOTP et la conserve jusqu’à la dernière milliseconde', async () => {
      const api = request(app.getHttpServer());
      const db = app.get(PrismaService).client;
      const email = `session-83-${Date.now()}@example.invalid`;
      const password = 'Compte-fictif-83';
      const user = await authService.createUser({ email, password, name: 'Essai 83', role: 'MEMBER' });
      const start = Math.floor(Date.now() / 1000) * 1000;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
      const login = (code?: string) => api.post('/auth/login').send({ email, password, code, rememberMe: true });
      try {
        const setupSession = await api.post('/auth/login').send({ email, password }).expect(200);
        const bearer = `Bearer ${setupSession.body.accessToken}`;
        const { setup, otp } = await scanPairing(api, bearer);
        await api.post('/auth/totp/confirm').set('Authorization', bearer)
          .send({ setup, code: otp.generate(), currentPassword: password }).expect(201);
        const pending = await login().expect(401);
        expect(pending.body.code).toBe('TOTP_REQUIRED');
        expect(pending.headers['set-cookie']).toBeUndefined();
        expect(await db.authSession.count({ where: { userId: user.id } })).toBe(1);

        clock.mockReturnValue(start + 60_987);
        const initial = await login(otp.generate()).expect(200);
        const deadline = start + 60_000 + 30 * day;
        const id = claims(initial.body.accessToken).sid;
        const check = async (response: typeof initial) => {
          const access = claims(response.body.accessToken);
          expect(access.sid).toBe(id);
          expect(access.exp * 1000).toBeLessThanOrEqual(deadline);
          expect(access.exp - access.iat).toBe(response.body.expiresInSec);
          expect(claims(cookie(response)).exp * 1000).toBe(deadline);
          expect(response.body.resumeProof).toBe(initial.body.resumeProof);
          const header = response.headers['set-cookie'][0];
          expect(header).toContain(`Expires=${new Date(deadline).toUTCString()}`);
          expect(header).not.toContain('Max-Age');
          expect(header).toContain('HttpOnly');
          const session = await db.authSession.findUniqueOrThrow({
            where: { id }, include: { refreshTokens: true },
          });
          expect(session.remembered).toBe(true);
          expect(session.expiresAt.getTime()).toBe(deadline);
          expect(session.refreshTokens.filter((r) => !r.consumedAt)).toHaveLength(1);
          for (const row of session.refreshTokens) expect(row.expiresAt.getTime()).toBe(deadline);
          await me(response).expect(200, user);
        };
        await check(initial);
        const accessTtl = Number(process.env.ACCESS_TTL ?? 900);
        expect(initial.body.expiresInSec).toBe(Math.min(accessTtl, 30 * day / 1000));
        clock.mockReturnValue(deadline - day);
        const reopened = await renew(initial).expect(200);
        expect(cookie(reopened)).not.toBe(cookie(initial));
        await check(reopened);
        clock.mockReturnValue(deadline - 12_345);
        const nearEnd = await api.post('/auth/refresh')
          .set('Cookie', `refresh_token=${cookie(reopened)}`)
          .set('Authorization', `Bearer ${reopened.body.accessToken}`).expect(200);
        await check(nearEnd);
        expect(nearEnd.body.expiresInSec).toBe(Math.min(accessTtl, 13));
        if (accessTtl >= 13) expect(nearEnd.body.sessionEndsInMs).toBe(12_345);
        clock.mockReturnValue(deadline - 1);
        const last = await renew(nearEnd).expect(200);
        await check(last);
        expect(last.body).toMatchObject({ expiresInSec: 1, sessionEndsInMs: 1 });
        for (const time of [deadline, deadline + 1]) {
          clock.mockReturnValue(time);
          await me(last).expect(401);
          expect((await renew(last).expect(401)).headers['set-cookie']).toBeUndefined();
        }
        expect((await login().expect(401)).body.code).toBe('TOTP_REQUIRED');
      } finally {
        clock.mockRestore();
        await db.user.delete({ where: { id: user.id } });
      }
    }, 30_000);

    it('ferme les sessions mémorisées à la déconnexion et à la révocation', async () => {
      const api = request(app.getHttpServer());
      const login = () => api.post('/auth/login')
        .send({ email: memberEmail, password: memberPassword, rememberMe: true }).expect(200);
      const first = await login();
      const second = await login();
      await api.post('/auth/logout').set('Authorization', `Bearer ${first.body.accessToken}`)
        .set('Cookie', `refresh_token=${cookie(first)}`).expect(204);
      await me(first).expect(401);
      await renew(first).expect(401);
      const current = await me(second).expect(200);
      await authService.revokeUserTokens(current.body.id);
      await me(second).expect(401);
      await renew(second).expect(401);
    });
  });

  describe('POST /auth/login', () => {
    it('200 + accessToken + cookie refresh httpOnly avec identifiants valides', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      expect(res.body).toHaveProperty('accessToken');
      expect(res.body).toHaveProperty('expiresInSec');
      expect(typeof res.body.accessToken).toBe('string');

      const cookieHeader = res.headers['set-cookie'] as string[] | string | undefined;
      expect(cookieHeader).toBeDefined();

      const cookies = Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader ?? ''];
      const refreshCookie = cookies.find((c) => c.startsWith('refresh_token='));
      expect(refreshCookie).toBeDefined();
      expect(refreshCookie?.toLowerCase()).toContain('httponly');
    });

    it('401 message generique avec mauvais mot de passe', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: 'wrong-password' })
        .expect(401);

      expect(res.body.message).toContain('Identifiants invalides');
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });

    it('401 avec email inexistant', async () => {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'nobody@example.com', password: 'SomePass123!' })
        .expect(401);
    });

    it('400 avec email invalide', async () => {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'not-an-email', password: 'SomePass123!' })
        .expect(400);
    });
  });

  // -------------------------------------------------------------------------
  // GET /auth/me
  // -------------------------------------------------------------------------

  describe('GET /auth/me', () => {
    it('401 sans token', async () => {
      await request(app.getHttpServer())
        .get('/auth/me')
        .expect(401);
    });

    it('retourne user sans passwordHash avec Bearer valide', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      const { accessToken } = loginRes.body as { accessToken: string };

      const meRes = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(meRes.body).toHaveProperty('id');
      expect(meRes.body).toHaveProperty('email');
      expect(meRes.body).toHaveProperty('role');
      expect(meRes.body).toHaveProperty('isActive');
      expect(meRes.body).not.toHaveProperty('passwordHash');
      expect((meRes.body as { email: string }).email).toBe(ADMIN_EMAIL.toLowerCase());
    });

    it('401 avec token invalide', async () => {
      await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Bearer invalid-token')
        .expect(401);
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/refresh
  // -------------------------------------------------------------------------

  describe('POST /auth/refresh', () => {
    it('exige la preuve de reprise et la conserve lors de la rotation du cookie', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      const refreshCookieValue = extractCookie(loginRes, 'refresh_token');
      expect(refreshCookieValue).not.toBeNull();

      const renew = () => request(app.getHttpServer()).post('/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookieValue}`);
      expect((await renew().expect(401)).headers['set-cookie']).toBeUndefined();
      expect((await renew().set('X-Session-Resume', 'preuve-fictive-invalide').expect(401)).headers['set-cookie'])
        .toBeUndefined();

      const refreshRes = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookieValue}`)
        .set('X-Session-Resume', loginRes.body.resumeProof)
        .expect(200);

      expect(refreshRes.body).toHaveProperty('accessToken');
      expect(refreshRes.body).toHaveProperty('expiresInSec');
      expect(refreshRes.body.resumeProof).toBe(loginRes.body.resumeProof);

      // Rotation : un nouveau cookie refresh doit etre emis
      const newCookie = extractCookie(refreshRes, 'refresh_token');
      expect(newCookie).not.toBeNull();
    });

    it('401 sans cookie refresh', async () => {
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .expect(401);
    });

    it('401 avec token invalide', async () => {
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', 'refresh_token=totally-invalid-token')
        .set('X-Session-Resume', 'a'.repeat(43))
        .expect(401);
    });

    // ------------------------------------------------------------------
    // Non-regression : refresh IMMEDIAT apres login (bug collision jti)
    //
    // Avant correctif : le refresh token etait signe sans jti.
    // Deux tokens emis dans la meme seconde avaient le meme payload
    // => meme tokenHash => collision @unique => 500.
    // Correctif : jti: crypto.randomUUID() dans issueTokenPair.
    // ------------------------------------------------------------------

    it('non-regression : login PUIS refresh immediat (meme seconde) → 200', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      const refreshCookieValue = extractCookie(loginRes, 'refresh_token');
      expect(refreshCookieValue).not.toBeNull();

      // Refresh immediat — ne doit pas produire de collision tokenHash
      const refreshRes = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookieValue}`)
        .set('X-Session-Resume', loginRes.body.resumeProof)
        .expect(200);

      expect(refreshRes.body).toHaveProperty('accessToken');

      // 2e refresh avec le nouveau cookie (rotation) → 200
      const refreshCookie2 = extractCookie(refreshRes, 'refresh_token');
      expect(refreshCookie2).not.toBeNull();

      const refreshRes2 = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookie2}`)
        .set('X-Session-Resume', loginRes.body.resumeProof)
        .expect(200);

      expect(refreshRes2.body).toHaveProperty('accessToken');
    });

    it.each([false, true])('une seule rotation concurrente réussit et sa session seule est révoquée (rememberMe=%s)', async (rememberMe) => {
      const http = request(app.getHttpServer());
      const signIn = () => http.post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD, rememberMe })
        .expect(200);
      const renew = (cookie: string | null, proof: string) => http.post('/auth/refresh')
        .set('Cookie', `refresh_token=${cookie}`).set('X-Session-Resume', proof);
      const me = (token: string) => http.get('/auth/me').set('Authorization', `Bearer ${token}`);

      const [firstSession, independentSession] = await Promise.all([signIn(), signIn()]);
      const cookie = extractCookie(firstSession, 'refresh_token');
      expect(cookie).toBeTruthy();

      const responses = await Promise.all([renew(cookie, firstSession.body.resumeProof), renew(cookie, firstSession.body.resumeProof)]);
      expect(responses.map((res) => res.status).sort()).toEqual([200, 401]);
      const [success] = responses.filter((res) => res.status === 200);
      const rotatedCookie = extractCookie(success, 'refresh_token');
      expect(rotatedCookie).toBeTruthy();
      expect(rotatedCookie).not.toBe(cookie);

      await me(firstSession.body.accessToken).expect(401);
      await me(success.body.accessToken).expect(401);
      await renew(rotatedCookie, firstSession.body.resumeProof).expect(401);
      await me(independentSession.body.accessToken).expect(200);
      await renew(extractCookie(independentSession, 'refresh_token'), independentSession.body.resumeProof).expect(200);
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/logout
  // -------------------------------------------------------------------------

  describe('POST /auth/logout', () => {
    it('efface le cookie et révoque le Bearer déjà signé', async () => {
      const http = request(app.getHttpServer());
      const loginRes = await http.post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);
      const bearer = `Bearer ${loginRes.body.accessToken}`;

      const logoutRes = await http.post('/auth/logout').set('Authorization', bearer).expect(204);

      expect(logoutRes.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringMatching(/^refresh_token=;.*Max-Age=0/i)]),
      );
      await http.get('/auth/me').set('Authorization', bearer).expect(401);
    });

    it('refresh avec token revoque apres logout → 401', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      const { accessToken } = loginRes.body as { accessToken: string };
      const refreshCookieValue = extractCookie(loginRes, 'refresh_token');
      expect(refreshCookieValue).not.toBeNull();

      await request(app.getHttpServer())
        .post('/auth/logout')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Cookie', `refresh_token=${refreshCookieValue}`)
        .expect(204);

      // Refresh apres logout → 401
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', `refresh_token=${refreshCookieValue}`)
        .set('X-Session-Resume', loginRes.body.resumeProof)
        .expect(401);
    });
  });

  describe('POST /auth/logout/session', () => {
    const origin = process.env.WEB_ORIGIN ?? 'http://localhost:4000';

    async function loginSession() {
      const http = request(app.getHttpServer());
      const response = await http.post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);
      const accessToken = response.body.accessToken as string;
      const refresh = extractCookie(response, 'refresh_token');
      expect(refresh).toBeTruthy();
      return { accessToken, resumeProof: response.body.resumeProof as string, cookie: `refresh_token=${refresh}` };
    }

    function expiredAccess(accessToken: string): string {
      const jwt = new JwtService();
      const { sub, sid } = jwt.decode(accessToken) as { sub: string; sid: string };
      return jwt.sign({ sub, sid }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: -1 });
    }

    it.each(['expiré', 'absent'])('révoque uniquement la session du cookie avec un accès %s', async (access) => {
      const http = request(app.getHttpServer());
      const [target, other] = await Promise.all([loginSession(), loginSession()]);
      const logout = http.post('/auth/logout/session').set('Origin', origin).set('Cookie', target.cookie);
      if (access === 'expiré') {
        const bearer = `Bearer ${expiredAccess(target.accessToken)}`;
        await http.get('/auth/me').set('Authorization', bearer).expect(401);
        logout.set('Authorization', bearer);
      }

      const response = await logout.expect(204);
      expect(response.text).toBe('');
      expect(response.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringMatching(/^refresh_token=;.*Max-Age=0/i)]),
      );
      await http.get('/auth/me').set('Authorization', `Bearer ${target.accessToken}`).expect(401);
      await http.post('/auth/refresh').set('Cookie', target.cookie)
        .set('X-Session-Resume', target.resumeProof).expect(401);
      await http.post('/auth/refresh').set('Cookie', other.cookie)
        .set('X-Session-Resume', other.resumeProof).expect(200);
    });

    it('conserve le cookie d’une reconnexion issue d’une autre session', async () => {
      const http = request(app.getHttpServer());
      const [previous, current] = await Promise.all([loginSession(), loginSession()]);
      await http.post('/auth/logout/session')
        .set('Origin', origin).set('Cookie', current.cookie)
        .set('Authorization', `Bearer ${expiredAccess(previous.accessToken)}`)
        .expect(401);

      const bearerLogout = await http.post('/auth/logout').set('Cookie', current.cookie)
        .set('Authorization', `Bearer ${previous.accessToken}`).expect(204);
      expect(bearerLogout.headers['set-cookie']).toBeUndefined();
      await http.post('/auth/refresh').set('Cookie', current.cookie)
        .set('X-Session-Resume', current.resumeProof).expect(200);
    });

    it('renouvelle seulement si le cookie correspond à la preuve ou à l’accès précédent', async () => {
      const http = request(app.getHttpServer());
      const [previous, current] = await Promise.all([loginSession(), loginSession()]);
      const renew = (accessToken: string) => http.post('/auth/refresh')
        .set('Cookie', current.cookie).set('Authorization', `Bearer ${expiredAccess(accessToken)}`);

      await renew(previous.accessToken).expect(401);
      const mismatched = await http.post('/auth/refresh').set('Cookie', current.cookie)
        .set('X-Session-Resume', previous.resumeProof).expect(401);
      expect(mismatched.headers['set-cookie']).toBeUndefined();
      await renew(current.accessToken).expect(200);
    });

    it('exige une origine autorisée et un cookie vérifié avant de confirmer', async () => {
      const http = request(app.getHttpServer());
      const session = await loginSession();
      await http.post('/auth/logout/session').set('Cookie', session.cookie).expect(403);
      await http.post('/auth/logout/session')
        .set('Origin', 'https://exemple.invalid').set('Cookie', session.cookie).expect(403);
      await http.post('/auth/logout/session').set('Origin', origin).expect(401);
      await http.post('/auth/logout/session')
        .set('Origin', origin).set('Cookie', 'refresh_token=invalide').expect(401);
      await http.post('/auth/refresh').set('Cookie', session.cookie)
        .set('X-Session-Resume', session.resumeProof).expect(200);
    });

    it('révoque aussi le successeur si le renouvellement précède la révocation', async () => {
      const http = request(app.getHttpServer());
      const session = await loginSession();
      const renew = (cookie: string) => http.post('/auth/refresh').set('Cookie', cookie)
        .set('X-Session-Resume', session.resumeProof);
      const rotation = await renew(session.cookie).expect(200);
      const successor = extractCookie(rotation, 'refresh_token');
      expect(successor).toBeTruthy();

      await http.post('/auth/logout/session')
        .set('Origin', origin).set('Cookie', session.cookie)
        .set('Authorization', `Bearer ${expiredAccess(session.accessToken)}`).expect(204);
      await renew(`refresh_token=${successor}`).expect(401);
      await http.get('/auth/me').set('Authorization', `Bearer ${rotation.body.accessToken}`).expect(401);
    });
  });

  // -------------------------------------------------------------------------
  // GET /users — restriction ADMIN
  // -------------------------------------------------------------------------

  describe('GET /users — controle de role', () => {
    it('403 pour un MEMBER sur GET /users', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: memberEmail, password: memberPassword })
        .expect(200);

      const { accessToken } = loginRes.body as { accessToken: string };

      await request(app.getHttpServer())
        .get('/users')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(403);
    });

    it('200 pour un ADMIN sur GET /users', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);

      const { accessToken } = loginRes.body as { accessToken: string };

      const res = await request(app.getHttpServer())
        .get('/users')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      // Aucun utilisateur ne doit contenir de passwordHash
      for (const user of res.body as Record<string, unknown>[]) {
        expect(user).not.toHaveProperty('passwordHash');
      }
    });

    it('401 sur GET /users sans token', async () => {
      await request(app.getHttpServer())
        .get('/users')
        .expect(401);
    });
  });

  it('la réinitialisation retire les accès et renouvellements des sessions précédentes', async () => {
    const http = request(app.getHttpServer());
    const email = `issue48-reset-${Date.now()}@example.test`;
    const initialPassword = 'MotDePasseFictifAvant48!';
    const newPassword = 'MotDePasseFictifApres48!';
    const signIn = (email: string, password: string) => http.post('/auth/login').send({ email, password });
    const me = (token: string) => http.get('/auth/me').set('Authorization', `Bearer ${token}`);
    const user = await authService.createUser({
      email, password: initialPassword, name: 'Compte fictif de réinitialisation', role: 'MEMBER',
    });
    const admin = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD).expect(200);
    const before = await Promise.all([
      signIn(email, initialPassword).expect(200),
      signIn(email, initialPassword).expect(200),
    ]);

    await http.patch(`/users/${user.id}/password`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ password: newPassword })
      .expect(204);

    for (const session of before) {
      await me(session.body.accessToken).expect(401);
      await http.post('/auth/refresh')
        .set('Cookie', `refresh_token=${extractCookie(session, 'refresh_token')}`)
        .set('X-Session-Resume', session.body.resumeProof)
        .expect(401);
    }
    await me(admin.body.accessToken).expect(200);
    await signIn(email, initialPassword).expect(401);
    const after = await signIn(email, newPassword).expect(200);
    await me(after.body.accessToken).expect(200);
  });

  // -------------------------------------------------------------------------
  // CRUD /users — ADMIN
  // -------------------------------------------------------------------------

  describe('CRUD /users — ADMIN', () => {
    let adminToken: string;
    let createdUserId: string;
    const crudEmail = `e2e-crud-${Date.now()}@example.com`;

    beforeAll(async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
        .expect(200);
      adminToken = (loginRes.body as { accessToken: string }).accessToken;
    });

    it('POST /users → 201 + user sans passwordHash', async () => {
      const res = await request(app.getHttpServer())
        .post('/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          email: crudEmail,
          name: 'CRUD Test',
          password: 'CrudPass123!',
          role: 'MEMBER',
        })
        .expect(201);

      expect(res.body).toHaveProperty('id');
      expect((res.body as { email: string }).email).toBe(crudEmail.toLowerCase());
      expect(res.body).not.toHaveProperty('passwordHash');
      createdUserId = (res.body as { id: string }).id;
    });

    it('GET /users/:id → 200 + user sans passwordHash', async () => {
      const res = await request(app.getHttpServer())
        .get(`/users/${createdUserId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect((res.body as { id: string }).id).toBe(createdUserId);
      expect(res.body).not.toHaveProperty('passwordHash');
    });

    it('PATCH /users/:id → 200 + champs mis a jour', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/users/${createdUserId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'CRUD Updated' })
        .expect(200);

      expect((res.body as { name: string }).name).toBe('CRUD Updated');
      expect(res.body).not.toHaveProperty('passwordHash');
    });

    it('DELETE /users/:id → 204', async () => {
      await request(app.getHttpServer())
        .delete(`/users/${createdUserId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(204);
    });

    it('GET /users/:id → 404 apres suppression', async () => {
      await request(app.getHttpServer())
        .get(`/users/${createdUserId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(404);
    });

    it('409 sur creation avec email en double', async () => {
      await request(app.getHttpServer())
        .post('/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          email: ADMIN_EMAIL,
          name: 'Doublon',
          password: 'Password123!',
          role: 'MEMBER',
        })
        .expect(409);
    });
  });
});

// ---------------------------------------------------------------------------
// Suite isolee : Rate-limit (throttler reel, limite 10/min)
// Lance en dernier pour ne pas polluer les autres tests.
// ---------------------------------------------------------------------------

describe('Auth e2e — Rate-limit (isole)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const built = await buildApp(false); // throttler REEL
    app = built.app;
  }, 30_000);

  afterAll(async () => {
    await app.close();
  });

  it('429 apres 10 tentatives erronees consecutives sur /auth/login', async () => {
    let got429 = false;

    for (let i = 0; i < 12; i++) {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'ratelimit-test@example.com', password: 'wrong' });

      if (res.status === 429) {
        got429 = true;
        break;
      }
    }

    expect(got429).toBe(true);
  }, 30_000);
});
