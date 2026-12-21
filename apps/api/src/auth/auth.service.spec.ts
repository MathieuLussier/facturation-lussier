import 'reflect-metadata';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import type { PrismaService } from '../prisma/prisma.service';

// ---------------------------------------------------------------------------
// Helpers de mock
// ---------------------------------------------------------------------------

function makePrisma() {
  const client = {
    userInvitation: { deleteMany: jest.fn() },
    user: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    authSession: {
      create: jest.fn().mockResolvedValue({ id: 'session-1' }),
      update: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    refreshToken: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  };
  return {
    client: { ...client, $transaction: jest.fn((run: (tx: typeof client) => unknown) => run(client)) },
  } as unknown as PrismaService;
}

function makeJwt() {
  return {
    sign: jest.fn().mockReturnValue('signed-token'),
    verify: jest.fn(),
  } as unknown as JwtService;
}

function makeConfig(overrides: Record<string, string> = {}) {
  const defaults: Record<string, string> = {
    JWT_ACCESS_SECRET: 'access-secret',
    JWT_REFRESH_SECRET: 'refresh-secret',
    ACCESS_TTL: '900',
    REFRESH_TTL: '604800',
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => defaults[key] ?? undefined),
  } as unknown as ConfigService;
}

function makeDbUser(overrides = {}) {
  return {
    id: 'user-id-123',
    email: 'test@example.com',
    name: 'Test User',
    role: 'ADMIN',
    isActive: true,
    passwordHash: '$2b$12$hashedpassword',
    createdAt: new Date(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// AuthService — tests unitaires
// ---------------------------------------------------------------------------

describe('AuthService', () => {
  let service: AuthService;
  let prisma: ReturnType<typeof makePrisma>;
  let jwtService: ReturnType<typeof makeJwt>;

  beforeEach(() => {
    prisma = makePrisma();
    jwtService = makeJwt();
    service = new AuthService(prisma, jwtService, makeConfig());
  });

  // -------------------------------------------------------------------------
  // hashPassword
  // -------------------------------------------------------------------------

  describe('hashPassword', () => {
    it('produit un hash bcrypt different du mot de passe original', async () => {
      const hash = await service.hashPassword('monMotDePasse!');
      expect(hash).not.toBe('monMotDePasse!');
      expect(hash.startsWith('$2b$')).toBe(true);
    });

    it('deux appels produisent des hashes distincts (sel aleatoire)', async () => {
      const hash1 = await service.hashPassword('monMotDePasse!');
      const hash2 = await service.hashPassword('monMotDePasse!');
      expect(hash1).not.toBe(hash2);
    });

    it('le hash est verifiable avec bcrypt.compare', async () => {
      const password = 'TestPassword123!';
      const hash = await service.hashPassword(password);
      const valid = await bcrypt.compare(password, hash);
      expect(valid).toBe(true);
    });

    it('un mauvais mot de passe ne passe pas la comparaison', async () => {
      const hash = await service.hashPassword('correct-password');
      const valid = await bcrypt.compare('wrong-password', hash);
      expect(valid).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // toAuthUser — jamais de passwordHash
  // -------------------------------------------------------------------------

  describe('toAuthUser', () => {
    it('retourne uniquement les champs publics', () => {
      const dbUser = makeDbUser();
      const authUser = service.toAuthUser(dbUser);

      expect(authUser).toEqual({
        id: 'user-id-123',
        email: 'test@example.com',
        name: 'Test User',
        role: 'ADMIN',
        isActive: true,
      });
    });

    it('ne contient JAMAIS le champ passwordHash', () => {
      const dbUser = makeDbUser();
      const authUser = service.toAuthUser(dbUser);
      expect(authUser).not.toHaveProperty('passwordHash');
    });

    it('mappe correctement le role MEMBER', () => {
      const dbUser = makeDbUser({ role: 'MEMBER' });
      const authUser = service.toAuthUser(dbUser);
      expect(authUser.role).toBe('MEMBER');
    });
  });

  // -------------------------------------------------------------------------
  // login
  // -------------------------------------------------------------------------

  describe('login', () => {
    it('retourne des tokens quand les identifiants sont valides', async () => {
      const password = 'ValidPassword123!';
      const hash = await bcrypt.hash(password, 12);
      const dbUser = makeDbUser({ passwordHash: hash });

      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);
      (prisma.client.refreshToken.deleteMany as jest.Mock).mockResolvedValue({});
      (prisma.client.refreshToken.create as jest.Mock).mockResolvedValue({});
      (jwtService.sign as jest.Mock).mockReturnValue('mock-token');

      const result = await service.login(dbUser.email, password);

      expect(result).toHaveProperty('tokens');
      expect(result).toHaveProperty('refreshToken');
      expect(result.tokens).toHaveProperty('accessToken');
      expect(result.tokens).toHaveProperty('expiresInSec');
    });

    it("lance UnauthorizedException quand l'utilisateur n'existe pas", async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.login('inconnu@example.com', 'password123!')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('refuse de créer une session si le mot de passe est réinitialisé pendant la connexion', async () => {
      const password = 'MotDePasseFictif!';
      const passwordHash = await bcrypt.hash(password, 4);
      (prisma.client.user.findUnique as jest.Mock)
        .mockResolvedValueOnce(makeDbUser({ passwordHash }))
        .mockResolvedValueOnce(makeDbUser({ passwordHash: 'nouveau-hachage-fictif' }));

      await expect(service.login('test@example.com', password)).rejects.toThrow(UnauthorizedException);
      expect(prisma.client.authSession.create).not.toHaveBeenCalled();
    });

    it('lance UnauthorizedException quand le mot de passe est incorrect', async () => {
      const hash = await bcrypt.hash('correct-password', 12);
      const dbUser = makeDbUser({ passwordHash: hash });

      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);

      await expect(service.login(dbUser.email, 'wrong-password')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it("lance UnauthorizedException quand le compte n'est pas actif", async () => {
      const hash = await bcrypt.hash('password123!', 12);
      const dbUser = makeDbUser({ passwordHash: hash, isActive: false });

      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);

      await expect(service.login(dbUser.email, 'password123!')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('utilise un message generique pour ne pas divulguer si le compte existe', async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.login('x@x.com', 'password123!')).rejects.toThrow(
        'Identifiants invalides',
      );
    });

    it('normalise email en minuscules lors de la recherche', async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(null);

      try {
        await service.login('TEST@EXAMPLE.COM', 'password123!');
      } catch {
        // Expected
      }

      expect(prisma.client.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'test@example.com' },
      });
    });

    it('stocke un tokenHash en base lors de la generation de tokens', async () => {
      const password = 'StrongPassword1!';
      const hash = await bcrypt.hash(password, 12);
      const dbUser = makeDbUser({ passwordHash: hash });

      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);
      (prisma.client.refreshToken.deleteMany as jest.Mock).mockResolvedValue({});
      (prisma.client.refreshToken.create as jest.Mock).mockResolvedValue({});

      await service.login(dbUser.email, password);

      expect(prisma.client.refreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sessionId: 'session-1',
            tokenHash: expect.any(String),
          }),
        }),
      );
    });

    it('DEV : un mot de passe vide connecte (NODE_ENV === development)', async () => {
      // Le raccourci n'est actif que si NODE_ENV vaut EXACTEMENT 'development'.
      const dbUser = makeDbUser({ passwordHash: '$2b$12$peuimporte' });
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);
      (prisma.client.refreshToken.deleteMany as jest.Mock).mockResolvedValue({});
      (prisma.client.refreshToken.create as jest.Mock).mockResolvedValue({});

      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        const result = await service.login(dbUser.email, '', undefined, true);
        expect(result.fixedExpiry).toBeUndefined();
        expect(result.tokens).toHaveProperty('accessToken');
      } finally {
        process.env.NODE_ENV = prev;
      }
    });

    it('PROD : un mot de passe vide est refusé (NODE_ENV = production)', async () => {
      const hash = await bcrypt.hash('real-password', 12);
      const dbUser = makeDbUser({ passwordHash: hash });
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);

      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(service.login(dbUser.email, '')).rejects.toThrow(UnauthorizedException);
      } finally {
        process.env.NODE_ENV = prev;
      }
    });

    it('DÉFAUT SÛR : un mot de passe vide est refusé quand NODE_ENV est absent', async () => {
      const hash = await bcrypt.hash('real-password', 12);
      const dbUser = makeDbUser({ passwordHash: hash });
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);

      const prev = process.env.NODE_ENV;
      delete process.env.NODE_ENV;
      try {
        await expect(service.login(dbUser.email, '')).rejects.toThrow(UnauthorizedException);
      } finally {
        process.env.NODE_ENV = prev;
      }
    });
  });

  // -------------------------------------------------------------------------
  // refresh — rotation du token
  // -------------------------------------------------------------------------

  describe('refresh', () => {
    const session = { userId: 'user-id-123', user: makeDbUser(), revokedAt: null };
    const storedToken = {
      id: 'token-db-id',
      sessionId: 'session-1',
      session,
      consumedAt: null,
      expiresAt: new Date(Date.now() + 3600_000),
    };

    beforeEach(() => {
      (jwtService.verify as jest.Mock).mockReturnValue({ sub: session.userId, sid: storedToken.sessionId });
    });

    it('consomme le jeton et émet son successeur dans la même session', async () => {
      (prisma.client.refreshToken.findUnique as jest.Mock).mockResolvedValue(storedToken);

      await expect(service.refresh('refresh-fictif', { accessToken: 'acces-fictif' })).resolves.toHaveProperty('refreshToken');
      expect(prisma.client.refreshToken.update).toHaveBeenCalledWith({
        where: { id: storedToken.id },
        data: { consumedAt: expect.any(Date) },
      });
      expect(prisma.client.refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ sessionId: storedToken.sessionId }),
      });
    });

    it('révoque la session du jeton consommé et refuse le renouvellement', async () => {
      (prisma.client.refreshToken.findUnique as jest.Mock).mockResolvedValue({
        ...storedToken,
        consumedAt: new Date(),
      });

      await expect(service.refresh('refresh-fictif', { accessToken: 'acces-fictif' })).rejects.toThrow(UnauthorizedException);
      expect(prisma.client.authSession.updateMany).toHaveBeenCalledWith({
        where: { id: storedToken.sessionId, userId: session.userId, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(prisma.client.refreshToken.create).not.toHaveBeenCalled();
    });

    it.each([
      ['introuvable', null],
      ['expiré', { ...storedToken, expiresAt: new Date(0) }],
      ['révoqué', { ...storedToken, session: { ...session, revokedAt: new Date() } }],
      ['inactif', { ...storedToken, session: { ...session, user: makeDbUser({ isActive: false }) } }],
    ])('refuse un renouvellement %s', async (_label, row) => {
      (prisma.client.refreshToken.findUnique as jest.Mock).mockResolvedValue(row);

      await expect(service.refresh('refresh-fictif', { accessToken: 'acces-fictif' })).rejects.toThrow(UnauthorizedException);
      expect(prisma.client.authSession.updateMany).not.toHaveBeenCalled();
      expect(prisma.client.refreshToken.create).not.toHaveBeenCalled();
    });

    it('refuse un JWT invalide avant toute transaction', async () => {
      (jwtService.verify as jest.Mock).mockImplementation(() => { throw new Error('invalid'); });

      await expect(service.refresh('refresh-fictif', { accessToken: 'acces-fictif' })).rejects.toThrow(UnauthorizedException);
      expect(prisma.client.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('révoque la session de l’accès signé', async () => {
      await service.logout('user-id-123', 'session-1');

      expect(prisma.client.authSession.updateMany).toHaveBeenCalledWith({
        where: { id: 'session-1', userId: 'user-id-123', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });
  });

  // -------------------------------------------------------------------------
  // createUser
  // -------------------------------------------------------------------------

  describe('createUser', () => {
    it('cree un utilisateur et retourne AuthUser sans passwordHash', async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(null);
      const createdDbUser = makeDbUser();
      (prisma.client.user.create as jest.Mock).mockResolvedValue(createdDbUser);

      const result = await service.createUser({
        email: 'new@example.com',
        name: 'Nouveau',
        password: 'Password123!',
        role: 'MEMBER',
      });

      expect(result).not.toHaveProperty('passwordHash');
      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('email');
    });

    it('lance ConflictException si email existe deja', async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(makeDbUser());

      await expect(
        service.createUser({
          email: 'existing@example.com',
          name: 'Dup',
          password: 'Password123!',
          role: 'MEMBER',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('hache le mot de passe avant de creer utilisateur', async () => {
      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.client.user.create as jest.Mock).mockResolvedValue(makeDbUser());

      await service.createUser({
        email: 'new2@example.com',
        name: 'Test',
        password: 'ClearPassword1!',
        role: 'ADMIN',
      });

      const createCall = (prisma.client.user.create as jest.Mock).mock.calls[0][0];
      expect(createCall.data.passwordHash).not.toBe('ClearPassword1!');
      expect(createCall.data.passwordHash).toMatch(/^\$2b\$/);
    });
  });

  // -------------------------------------------------------------------------
  // Non-regression : jti garantit unicite des refresh tokens (bug collision)
  // -------------------------------------------------------------------------

  describe('non-regression jti — deux tokens generes dans la meme seconde', () => {
    it('deux logins consecutifs produisent des refresh tokens differents', async () => {
      const password = 'StrongPassword1!';
      const hash = await bcrypt.hash(password, 12);
      const dbUser = makeDbUser({ passwordHash: hash });

      (prisma.client.user.findUnique as jest.Mock).mockResolvedValue(dbUser);
      (prisma.client.refreshToken.deleteMany as jest.Mock).mockResolvedValue({});
      (prisma.client.refreshToken.create as jest.Mock).mockResolvedValue({});

      // Utilise la vraie implementation de JwtService pour tester le jti
      const realJwt = new JwtService();
      const serviceWithRealJwt = new AuthService(prisma, realJwt, makeConfig());

      const result1 = await serviceWithRealJwt.login(dbUser.email, password);
      const result2 = await serviceWithRealJwt.login(dbUser.email, password);

      // Les refresh tokens doivent etre distincts grace au jti
      expect(result1.refreshToken).not.toBe(result2.refreshToken);
    });
  });

  // -------------------------------------------------------------------------
  // revokeUserTokens
  // -------------------------------------------------------------------------

  describe('revokeUserTokens', () => {
    it('révoque toutes les sessions actives de l’utilisateur', async () => {
      (prisma.client.authSession.updateMany as jest.Mock).mockResolvedValue({ count: 2 });

      await service.revokeUserTokens('user-id-123');

      expect(prisma.client.authSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-id-123', revokedAt: null },
        data: expect.objectContaining({ revokedAt: expect.any(Date) }),
      });
    });
  });

  // -------------------------------------------------------------------------
  // setUserPassword
  // -------------------------------------------------------------------------

  describe('setUserPassword', () => {
    it('hache le nouveau mot de passe, met à jour l’utilisateur et révoque ses sessions', async () => {
      (prisma.client.user.update as jest.Mock).mockResolvedValue(makeDbUser());
      (prisma.client.authSession.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

      await service.setUserPassword('user-id-123', 'NouveauMotDePasse1!');

      const updateCall = (prisma.client.user.update as jest.Mock).mock.calls[0][0];
      expect(updateCall.where).toEqual({ id: 'user-id-123' });
      expect(updateCall.data.passwordHash).not.toBe('NouveauMotDePasse1!');
      expect(updateCall.data.passwordHash).toMatch(/^\$2b\$/);
      expect(prisma.client.authSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-id-123', revokedAt: null } }),
      );
    });
  });
});
