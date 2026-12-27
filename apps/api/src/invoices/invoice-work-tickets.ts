import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ISSUED_DOUBLE_TRIP_ERROR,
  ISSUED_FUEL_ERROR,
  type InvoiceStatus,
  type UpdateInvoiceRequest,
} from '@facturation/core';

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
      fuelAmountCents: true,
      doubleTripMinutes: true,
      doubleTripRateBps: true,
      doubleTripAmountCents: true,
      unitPriceCents: true,
      startTime: true,
      endTime: true,
      lunchMinutes: true,
      endsNextDay: true,
      validatedMinutes: true,
    },
  });
  const sent = current.status === 'ENVOYEE';
  const existing = new Map(stored.map((line) => [line.id, line]));
  const seenLines = new Set<string>();
  const attachmentIds = new Set<string>();

  const values = lines.map((line) => {
    const { id, workTicket, doubleTrip, workPeriod, unitPriceCents } = line;
    const saved = id ? existing.get(id) : undefined;
    if (id && (!saved || seenLines.has(id))) {
      throw new BadRequestException('Ligne de facture inconnue ou répétée.');
    }
    if (id) seenLines.add(id);
    const issued = sent && saved?.doubleTripMinutes != null ? saved : null;
    const issuedFuel = sent ? saved?.fuelAmountCents : null;
    if (saved && (issued || issuedFuel != null)) {
      // Une correction peut changer le libellé ou les autres lignes, jamais la base du supplément.
      if (
        projectId !== current.projectId ||
        workTicket !== undefined ||
        unitPriceCents !== saved.unitPriceCents ||
        workPeriod?.startTime !== saved.startTime ||
        workPeriod?.endTime !== saved.endTime ||
        workPeriod?.lunchMinutes !== saved.lunchMinutes ||
        (workPeriod?.endsNextDay ?? false) !== saved.endsNextDay ||
        (workPeriod?.validatedMinutes ?? null) !== saved.validatedMinutes ||
        (issued
          ? doubleTrip !== undefined &&
            (doubleTrip?.minutes !== issued.doubleTripMinutes ||
              doubleTrip?.expectedRateBps !== issued.doubleTripRateBps)
          : doubleTrip != null)
      ) {
        throw new ConflictException(issued ? ISSUED_DOUBLE_TRIP_ERROR : ISSUED_FUEL_ERROR);
      }
    } else if (sent && doubleTrip) {
      throw new ConflictException(ISSUED_DOUBLE_TRIP_ERROR);
    }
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
    const savedTrip =
      saved?.doubleTripMinutes != null && saved.doubleTripRateBps != null
        ? { minutes: saved.doubleTripMinutes, expectedRateBps: saved.doubleTripRateBps }
        : null;
    const trip = doubleTrip === undefined ? savedTrip : doubleTrip;
    if (trip && (!fields?.workTruck || !fields.workDate)) {
      throw new BadRequestException(
        'Le voyage en double nécessite un camion et une date de travaux.',
      );
    }
    if (
      trip &&
      savedTrip &&
      trip.expectedRateBps !== savedTrip.expectedRateBps &&
      line.confirmedPreviousRateBps !== savedTrip.expectedRateBps
    ) {
      throw new ConflictException('Le pourcentage du voyage en double a changé.');
    }
    return {
      id,
      workTruck: fields?.workTruck,
      workDate: fields?.workDate,
      workTicketNumber: fields?.workTicketNumber,
      workAttachmentId: fields?.workAttachmentId,
      // Seuls les voyages du brouillon sont tarifés selon le chantier actuel.
      doubleTrip: issued ? null : trip,
      ...(issuedFuel != null && { fuelAmountCents: issuedFuel }),
      ...(issued && {
        doubleTripMinutes: issued.doubleTripMinutes,
        doubleTripRateBps: issued.doubleTripRateBps,
        doubleTripAmountCents: issued.doubleTripAmountCents,
      }),
    };
  });

  if (
    projectId !== current.projectId &&
    (stored.some((line) => line.workTruck) || lines.some((line) => line.workTicket))
  ) {
    throw new BadRequestException(
      'Les bons de travail appartiennent au chantier de cette facture.',
    );
  }
  if (sent && stored.some((line) => line.doubleTripMinutes != null && !seenLines.has(line.id))) {
    throw new ConflictException(ISSUED_DOUBLE_TRIP_ERROR);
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
