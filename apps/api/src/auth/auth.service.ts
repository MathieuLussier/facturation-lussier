import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { newRecoveryCodes, Totp } from './totp';
import type { AuthenticatedSession } from './jwt.strategy';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { passwordResetLengthError, type AuthTokens, type AuthUser } from '@facturation/core';
import type { Prisma } from '@facturation/db';
import { claimAccountEmail } from './account-email';
import { PrismaService } from '../prisma/prisma.service';

const SALT_ROUNDS = 12;
const REMEMBER_SECONDS = 30 * 24 * 60 * 60;

export interface TokenPair {
  tokens: AuthTokens;
  refreshToken: string;
  fixedExpiry?: Date;
}

type RefreshProof = { accessToken: string } | { resumeProof: string };

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly totp: Totp;
  private readonly logger = new Logger(AuthService.name);
  private readonly accessSecret: string;
  private readonly refreshSecret: string;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {
    const accessSecret = this.config.get<string>('JWT_ACCESS_SECRET');
    const refreshSecret = this.config.get<string>('JWT_REFRESH_SECRET');

    if (!accessSecret || !refreshSecret) {
      throw new Error('JWT_ACCESS_SECRET et JWT_REFRESH_SECRET sont obligatoires');
    }

    // Une clé dédiée peut être fournie avant le premier appairage. Sans elle,
    // une rotation du secret de renouvellement nécessite aussi un rechiffrement.
    this.totp = new Totp(this.config.get<string>('TOTP_ENCRYPTION_KEY')?.trim() || refreshSecret);
    this.accessSecret = accessSecret;
    this.refreshSecret = refreshSecret;
    this.accessTtl = Number(this.config.get<string>('ACCESS_TTL') ?? '900');
    this.refreshTtl = Number(this.config.get<string>('REFRESH_TTL') ?? '604800');
  }

  /** Durée glissante du cookie des sessions ordinaires, en secondes. */
  get refreshTtlSeconds(): number {
    return this.refreshTtl;
  }

  // ---------------------------------------------------------------------------
  // Hachage de mot de passe
  // ---------------------------------------------------------------------------

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, SALT_ROUNDS);
  }

  // ---------------------------------------------------------------------------
  // Connexion
  // ---------------------------------------------------------------------------

  async login(email: string, password: string, code?: string, rememberMe = false): Promise<TokenPair> {
    const user = await this.prisma.client.user.findUnique({
      where: { email: email.toLowerCase() },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Identifiants invalides');
    }

    // Raccourci DÉVELOPPEMENT : un mot de passe vide connecte directement
    // (pratique en local quand le mot de passe est oublié). Défaut SÛR
    // (fail-closed) : le raccourci n'est actif QUE si NODE_ENV vaut
    // explicitement 'development'. Toute autre valeur — y compris NODE_ENV
    // absent — le désactive, pour ne jamais dépendre d'une variable manquante
    // (un déploiement qui oublie NODE_ENV=production reste protégé).
    const devEmptyPasswordLogin = process.env.NODE_ENV === 'development' && password === '';

    if (devEmptyPasswordLogin) {
      this.logger.warn(
        `Connexion DEV sans mot de passe pour ${user.email} (NODE_ENV === development).`,
      );
    } else {
      const passwordValid = await bcrypt.compare(password, user.passwordHash);
      if (!passwordValid) {
        throw new UnauthorizedException('Identifiants invalides');
      }
    }

    return this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, user.id);
      const current = await tx.user.findUnique({ where: { id: user.id } });
      if (!current?.isActive || current.passwordHash !== user.passwordHash) {
        throw new UnauthorizedException('Identifiants invalides');
      }

      if (current.totpSecret != null) {
        const data = await this.totp.login(current, code);
        await tx.user.update({ where: { id: current.id }, data });
      }

      // Les JWT et Expires ont une précision d’une seconde. Arrondir vers
      // le bas une seule fois, après validation de tous les facteurs.
      const now = new Date(Date.now());
      const fixedExpiry = rememberMe === true && !devEmptyPasswordLogin
        ? new Date((Math.floor(now.getTime() / 1000) + REMEMBER_SECONDS) * 1000)
        : undefined;
      await tx.authSession.deleteMany({ where: { userId: user.id, expiresAt: { lte: now } } });
      const session = await tx.authSession.create({
        data: {
          userId: user.id,
          remembered: !!fixedExpiry,
          expiresAt: fixedExpiry ?? this.sessionExpiry(now),
        },
      });
      return this.issueTokenPair(tx, user.id, session.id, now, fixedExpiry);
    });
  }

  async totpStatus(userId: string) {
    const user = await this.prisma.client.user.findUniqueOrThrow({
      where: { id: userId },
      select: { totpSecret: true },
    });
    return { enabled: user.totpSecret !== null };
  }

  async beginTotp(session: AuthenticatedSession) {
    this.totp.assertInactive((await this.totpStatus(session.id)).enabled);
    return this.totp.begin(session);
  }

  async issueRecoveryCodes(
    session: AuthenticatedSession,
    code: string,
    activation?: { setup: string; currentPassword: string },
  ) {
    const id = session.id;
    let verifiedHash: string | undefined;
    if (activation) {
      // Comparaison coûteuse hors du verrou, sans le raccourci de connexion DEV.
      const account = await this.prisma.client.user.findUnique({
        where: { id, isActive: true },
        select: { passwordHash: true },
      });
      if (!account) throw new UnauthorizedException('Session inactive.');
      if (!activation.currentPassword ||
          !(await bcrypt.compare(activation.currentPassword, account.passwordHash))) {
        throw new BadRequestException('Mot de passe actuel incorrect.');
      }
      verifiedHash = account.passwordHash;
    }

    return this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, id);
      // Revalider après le verrou, notamment si le mot de passe vient d’être réinitialisé.
      const user = await tx.user.findFirst({
        where: {
          id, isActive: true,
          authSessions: {
            some: {
              id: session.sessionId, revokedAt: null,
              OR: [{ remembered: false }, { expiresAt: { gt: new Date(Date.now()) } }],
            },
          },
        },
      });
      if (!user || (activation && user.passwordHash !== verifiedHash)) {
        throw new UnauthorizedException('Session inactive.');
      }
      if (activation) this.totp.assertInactive(user.totpSecret !== null);
      const proof = activation
        ? await this.totp.confirm(session, activation.setup, code)
        : await this.totp.verifyApp(user, code);
      const { codes, recoveryHashes } = newRecoveryCodes();
      await tx.user.update({ where: { id }, data: { ...proof, recoveryHashes } });
      return { codes };
    });
  }

  async refresh(rawRefreshToken: string, proof: RefreshProof): Promise<TokenPair> {
    const userId = this.verifyRefreshSubject(rawRefreshToken);
    const previousSession = 'accessToken' in proof
      ? this.verifyPreviousAccessSession(proof.accessToken, userId)
      : null;

    const pair = await this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, userId);
      const stored = await this.findUnexpiredRefreshToken(tx, rawRefreshToken, userId);
      if (!stored || stored.session.revokedAt) return null;
      const matches = 'resumeProof' in proof
        ? this.matchesResumeProof(stored.sessionId, proof.resumeProof)
        : previousSession === stored.sessionId;
      if (!matches) return null;

      const now = new Date(Date.now());
      if (stored.consumedAt) {
        await this.revokeSessions(tx, userId, stored.sessionId);
        return null;
      }

      await tx.refreshToken.update({ where: { id: stored.id }, data: { consumedAt: now } });
      const fixedExpiry = stored.session.remembered ? stored.session.expiresAt : undefined;
      if (!fixedExpiry) {
        await tx.authSession.update({
          where: { id: stored.sessionId },
          data: { expiresAt: this.sessionExpiry(now) },
        });
      }
      await tx.refreshToken.deleteMany({
        where: { sessionId: stored.sessionId, expiresAt: { lte: now } },
      });
      return this.issueTokenPair(tx, userId, stored.sessionId, now, fixedExpiry);
    });

    // La révocation doit être validée en base avant de répondre 401.
    if (!pair) {
      throw new UnauthorizedException('Refresh token invalide ou session révoquée');
    }
    return pair;
  }

  async logout(userId: string, sessionId: string, rawRefreshToken?: string): Promise<boolean> {
    return this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, userId);
      await this.revokeSessions(tx, userId, sessionId);
      if (!rawRefreshToken) return true;
      const stored = await tx.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawRefreshToken) },
        select: { sessionId: true },
      });
      return stored?.sessionId === sessionId;
    });
  }

  async logoutWithRefreshToken(rawRefreshToken: string, previousAccessToken?: string): Promise<void> {
    const userId = this.verifyRefreshSubject(rawRefreshToken);
    const previousSession = previousAccessToken
      ? this.verifyPreviousAccessSession(previousAccessToken, userId)
      : undefined;

    await this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, userId);
      const stored = await this.findUnexpiredRefreshToken(tx, rawRefreshToken, userId);
      if (!stored || (previousSession && previousSession !== stored.sessionId)) {
        throw new UnauthorizedException('Session de déconnexion non confirmée');
      }
      // Une rotation concurrente peut avoir consommé ce cookie. Sa session
      // reste identifiable et la révocation couvre aussi le successeur.
      await this.revokeSessions(tx, userId, stored.sessionId);
    });
  }

  private verifyRefreshSubject(rawRefreshToken: string): string {
    try {
      const { sub } = this.jwtService.verify<{ sub?: string }>(rawRefreshToken, {
        secret: this.refreshSecret,
      });
      if (typeof sub === 'string' && sub) return sub;
    } catch {
      // Tous les renouvellements non vérifiables ont la même réponse.
    }
    throw new UnauthorizedException('Refresh token invalide ou expiré');
  }

  private verifyPreviousAccessSession(token: string, userId: string): string {
    try {
      // L'accès signé sert uniquement à comparer la session du cookie.
      // Le cookie vérifié autorise l'opération, même après expiration du Bearer.
      const { sub, sid } = this.jwtService.verify<{ sub?: string; sid?: string }>(token, {
        secret: this.accessSecret,
        ignoreExpiration: true,
      });
      if (sub === userId && typeof sid === 'string' && sid) return sid;
    } catch {
      // La requête doit toujours désigner la même session.
    }
    throw new UnauthorizedException('Session du cookie non confirmée');
  }

  private resumeProof(sessionId: string): string {
    return crypto.createHmac('sha256', this.accessSecret)
      .update('facturation:session-resume:v1\0')
      .update(sessionId)
      .digest('base64url');
  }

  private matchesResumeProof(sessionId: string, proof: string): boolean {
    if (proof.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(proof)) return false;
    return crypto.timingSafeEqual(Buffer.from(this.resumeProof(sessionId)), Buffer.from(proof));
  }

  private async findUnexpiredRefreshToken(
    tx: Prisma.TransactionClient,
    token: string,
    userId: string,
  ) {
    const stored = await tx.refreshToken.findUnique({
      where: { tokenHash: hashToken(token) },
      include: {
        session: {
          select: {
            userId: true,
            revokedAt: true,
            remembered: true,
            expiresAt: true,
            user: { select: { isActive: true } },
          },
        },
      },
    });
    const now = Date.now();
    if (
      !stored ||
      stored.session.userId !== userId ||
      !stored.session.user.isActive ||
      stored.expiresAt.getTime() <= now ||
      (stored.session.remembered && stored.session.expiresAt.getTime() <= now)
    ) {
      return null;
    }
    return stored;
  }

  // Le même verrou sérialise la connexion, la rotation et la révocation avec
  // l'UPDATE utilisateur de la réinitialisation du mot de passe.
  async lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
  }

  private sessionExpiry(now: Date): Date {
    return new Date(now.getTime() + Math.max(this.accessTtl, this.refreshTtl) * 1000);
  }

  private async issueTokenPair(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    now: Date,
    fixedExpiry?: Date,
  ): Promise<TokenPair> {
    // Fixer iat pour que franchir une seconde entre les signatures ne
    // décale jamais exp, même pour la dernière rotation.
    const issuedAt = Math.floor(now.getTime() / 1000);
    const timestamp = fixedExpiry ? { iat: issuedAt } : {};
    const refreshTtl = fixedExpiry ? fixedExpiry.getTime() / 1000 - issuedAt : this.refreshTtl;
    const accessTtl = fixedExpiry ? Math.min(this.accessTtl, refreshTtl) : this.accessTtl;
    if (refreshTtl <= 0) throw new UnauthorizedException('Session expirée');
    const accessToken = this.jwtService.sign(
      { sub: userId, sid: sessionId, ...timestamp },
      { secret: this.accessSecret, expiresIn: `${accessTtl}s` },
    );
    const refreshToken = this.jwtService.sign(
      { sub: userId, jti: crypto.randomUUID(), ...timestamp },
      { secret: this.refreshSecret, expiresIn: `${refreshTtl}s` },
    );

    await tx.refreshToken.create({
      data: {
        sessionId,
        tokenHash: hashToken(refreshToken),
        expiresAt: fixedExpiry ?? new Date(now.getTime() + this.refreshTtl * 1000),
      },
    });

    return {
      tokens: { accessToken, expiresInSec: accessTtl, resumeProof: this.resumeProof(sessionId) },
      refreshToken,
      fixedExpiry,
    };
  }

  // ---------------------------------------------------------------------------
  // Création d'utilisateur (usage interne + UsersService)
  // ---------------------------------------------------------------------------

  async createUser(data: {
    email: string;
    name: string;
    password: string;
    role: AuthUser['role'];
  }): Promise<AuthUser> {
    const passwordHash = await this.hashPassword(data.password);
    const user = await this.prisma.client.$transaction(async (tx) => {
      const email = await claimAccountEmail(tx, data.email);
      return tx.user.create({
        data: { email, passwordHash, name: data.name, role: data.role, isActive: true },
      });
    });

    return this.toAuthUser(user);
  }

  // ---------------------------------------------------------------------------
  // Opérations admin sur les comptes
  // ---------------------------------------------------------------------------

  private async revokeSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId?: string,
  ): Promise<void> {
    await tx.authSession.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** Révoque les sessions d'un compte désactivé. */
  async revokeUserTokens(userId: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, userId);
      await this.revokeSessions(tx, userId);
    });
  }

  async issuePasswordReset(email: string): Promise<string | null> {
    const now = new Date();
    const token = crypto.randomBytes(32).toString('base64url');
    // Une seule demande par compte pendant la validité du lien. Les répétitions
    // préservent le lien déjà envoyé et ne modifient pas le droit de connexion.
    const issued = await this.prisma.client.user.updateMany({
      where: {
        email, isActive: true,
        OR: [{ resetExpiresAt: null }, { resetExpiresAt: { lte: now } }],
      },
      data: { resetTokenHash: hashToken(token), resetExpiresAt: new Date(now.getTime() + 15 * 60_000) },
    });
    return issued.count ? token : null;
  }

  async releasePasswordReset(token: string): Promise<void> {
    // Un refus tardif ne doit jamais annuler une demande plus récente.
    await this.prisma.client.user.updateMany({
      where: { resetTokenHash: hashToken(token) },
      data: { resetTokenHash: null, resetExpiresAt: null },
    });
  }

  async confirmPasswordReset(token: string, password: string): Promise<void> {
    const lengthError = passwordResetLengthError(password);
    if (lengthError) throw new BadRequestException(lengthError);
    const resetTokenHash = hashToken(token);
    const invalid = () => new BadRequestException('Lien invalide ou expiré.');
    const user = await this.prisma.client.user.findUnique({
      where: { resetTokenHash },
      select: { id: true, isActive: true, resetExpiresAt: true },
    });
    if (!user?.isActive || !user.resetExpiresAt || user.resetExpiresAt <= new Date()) throw invalid();
    const passwordHash = await this.hashPassword(password);
    await this.prisma.client.$transaction(async (tx) => {
      await this.lockUser(tx, user.id);
      const changed = await tx.user.updateMany({
        where: { id: user.id, isActive: true, resetTokenHash, resetExpiresAt: { gt: new Date() } },
        data: { passwordHash, resetTokenHash: null, resetExpiresAt: null },
      });
      if (!changed.count) throw invalid();
      await this.revokeSessions(tx, user.id);
    });
  }

  async setUserPassword(userId: string, newPassword: string): Promise<void> {
    const passwordHash = await this.hashPassword(newPassword);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash, resetTokenHash: null, resetExpiresAt: null } });
      await this.revokeSessions(tx, userId);
    });
  }

  toAuthUser(user: {
    id: string;
    email: string;
    name: string;
    role: string;
    isActive: boolean;
  }): AuthUser {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role as AuthUser['role'],
      isActive: user.isActive,
    };
  }
}
