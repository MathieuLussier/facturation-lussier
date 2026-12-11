import type { AuthUser, InvoiceStatus } from '@facturation/core';
import type { Prisma } from '@prisma/client';

export type InvoiceStatusActor = Pick<AuthUser, 'id' | 'name'>;

export async function recordInvoiceStatusTransition(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  previousStatus: InvoiceStatus,
  newStatus: InvoiceStatus,
  actor: InvoiceStatusActor,
  note?: string,
): Promise<void> {
  await tx.invoiceStatusHistory.create({
    data: {
      invoiceId,
      previousStatus,
      newStatus,
      actorId: actor.id,
      actorName: actor.name,
      note,
    },
    select: { id: true },
  });
}
