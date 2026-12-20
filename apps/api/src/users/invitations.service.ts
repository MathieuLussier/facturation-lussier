import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { passwordResetLengthError, type Role, type UserInvitation } from '@facturation/core';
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

  async invite(email: string, role: Role): Promise<void> {
    const { token, data } = newLink();
    const { count } = await this.prisma.client.userInvitation.createMany({
      data: [{ email, role, ...data }],
      skipDuplicates: true,
    });
    if (!count)
      throw new ConflictException(
        'Une invitation existe déjà pour cette adresse. Utilisez le renvoi manuel.',
      );
    await this.deliver(email, token);
  }

  async resend(id: string): Promise<void> {
    const db = this.prisma.client;
    const current = await db.userInvitation.findUnique({ where: { id } });
    if (!current) throw new ConflictException(STALE);
    const { token, data } = newLink();
    const { count } = await db.userInvitation.updateMany({
      where: { id, tokenHash: current.tokenHash },
      data,
    });
    if (!count) throw new ConflictException(STALE);
    await this.deliver(current.email, token);
  }

  private async deliver(email: string, token: string): Promise<void> {
    const db = this.prisma.client;
    const where = { tokenHash: digest(token) };
    // Vérifier après la réservation pour couvrir aussi une création directe concurrente.
    if (await db.user.findUnique({ where: { email }, select: { id: true } })) {
      await db.userInvitation.deleteMany({ where });
      throw new ConflictException(ACCOUNT_EXISTS);
    }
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
    const { email, role } = invitation;
    const passwordHash = await this.auth.hashPassword(password);
    await this.prisma.client.$transaction(async (tx) => {
      // La consommation et la création sont indivisibles, même en cas de renvoi concurrent.
      const consumed = await tx.userInvitation.deleteMany({
        where: { tokenHash, confirmed: true, expiresAt: { gt: new Date() } },
      });
      if (!consumed.count) throw new GoneException(INVALID_LINK);
      const created = await tx.user.createMany({
        data: [{ email, role, name: email, passwordHash }],
        skipDuplicates: true,
      });
      if (!created.count) throw new ConflictException(ACCOUNT_EXISTS);
    });
  }
}
