import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { InvoiceStatus, UpdateInvoiceRequest } from '@facturation/core';

type Lines = NonNullable<UpdateInvoiceRequest['lines']>;

export async function resolveWorkTickets(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  current: { status: InvoiceStatus; projectId: string | null },
  projectId: string | null,
  lines: Lines,
) {
  const stored = await tx.invoiceLine.findMany({
    where: { invoiceId },
    select: {
      id: true,
      workTruck: true,
      workDate: true,
      workTicketNumber: true,
      workAttachmentId: true,
    },
  });
  const existing = new Map(stored.map((line) => [line.id, line]));
  const seenLines = new Set<string>();
  const attachmentIds = new Set<string>();

  const values = lines.map(({ id, workTicket }) => {
    const saved = id ? existing.get(id) : undefined;
    if (id && (!saved || seenLines.has(id))) {
      throw new BadRequestException('Ligne de facture inconnue ou répétée.');
    }
    if (id) seenLines.add(id);
    if (workTicket !== undefined && current.status !== 'BROUILLON') {
      throw new ConflictException('Les bons de travail se modifient dans le brouillon.');
    }
    // Omettre le bon préserve son rattachement pendant une édition ordinaire.
    const fields =
      workTicket === undefined
        ? saved
        : workTicket && {
            workTruck: workTicket.truck.trim(),
            workDate: new Date(workTicket.workDate),
            workTicketNumber: workTicket.number?.trim() || null,
            workAttachmentId: workTicket.attachmentId || null,
          };
    if (fields?.workTruck && !projectId) {
      throw new BadRequestException('Un bon de travail nécessite un chantier.');
    }
    if (fields?.workAttachmentId) {
      if (attachmentIds.has(fields.workAttachmentId)) {
        throw new BadRequestException('Cette pièce est déjà associée à une intervention.');
      }
      attachmentIds.add(fields.workAttachmentId);
    }
    return { ...fields, id };
  });

  if (
    projectId !== current.projectId &&
    (stored.some((line) => line.workTruck) || lines.some((line) => line.workTicket))
  ) {
    throw new BadRequestException(
      'Les bons de travail appartiennent au chantier de cette facture.',
    );
  }
  const removesTicketLine = stored.some((line) => line.workTruck && !seenLines.has(line.id));
  if (removesTicketLine && current.status !== 'BROUILLON') {
    throw new ConflictException('Une intervention avec un bon doit être conservée après envoi.');
  }
  if (removesTicketLine && lines.every((line) => line.workTicket === undefined)) {
    throw new ConflictException(
      'Rouvrez le formulaire pour confirmer le retrait des bons de travail.',
    );
  }
  await lockWorkAttachments(tx, invoiceId, attachmentIds);
  return values;
}

export async function lockWorkAttachments(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  attachmentIds: Set<string>,
) {
  if (attachmentIds.size) {
    // Une suppression simultanée attend la fin de cette sauvegarde.
    const owned = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM invoice_attachments
      WHERE "invoiceId" = ${invoiceId} AND id IN (${Prisma.join([...attachmentIds])})
      FOR KEY SHARE
    `;
    if (owned.length !== attachmentIds.size) {
      throw new BadRequestException('Choisissez une pièce jointe de cette facture.');
    }
  }
}
