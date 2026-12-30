import type {
  Client as DbClient,
  Contact as DbContact,
  Invoice as DbInvoice,
  InvoiceAttachment as DbAttachment,
  InvoiceEmailReservation as DbEmailReservation,
  InvoiceEmailTrace as DbEmailTrace,
  InvoiceLine as DbLine,
  InvoiceStatusHistory as DbStatusHistory,
  Prisma,
  Project as DbProject,
} from '@prisma/client';
import type {
  Client,
  Contact,
  Invoice,
  InvoiceAttachment,
  InvoiceEmailTrace,
  InvoiceLine,
  InvoiceStatus,
  InvoiceStatusHistoryEntry,
  PaymentMethod,
  Project,
  ProjectStatus,
} from '@facturation/core';
import { quebecCivilDay } from '@facturation/core';
import { rateChanges, toRateChanges, type RateChangeRow } from '../projects/double-trip-rates';
import { firstSendDueDate } from './first-send-due-date';

type DbProjectWithContacts = DbProject & {
  billingContacts?: DbContact[];
  doubleTripRateChanges?: RateChangeRow[];
};

/** Ligne de facture Prisma enrichie de ses relations (client/lignes/pièces/projet/contact). */
export type InvoiceRow = DbInvoice & {
  lines?: DbLine[];
  fuelRates?: { workDate: Date; rateBps: number }[];
  attachments?: DbAttachment[];
  client?: DbClient | null;
  project?: DbProjectWithContacts | null;
  billingContact?: DbContact | null;
  emailTrace?: DbEmailTrace | null;
  emailReservation?: Pick<
    DbEmailReservation,
    | 'needsVerification'
    | 'reference'
    | 'acceptedAttemptOrder'
    | 'resendDueDate'
    | 'firstSendDueDate'
  > | null;
  statusHistory?: DbStatusHistory[];
  reminderChecks?: { id: string; startedAt: Date }[];
};

/** `include` complet à joindre pour reconstruire une facture de détail. */
export const INCLUDE_FULL = {
  client: true,
  fuelRates: { orderBy: { workDate: 'asc' as const } },
  lines: { orderBy: { position: 'asc' as const } },
  attachments: { orderBy: { createdAt: 'asc' as const } },
  project: { include: { billingContacts: true, doubleTripRateChanges: rateChanges } },
  billingContact: true,
  emailTrace: true,
};

export const pendingReminder = {
  where: { verifiedAt: null },
  select: { id: true, startedAt: true },
};

export const INCLUDE_DETAIL = {
  reminderChecks: pendingReminder,
  ...INCLUDE_FULL,
  emailReservation: {
    select: {
      needsVerification: true,
      reference: true,
      acceptedAttemptOrder: true,
      resendDueDate: true,
      firstSendDueDate: true,
    },
  },
  statusHistory: {
    orderBy: [{ transitionedAt: 'asc' }, { previousStatus: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.InvoiceInclude;

function toClient(c: DbClient): Client {
  return {
    id: c.id,
    type: c.type,
    companyName: c.companyName,
    email: c.email,
    phone: c.phone,
    addressLine: c.addressLine,
    city: c.city,
    province: c.province,
    postalCode: c.postalCode,
    country: c.country,
    neq: c.neq,
    contactName: c.contactName,
    notes: c.notes,
    archivedAt: c.archivedAt ? c.archivedAt.toISOString() : null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

function toLine(l: DbLine): InvoiceLine {
  return {
    id: l.id,
    description: l.description,
    ...(l.workTruck && l.workDate && {
      workTicket: {
        truck: l.workTruck,
        workDate: l.workDate.toISOString().slice(0, 10),
        ...(l.workTicketNumber && { number: l.workTicketNumber }),
        ...(l.workAttachmentId && { attachmentId: l.workAttachmentId }),
      },
    }),
    quantity: l.quantity,
    unitPriceCents: l.unitPriceCents,
    amountCents: l.amountCents,
    ...(l.fuelAmountCents != null && { fuelAmountCents: l.fuelAmountCents }),
    ...(l.doubleTripMinutes != null &&
      l.doubleTripRateBps != null &&
      l.doubleTripAmountCents != null && {
        doubleTrip: {
          minutes: l.doubleTripMinutes,
          rateBps: l.doubleTripRateBps,
          amountCents: l.doubleTripAmountCents,
        },
      }),
    ...(l.startTime != null && l.endTime != null && l.lunchMinutes != null
      ? {
          workPeriod: {
            startTime: l.startTime,
            endTime: l.endTime,
            lunchMinutes: l.lunchMinutes,
            ...(l.endsNextDay && { endsNextDay: true }),
            ...(l.validatedMinutes != null && { validatedMinutes: l.validatedMinutes }),
          },
        }
      : {}),
  };
}

function toEmailTrace(trace: DbEmailTrace): InvoiceEmailTrace {
  return {
    attemptedAt: trace.attemptedAt.toISOString(),
    recipients: trace.recipients,
    subject: trace.subject,
    outcome: trace.outcome,
    errorMessage: trace.errorMessage,
    lastSuccessAt: trace.lastSuccessAt?.toISOString() ?? null,
  };
}

function toStatusHistoryEntry(entry: DbStatusHistory): InvoiceStatusHistoryEntry {
  return {
    id: entry.id,
    previousStatus: entry.previousStatus,
    newStatus: entry.newStatus,
    actorId: entry.actorId,
    actorName: entry.actorName,
    transitionedAt: entry.transitionedAt.toISOString(),
    note: entry.note,
  };
}

function toAttachment(a: DbAttachment): InvoiceAttachment {
  return {
    id: a.id,
    invoiceId: a.invoiceId,
    fileName: a.fileName,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    createdAt: a.createdAt.toISOString(),
  };
}

function toContact(c: DbContact): Contact {
  return {
    id: c.id,
    companyId: c.companyId,
    name: c.name,
    email: c.email,
    phone: c.phone,
    title: c.title,
    isBillingContact: c.isBillingContact,
    notes: c.notes,
    archivedAt: c.archivedAt ? c.archivedAt.toISOString() : null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

function toProject(p: DbProjectWithContacts): Project {
  return {
    id: p.id,
    companyId: p.companyId,
    name: p.name,
    status: p.status as ProjectStatus,
    notes: p.notes,
    hourlyRateCents: p.hourlyRateCents,
    doubleTripEnabled: p.doubleTripEnabled,
    doubleTripRateBps: p.doubleTripRateBps,
    doubleTripRateChanges: toRateChanges(p.doubleTripRateChanges ?? []),
    billingContacts: (p.billingContacts ?? []).map(toContact),
    archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function canCorrectFuel(row: InvoiceRow): boolean {
  return (
    row.status === 'ENVOYEE' &&
    !row.archivedAt &&
    !row.paidAt &&
    !row.paymentMethod &&
    row.totalCents > 0 &&
    !!row.projectId &&
    row.emailReservation === null &&
    !!row.lines?.some((line) => line.startTime && line.workDate && line.workTruck)
  );
}

export function reminderRequiresResend(totalCents: number, acceptedCents?: number | null): boolean {
  return acceptedCents != null && acceptedCents !== totalCents;
}

/** Mappe une ligne Prisma (avec relations) vers le type `Invoice` partagé. */
export function toInvoice(row: InvoiceRow): Invoice {
  const [check] = row.reminderChecks ?? [];
  const reservation = row.status === 'BROUILLON' ? row.emailReservation : null;
  // sendInvoice peut finaliser une acceptation enregistrée sans repasser par SMTP.
  const emailSendBlocked =
    !!reservation && (reservation.reference === null || reservation.acceptedAttemptOrder === null);
  const dueDate = row.dueDate?.toISOString() ?? null;
  return {
    id: row.id,
    number: row.number,
    reference: row.reference ?? null,
    sequenceYear: row.sequenceYear ?? null,
    sequenceNo: row.sequenceNo ?? null,
    status: row.status as InvoiceStatus,
    clientId: row.clientId,
    client: row.client ? toClient(row.client) : undefined,
    projectId: row.projectId,
    project: row.project ? toProject(row.project) : undefined,
    billingContactId: row.billingContactId,
    billingContact: row.billingContact ? toContact(row.billingContact) : undefined,
    issueDate: row.issueDate.toISOString(),
    dueDate,
    ...(row.status === 'BROUILLON' &&
      row.emailReservation !== undefined && {
        firstSendDueDate: reservation
          ? (reservation.firstSendDueDate?.toISOString() ?? dueDate)
          : firstSendDueDate(dueDate, row.paymentTermDays, quebecCivilDay(new Date())),
      }),
    notes: row.notes,
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    paymentMethod: (row.paymentMethod as PaymentMethod | null) ?? null,
    subtotalCents: row.subtotalCents,
    gstCents: row.gstCents,
    qstCents: row.qstCents,
    totalCents: row.totalCents,
    ...(row.fuelRates?.length && {
      fuelRates: row.fuelRates.map(({ workDate, rateBps }) => ({
        workDate: workDate.toISOString().slice(0, 10),
        rateBps,
      })),
    }),
    lines: (row.lines ?? []).map(toLine),
    attachments: row.attachments ? row.attachments.map(toAttachment) : undefined,
    ...(check && { pendingReminder: { id: check.id, startedAt: check.startedAt.toISOString() } }),
    lastReminderSentAt: row.lastReminderSentAt?.toISOString() ?? null,
    emailTrace: row.emailTrace ? toEmailTrace(row.emailTrace) : row.emailTrace,
    ...(row.emailReservation?.resendDueDate && { resendFinalizationPending: true }),
    ...(row.emailReservation !== undefined && {
      canCorrectFuel: canCorrectFuel(row),
      ...(reminderRequiresResend(row.totalCents, row.emailTrace?.lastSuccessTotalCents) && {
        reminderRequiresResend: true,
      }),
      emailNeedsVerification: emailSendBlocked && !!reservation?.needsVerification,
      emailSendBlocked,
      reservedReference: reservation?.reference ?? null,
    }),
    statusHistory: row.statusHistory?.map(toStatusHistoryEntry),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    deletable: row.status === 'BROUILLON',
    editable: row.status === 'BROUILLON' || row.status === 'ENVOYEE',
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
