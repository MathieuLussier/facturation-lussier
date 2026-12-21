import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@facturation/db';

/**
 * Sérialise comptes et invitations même si l'adresse n'a encore aucune ligne.
 * La lecture qui suit le verrou voit la dernière transaction validée (READ COMMITTED).
 */
export async function lockAccountEmail(
  tx: Prisma.TransactionClient,
  address: string,
): Promise<string> {
  const email = address.toLowerCase();
  const key = 'account-email:' + email;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  return email;
}

/** À appeler dans la transaction qui attribue l'adresse au compte. */
export async function claimAccountEmail(
  tx: Prisma.TransactionClient,
  address: string,
): Promise<string> {
  const email = await lockAccountEmail(tx, address);
  if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
    throw new ConflictException('Un utilisateur avec cet email existe déjà');
  }
  await tx.userInvitation.deleteMany({ where: { email } });
  return email;
}
