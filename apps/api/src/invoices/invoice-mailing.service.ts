import { hrtime } from 'node:process';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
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

// À horodatage égal, le rang suit l'ordre des retours SMTP pendant la durée
// de vie d'un même processus.
let lastAttemptOrder = 0n;

function captureEmailAttempt() {
  const attemptedAt = new Date();
  const tick = hrtime.bigint();
  lastAttemptOrder = tick > lastAttemptOrder ? tick : lastAttemptOrder + 1n;
  return { attemptedAt, attemptOrder: lastAttemptOrder };
}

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
    let invoice = await this.findInvoice(id);
    const freshlyFinalized = invoice.status === 'BROUILLON';
    if (freshlyFinalized) {
      invoice = await this.numbering.finalizeToEnvoyee(id);
    }

    let recipients: string[];
    let transportAttempted = false;
    try {
      const issuer = await issuerService.get();
      const buffer = await pdf.generate(invoice, issuer);
      const extraAttachments = await this.loadEmailAttachments(invoice.id, dto.attachmentIds);
      transportAttempted = true;
      recipients = await mail.sendInvoiceEmail({
        to: dto.to,
        subject: dto.subject,
        body: dto.body && dto.body.trim() ? dto.body : defaultSendBody(invoice),
        pdfBuffer: buffer,
        attachmentName: `facture-${invoice.reference ?? invoice.number}.pdf`,
        extraAttachments,
      });
    } catch (err) {
      const attempt = transportAttempted ? captureEmailAttempt() : null;
      try {
        if (freshlyFinalized) {
          await this.numbering.revertFinalization(id, invoice.sequenceYear, invoice.sequenceNo);
        }
      } finally {
        if (attempt) {
          await this.recordEmailTrace(id, attempt, [dto.to], dto.subject, 'FAILED');
        }
      }
      throw err;
    }

    // Le transport a accepté le courriel. Une erreur d'écriture ne doit ni
    // rendre le numéro ni faire croire à l'appelant que l'envoi doit être refait.
    const attempt = captureEmailAttempt();
    await this.recordEmailTrace(id, attempt, recipients, dto.subject, 'SUCCEEDED');
    return { sent: true, newStatus: invoice.status };
  }

  private async recordEmailTrace(
    id: string,
    { attemptedAt, attemptOrder }: ReturnType<typeof captureEmailAttempt>,
    recipients: string[],
    subject: string,
    outcome: 'SUCCEEDED' | 'FAILED',
  ): Promise<void> {
    const errorMessage = outcome === 'FAILED' ? INVOICE_EMAIL_ERROR : null;
    const lastSuccessAt = outcome === 'SUCCEEDED' ? attemptedAt : null;
    const isNewer = Prisma.sql`
      (EXCLUDED."attemptedAt", EXCLUDED."attemptOrder") > (trace."attemptedAt", trace."attemptOrder")
    `;
    try {
      // Compare l'horodatage et le rang atomiquement. Le dernier succès
      // évolue indépendamment du résultat affiché.
      await this.prisma.client.$executeRaw`
        INSERT INTO "invoice_email_traces" AS trace
          ("invoiceId", "attemptedAt", "attemptOrder", "recipients", "subject", "outcome",
           "errorMessage", "lastSuccessAt")
        VALUES
          (${id}, ${attemptedAt}, ${attemptOrder}, ${recipients}, ${subject},
           ${outcome}::"InvoiceEmailOutcome", ${errorMessage}, ${lastSuccessAt})
        ON CONFLICT ("invoiceId") DO UPDATE SET
          "attemptedAt" = GREATEST(trace."attemptedAt", EXCLUDED."attemptedAt"),
          "attemptOrder" = CASE WHEN ${isNewer} THEN EXCLUDED."attemptOrder" ELSE trace."attemptOrder" END,
          "recipients" = CASE WHEN ${isNewer} THEN EXCLUDED."recipients" ELSE trace."recipients" END,
          "subject" = CASE WHEN ${isNewer} THEN EXCLUDED."subject" ELSE trace."subject" END,
          "outcome" = CASE WHEN ${isNewer} THEN EXCLUDED."outcome" ELSE trace."outcome" END,
          "errorMessage" = CASE WHEN ${isNewer} THEN EXCLUDED."errorMessage" ELSE trace."errorMessage" END,
          "lastSuccessAt" = GREATEST(trace."lastSuccessAt", EXCLUDED."lastSuccessAt")
      `;
    } catch {
      this.logger.warn("Impossible d'enregistrer le résultat de l'envoi de la facture.");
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
