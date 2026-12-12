import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtStrategy } from './jwt.strategy';
import type { PrismaService } from '../prisma/prisma.service';

function makeStrategy(session: unknown) {
  const config = { get: () => 'access-secret' } as unknown as ConfigService;
  const findUnique = jest.fn().mockResolvedValue(session);
  const prisma = { client: { authSession: { findUnique } } } as unknown as PrismaService;
  return { strategy: new JwtStrategy(config, prisma), findUnique };
}

const payload = { sub: 'u1', sid: 's1' };

describe('JwtStrategy', () => {
  it('retourne l’utilisateur FRAIS de la base (le token peut être périmé)', async () => {
    const { strategy, findUnique } = makeStrategy({ user: {
      id: 'u1',
      email: 'db@b.c',
      name: 'DB',
      role: 'ADMIN',
      isActive: true,
    } });
    const res = await strategy.validate(payload);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's1', userId: 'u1', revokedAt: null } }),
    );
    // Rôle/email proviennent de la base, pas du token.
    expect(res).toMatchObject({ id: 'u1', email: 'db@b.c', role: 'ADMIN', isActive: true });
  });

  it('401 si la session est introuvable ou révoquée', async () => {
    const { strategy } = makeStrategy(null);
    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('401 pour un accès historique sans session', async () => {
    const { strategy, findUnique } = makeStrategy(null);
    await expect(strategy.validate({ sub: 'u1' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('401 si le compte est désactivé (même si le token le dit actif)', async () => {
    const { strategy } = makeStrategy({ user: {
      id: 'u1',
      email: 'a@b.c',
      name: 'A',
      role: 'MEMBER',
      isActive: false,
    } });
    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
