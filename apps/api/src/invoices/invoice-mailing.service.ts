import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  formatCents,
  type Invoice,
  type SendInvoiceRequest,
  type SendInvoiceResponse,
} from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';
import { IssuerService } from '../issuer/issuer.service';
import { INVOICE_EMAIL_ERROR, MailService } from '../mail/mail.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceNumberingService } from './invoice-numbering.service';
import { INCLUDE_FULL, toInvoice } from './invoice-mappers';
import { attachmentAbsPath } from './attachments/attachment-storage';

interface EmailAttempt {
  attemptedAt: Date;
  attemptOrder: bigint;
}

type TransportResult =
  | { outcome: 'SUCCEEDED'; recipients: string[] }
  | { outcome: 'FAILED'; error: unknown };

type RankedResult = TransportResult & { attempt?: EmailAttempt };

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

/** Corps par défaut d'un courriel de rappel (facture en attente de paiement). */
function defaultReminderBody(invoice: Invoice): string {
  const echeance = invoice.dueDate ? ` (échéance : ${invoice.dueDate.slice(0, 10)})` : '';
  return (
    `Bonjour,\n\n` +
    `Nous vous rappelons que la facture ${invoiceRefLabel(invoice)} ` +
    `d'un montant de ${formatCents(invoice.totalCents)} est toujours en attente de règlement${echeance}.\n\n` +
    `Merci de régulariser cette situation.\n\nCordialement`
  );
}

/**
 * Envoi de factures / rappels par courriel (PDF en pièce jointe). Dépend de la
 * numérotation (finalise un brouillon avant l'envoi) et compense en cas d'échec.
 */
@Injectable()
export class InvoiceMailingService {
  private readonly logger = new Logger(InvoiceMailingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: InvoiceNumberingService,
  ) {}

  private async findInvoice(id: string): Promise<Invoice> {
    const row = await this.prisma.client.invoice.findUnique({
      where: { id },
      include: INCLUDE_FULL,
    });
    if (!row) {
      throw new NotFoundException('Facture introuvable');
    }
    return toInvoice(row);
  }

  /**
   * Envoie la facture par courriel. Un brouillon est d'abord finalisé (référence
   * officielle + ENVOYEE) pour que le PDF porte le bon numéro. Si le PDF/SMTP
   * échoue juste après une finalisation fraîche, on compense (réouverture +
   * numéro rendu) : pas de facture « envoyée » que le client n'a jamais reçue.
   */
  async sendInvoice(
    id: string,
    dto: SendInvoiceRequest,
    pdf: InvoicePdfService,
    issuerService: IssuerService,
    mail: MailService,
  ): Promise<SendInvoiceResponse> {
    if (!mail.isConfigured) {
      throw new ServiceUnavailableException(
        "L'envoi de courriels n'est pas configuré (SMTP). Renseignez les variables SMTP_* dans .env.",
      );
    }
    const token = await this.reserveSend(id);
    let finalizedDraft: Invoice | undefined;
    let result: RankedResult | undefined;
    let compensationPending = false;
    try {
      let invoice = await this.findInvoice(id);
      if (invoice.status === 'BROUILLON') {
        invoice = await this.numbering.finalizeToEnvoyee(id);
        finalizedDraft = invoice;
      }
      const issuer = await issuerService.get();
      const buffer = await pdf.generate(invoice, issuer);
      const extraAttachments = await this.loadEmailAttachments(invoice.id, dto.attachmentIds);
      result = await this.sendAndRank(id, token, () =>
        mail.sendInvoiceEmail({
          to: dto.to,
          subject: dto.subject,
          body: dto.body && dto.body.trim() ? dto.body : defaultSendBody(invoice),
          pdfBuffer: buffer,
          attachmentName: `facture-${invoice.reference ?? invoice.number}.pdf`,
          extraAttachments,
        }),
      );
      if (result.outcome === 'FAILED') throw result.error;
      return { sent: true, newStatus: invoice.status };
    } catch (err) {
      if (finalizedDraft) {
        compensationPending = true;
        await this.numbering.revertFinalization(
          id,
          finalizedDraft.sequenceYear,
          finalizedDraft.sequenceNo,
        );
        compensationPending = false;
      }
      throw err;
    } finally {
      if (result?.attempt) {
        const recipients = result.outcome === 'SUCCEEDED' ? result.recipients : [dto.to];
        await this.recordEmailTrace(
          id,
          result.attempt,
          recipients,
          dto.subject,
          result.outcome,
          compensationPending ? undefined : token,
        );
      } else if (!result && !compensationPending) {
        // Aucun passage au transport : seule la réservation reste à libérer.
        await this.releaseSend(id, token);
      }
    }
  }

  private async reserveSend(id: string): Promise<string> {
    const token = randomUUID();
    let reservation: Prisma.BatchPayload;
    try {
      reservation = await this.prisma.client.invoiceEmailReservation.createMany({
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

  private async sendAndRank(
    id: string,
    token: string,
    send: () => Promise<string[]>,
  ): Promise<RankedResult> {
    let result: TransportResult;
    try {
      result = { outcome: 'SUCCEEDED', recipients: await send() };
    } catch (error) {
      result = { outcome: 'FAILED', error };
    }
    const attemptedAt = new Date();
    try {
      const [rank] = await this.prisma.client.$queryRaw<{ attemptOrder: bigint }[]>`
        SELECT nextval('invoice_email_attempt_order_seq') AS "attemptOrder"
        FROM "invoice_email_reservations" WHERE "invoiceId" = ${id} AND "token" = ${token}::uuid
      `;
      if (rank) return { ...result, attempt: { attemptedAt, attemptOrder: rank.attemptOrder } };
    } catch {
      // Le résultat du transport reste définitif même si PostgreSQL est indisponible.
    }
    this.logger.warn(`Rang du résultat SMTP ${result.outcome} non confirmé pour la facture ${id}.`);
    return result;
  }

  private async recordEmailTrace(
    id: string,
    { attemptedAt, attemptOrder }: EmailAttempt,
    recipients: string[],
    subject: string,
    outcome: 'SUCCEEDED' | 'FAILED',
    tokenToRelease: string | undefined,
  ): Promise<void> {
    const errorMessage = outcome === 'FAILED' ? INVOICE_EMAIL_ERROR : null;
    const lastSuccessAt = outcome === 'SUCCEEDED' ? attemptedAt : null;
    const lastSuccessOrder = outcome === 'SUCCEEDED' ? attemptOrder : null;
    const isNewer = Prisma.sql`EXCLUDED."attemptOrder" > trace."attemptOrder"`;
    const isNewerSuccess = Prisma.sql`EXCLUDED."lastSuccessOrder" IS NOT NULL AND
      (trace."lastSuccessOrder" IS NULL OR EXCLUDED."lastSuccessOrder" > trace."lastSuccessOrder")`;
    try {
      await this.prisma.client.$transaction(async (tx) => {
        // Un succès écrit après un échec plus récent peut encore être le dernier succès.
        await tx.$executeRaw`
          INSERT INTO "invoice_email_traces" AS trace
            ("invoiceId", "attemptedAt", "attemptOrder", "recipients", "subject", "outcome",
             "errorMessage", "lastSuccessAt", "lastSuccessOrder")
          VALUES
            (${id}, ${attemptedAt}, ${attemptOrder}, ${recipients}, ${subject},
             ${outcome}::"InvoiceEmailOutcome", ${errorMessage}, ${lastSuccessAt}, ${lastSuccessOrder})
          ON CONFLICT ("invoiceId") DO UPDATE SET
            "attemptedAt" = CASE WHEN ${isNewer} THEN EXCLUDED."attemptedAt" ELSE trace."attemptedAt" END,
            "attemptOrder" = CASE WHEN ${isNewer} THEN EXCLUDED."attemptOrder" ELSE trace."attemptOrder" END,
            "recipients" = CASE WHEN ${isNewer} THEN EXCLUDED."recipients" ELSE trace."recipients" END,
            "subject" = CASE WHEN ${isNewer} THEN EXCLUDED."subject" ELSE trace."subject" END,
            "outcome" = CASE WHEN ${isNewer} THEN EXCLUDED."outcome" ELSE trace."outcome" END,
            "errorMessage" = CASE WHEN ${isNewer} THEN EXCLUDED."errorMessage" ELSE trace."errorMessage" END,
            "lastSuccessAt" = CASE WHEN ${isNewerSuccess} THEN EXCLUDED."lastSuccessAt" ELSE trace."lastSuccessAt" END,
            "lastSuccessOrder" = CASE WHEN ${isNewerSuccess} THEN EXCLUDED."lastSuccessOrder" ELSE trace."lastSuccessOrder" END
        `;
        if (tokenToRelease !== undefined) {
          await tx.invoiceEmailReservation.delete({
            where: { invoiceId: id, token: tokenToRelease },
          });
        }
      });
    } catch {
      this.logger.warn(
        `Persistance du résultat SMTP ${outcome} non confirmée pour la facture ${id}.`,
      );
    }
  }

  /** Envoie un rappel de paiement (facture ENVOYEE uniquement ; sans changement de statut). */
  async sendReminder(
    id: string,
    dto: SendInvoiceRequest,
    pdf: InvoicePdfService,
    issuerService: IssuerService,
    mail: MailService,
  ): Promise<{ sent: boolean }> {
    if (!mail.isConfigured) {
      throw new ServiceUnavailableException(
        "L'envoi de courriels n'est pas configuré (SMTP). Renseignez les variables SMTP_* dans .env.",
      );
    }
    const invoice = await this.findInvoice(id);
    if (invoice.status !== 'ENVOYEE') {
      throw new BadRequestException(
        'Seules les factures envoyées peuvent faire l’objet d’un rappel.',
      );
    }
    const issuer = await issuerService.get();
    const buffer = await pdf.generate(invoice, issuer);
    await mail.sendInvoiceEmail({
      to: dto.to,
      subject: dto.subject,
      body: dto.body && dto.body.trim() ? dto.body : defaultReminderBody(invoice),
      pdfBuffer: buffer,
      attachmentName: `facture-${invoice.reference ?? invoice.number}.pdf`,
      extraAttachments: await this.loadEmailAttachments(invoice.id, dto.attachmentIds),
    });
    return { sent: true };
  }

  /**
   * Pièces jointes de la facture, prêtes pour Nodemailer (chemin disque + nom affiché).
   * Si `attachmentIds` est fourni, ne joint que celles-là (tableau vide = aucune).
   */
  private async loadEmailAttachments(
    invoiceId: string,
    attachmentIds?: string[],
  ): Promise<Array<{ filename: string; path: string; contentType: string }>> {
    const rows = await this.prisma.client.invoiceAttachment.findMany({
      where: { invoiceId, ...(attachmentIds ? { id: { in: attachmentIds } } : {}) },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((a) => ({
      filename: a.fileName,
      path: attachmentAbsPath(a.storedName),
      contentType: a.mimeType,
    }));
  }
}
