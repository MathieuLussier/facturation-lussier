import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type InvoiceEmailReservation } from '@prisma/client';
import {
  formatCents,
  REMINDER_REQUIRES_RESEND,
  reminderError,
  renderReminder,
  isInvoiceOverdue,
  quebecCivilDay,
  workTicketCoverage,
  type Invoice,
  type IssuerProfile,
  type SendInvoiceRequest,
  type SendInvoiceResponse,
} from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';
import { IssuerService } from '../issuer/issuer.service';
import {
  INVOICE_EMAIL_ERROR,
  InvoiceEmailRejectedException,
  InvoiceEmailUnconfirmedException,
  MailService,
} from '../mail/mail.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceNumberingService, type InvoiceNumber } from './invoice-numbering.service';
import { INCLUDE_FULL, reminderRequiresResend, toInvoice } from './invoice-mappers';
import { recordInvoiceStatusTransition, type InvoiceStatusActor } from './invoice-status-history';
import {
  reminderBlocked,
  verifyReminderCheck,
  withProtectedReminder,
  withReminderLock,
} from './reminder-check';
import { firstSendDueDate } from './first-send-due-date';
import { attachmentAbsPath } from './attachments/attachment-storage';

interface MailingInvoice extends Invoice {
  paymentTermDays: number | null;
  lastSuccessTotalCents: number | null;
}

function firstSendDocument(
  invoice: MailingInvoice,
  issuer: IssuerProfile | null,
  pending?: InvoiceEmailReservation | null,
) {
  // L’envoi relit les lignes sous verrou avant de réserver le premier envoi.
  if (invoice.lines.length === 0) {
    throw new ConflictException({
      statusCode: 409,
      code: 'INVOICE_EMPTY_DRAFT',
      message: 'Ajoutez au moins une ligne à la facture avant de l’envoyer.',
    });
  }
  const civilDay = quebecCivilDay(new Date());
  const dueDate = pending
    ? (pending.firstSendDueDate?.toISOString() ?? invoice.dueDate)
    : firstSendDueDate(invoice.dueDate, invoice.paymentTermDays, civilDay);
  const draft = { ...invoice, dueDate };
  // La référence officielle n’est attribuée qu’après consultation du brouillon.
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        { ...draft, emailTrace: undefined, attachments: undefined },
        issuer,
        civilDay,
      ]),
    )
    .digest('hex');
  return { draft, civilDay, version };
}

function staleFirstSend(dto: SendInvoiceRequest) {
  if (!dto.firstSendPreview) {
    return new ConflictException({
      statusCode: 409,
      code: 'INVOICE_FIRST_SEND_DRAFT_STALE',
      message: 'Le brouillon a changé. Vérifiez la facture actualisée avant de l’envoyer.',
    });
  }
  return new ConflictException({
    statusCode: 409,
    code: 'INVOICE_FIRST_SEND_PREVIEW_STALE',
    message: 'Le PDF a changé. Relisez le nouvel aperçu avant d’envoyer.',
  });
}

function correctedDueDate(invoice: MailingInvoice, civilDay: Date): Date | undefined {
  const { paymentTermDays, lastSuccessTotalCents } = invoice;
  if (
    invoice.status !== 'ENVOYEE' ||
    invoice.paidAt ||
    !invoice.dueDate ||
    paymentTermDays == null ||
    lastSuccessTotalCents == null ||
    lastSuccessTotalCents === invoice.totalCents
  )
    return;

  const due = new Date(civilDay);
  due.setUTCDate(due.getUTCDate() + paymentTermDays);
  return due;
}

function resendDocument(invoice: MailingInvoice, issuer: IssuerProfile | null) {
  const civilDay = quebecCivilDay(new Date());
  const dueDate = correctedDueDate(invoice, civilDay);
  const issuedInvoice = dueDate ? { ...invoice, dueDate: dueDate.toISOString() } : invoice;
  // Comparer les données du PDF, pas les métadonnées variables du fichier généré.
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        { ...issuedInvoice, emailTrace: undefined, attachments: undefined },
        issuer,
        isInvoiceOverdue(issuedInvoice, civilDay),
      ]),
    )
    .digest('hex');
  return { dueDate, issuedInvoice, version, civilDay };
}

// En SQL brut, Prisma transmet les Date en timestamptz. Les colonnes de la
// trace, de la preuve de reprise et du rappel sont des timestamp sans fuseau, lus en UTC.
function emailTimestamp(instant: Date) {
  return Prisma.sql`${instant}::timestamptz AT TIME ZONE 'UTC'`;
}

interface EmailAttempt {
  attemptedAt: Date;
  attemptOrder: bigint;
  resend?: {
    totalCents: number;
    previousDueDate: string | null;
    paymentTermDays: number | null;
    dueDate?: Date;
  };
}

type TransportResult =
  | { outcome: 'SUCCEEDED'; recipients: string[] }
  | { outcome: 'FAILED'; error: unknown };

type PreparedReference = Pick<Invoice, 'sequenceYear' | 'sequenceNo'> & { reference: string };
type AcceptedReservation = PreparedReference & {
  token: string;
  acceptedAttemptOrder: bigint;
  acceptedAt: Date | null;
  acceptedRecipients: string[];
  acceptedSubject: string | null;
  firstSendDueDate: Date | null;
};

const SENT = { sent: true, newStatus: 'ENVOYEE' } satisfies SendInvoiceResponse;

/** Référence lisible d'une facture pour les courriels (réf. officielle ou n° interne). */
function invoiceRefLabel(invoice: Invoice): string {
  return invoice.reference ?? `#${invoice.number}`;
}

/** Corps par défaut d'un courriel d'envoi de facture (si l'utilisateur n'en saisit pas). */
function defaultSendBody(invoice: Invoice): string {
  return (
    `Bonjour,\n\n` +
    `Veuillez trouver ci-joint la facture ${invoiceRefLabel(invoice)} ` +
    `d'un montant de ${formatCents(invoice.totalCents)}.\n\n` +
    `N'hésitez pas à nous contacter pour toute question.\n\nCordialement`
  );
}

type ReminderState = Pick<
  MailingInvoice,
  'status' | 'totalCents' | 'paymentMethod' | 'lastSuccessTotalCents'
> & { paidAt: string | Date | null };

function assertReminderEligible(
  invoice: ReminderState,
  ...expectedTotals: (number | undefined)[]
): void {
  // L’encaissement actuel règle toujours le total de la facture.
  let reason: string;
  if (invoice.status === 'PAYEE' || invoice.paidAt || invoice.paymentMethod) {
    reason = 'Cette facture est déjà payée.';
  } else if (invoice.status === 'ANNULEE') {
    reason = 'Cette facture a été annulée.';
  } else if (invoice.status !== 'ENVOYEE') {
    reason = 'Cette facture n’a pas encore été envoyée.';
  } else if (invoice.totalCents <= 0) {
    reason = 'Cette facture n’a aucun solde à payer.';
  } else if (reminderRequiresResend(invoice.totalCents, invoice.lastSuccessTotalCents)) {
    reason = REMINDER_REQUIRES_RESEND;
  } else if (
    invoice.lastSuccessTotalCents != null &&
    expectedTotals.some((total) => total != null && total !== invoice.totalCents)
  ) {
    reason = 'Le montant a changé. Actualisez la facture et rouvrez le rappel.';
  } else {
    return;
  }
  throw new BadRequestException({
    statusCode: 400,
    code: 'INVOICE_REMINDER_INELIGIBLE',
    message: `${reason} Aucun rappel envoyé.`,
  });
}

/** Envoi de factures et de rappels avec le PDF en pièce jointe. */
@Injectable()
export class InvoiceMailingService {
  private readonly logger = new Logger(InvoiceMailingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: InvoiceNumberingService,
  ) {}

  private async findInvoice(
    id: string,
    db: Prisma.TransactionClient = this.prisma.client,
  ): Promise<MailingInvoice> {
    const row = await db.invoice.findUnique({
      where: { id },
      include: INCLUDE_FULL,
    });
    if (!row) {
      throw new NotFoundException('Facture introuvable');
    }
    return {
      ...toInvoice(row),
      paymentTermDays: row.paymentTermDays,
      lastSuccessTotalCents: row.emailTrace?.lastSuccessTotalCents ?? null,
    };
  }

  async previewFirstSend(id: string, pdf: InvoicePdfService, issuerService: IssuerService) {
    const invoice = await this.findInvoice(id);
    if (invoice.status !== 'BROUILLON') {
      throw new ConflictException(
        'Seul un brouillon peut être prévisualisé avant le premier envoi.',
      );
    }
    const issuer = await issuerService.get();
    const pending = await this.prisma.client.invoiceEmailReservation.findUnique({
      where: { invoiceId: id },
    });
    const { draft, civilDay, version } = firstSendDocument(invoice, issuer, pending);
    return {
      buffer: await pdf.generate(draft, issuer, civilDay),
      version,
      totalCents: draft.totalCents,
      dueDate: draft.dueDate,
    };
  }

  async previewResend(id: string, pdf: InvoicePdfService, issuerService: IssuerService) {
    const invoice = await this.findInvoice(id);
    if (invoice.status !== 'ENVOYEE') {
      throw new ConflictException(
        'Seule une facture envoyée peut être prévisualisée pour un renvoi.',
      );
    }
    const issuer = await issuerService.get();
    const { issuedInvoice, version, civilDay } = resendDocument(invoice, issuer);
    return {
      buffer: await pdf.generate(issuedInvoice, issuer, civilDay),
      version,
      totalCents: issuedInvoice.totalCents,
    };
  }

  /** La référence est préparée pour le PDF avant le transport. Elle est publiée
   * avec le statut seulement après l’acceptation SMTP. */
  async sendInvoice(
    id: string,
    dto: SendInvoiceRequest,
    pdf: InvoicePdfService,
    issuerService: IssuerService,
    mail: MailService,
    actor: InvoiceStatusActor,
  ): Promise<SendInvoiceResponse> {
    const pending = await this.prisma.client.invoiceEmailReservation.findUnique({
      where: { invoiceId: id },
    });
    if (pending?.resendDueDate) {
      throw new ConflictException({
        statusCode: 409,
        code: 'INVOICE_PREVIOUS_RESEND_PENDING',
        message: 'Un renvoi précédent reste à finaliser. Aucun nouveau courriel envoyé.',
      });
    }
    if (pending) {
      const { reference, acceptedAttemptOrder } = pending;
      if (reference === null || acceptedAttemptOrder === null) {
        throw new ServiceUnavailableException('Envoi déjà en cours');
      }
      await this.resumeAcceptedSend(
        id,
        { ...pending, reference, acceptedAttemptOrder },
        actor,
        'Finalisation après reprise d’un envoi accepté.',
      );
      return SENT;
    }

    let to: string;
    try {
      to = mail.resolveRecipient(dto.to);
    } catch (error) {
      if (!(error instanceof ServiceUnavailableException)) throw error;
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'INVOICE_EMAIL_NOT_ATTEMPTED',
        message: 'Envoi indisponible. Aucun courriel n’a été envoyé lors de cette tentative.',
      });
    }
    const issuer = await issuerService.get();
    const { token, invoice, first } = await this.prisma.client.$transaction(async (tx) => {
      // Même verrou que lockForMutation. Une sauvegarde en cours finit avant cette
      // lecture. Les suivantes verront la réservation dès la libération du verrou.
      await tx.$queryRaw`SELECT "id" FROM "invoices" WHERE "id" = ${id} FOR UPDATE`;
      const invoice = await this.findInvoice(id, tx);
      const first = invoice.status === 'BROUILLON' ? firstSendDocument(invoice, issuer) : null;
      if (first) {
        const matches = dto.firstSendPreview
          ? dto.firstSendPreview === first.version
          : dto.expectedFirstSendUpdatedAt === invoice.updatedAt;
        if (
          !matches ||
          (dto.expectedFirstSendDueDate !== undefined &&
            dto.expectedFirstSendDueDate !== first.draft.dueDate)
        ) {
          throw staleFirstSend(dto);
        }
      }
      return { token: await this.reserveSend(tx, id), invoice, first };
    });
    let prepared: { reference: PreparedReference; allocated?: InvoiceNumber } | undefined;
    let result: TransportResult | undefined;
    let attempt: EmailAttempt | undefined;
    let keepReservation = false;
    try {
      if (invoice.status !== 'BROUILLON' && invoice.status !== 'ENVOYEE') {
        throw new ConflictException(
          'Seules les factures en brouillon ou envoyées peuvent être expédiées.',
        );
      }
      if (invoice.status === 'ENVOYEE' && !dto.resend) {
        if (invoice.emailTrace?.lastSuccessAt) return SENT;
        throw new ConflictException('La facture a déjà été émise. Rechargez-la avant tout renvoi.');
      }

      let issuedInvoice: Invoice;
      let dueDate: Date | undefined;
      let civilDay: Date;
      if (first) {
        prepared = await this.prepareFirstSend(first.draft, token);
        civilDay = first.civilDay;
        issuedInvoice = { ...first.draft, ...prepared.reference, status: 'ENVOYEE' };
      } else {
        const resend = resendDocument(invoice, issuer);
        if (dto.resendPreview && dto.resendPreview !== resend.version) {
          throw new ConflictException({
            statusCode: 409,
            code: 'INVOICE_RESEND_PREVIEW_STALE',
            message: 'Le PDF a changé. Consultez à nouveau son aperçu avant de renvoyer.',
          });
        }
        issuedInvoice = resend.issuedInvoice;
        dueDate = resend.dueDate;
        civilDay = resend.civilDay;
      }
      const buffer = await pdf.generate(issuedInvoice, issuer, civilDay);
      const { extraAttachments } = await this.loadEmailAttachments(id, dto.attachmentIds);
      // Dernier contrôle après les opérations asynchrones, avant toute remise.
      // Une fois remis, le PDF fait foi même si le relais répond le lendemain.
      if (first) {
        // La réservation verrouille le brouillon, mais pas le client ni l’émetteur.
        const [current, profile] = await Promise.all([this.findInvoice(id), issuerService.get()]);
        if (firstSendDocument(current, profile).version !== first.version) {
          throw staleFirstSend(dto);
        }
      }
      if (prepared && civilDay.getTime() !== quebecCivilDay(new Date()).getTime()) {
        throw staleFirstSend(dto);
      }
      result = await this.send(() =>
        mail.sendInvoiceEmail({
          to,
          subject: dto.subject,
          body: dto.body && dto.body.trim() ? dto.body : defaultSendBody(issuedInvoice),
          pdfBuffer: buffer,
          attachmentName: `facture-${issuedInvoice.reference ?? issuedInvoice.number}.pdf`,
          extraAttachments,
        }),
      );
      const attemptedAt = new Date();
      if (prepared && result.outcome === 'SUCCEEDED') {
        const accepted = await this.persistAcceptance(
          id,
          token,
          prepared.reference,
          issuedInvoice.dueDate,
          attemptedAt,
          result.recipients,
          dto.subject,
        );
        await this.resumeAcceptedSend(id, accepted, actor);
      } else if (dueDate && result.outcome === 'SUCCEEDED') {
        // La preuve doit survivre à une panne du classement lui-même.
        let accepted: InvoiceEmailReservation;
        try {
          accepted = await this.prisma.client.invoiceEmailReservation.update({
            where: { invoiceId: id, token, acceptedAt: null },
            data: {
              acceptedAt: attemptedAt,
              acceptedSubject: dto.subject,
              acceptedRecipients: result.recipients,
              resendTotalCents: invoice.totalCents,
              resendPreviousDueDate: invoice.dueDate,
              resendTermDays: invoice.paymentTermDays,
              resendDueDate: dueDate,
            },
          });
        } catch {
          // Conserver la réservation. Une reprise exigera la preuve relue en base.
          throw new ServiceUnavailableException({
            statusCode: 503,
            code: 'INVOICE_RESEND_ACCEPTANCE_NOT_SAVED',
            message:
              'Renvoi accepté par le transport, enregistrement non confirmé. Vérifiez manuellement avant tout nouvel envoi.',
          });
        }
        await this.resumeCorrectedResend(accepted);
      } else {
        const attemptOrder = await this.rankAttempt(id, token, result.outcome);
        if (attemptOrder !== undefined) {
          attempt = { attemptedAt, attemptOrder };
          if (result.outcome === 'SUCCEEDED') {
            attempt.resend = {
              totalCents: invoice.totalCents,
              dueDate,
              previousDueDate: invoice.dueDate,
              paymentTermDays: invoice.paymentTermDays,
            };
          }
        }
      }
      if (result.outcome === 'FAILED') throw result.error;
      return SENT;
    } catch (err) {
      if (
        prepared &&
        result?.outcome === 'FAILED' &&
        !(result.error instanceof InvoiceEmailRejectedException)
      ) {
        keepReservation = true;
        if (result.error instanceof InvoiceEmailUnconfirmedException) {
          await this.markForVerification(id, token);
        }
        this.logger.warn(
          `Acceptation SMTP non confirmée pour ${id} (${prepared.reference.reference}).`,
        );
      } else if (prepared?.allocated && result?.outcome !== 'SUCCEEDED') {
        keepReservation = true;
        await this.numbering.releaseNumber(prepared.allocated);
        keepReservation = false;
      }
      throw err;
    } finally {
      const rejectedDraft =
        prepared !== undefined &&
        result?.outcome === 'FAILED' &&
        result.error instanceof InvoiceEmailRejectedException;

      // Après un refus prouvé, une panne de trace ou de rang ne doit pas
      // retenir le brouillon. La suppression est bornée au jeton de cet envoi.
      if (!keepReservation && (!result || rejectedDraft)) await this.releaseSend(id, token);

      if (result && attempt) {
        const recipients = result.outcome === 'SUCCEEDED' ? result.recipients : [to];
        await this.recordEmailTrace(
          id,
          attempt,
          recipients,
          dto.subject,
          result.outcome,
          keepReservation || rejectedDraft ? undefined : token,
        );
      }
    }
  }

  /** Cette action ne peut jamais ouvrir une nouvelle réservation ni appeler le transport. */
  async finalizeResend(id: string): Promise<void> {
    const pending = await this.prisma.client.invoiceEmailReservation.findUnique({
      where: { invoiceId: id },
    });
    if (!pending?.resendDueDate) {
      throw new ConflictException(
        'Aucun renvoi corrigé accepté à finaliser. Actualisez la facture.',
      );
    }
    await this.resumeCorrectedResend(pending);
  }

  private async resumeCorrectedResend(pending: InvoiceEmailReservation): Promise<void> {
    const {
      invoiceId: id,
      token,
      acceptedAt,
      acceptedSubject,
      acceptedRecipients,
      resendDueDate,
      resendTotalCents,
      resendPreviousDueDate,
      resendTermDays,
    } = pending;
    if (
      !acceptedAt ||
      !acceptedSubject ||
      !acceptedRecipients.length ||
      !resendDueDate ||
      resendTotalCents == null ||
      !resendPreviousDueDate ||
      resendTermDays == null
    ) {
      throw new ConflictException('Preuve de renvoi incomplète. Vérifiez l’envoi manuellement.');
    }

    // Conserver le rang si seule la transaction de publication doit être rejouée.
    let order = pending.acceptedAttemptOrder;
    if (order === null) {
      try {
        const [rank] = await this.prisma.client.$queryRaw<{ acceptedAttemptOrder: bigint }[]>`
          UPDATE "invoice_email_reservations"
          SET "acceptedAttemptOrder" = COALESCE("acceptedAttemptOrder", nextval('invoice_email_attempt_order_seq'))
          WHERE "invoiceId" = ${id} AND "token" = ${token}::uuid
          RETURNING "acceptedAttemptOrder"
        `;
        order = rank?.acceptedAttemptOrder ?? null;
      } catch {
        this.logger.warn(`Classement du renvoi accepté non confirmé pour la facture ${id}.`);
      }
    }

    const saved =
      order !== null &&
      (await this.recordEmailTrace(
        id,
        {
          attemptedAt: acceptedAt,
          attemptOrder: order,
          resend: {
            totalCents: resendTotalCents,
            previousDueDate: resendPreviousDueDate.toISOString(),
            paymentTermDays: resendTermDays,
            dueDate: resendDueDate,
          },
        },
        acceptedRecipients,
        acceptedSubject,
        'SUCCEEDED',
        token,
      ));
    if (!saved) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'INVOICE_RESEND_FINALIZATION_PENDING',
        message:
          'Renvoi accepté par le transport. Finalisation non confirmée. Actualisez la fiche pour finaliser sans renvoyer.',
      });
    }
  }

  // La réservation existe aussi pendant l’envoi. Distinguer un résultat inconnu
  // par un marqueur indépendant de l’écriture du rang et de la trace.
  private async markForVerification(invoiceId: string, token: string): Promise<void> {
    try {
      await this.prisma.client.invoiceEmailReservation.update({
        where: { invoiceId, token, acceptedAttemptOrder: null },
        data: { needsVerification: true },
      });
    } catch {
      this.logger.warn(`Impossible de confirmer l’enregistrement de l’alerte pour ${invoiceId}.`);
    }
  }

  private async prepareFirstSend(invoice: Invoice, token: string) {
    return this.prisma.client.$transaction(async (tx) => {
      let allocated: InvoiceNumber | undefined;
      let reference: PreparedReference;
      if (invoice.reference === null) {
        allocated = await this.numbering.reserveNumber(tx, invoice.issueDate);
        reference = allocated;
      } else {
        reference = {
          reference: invoice.reference,
          sequenceYear: invoice.sequenceYear,
          sequenceNo: invoice.sequenceNo,
        };
      }
      await tx.invoiceEmailReservation.update({
        where: { invoiceId: invoice.id, token },
        data: reference,
      });
      return { reference, allocated };
    });
  }

  private async persistAcceptance(
    id: string,
    token: string,
    prepared: PreparedReference,
    firstSendDueDate: string | null,
    acceptedAt: Date,
    acceptedRecipients: string[],
    acceptedSubject: string,
  ): Promise<AcceptedReservation> {
    try {
      // Le rang et la preuve sont écrits ensemble, indépendamment de la trace.
      // Lier l’ISO du PDF comme texte et le lire sans fuseau préserve le jour civil
      // et l’éventuelle heure manuelle. Une Date Prisma passerait par le fuseau SQL.
      const [saved] = await this.prisma.client.$queryRaw<
        { acceptedAttemptOrder: bigint; firstSendDueDate: Date | null }[]
      >`
        UPDATE "invoice_email_reservations"
        SET "acceptedAttemptOrder" = nextval('invoice_email_attempt_order_seq'),
            "firstSendDueDate" = ${firstSendDueDate}::timestamp,
            "acceptedAt" = ${emailTimestamp(acceptedAt)},
            "acceptedRecipients" = ${acceptedRecipients},
            "acceptedSubject" = ${acceptedSubject}
        WHERE "invoiceId" = ${id} AND "token" = ${token}::uuid
          AND "reference" = ${prepared.reference} AND "acceptedAttemptOrder" IS NULL
        RETURNING "acceptedAttemptOrder", "firstSendDueDate"
      `;
      if (saved)
        return { ...prepared, token, ...saved, acceptedAt, acceptedRecipients, acceptedSubject };
    } catch {
      // La réservation reste en place même si PostgreSQL ne confirme pas l’écriture.
    }
    this.logger.warn(`Persistance de l’acceptation SMTP non confirmée pour la facture ${id}.`);
    throw new ServiceUnavailableException(
      'Le transport a accepté le courriel, mais l’enregistrement de cette acceptation n’a pas été confirmé.',
    );
  }

  private async resumeAcceptedSend(
    id: string,
    accepted: AcceptedReservation,
    actor: InvoiceStatusActor,
    note?: string,
  ): Promise<void> {
    const {
      acceptedAt,
      acceptedAttemptOrder: attemptOrder,
      acceptedRecipients,
      acceptedSubject,
    } = accepted;
    let traceSaved: boolean;
    if (acceptedAt !== null && acceptedSubject !== null && acceptedRecipients.length > 0) {
      traceSaved = await this.recordEmailTrace(
        id,
        { attemptedAt: acceptedAt, attemptOrder },
        acceptedRecipients,
        acceptedSubject,
        'SUCCEEDED',
      );
    } else {
      // Les anciens marqueurs étaient validés dans la même transaction que leur trace.
      const trace = await this.prisma.client.invoiceEmailTrace.findUnique({
        where: { invoiceId: id },
        select: { lastSuccessOrder: true },
      });
      traceSaved = trace?.lastSuccessOrder != null && trace.lastSuccessOrder >= attemptOrder;
    }
    if (!traceSaved) {
      throw new ServiceUnavailableException(
        'L’acceptation du courriel est enregistrée. Réessayez pour terminer l’écriture de la trace.',
      );
    }
    await this.finalizeAcceptedSend(id, accepted, actor, note);
  }

  private async finalizeAcceptedSend(
    id: string,
    {
      token,
      acceptedAttemptOrder,
      reference,
      sequenceYear,
      sequenceNo,
      firstSendDueDate,
    }: AcceptedReservation,
    actor: InvoiceStatusActor,
    note?: string,
  ): Promise<void> {
    try {
      await this.prisma.client.$transaction(async (tx) => {
        // L’UPDATE verrouille le brouillon. La réservation disparaît dans la
        // même transaction, seulement si la référence a été enregistrée.
        const { count } = await tx.invoice.updateMany({
          where: {
            id,
            status: 'BROUILLON',
            emailReservation: { token, acceptedAttemptOrder, reference },
          },
          data: {
            status: 'ENVOYEE',
            reference,
            sequenceYear,
            sequenceNo,
            // Ancienne preuve sans instantané : conserver l’échéance du brouillon.
            dueDate: firstSendDueDate ?? undefined,
          },
        });
        if (count === 0) {
          const current = await tx.invoice.findUnique({
            where: { id },
            select: { status: true, reference: true },
          });
          if (current && current.status !== 'BROUILLON' && current.reference === reference) return;
          throw new ConflictException('La réservation ne correspond plus au brouillon.');
        }
        await recordInvoiceStatusTransition(tx, id, 'BROUILLON', 'ENVOYEE', actor, note);
        await tx.invoiceEmailReservation.delete({ where: { invoiceId: id, token } });
      });
    } catch {
      this.logger.warn(
        `Finalisation non confirmée après acceptation SMTP pour ${id} (${reference}).`,
      );
      throw new ServiceUnavailableException(
        'Le transport a accepté le courriel, mais la mise à jour de la facture n’a pas été confirmée. Réessayez pour finaliser sans renvoyer le courriel.',
      );
    }
  }

  private async reserveSend(tx: Prisma.TransactionClient, id: string): Promise<string> {
    const token = randomUUID();
    let reservation: Prisma.BatchPayload;
    try {
      reservation = await tx.invoiceEmailReservation.createMany({
        data: { invoiceId: id, token },
        skipDuplicates: true,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new NotFoundException('Facture introuvable');
      }
      throw new ServiceUnavailableException('Impossible de réserver l’envoi de la facture.');
    }
    if (reservation.count === 0) throw new ServiceUnavailableException('Envoi déjà en cours');
    return token;
  }

  private async releaseSend(id: string, token: string): Promise<void> {
    try {
      await this.prisma.client.invoiceEmailReservation.deleteMany({
        where: { invoiceId: id, token },
      });
    } catch {
      this.logger.warn(`Libération de la réservation non confirmée pour la facture ${id}.`);
    }
  }

  private async send(deliver: () => Promise<string[]>): Promise<TransportResult> {
    try {
      return { outcome: 'SUCCEEDED', recipients: await deliver() };
    } catch (error) {
      return { outcome: 'FAILED', error };
    }
  }

  private async rankAttempt(
    id: string,
    token: string,
    outcome: TransportResult['outcome'],
  ): Promise<bigint | undefined> {
    try {
      const [rank] = await this.prisma.client.$queryRaw<{ attemptOrder: bigint }[]>`
        SELECT nextval('invoice_email_attempt_order_seq') AS "attemptOrder"
        FROM "invoice_email_reservations" WHERE "invoiceId" = ${id} AND "token" = ${token}::uuid
      `;
      if (rank) return rank.attemptOrder;
    } catch {
      // Le résultat du transport reste définitif même si PostgreSQL est indisponible.
    }
    this.logger.warn(`Rang du résultat SMTP ${outcome} non confirmé pour la facture ${id}.`);
  }

  private async recordEmailTrace(
    id: string,
    { attemptedAt, attemptOrder, resend }: EmailAttempt,
    recipients: string[],
    subject: string,
    outcome: 'SUCCEEDED' | 'FAILED',
    tokenToRelease?: string,
  ): Promise<boolean> {
    const errorMessage = outcome === 'FAILED' ? INVOICE_EMAIL_ERROR : null;
    const attemptTime = emailTimestamp(attemptedAt);
    const lastSuccessAt = outcome === 'SUCCEEDED' ? attemptTime : null;
    const lastSuccessOrder = outcome === 'SUCCEEDED' ? attemptOrder : null;
    // Au premier envoi, le brouillon reste verrouillé jusqu’à sa finalisation.
    // En renvoi, retenir le montant réellement rendu, même si la fiche a changé.
    const sentTotal =
      outcome === 'FAILED'
        ? null
        : (resend?.totalCents ??
          Prisma.sql`(SELECT "totalCents" FROM "invoices" WHERE "id" = ${id})`);
    const isNewer = Prisma.sql`EXCLUDED."attemptOrder" > trace."attemptOrder"`;
    const isNewerSuccess = Prisma.sql`EXCLUDED."lastSuccessOrder" IS NOT NULL AND
      (trace."lastSuccessOrder" IS NULL OR EXCLUDED."lastSuccessOrder" > trace."lastSuccessOrder")`;
    try {
      await this.prisma.client.$transaction(async (tx) => {
        // Un succès écrit après un échec plus récent peut encore être le dernier succès.
        await tx.$executeRaw`
          INSERT INTO "invoice_email_traces" AS trace
            ("invoiceId", "attemptedAt", "attemptOrder", "recipients", "subject", "outcome",
             "errorMessage", "lastSuccessAt", "lastSuccessOrder", "lastSuccessTotalCents")
          VALUES
            (${id}, ${attemptTime}, ${attemptOrder}, ${recipients}, ${subject},
             ${outcome}::"InvoiceEmailOutcome", ${errorMessage}, ${lastSuccessAt}, ${lastSuccessOrder}, ${sentTotal})
          ON CONFLICT ("invoiceId") DO UPDATE SET
            "attemptedAt" = CASE WHEN ${isNewer} THEN EXCLUDED."attemptedAt" ELSE trace."attemptedAt" END,
            "attemptOrder" = CASE WHEN ${isNewer} THEN EXCLUDED."attemptOrder" ELSE trace."attemptOrder" END,
            "recipients" = CASE WHEN ${isNewer} THEN EXCLUDED."recipients" ELSE trace."recipients" END,
            "subject" = CASE WHEN ${isNewer} THEN EXCLUDED."subject" ELSE trace."subject" END,
            "outcome" = CASE WHEN ${isNewer} THEN EXCLUDED."outcome" ELSE trace."outcome" END,
            "errorMessage" = CASE WHEN ${isNewer} THEN EXCLUDED."errorMessage" ELSE trace."errorMessage" END,
            "lastSuccessAt" = CASE WHEN ${isNewerSuccess} THEN EXCLUDED."lastSuccessAt" ELSE trace."lastSuccessAt" END,
            "lastSuccessTotalCents" = CASE WHEN ${isNewerSuccess} THEN EXCLUDED."lastSuccessTotalCents" ELSE trace."lastSuccessTotalCents" END,
            "lastSuccessOrder" = CASE WHEN ${isNewerSuccess} THEN EXCLUDED."lastSuccessOrder" ELSE trace."lastSuccessOrder" END
        `;
        if (resend?.dueDate) {
          // Une sauvegarde des notes ne change pas les conditions de paiement.
          // Comparer aussi le délai : une date manuelle peut tomber le même jour.
          const { count } = await tx.invoice.updateMany({
            where: {
              id,
              status: 'ENVOYEE',
              paidAt: null,
              totalCents: resend.totalCents,
              dueDate: resend.previousDueDate,
              paymentTermDays: resend.paymentTermDays,
              emailTrace: { lastSuccessOrder: attemptOrder },
            },
            data: { dueDate: resend.dueDate },
          });
          if (count === 0) {
            // Le PDF a bien été accepté. Conserver sa trace et la décision concurrente.
            this.logger.debug(
              `Renvoi accepté pour ${id}, échéance non remplacée après modification concurrente.`,
            );
          }
        }
        if (tokenToRelease !== undefined) {
          await tx.invoiceEmailReservation.delete({
            where: { invoiceId: id, token: tokenToRelease },
          });
        }
      });
      return true;
    } catch {
      this.logger.warn(
        `Persistance du résultat SMTP ${outcome} non confirmée pour la facture ${id}.`,
      );
      return false;
    }
  }

  verifyReminder(id: string, attemptId: string, actorId: string): Promise<void> {
    return verifyReminderCheck(this.prisma.client, id, attemptId, actorId);
  }

  /** Envoie un rappel de paiement (facture ENVOYEE uniquement ; sans changement de statut). */
  async sendReminder(
    id: string,
    dto: SendInvoiceRequest,
    pdf: InvoicePdfService,
    issuerService: IssuerService,
    mail: MailService,
  ): Promise<{ sent: boolean }> {
    return withReminderLock(id, (pid) =>
      this.deliverReminder(id, dto, pdf, issuerService, mail, pid),
    );
  }

  private async deliverReminder(
    id: string,
    dto: SendInvoiceRequest,
    pdf: InvoicePdfService,
    issuerService: IssuerService,
    mail: MailService,
    lockPid: number,
  ): Promise<{ sent: boolean }> {
    const to = mail.resolveRecipient(dto.to);
    const invoice = await this.findInvoice(id);
    assertReminderEligible(invoice, dto.expectedReminderTotalCents);
    const { ids, extraAttachments } = await this.loadEmailAttachments(id, dto.attachmentIds);
    const { missing } = workTicketCoverage(invoice.lines, ids);
    if (missing.length) {
      const days = missing.map(({ truck, workDate }) => `Camion ${truck} — ${workDate}`);
      throw new BadRequestException(`Bons manquants pour le rappel : ${days.join(', ')}.`);
    }
    const issuer = await issuerService.get();
    // Un texte relu est définitif. Ne jamais réinterpréter les variables après validation.
    const body = dto.body ?? renderReminder(invoice, issuer).body;
    const error = reminderError({ subject: dto.subject, body }, 'final');
    if (error) throw new BadRequestException(error);
    const buffer = await pdf.generate(invoice, issuer);

    return withProtectedReminder(this.prisma.client, id, (attemptId) =>
      this.submitReminder(
        id,
        attemptId,
        lockPid,
        dto.expectedReminderTotalCents,
        invoice.totalCents,
        () =>
          mail.sendInvoiceEmail({
            to,
            subject: dto.subject,
            body,
            pdfBuffer: buffer,
            attachmentName: `facture-${invoice.reference ?? invoice.number}.pdf`,
            extraAttachments,
          }),
      ),
    );
  }

  private async submitReminder(
    id: string,
    attemptId: string,
    lockPid: number,
    expectedTotal: number | undefined,
    preparedTotal: number,
    deliver: () => Promise<string[]>,
  ): Promise<{ sent: boolean }> {
    const db = this.prisma.client;
    const release = () =>
      db.invoiceReminderCheck.deleteMany({ where: { id: attemptId, invoiceId: id, verifiedAt: null } });

    // Dernière lecture APRÈS la protection : paiement ou correction pendant le rendu.
    // Une modification reste possible entre cette lecture et la remise SMTP.
    try {
      const [current] = await db.$queryRaw<ReminderState[]>`
        SELECT i."status", i."totalCents", i."paidAt", i."paymentMethod", t."lastSuccessTotalCents"
        FROM "invoices" i
        JOIN "invoice_reminder_checks" c ON c."invoiceId" = i."id"
        LEFT JOIN "invoice_email_traces" t ON t."invoiceId" = i."id"
        WHERE i."id" = ${id} AND c."id" = ${attemptId}::uuid AND c."verifiedAt" IS NULL
          AND EXISTS (
            SELECT 1 FROM pg_locks
            WHERE pid = ${lockPid} AND locktype = 'advisory' AND granted
          )
      `;
      if (!current) throw reminderBlocked();
      assertReminderEligible(current, expectedTotal, preparedTotal);
    } catch (error) {
      await release();
      throw error;
    }
    try {
      await deliver();
    } catch (error) {
      if (error instanceof InvoiceEmailUnconfirmedException) {
        throw new ServiceUnavailableException({
          statusCode: 503,
          code: 'INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED',
          message:
            'Acceptation du rappel par le relais non confirmée. Vérifiez avant de réessayer.',
        });
      }
      if (!(error instanceof InvoiceEmailRejectedException)) throw error;
      try {
        await release();
      } catch {
        // Le refus est certain, mais le blocage peut subsister si la base est indisponible.
        this.logger.warn(`Libération du rappel refusé non confirmée pour la facture ${id}.`);
      }
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'INVOICE_REMINDER_REJECTED',
        message: 'Le relais a refusé le rappel. Vérifiez le destinataire avant de réessayer.',
      });
    }
    // Date et levée du blocage sont atomiques dans PostgreSQL seulement.
    // GREATEST conserve aussi la date la plus récente si les horloges divergent.
    // Ne pas modifier updatedAt, qui sert au contrôle des éditions de la facture.
    const acceptedAt = new Date();
    try {
      const saved = await this.prisma.client.$executeRaw`
        WITH saved AS (
          UPDATE "invoices" i
          SET "lastReminderSentAt" = GREATEST(i."lastReminderSentAt", ${emailTimestamp(acceptedAt)})
          FROM "invoice_reminder_checks" c
          WHERE i."id" = ${id} AND c."invoiceId" = i."id"
            AND c."id" = ${attemptId}::uuid AND c."verifiedAt" IS NULL
          RETURNING c."id"
        )
        DELETE FROM "invoice_reminder_checks"
        WHERE "id" IN (SELECT "id" FROM saved) AND "verifiedAt" IS NULL
      `;
      if (saved === 1) return { sent: true };
    } catch {
      // Une erreur peut aussi survenir après validation de l’écriture.
    }
    this.logger.warn(`Enregistrement du rappel accepté non confirmé pour la facture ${id}.`);
    throw new ServiceUnavailableException({
      statusCode: 503,
      code: 'INVOICE_REMINDER_TRACE_UNCONFIRMED',
      message:
        'Rappel accepté par le relais. Enregistrement à vérifier. Ne le renvoyez pas avant vérification.',
    });
  }

  /**
   * Pièces jointes de la facture, prêtes pour Nodemailer (chemin disque + nom affiché).
   * Si `attachmentIds` est fourni, ne joint que celles-là (tableau vide = aucune).
   */
  private async loadEmailAttachments(
    invoiceId: string,
    attachmentIds?: string[],
  ) {
    const rows = await this.prisma.client.invoiceAttachment.findMany({
      where: { invoiceId, ...(attachmentIds ? { id: { in: attachmentIds } } : {}) },
      orderBy: { createdAt: 'asc' },
    });
    return {
      ids: rows.map((a) => a.id),
      extraAttachments: rows.map((a) => ({
        filename: a.fileName,
        path: attachmentAbsPath(a.storedName),
        contentType: a.mimeType,
      })),
    };
  }
}
