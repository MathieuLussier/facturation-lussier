import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AuthUser } from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';

export interface AuthenticatedSession extends AuthUser {
  sessionId: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const secret = configService.get<string>('JWT_ACCESS_SECRET');
    if (!secret) {
      throw new Error('JWT_ACCESS_SECRET manquant — impossible de démarrer');
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  async validate(payload: { sub?: string; sid?: string }): Promise<AuthenticatedSession> {
    // Les accès historiques sans session doivent être renouvelés via le cookie.
    if (
      typeof payload.sid !== 'string' || !payload.sid ||
      typeof payload.sub !== 'string' || !payload.sub
    ) {
      throw new UnauthorizedException('Session manquante');
    }

    const session = await this.prisma.client.authSession.findUnique({
      where: { id: payload.sid, userId: payload.sub, revokedAt: null },
      select: {
        remembered: true,
        expiresAt: true,
        user: { select: { id: true, email: true, name: true, role: true, isActive: true } },
      },
    });
    if (!session?.user.isActive || (session.remembered && session.expiresAt.getTime() <= Date.now())) {
      throw new UnauthorizedException('Compte ou session inactive');
    }

    return { ...session.user, sessionId: payload.sid };
  }
}
