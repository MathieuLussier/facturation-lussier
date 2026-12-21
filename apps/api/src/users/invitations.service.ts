import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { passwordResetLengthError, type Role, type UserInvitation } from '@facturation/core';
import { lockAccountEmail } from '../auth/account-email';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

const INVALID_LINK =
  'Cette invitation est expirée, déjà utilisée ou remplacée. Demandez un nouveau lien à votre administrateur.';
const ACCOUNT_EXISTS = 'Un compte existe déjà pour cette adresse.';
const STALE = 'Invitation déjà acceptée ou remplacée. Actualisez la liste.';

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newLink() {
  const token = 'invite_' + randomBytes(32).toString('base64url');
  return {
    token,
    data: {
      confirmed: false,
      tokenHash: digest(token),
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
    },
  };
}

@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly mail: MailService,
  ) {}

  async list(): Promise<UserInvitation[]> {
    const rows = await this.prisma.client.userInvitation.findMany({ orderBy: { email: 'asc' } });
    const now = new Date();
    return rows.map(({ id, email, role, expiresAt, tokenHash, confirmed }) => ({
      id,
      email,
      role,
      status: !tokenHash
        ? 'FAILED'
        : expiresAt <= now
          ? 'EXPIRED'
          : confirmed
            ? 'PENDING'
            : 'SENDING',
    }));
  }

  invite(email: string, role: Role): Promise<void> {
    return this.reserveAndSend(email, { role });
  }

  async resend(id: string): Promise<void> {
    const current = await this.prisma.client.userInvitation.findUnique({ where: { id } });
    if (!current) throw new ConflictException(STALE);
    return this.reserveAndSend(current.email, { id, tokenHash: current.tokenHash });
  }

  private async reserveAndSend(
    address: string,
    request: { role: Role } | { id: string; tokenHash: string | null },
  ): Promise<void> {
    const { token, data } = newLink();
    const email = await this.prisma.client.$transaction(async (tx) => {
      const email = await lockAccountEmail(tx, address);
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        await tx.userInvitation.deleteMany({ where: { email } });
        return null;
      }
      if ('id' in request) {
        const { count } = await tx.userInvitation.updateMany({
          where: { email, ...request },
          data,
        });
        if (!count) throw new ConflictException(STALE);
      } else {
        const { count } = await tx.userInvitation.createMany({
          data: [{ email, role: request.role, ...data }],
          skipDuplicates: true,
        });
        if (!count)
          throw new ConflictException(
            'Une invitation existe déjà pour cette adresse. Utilisez le renvoi manuel.',
          );
      }
      return email;
    });
    if (!email) throw new ConflictException(ACCOUNT_EXISTS);
    await this.deliver(email, token);
  }

  private async deliver(email: string, token: string): Promise<void> {
    const db = this.prisma.client;
    const where = { tokenHash: digest(token) };
    try {
      await this.mail.sendInvitation(email, token);
    } catch {
      // Un refus tardif ne doit pas invalider un renvoi plus récent.
      await db.userInvitation.updateMany({ where, data: { tokenHash: null } });
      throw new ServiceUnavailableException(
        'Envoi refusé ou non confirmé. Vérifiez la configuration et renvoyez l’invitation manuellement.',
      );
    }
    const confirmed = await db.userInvitation.updateMany({ where, data: { confirmed: true } });
    if (!confirmed.count) throw new ConflictException(STALE);
  }

  async accept(token: string, password: string): Promise<void> {
    const error = passwordResetLengthError(password);
    if (error) throw new BadRequestException(error);
    const tokenHash = digest(token);
    const invitation = await this.prisma.client.userInvitation.findUnique({ where: { tokenHash } });
    if (!invitation?.confirmed || invitation.expiresAt <= new Date())
      throw new GoneException(INVALID_LINK);
    const passwordHash = await this.auth.hashPassword(password);
    const created = await this.prisma.client.$transaction(async (tx) => {
      const email = await lockAccountEmail(tx, invitation.email);
      const role = invitation.role;
      // La consommation et la création sont indivisibles, même en cas de renvoi concurrent.
      const consumed = await tx.userInvitation.deleteMany({
        where: { email, role, tokenHash, confirmed: true, expiresAt: { gt: new Date() } },
      });
      if (!consumed.count) throw new GoneException(INVALID_LINK);
      return tx.user.createMany({
        data: [{ email, role, name: email, passwordHash }],
        skipDuplicates: true,
      });
    });
    // Un conflit doit conserver la révocation validée par la transaction.
    if (!created.count) throw new ConflictException(ACCOUNT_EXISTS);
  }
}
