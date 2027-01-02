import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import * as nodemailer from 'nodemailer';
import type { PrismaClient } from '@facturation/db';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest') as (
  app: unknown,
) => import('supertest').SuperTest<import('supertest').Test>;

jest.mock('nodemailer');

describe('Invitations — API et transport simulé', () => {
  const prefix = randomUUID();
  const email = `${prefix}@example.invalid`;
  const otherEmail = `${prefix}-autre@example.invalid`;
  const memberEmail = `${prefix}-member@example.invalid`;
  const password = 'Mot-de-passe-fictif';
  const origin = 'https://facturation.example.invalid';
  const sendMail = jest.fn(async ({ to }: { to: { address: string }; text: string }) => ({
    accepted: [to.address],
  }));
  let app: INestApplication;
  let api: ReturnType<typeof request>;
  let db: PrismaClient;
  let admin: string;
  let member: string;

  function link(path = '/invitation') {
    const message = sendMail.mock.calls.at(-1)?.[0];
    const url = new URL(message?.text.split(' ').at(-1) ?? origin);
    expect(url.origin + url.pathname + url.search).toBe(origin + path);
    return url.hash.slice(1);
  }
  const login = (address: string, value: string) =>
    api.post('/auth/login').send({ email: address, password: value });
  const invite = (address: string, role = 'MEMBER', auth = admin) =>
    api.post('/invitations').set('Authorization', auth).send({ email: address, role });
  const resend = (id: string, auth = admin) =>
    api.post(`/invitations/${id}/resend`).set('Authorization', auth);
  const accept = (token: string, extra = {}) =>
    api.post('/invitations/accept').send({ token, password, ...extra });
  const list = () => api.get('/invitations').set('Authorization', admin).expect(200);

  beforeAll(async () => {
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const mail = new MailService(
      new ConfigService({
        SMTP_HOST: 'smtp.example.invalid',
        SMTP_DEPLOYMENT_MODE: 'production',
        WEB_ORIGIN: origin,
      }),
    );
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue(mail)
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    db = app.get(PrismaService).client;
    api = request(app.getHttpServer());
    await app
      .get(AuthService)
      .createUser({ email: memberEmail, name: 'Membre fictif', password, role: 'MEMBER' });
    admin =
      'Bearer ' +
      (await login(process.env.ADMIN_EMAIL!, process.env.ADMIN_PASSWORD!).expect(200)).body
        .accessToken;
    member = 'Bearer ' + (await login(memberEmail, password).expect(200)).body.accessToken;
  }, 30000);

  beforeEach(() => {
    sendMail.mockClear();
  });
  afterEach(async () => {
    await db.userInvitation.deleteMany({ where: { email } });
    await db.user.deleteMany({ where: { email: { in: [email, otherEmail] } } });
  });
  afterAll(async () => {
    await db.user.deleteMany({ where: { email: memberEmail } });
    await app.close();
  });

  it('réserve la liste, l’envoi et le renvoi à ADMIN et valide le rôle', async () => {
    await api.post('/invitations').send({ email, role: 'ADMIN' }).expect(401);
    await api.get('/invitations').set('Authorization', member).expect(403);
    await invite(email, 'ADMIN', member).expect(403);
    await invite(email, 'OWNER').expect(400);
    await invite('incorrect').expect(400);
    expect(sendMail).toHaveBeenCalledTimes(0);
    await invite(email).expect(204);
    const { id } = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    await resend(id, member).expect(403);
    await invite(email.toUpperCase(), 'ADMIN').expect(409);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('ne donne aucun accès puis crée un seul compte avec les valeurs fixées par ADMIN', async () => {
    await invite(email.toUpperCase(), 'ADMIN').expect(204);
    const token = link();
    expect(sendMail.mock.calls[0][0].to.address).toBe(email);
    const row = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    expect(row.tokenHash === createHash('sha256').update(token).digest('hex')).toBe(true);
    expect((await list()).body).toContainEqual({
      id: row.id,
      email,
      role: 'ADMIN',
      status: 'PENDING',
    });
    expect(await db.user.count({ where: { email } })).toBe(0);
    await login(email, password).expect(401);
    await api.post('/auth/password-reset/request').send({ email }).expect(204);
    expect(sendMail).toHaveBeenCalledTimes(1);
    await accept(token, { role: 'MEMBER' }).expect(400);
    await accept(token, { email: memberEmail }).expect(400);
    await accept(token, { password: 'court' }).expect(400);
    await accept(token, { password: 'é'.repeat(37) }).expect(400);
    const results = await Promise.all([accept(token), accept(token)]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 410]);
    await accept(token).expect(410);
    await resend(row.id).expect(409);
    expect(await db.userInvitation.count({ where: { email } })).toBe(0);
    const session = await login(email, password).expect(200);
    const me = await api
      .get('/auth/me')
      .set('Authorization', 'Bearer ' + session.body.accessToken)
      .expect(200);
    expect(me.body).toMatchObject({ email, role: 'ADMIN', isActive: true });
    expect(sendMail).toHaveBeenCalledTimes(1);
  }, 15000);

  it('remplace le lien en attente ou expiré et conserve le rôle au renvoi', async () => {
    await invite(email).expect(204);
    const first = link();
    const { id } = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    await resend(id).send({ role: 'ADMIN', email: memberEmail }).expect(204);
    const second = link();
    await accept(first).expect(410);
    await db.userInvitation.update({ where: { id }, data: { expiresAt: new Date(0) } });
    await accept(second).expect(410);
    expect((await list()).body).toContainEqual({ id, email, role: 'MEMBER', status: 'EXPIRED' });
    expect(sendMail).toHaveBeenCalledTimes(2);
    await resend(id).expect(204);
    const third = link();
    expect(sendMail.mock.calls[2][0].to.address).toBe(email);
    expect(await db.userInvitation.count({ where: { email } })).toBe(1);
    await accept(second).expect(410);
    expect(await db.user.count({ where: { email } })).toBe(0);
    await accept(third).expect(204);
    await accept(third).expect(410);
    expect(await db.user.findMany({ where: { email }, select: { role: true } })).toEqual([
      { role: 'MEMBER' },
    ]);
    expect(await db.userInvitation.count({ where: { email } })).toBe(0);
    expect(sendMail).toHaveBeenCalledTimes(3);
  });

  it('sépare les deux liens et laisse le compte actif intact', async () => {
    await api.post('/auth/password-reset/request').send({ email: memberEmail }).expect(204);
    const reset = link('/reinitialisation');
    const before = await db.user.findUniqueOrThrow({ where: { email: memberEmail } });
    await invite(memberEmail.toUpperCase(), 'ADMIN').expect(409);
    expect(sendMail).toHaveBeenCalledTimes(1);
    await invite(email).expect(204);
    const token = link();
    await accept(reset).expect(400);
    await api
      .post('/auth/password-reset/confirm')
      .send({ token, password: 'Autre-mot-fictif' })
      .expect(400);
    await accept(token, { email: memberEmail, role: 'ADMIN' }).expect(400);
    expect(await db.user.findUnique({ where: { email: memberEmail } })).toEqual(before);
    await login(memberEmail, password).expect(200);
  });

  const create = (address: string) =>
    api
      .post('/users')
      .set('Authorization', admin)
      .send({ email: address, password, name: 'Test', role: 'MEMBER' });
  const changeEmail = (id: string, address: string) =>
    api.patch(`/users/${id}`).set('Authorization', admin).send({ email: address });

  it.each(['création directe', 'changement de courriel'])(
    'ne laisse aucune invitation après attribution concurrente par %s',
    async (operation) => {
      const direct = operation === 'création directe';
      const assignment = direct
        ? create(email.toUpperCase()).expect(201)
        : changeEmail((await create(otherEmail).expect(201)).body.id, email.toUpperCase()).expect(
            200,
          );
      const [account, invitation] = await Promise.all([assignment, invite(email, 'ADMIN')]);
      expect([204, 409]).toContain(invitation.status);
      expect(account.body).toMatchObject({ email, role: 'MEMBER' });
      expect(await db.userInvitation.count({ where: { email } })).toBe(0);
      const sent = sendMail.mock.calls.length;
      await invite(email, 'ADMIN').expect(409);
      expect(sendMail).toHaveBeenCalledTimes(sent);
      await changeEmail(account.body.id, otherEmail).expect(200);
      if (sent) await accept(link()).expect(410);
      expect(await db.user.count({ where: { email } })).toBe(0);
    },
  );

  it('un renvoi confirmé tardivement ne rétablit aucun lien après réattribution', async () => {
    const account = await create(otherEmail).expect(201);
    await invite(email, 'ADMIN').expect(204);
    const first = link();
    const { id } = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    let confirm!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    sendMail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = () => resolve({ accepted: [email] });
          started();
        }),
    );
    const pending = resend(id).then((response) => response.status);
    await sending;
    const second = link();
    try {
      await changeEmail(account.body.id, email.toUpperCase()).expect(200);
      await changeEmail(account.body.id, otherEmail).expect(200);
    } finally {
      confirm();
    }
    expect(await pending).toBe(409);
    await resend(id).expect(409);
    await invite(email, 'MEMBER').expect(204);
    await accept(first).expect(410);
    await accept(second).expect(410);
    await accept(link()).expect(204);
    expect((await db.user.findUniqueOrThrow({ where: { email } })).role).toBe('MEMBER');
  });

  it('révoque définitivement une invitation en conflit avec un compte existant', async () => {
    await invite(email, 'ADMIN').expect(204);
    const token = link();
    // État préexistant incohérent à traiter sans modifier le compte.
    const account = await db.user.create({
      data: {
        email,
        role: 'MEMBER',
        name: 'Test',
        passwordHash: await app.get(AuthService).hashPassword(password),
      },
    });
    await accept(token).expect(409);
    expect(await db.user.findUnique({ where: { email } })).toEqual(account);
    expect(await db.userInvitation.count({ where: { email } })).toBe(0);
    await api.delete(`/users/${account.id}`).set('Authorization', admin).expect(204);
    await accept(token).expect(410);
  });

  it('invalide le lien après création directe, même après suppression du compte', async () => {
    await invite(email, 'ADMIN').expect(204);
    const token = link();
    expect((await list()).body).toContainEqual(
      expect.objectContaining({ email, role: 'ADMIN', status: 'PENDING' }),
    );
    const account = await create(email).expect(201);
    expect(await db.user.findMany({ where: { email }, select: { id: true, role: true } })).toEqual([
      { id: account.body.id, role: 'MEMBER' },
    ]);
    expect(await db.userInvitation.count({ where: { email } })).toBe(0);
    await accept(token).expect(410);
    await api.delete(`/users/${account.body.id}`).set('Authorization', admin).expect(204);
    await accept(token).expect(410);
    expect(await db.user.count({ where: { email } })).toBe(0);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('garde le renvoi valide malgré un refus tardif du premier envoi', async () => {
    let refuse!: (error: Error) => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    sendMail.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
          started();
        }),
    );
    const initial = invite(email).then((response) => response.status);
    await pending;
    const { id } = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    await accept(link()).expect(410);
    await resend(id).expect(204);
    refuse(new Error('Refus simulé'));
    expect(await initial).toBe(503);
    await accept(link()).expect(204);
  });

  it('invalide les deux liens après un refus et attend une nouvelle action explicite', async () => {
    await invite(email).expect(204);
    const first = link();
    const { id } = await db.userInvitation.findUniqueOrThrow({ where: { email } });
    sendMail.mockRejectedValueOnce(
      Object.assign(new Error(), { code: 'EENVELOPE', responseCode: 550 }),
    );
    await resend(id).expect(503);
    const refused = link();
    await accept(first).expect(410);
    await accept(refused).expect(410);
    expect((await list()).body).toContainEqual({ id, email, role: 'MEMBER', status: 'FAILED' });
    expect(sendMail).toHaveBeenCalledTimes(2);
    await resend(id).expect(204);
    await accept(link()).expect(204);
  });
});
