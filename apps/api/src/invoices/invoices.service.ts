import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ARCHIVED_PROJECT_INVOICE_ERROR,
  computeHourlyLineAmountCents,
  computeInvoiceTotalsFromAmounts,
  computeLineAmountCents,
  priceDoubleTrip,
  priceFuel,
  MAX_INVOICE_INT,
  INVOICE_OVERFLOW,
  ISSUED_FUEL_ERROR,
  type FuelRate,
  type DoubleTripInput,
  type DoubleTripSchedule,
  validateInvoiceWorkPeriod,
  type CreateInvoiceLineInput,
  type CreateInvoiceRequest,
  type Invoice,
  type WorkTicketResult,
  type InvoiceStats,
  type InvoiceNotification,
  isInvoiceOverdue,
  type InvoiceStatus,
  type Paginated,
  type RecordInvoicePaymentRequest,
  type RecordInvoicePaymentsRequest,
  type InvoicePaymentResult,
  type UpdateInvoiceRequest,
} from '@facturation/core';
import type { Prisma } from '@prisma/client';
import * as fs from 'fs';
import { accountingCsv } from '../common/csv';
import { rateChanges, toRateChanges } from '../projects/double-trip-rates';
import { PrismaService } from '../prisma/prisma.service';
import { canCorrectFuel, INCLUDE_DETAIL, INCLUDE_FULL, pendingReminder, toInvoice } from './invoice-mappers';
import { recordInvoiceStatusTransition, type InvoiceStatusActor } from './invoice-status-history';
import type { BilledWorkTicketsQuery } from './dto/billed-work-tickets.query';
import type { AttachWorkTicketDto } from './dto/attach-work-ticket.dto';
import { lockWorkAttachments, resolveWorkTickets } from './invoice-work-tickets';
import { rejectDuplicateDraft } from './duplicate-draft';
import { startOfTodayUtc } from './invoice-dates';
import { attachmentAbsPath } from './attachments/attachment-storage';

interface ListParams {
  page?: number;
  pageSize?: number;
  /** true → uniquement les archivées ; sinon → uniquement les actives. */
  archivedOnly?: boolean;
  status?: InvoiceStatus;
  /** Envoyées dont l'échéance est dépassée. */
  overdue?: boolean;
}

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;

type PricedLine = Pick<
  Prisma.InvoiceLineUncheckedCreateWithoutInvoiceInput,
  'amountCents' | 'unitPriceCents' | 'doubleTripAmountCents' | 'fuelAmountCents'
>;

function pricedTotals(lines: PricedLine[]) {
  const totals = computeInvoiceTotalsFromAmounts(
    lines.map(
      (line) => line.amountCents + (line.doubleTripAmountCents ?? 0) + (line.fuelAmountCents ?? 0),
    ),
  );
  if (
    !Number.isSafeInteger(totals.totalCents) ||
    totals.totalCents > MAX_INVOICE_INT ||
    lines.some((line) => line.unitPriceCents > MAX_INVOICE_INT)
  )
    throw new BadRequestException(INVOICE_OVERFLOW);
  return totals;
}

function fuelService(
  line: Pick<
    Prisma.InvoiceLineUncheckedCreateWithoutInvoiceInput,
    'startTime' | 'workTruck' | 'workDate' | 'amountCents'
  >,
) {
  return line.startTime && line.workTruck && line.workDate
    ? {
        workDate: new Date(line.workDate).toISOString().slice(0, 10),
        truck: line.workTruck,
        amountCents: line.amountCents,
      }
    : null;
}

// Sous le verrou de facture, fusionner les seules journées saisies et oublier les jours retirés.
function applyDraftFuel(
  lines: Prisma.InvoiceLineUncheckedCreateWithoutInvoiceInput[],
  changes: FuelRate[] = [],
  saved: { workDate: Date; rateBps: number }[] = [],
) {
  const services = lines.map(fuelService);
  const days = new Set(services.map((s) => s?.workDate));
  const changed = new Set(changes.map((rate) => rate.workDate));
  const rates = [
    ...changes,
    ...saved
      .map(({ workDate, rateBps }) => ({ workDate: workDate.toISOString().slice(0, 10), rateBps }))
      .filter(({ workDate }) => days.has(workDate) && !changed.has(workDate)),
  ];
  const result = priceFuel(services, rates);
  if ('error' in result) throw new BadRequestException(result.error);
  result.amounts.forEach((amount, i) => {
    if (amount != null) lines[i]!.fuelAmountCents = amount;
  });
  return rates
    .filter(({ rateBps }) => rateBps > 0)
    .map(({ workDate, rateBps }) => ({ workDate: new Date(workDate), rateBps }));
}

async function lockPricingProject(db: Prisma.TransactionClient, id: string) {
  // Les changements de taux verrouillent d’abord ce même chantier en écriture.
  const [project] = await db.$queryRaw<
    (DoubleTripSchedule & { companyId: string; archivedAt: Date | null })[]
  >`
    SELECT "companyId", "archivedAt", "doubleTripEnabled", "doubleTripRateBps"
    FROM "projects" WHERE "id" = ${id} FOR SHARE
  `;
  if (!project) throw new NotFoundException('Projet introuvable');
  const changes = await db.doubleTripRateChange.findMany({
    where: { projectId: id },
    ...rateChanges,
  });
  return { ...project, doubleTripRateChanges: toRateChanges(changes) };
}

function priceInvoiceLine(
  line: CreateInvoiceLineInput,
  position: number,
  workDate?: Date | null,
  trip?: DoubleTripInput | null,
  project?: DoubleTripSchedule | null,
): Prisma.InvoiceLineUncheckedCreateWithoutInvoiceInput {
  const { description, quantity, unitPriceCents, workPeriod } = line;
  if (workPeriod === undefined) {
    if (trip) throw new BadRequestException('Le voyage en double nécessite une plage horaire.');
    return {
      description,
      quantity,
      unitPriceCents,
      amountCents: computeLineAmountCents(quantity, unitPriceCents),
      position,
    };
  }
  const day = workDate?.toISOString().slice(0, 10);
  const period = validateInvoiceWorkPeriod(workPeriod, day);
  if ('error' in period) {
    throw new BadRequestException(`Ligne ${position + 1} — ${period.error}`);
  }
  const supplement =
    trip && priceDoubleTrip(trip, project, day ?? '', period.billableMinutes, unitPriceCents);
  if (supplement && 'error' in supplement) {
    throw new BadRequestException({
      message: `Ligne ${position + 1} — ${supplement.error}`,
      code: supplement.code,
    });
  }
  return {
    description,
    ...(supplement && {
      doubleTripMinutes: supplement.minutes,
      doubleTripRateBps: supplement.rateBps,
      doubleTripAmountCents: supplement.amountCents,
    }),
    quantity: period.billableMinutes / 60,
    unitPriceCents,
    amountCents: computeHourlyLineAmountCents(period.billableMinutes, unitPriceCents),
    position,
    startTime: workPeriod.startTime,
    endTime: workPeriod.endTime,
    lunchMinutes: workPeriod.lunchMinutes,
    ...(workPeriod.endsNextDay && {
      endsNextDay: true,
      validatedMinutes: workPeriod.validatedMinutes,
    }),
  };
}

/**
 * Le premier envoi relève d’InvoiceMailingService. L’encaissement et
 * l’annulation agissent sur une facture dont l’envoi est déjà confirmé.
 */
@Injectable()
export class InvoicesService {
  constructor(private readonly prisma: PrismaService) {}

  private overdueWhere(now: Date) {
    return {
      status: 'ENVOYEE' as const,
      totalCents: { gt: 0 },
      dueDate: { lt: startOfTodayUtc(now) },
    };
  }

  // Même périmètre de lecture que la liste active pour tous les comptes authentifiés.
  async notifications(userId: string, invoiceId?: string): Promise<InvoiceNotification[]> {
    const now = new Date();
    const civilDay = startOfTodayUtc(now);
    const rows = await this.prisma.client.invoice.findMany({
      where: {
        ...this.listWhere({}),
        id: invoiceId,
        OR: [this.overdueWhere(now), { emailReservation: { needsVerification: true } }],
      },
      include: {
        emailReservation: INCLUDE_DETAIL.emailReservation,
        notificationReads: { where: { userId }, select: { kind: true } },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });

    const items: InvoiceNotification[] = [];
    for (const row of rows) {
      const invoice = toInvoice(row);
      const add = (kind: InvoiceNotification['kind']) => {
        items.push({
          invoiceId: row.id,
          reference: invoice.reference ?? invoice.reservedReference ?? `n° ${row.number}`,
          kind,
          read: row.notificationReads.some((entry) => entry.kind === kind),
        });
      };
      if (invoice.emailNeedsVerification) add('VERIFY_SEND');
      if (isInvoiceOverdue(invoice, civilDay)) add('OVERDUE');
    }
    return items;
  }

  async markNotificationRead(userId: string, invoiceId: string, kind: string) {
    const items = await this.notifications(userId, invoiceId);
    const item = items.find((entry) => entry.kind === kind);
    if (!item) throw new NotFoundException('Avis introuvable');
    await this.prisma.client.invoiceNotificationRead.createMany({
      data: [{ userId, invoiceId, kind: item.kind }],
      skipDuplicates: true,
    });
  }

  async billedWorkTickets({ projectId, number, lineId }: BilledWorkTicketsQuery) {
    const rows = await this.prisma.client.invoiceLine.findMany({
      where: {
        invoice: { projectId, status: { in: ['ENVOYEE', 'PAYEE'] }, reference: { not: null } },
        workTicketNumber: number,
        workDate: { not: null },
        workTruck: { not: null },
        ...(lineId && { id: { not: lineId } }),
      },
      select: {
        id: true,
        invoiceId: true,
        invoice: { select: { reference: true } },
        workDate: true,
        workTruck: true,
      },
      orderBy: [{ workDate: 'desc' }, { id: 'asc' }],
    });
    return rows.flatMap(({ id, invoiceId, invoice, workDate, workTruck }) =>
      invoice.reference?.trim() && workDate && workTruck?.trim()
        ? [
            {
              id,
              invoiceId,
              reference: invoice.reference,
              workDate: workDate.toISOString().slice(0, 10),
              truck: workTruck,
            },
          ]
        : [],
    );
  }

  async searchWorkTickets({
    number,
    workDate,
  }: {
    number?: string;
    workDate?: string;
  }): Promise<WorkTicketResult[]> {
    if (Boolean(number) === Boolean(workDate)) {
      throw new BadRequestException('Choisissez un numéro de bon ou une date des travaux.');
    }
    const rows = await this.prisma.client.invoiceLine.findMany({
      where: {
        ...(number !== undefined && { workTicketNumber: number }),
        workDate: workDate ? new Date(workDate) : { not: null },
        workTruck: { not: null },
      },
      select: {
        id: true,
        workTicketNumber: true,
        workTruck: true,
        workDate: true,
        invoiceId: true,
        invoice: { select: { reference: true, project: { select: { name: true } } } },
        workAttachment: { select: { id: true, fileName: true } },
      },
      orderBy: [{ workDate: 'desc' }, { workTruck: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      ...(row.workTicketNumber !== null && { number: row.workTicketNumber }),
      truck: row.workTruck!,
      workDate: row.workDate!.toISOString().slice(0, 10),
      invoiceId: row.invoiceId,
      reference: row.invoice.reference,
      project: row.invoice.project?.name ?? null,
      attachment: row.workAttachment,
    }));
  }

  private listWhere(params: ListParams) {
    const where = {
      ...(params.archivedOnly ? { archivedAt: { not: null } } : { archivedAt: null }),
      ...(params.status ? { status: params.status } : {}),
      ...(params.overdue ? this.overdueWhere(new Date()) : {}),
    };

    return where;
  }

  async list(params: ListParams): Promise<Paginated<Invoice>> {
    const page = params.page ?? DEFAULT_PAGE;
    const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
    const db = this.prisma.client;
    const where = this.listWhere(params);

    const [rows, total] = await db.$transaction([
      db.invoice.findMany({
        where,
        orderBy: { number: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { client: true, reminderChecks: pendingReminder },
      }),
      db.invoice.count({ where }),
    ]);

    return { items: rows.map(toInvoice), total, page, pageSize };
  }

  async exportCsv(params: ListParams): Promise<string> {
    const rows = await this.prisma.client.invoice.findMany({
      where: this.listWhere(params),
      orderBy: { number: 'desc' },
      select: {
        reference: true,
        client: { select: { companyName: true } },
        status: true,
        issueDate: true,
        dueDate: true,
        subtotalCents: true,
        gstCents: true,
        qstCents: true,
        totalCents: true,
        paidAt: true,
        paymentMethod: true,
      },
    });

    return accountingCsv(
      [
        'Référence', 'Client', 'Statut', 'Date de facturation', 'Échéance',
        'Sous-total (CAD)', 'TPS (CAD)', 'TVQ (CAD)', 'Total (CAD)',
        'Date de paiement', 'Mode de paiement',
      ],
      rows.map((invoice) => [
        invoice.reference,
        invoice.client.companyName,
        invoice.status,
        invoice.issueDate.toISOString().slice(0, 10),
        invoice.dueDate?.toISOString().slice(0, 10) ?? null,
        invoice.subtotalCents,
        invoice.gstCents,
        invoice.qstCents,
        invoice.totalCents,
        invoice.paidAt?.toISOString().slice(0, 10) ?? null,
        invoice.paymentMethod,
      ]),
    );
  }

  /** Agrégats pour le tableau de bord. */
  async stats(): Promise<InvoiceStats> {
    const db = this.prisma.client;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      countBrouillon,
      countEnvoyee,
      countPayee,
      countAnnulee,
      paid,
      outstanding,
      overdue,
      month,
      recentRows,
    ] = await db.$transaction([
      db.invoice.count({ where: { status: 'BROUILLON' } }),
      db.invoice.count({ where: { status: 'ENVOYEE' } }),
      db.invoice.count({ where: { status: 'PAYEE' } }),
      db.invoice.count({ where: { status: 'ANNULEE' } }),
      db.invoice.aggregate({ _sum: { totalCents: true }, where: { status: 'PAYEE' } }),
      db.invoice.aggregate({ _sum: { totalCents: true }, where: { status: 'ENVOYEE' } }),
      db.invoice.aggregate({
        _sum: { totalCents: true },
        _count: { _all: true },
        where: { ...this.overdueWhere(now), archivedAt: null },
      }),
      db.invoice.aggregate({
        _sum: { totalCents: true },
        where: { status: { not: 'ANNULEE' }, issueDate: { gte: monthStart } },
      }),
      db.invoice.findMany({
        where: { archivedAt: null },
        orderBy: { number: 'desc' },
        take: 5,
        include: { client: true },
      }),
    ]);

    const countByStatus: Record<InvoiceStatus, number> = {
      BROUILLON: countBrouillon,
      ENVOYEE: countEnvoyee,
      PAYEE: countPayee,
      ANNULEE: countAnnulee,
    };

    return {
      paidCents: paid._sum.totalCents ?? 0,
      outstandingCents: outstanding._sum.totalCents ?? 0,
      overdueCents: overdue._sum.totalCents ?? 0,
      overdueCount: overdue._count._all,
      currentMonthCents: month._sum.totalCents ?? 0,
      countByStatus,
      recent: recentRows.map(toInvoice),
    };
  }

  async findById(id: string, { includeStatusHistory = false } = {}): Promise<Invoice> {
    const row = await this.prisma.client.invoice.findUnique({
      where: { id },
      include: includeStatusHistory ? INCLUDE_DETAIL : INCLUDE_FULL,
    });
    if (!row) {
      throw new NotFoundException('Facture introuvable');
    }
    return toInvoice(row);
  }

  async create(data: CreateInvoiceRequest, createdById: string): Promise<Invoice> {
    return this.prisma.client.$transaction((tx) => this.createDraft(tx, data, createdById), {
      isolationLevel: 'ReadCommitted',
    });
  }

  private async createDraft(
    db: Prisma.TransactionClient,
    data: CreateInvoiceRequest,
    createdById: string,
  ): Promise<Invoice> {
    // Un chantier permet de numériser les bons avant de saisir les interventions.
    if (!data.projectId && !data.lines.length) {
      throw new BadRequestException('Une facture sans chantier nécessite au moins une ligne.');
    }
    let clientId = data.clientId;
    const project = data.projectId ? await lockPricingProject(db, data.projectId) : null;
    if (project) {
      if (project.archivedAt) throw new ConflictException(ARCHIVED_PROJECT_INVOICE_ERROR);
      clientId = project.companyId;
    }

    const client = await db.client.findUnique({ where: { id: clientId } });
    if (!client) {
      throw new NotFoundException('Client introuvable');
    }

    // Le contact de facturation (optionnel) doit appartenir à l'entreprise.
    if (data.billingContactId) {
      const contact = await db.contact.findUnique({ where: { id: data.billingContactId } });
      if (!contact || contact.companyId !== clientId) {
        throw new BadRequestException("Le contact de facturation n'appartient pas à l'entreprise");
      }
    }

    const lines = data.lines.map((line, i) => {
      if (!line.workTicket) {
        if (line.doubleTrip) {
          throw new BadRequestException(
            'Le voyage en double nécessite un camion et une date de travaux.',
          );
        }
        return priceInvoiceLine(line, i);
      }
      if (!data.projectId) throw new BadRequestException('Un bon de travail nécessite un chantier.');
      const workDate = new Date(line.workTicket.workDate);
      return {
        ...priceInvoiceLine(line, i, workDate, line.doubleTrip, project),
        workDate,
        workTruck: line.workTicket.truck.trim(),
      };
    });
    const fuelRates = applyDraftFuel(lines, data.fuelRates);
    const totals = pricedTotals(lines);

    const row = await db.invoice.create({
      data: {
        clientId,
        projectId: data.projectId ?? null,
        billingContactId: data.billingContactId ?? null,
        issueDate: data.issueDate ? new Date(data.issueDate) : undefined,
        dueDate: data.dueDate ? new Date(data.dueDate) : null,
        paymentTermDays: data.dueDate ? data.paymentTermDays : null,
        notes: data.notes ?? null,
        subtotalCents: totals.subtotalCents,
        gstCents: totals.gstCents,
        qstCents: totals.qstCents,
        totalCents: totals.totalCents,
        createdById,
        lines: { create: lines },
        ...(fuelRates.length && { fuelRates: { create: fuelRates } }),
      },
      include: INCLUDE_DETAIL,
    });

    await rejectDuplicateDraft(db, row);
    return toInvoice(row);
  }

  private async lockForMutation(tx: Prisma.TransactionClient, id: string) {
    const [current] = await tx.$queryRaw<
      Array<{
        status: InvoiceStatus;
        dueDate: Date | null;
        totalCents: number;
        clientId: string;
        projectId: string | null;
        updatedAt: Date;
        archivedAt: Date | null;
        paidAt: Date | null;
      }>
    >`
      SELECT "status", "dueDate", "totalCents", "clientId", "projectId", "updatedAt", "archivedAt", "paidAt"
      FROM "invoices" WHERE "id" = ${id} FOR UPDATE
    `;
    if (!current) throw new NotFoundException('Facture introuvable');
    // La clé étrangère de la réservation sérialise son insertion avec ce verrou.
    if (
      current.status === 'BROUILLON' &&
      (await tx.invoiceEmailReservation.findUnique({ where: { invoiceId: id } }))
    ) {
      throw new ConflictException('Un envoi est déjà en cours pour cette facture.');
    }
    return current;
  }

  async correctFuel(
    id: string,
    { workDate, rateBps, expectedUpdatedAt }: FuelRate & { expectedUpdatedAt: string },
  ): Promise<Invoice> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      const current = await this.lockForMutation(tx, id);
      if (current.updatedAt.toISOString() !== expectedUpdatedAt) {
        throw new ConflictException('La facture a été modifiée depuis l’ouverture du formulaire.');
      }
      // Même verrou que le renvoi. Relire sa réservation, même si le statut reste ENVOYEE.
      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id },
        include: { lines: true, emailReservation: INCLUDE_DETAIL.emailReservation },
      });
      if (!canCorrectFuel(invoice)) {
        throw new ConflictException('Correction du carburant indisponible. Actualisez la facture.');
      }

      // Seuls les montants de service enregistrés font foi, sans retarifer le chantier.
      const services = invoice.lines.map(fuelService);
      const result = priceFuel(services, [{ workDate, rateBps }]);
      if ('error' in result) throw new BadRequestException(result.error);
      const updates = [];
      for (const [index, line] of invoice.lines.entries()) {
        if (services[index]?.workDate !== workDate) continue;
        line.fuelAmountCents = result.amounts[index] ?? null;
        updates.push({ where: { id: line.id }, data: { fuelAmountCents: line.fuelAmountCents } });
      }
      const totals = pricedTotals(invoice.lines);
      if (totals.subtotalCents === invoice.subtotalCents) {
        throw new BadRequestException('La correction doit modifier le montant de la facture.');
      }
      const day = new Date(workDate);
      return tx.invoice.update({
        where: { id },
        data: {
          ...totals,
          updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
          lines: { update: updates },
          fuelRates: rateBps
            ? {
                upsert: {
                  where: { invoiceId_workDate: { invoiceId: id, workDate: day } },
                  create: { workDate: day, rateBps },
                  update: { rateBps },
                },
              }
            : { deleteMany: { workDate: day } },
        },
        include: INCLUDE_DETAIL,
      });
    });
    return toInvoice(row);
  }

  async attachWorkTicket(
    id: string,
    lineId: string,
    { attachmentId, expectedUpdatedAt }: AttachWorkTicketDto,
  ): Promise<Invoice> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      const current = await this.lockForMutation(tx, id);
      if (
        current.status !== 'ENVOYEE' ||
        current.paidAt ||
        current.archivedAt ||
        !current.projectId ||
        current.updatedAt.toISOString() !== expectedUpdatedAt
      ) {
        throw new ConflictException('Rattachement impossible sur cette facture. Actualisez la page.');
      }

      await lockWorkAttachments(tx, id, new Set([attachmentId]));
      const used = await tx.invoiceLine.findUnique({
        where: { workAttachmentId_invoiceId: { invoiceId: id, workAttachmentId: attachmentId } },
        select: { id: true },
      });
      if (used) {
        throw new ConflictException('Cette pièce est déjà associée. Actualisez la page.');
      }

      // Le verrou de la facture sérialise aussi les corrections et les autres rattachements.
      const { count } = await tx.invoiceLine.updateMany({
        where: {
          id: lineId,
          invoiceId: id,
          workTruck: { not: '' },
          workDate: { not: null },
          workAttachmentId: null,
        },
        data: { workAttachmentId: attachmentId },
      });
      if (!count) {
        throw new ConflictException('Intervention absente ou déjà documentée. Actualisez la page.');
      }
      return tx.invoice.findUniqueOrThrow({ where: { id }, include: INCLUDE_DETAIL });
    });
    return toInvoice(row);
  }

  async recordPayment(
    id: string,
    payment: RecordInvoicePaymentRequest,
    actor: InvoiceStatusActor,
  ): Promise<Invoice> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      await this.applyPayment(tx, id, payment, actor);
      return tx.invoice.findUniqueOrThrow({ where: { id }, include: INCLUDE_DETAIL });
    });
    return toInvoice(row);
  }

  async recordPayments(
    { paidAt, paymentMethod, invoices }: RecordInvoicePaymentsRequest,
    actor: InvoiceStatusActor,
  ): Promise<InvoicePaymentResult[]> {
    const results: InvoicePaymentResult[] = [];
    // Une transaction par facture, historique inclus. Un conflit n'annule pas les autres paiements.
    for (const { id, amountCents, expectedUpdatedAt } of invoices) {
      try {
        await this.prisma.client.$transaction((tx) =>
          this.applyPayment(tx, id, { paidAt, paymentMethod, amountCents }, actor, expectedUpdatedAt),
        );
        results.push({ id, recorded: true });
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof NotFoundException)) throw error;
        results.push({ id, recorded: false, reason: error.message });
      }
    }
    return results;
  }

  private async applyPayment(
    tx: Prisma.TransactionClient,
    id: string,
    payment: RecordInvoicePaymentRequest,
    actor: InvoiceStatusActor,
    expectedUpdatedAt?: string,
  ): Promise<void> {
    const paidAt = new Date(payment.paidAt);
    if (Number.isNaN(paidAt.getTime())) throw new BadRequestException('Date de paiement invalide.');

    const current = await this.lockForMutation(tx, id);
    if (current.status !== 'ENVOYEE') {
      const reasons = {
        PAYEE: 'Cette facture est déjà payée.',
        ANNULEE: 'Cette facture a été annulée.',
        BROUILLON: 'Un brouillon ne peut pas être encaissé.',
      };
      throw new ConflictException(reasons[current.status]);
    }
    if (payment.amountCents !== current.totalCents) {
      throw new ConflictException(
        'Le paiement doit régler le montant intégral de la facture. Vérifiez le total et réessayez.',
      );
    }
    if (expectedUpdatedAt !== undefined && current.updatedAt.toISOString() !== expectedUpdatedAt) {
      throw new ConflictException(
        'Facture modifiée depuis la sélection. Vérifiez-la avant de la sélectionner à nouveau.',
      );
    }
    const paid = await tx.invoice.updateMany({
      where: { id, paidAt: null, paymentMethod: null },
      data: { status: 'PAYEE', paidAt, paymentMethod: payment.paymentMethod },
    });
    if (paid.count !== 1) throw new ConflictException('Un paiement est déjà enregistré.');
    await recordInvoiceStatusTransition(tx, id, current.status, 'PAYEE', actor);
  }

  async cancel(id: string, actor: InvoiceStatusActor): Promise<Invoice> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      const current = await this.lockForMutation(tx, id);
      if (current.status !== 'ENVOYEE') {
        throw new ConflictException('Seules les factures envoyées peuvent être annulées.');
      }
      const cancelled = await tx.invoice.update({
        where: { id },
        data: { status: 'ANNULEE' },
        select: { status: true },
      });
      await recordInvoiceStatusTransition(tx, id, current.status, cancelled.status, actor);
      return tx.invoice.findUniqueOrThrow({ where: { id }, include: INCLUDE_DETAIL });
    });
    return toInvoice(row);
  }

  /**
   * Édite le contenu d'une facture (client/projet/contact/dates/notes/lignes).
   * Autorisé en BROUILLON ou ENVOYEE. Les totaux sont recalculés quand les
   * lignes sont remplacées.
   */
  async update(id: string, data: UpdateInvoiceRequest): Promise<Invoice> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      const current = await this.lockForMutation(tx, id);
      if (current.status === 'PAYEE' || current.status === 'ANNULEE') {
        throw new ConflictException('Cette facture ne peut plus être modifiée.');
      }
      if (current.updatedAt.toISOString() !== data.expectedUpdatedAt) {
        throw new ConflictException('La facture a été modifiée depuis l’ouverture du formulaire.');
      }
      const lines = data.lines;
      if (data.fuelRates !== undefined) {
        if (current.status !== 'BROUILLON') throw new ConflictException(ISSUED_FUEL_ERROR);
        if (!lines || !current.projectId || data.projectId !== current.projectId)
          throw new BadRequestException(
            'La surcharge nécessite les interventions du chantier de la facture.',
          );
      }
      if (lines === undefined && (current.projectId !== null || data.projectId)) {
        throw new BadRequestException(
          'L’édition de l’en-tête seul est réservée aux factures sans projet.',
        );
      }

      let clientId = data.clientId || current.clientId;
      // Un projet fourni détermine l'entreprise.
      const project = data.projectId ? await lockPricingProject(tx, data.projectId) : null;
      if (project) {
        clientId = project.companyId;
      }
      if (!(await tx.client.findUnique({ where: { id: clientId } }))) {
        throw new NotFoundException('Client introuvable');
      }
      if (data.billingContactId) {
        const contact = await tx.contact.findUnique({ where: { id: data.billingContactId } });
        if (!contact || contact.companyId !== clientId) {
          throw new BadRequestException("Le contact de facturation n'appartient pas à l'entreprise");
        }
      }

      const issueDate = data.issueDate ? new Date(data.issueDate) : undefined;
      const dueDate = data.dueDate ? new Date(data.dueDate) : null;
      // Une correction peut retransmettre la date publiée sans changer le délai.
      // Une nouvelle date sans choix Net explicite reste manuelle.
      const sameDate = dueDate && dueDate.getTime() === current.dueDate?.getTime();
      const paymentTermDays = sameDate ? data.paymentTermDays : (data.paymentTermDays ?? null);
      // Deux sauvegardes sérialisées dans la même milliseconde ont des versions distinctes.
      const updatedAt = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
      if (lines === undefined) {
        return tx.invoice.update({
          where: { id },
          data: {
            clientId,
            billingContactId:
              data.billingContactId === undefined && clientId === current.clientId
                ? undefined
                : (data.billingContactId || null),
            issueDate,
            dueDate: data.dueDate === undefined ? undefined : dueDate,
            paymentTermDays: data.dueDate === undefined ? data.paymentTermDays : paymentTermDays,
            notes: data.notes,
            updatedAt,
          },
          include: INCLUDE_DETAIL,
        });
      }

      const projectId = data.projectId ?? null;
      const tickets = await resolveWorkTickets(tx, id, current, projectId, lines);
      if (projectId !== current.projectId && project?.archivedAt) {
        throw new ConflictException(ARCHIVED_PROJECT_INVOICE_ERROR);
      }
      const hasIssuedTrip = tickets.some((ticket) => ticket.doubleTripMinutes != null);
      const pricedLines = lines.map((line, i) => {
        const { doubleTrip, ...ticket } = tickets[i]!;
        return { ...priceInvoiceLine(line, i, ticket.workDate, doubleTrip, project), ...ticket };
      });
      const fuelRates =
        current.status === 'BROUILLON'
          ? applyDraftFuel(
              pricedLines,
              data.fuelRates,
              await tx.invoiceFuelRate.findMany({ where: { invoiceId: id } }),
            )
          : undefined;
      const totals = pricedTotals(pricedLines);
      await tx.invoiceLine.deleteMany({ where: { invoiceId: id } });
      const saved = await tx.invoice.update({
        where: { id },
        data: {
          clientId,
          projectId: data.projectId ?? null,
          billingContactId: data.billingContactId ?? null,
          issueDate,
          // Conserver l’échéance exacte de la version émise lors d’une simple correction.
          dueDate: hasIssuedTrip ? undefined : dueDate,
          paymentTermDays: hasIssuedTrip ? undefined : paymentTermDays,
          notes: data.notes ?? null,
          updatedAt,
          subtotalCents: totals.subtotalCents,
          gstCents: totals.gstCents,
          qstCents: totals.qstCents,
          totalCents: totals.totalCents,
          lines: { create: pricedLines },
          ...(fuelRates && { fuelRates: { deleteMany: {}, create: fuelRates } }),
        },
        include: INCLUDE_DETAIL,
      });
      await rejectDuplicateDraft(tx, saved);
      return saved;
    }, { isolationLevel: 'ReadCommitted' });

    return toInvoice(row);
  }

  async archive(id: string): Promise<Invoice> {
    await this.findById(id);
    const row = await this.prisma.client.invoice.update({
      where: { id },
      data: { archivedAt: new Date() },
      include: INCLUDE_DETAIL,
    });
    return toInvoice(row);
  }

  async unarchive(id: string): Promise<Invoice> {
    await this.findById(id);
    const row = await this.prisma.client.invoice.update({
      where: { id },
      data: { archivedAt: null },
      include: INCLUDE_DETAIL,
    });
    return toInvoice(row);
  }

  async remove(id: string): Promise<void> {
    const attachments = await this.prisma.client.$transaction(async (tx) => {
      const invoice = await this.lockForMutation(tx, id);
      if (invoice.status !== 'BROUILLON') {
        throw new ConflictException(
          'Cette facture n’est plus un brouillon et ne peut pas être supprimée. Actualisez la page.',
        );
      }
      // La cascade supprime les lignes, puis les fichiers sont retirés du disque.
      const files = await tx.invoiceAttachment.findMany({
        where: { invoiceId: id },
        select: { storedName: true },
      });
      await tx.invoice.delete({ where: { id } });
      return files;
    });

    for (const a of attachments) {
      try {
        fs.unlinkSync(attachmentAbsPath(a.storedName));
      } catch {
        /* fichier déjà absent : on ignore */
      }
    }
  }
}
