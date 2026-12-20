import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import * as nodemailer from 'nodemailer';

import type SMTPTransport from 'nodemailer/lib/smtp-transport';

export const INVOICE_EMAIL_ERROR =
  "Impossible d'envoyer le courriel. Vérifiez la configuration SMTP.";

/** Le transport n’a confirmé ni l’acceptation ni le refus du courriel. */
export class InvoiceEmailUnconfirmedException extends ServiceUnavailableException {
  constructor() {
    super(INVOICE_EMAIL_ERROR);
  }
}

/** Le serveur SMTP a explicitement refusé l’enveloppe ou le message. */
export class InvoiceEmailRejectedException extends ServiceUnavailableException {
  constructor() {
    super(INVOICE_EMAIL_ERROR);
  }
}

function isConfirmedRejection(error: unknown): boolean {
  // Une erreur de socket peut porter une réponse partielle. Seules les
  // réponses négatives de l’enveloppe ou de DATA confirment le refus.
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'EENVELOPE' || error.code === 'EMESSAGE') &&
    'responseCode' in error &&
    typeof error.responseCode === 'number' &&
    Number.isInteger(error.responseCode) &&
    error.responseCode >= 400 &&
    error.responseCode < 600
  );
}

export class PasswordResetNotDelivered extends Error {}

export interface SendMailOptions {
  to: string;
  subject: string;
  body: string;
  pdfBuffer: Buffer;
  attachmentName: string;
  /** Pièces jointes supplémentaires (fichiers sur disque). */
  extraAttachments?: Array<{ filename: string; path: string; contentType: string }>;
}

/**
 * Envoi de courriels via SMTP (Nodemailer). La configuration SMTP_* contrôle
 * le transport et le routage. Une configuration incomplète bloque l'envoi (503).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: nodemailer.Transporter<SMTPTransport.SentMessageInfo> | null;
  private readonly from: string;

  constructor(private readonly config: ConfigService) {
    const host = config.get<string>('SMTP_HOST');
    this.from = config.get<string>('SMTP_FROM') ?? 'Facturation Lussier <no-reply@localhost>';

    if (!host) {
      this.transporter = null;
      this.logger.warn("SMTP_HOST non défini — l'envoi de courriels est désactivé.");
      return;
    }

    const user = config.get<string>('SMTP_USER');
    const pass = config.get<string>('SMTP_PASS');
    this.transporter = nodemailer.createTransport({
      host,
      port: Number(config.get<string>('SMTP_PORT') ?? 587),
      secure: config.get<string>('SMTP_SECURE') === 'true',
      ...(user ? { auth: { user, pass } } : {}),
    });
  }

  resolveRecipient(requested: string): string {
    return this.getRouting().testRecipient ?? requested;
  }

  private getRouting() {
    if (!this.transporter) {
      throw new ServiceUnavailableException(
        "L'envoi de courriels n'est pas configuré (SMTP). Renseignez les variables SMTP_* dans .env.",
      );
    }

    const mode = this.config.get<string>('SMTP_DEPLOYMENT_MODE');
    if (mode !== 'demo' && mode !== 'production') {
      throw new ServiceUnavailableException(
        "Renseignez SMTP_DEPLOYMENT_MODE avec 'demo' ou 'production' pour autoriser l'envoi.",
      );
    }
    return {
      transport: this.transporter,
      testRecipient: mode === 'demo' ? this.getTestRecipient() : null,
    };
  }

  async sendPasswordReset(email: string, token: string): Promise<void> {
    let submitted = false;
    try {
      const { transport, testRecipient } = this.getRouting();
      if (testRecipient && testRecipient !== email) throw new PasswordResetNotDelivered();
      const origin = this.config.get<string>('WEB_ORIGIN');
      if (!origin) throw new PasswordResetNotDelivered();
      const link = new URL('/reinitialisation', origin);
      link.hash = token;
      submitted = true;
      await transport.sendMail({
        from: this.from,
        to: { name: '', address: email },
        subject: 'Réinitialisation du mot de passe',
        text: `Choisissez votre nouveau mot de passe dans les 15 minutes : ${link.href}`,
      });
    } catch (error) {
      if (!submitted || isConfirmedRejection(error)) throw new PasswordResetNotDelivered();
      throw new Error('Livraison de la réinitialisation non confirmée.');
    }
  }

  async sendInvitation(email: string, token: string): Promise<void> {
    const { transport, testRecipient } = this.getRouting();
    // Un lien personnel ne doit jamais être redirigé vers une autre boîte.
    if (testRecipient && testRecipient !== email) throw new Error('Destinataire non autorisé.');
    const origin = this.config.get<string>('WEB_ORIGIN');
    if (!origin) throw new Error('Origine web manquante.');
    const link = new URL('/invitation', origin);
    link.hash = token;
    const info = await transport.sendMail({
      from: this.from,
      to: { name: '', address: email },
      subject: 'Invitation à Facturation Lussier',
      text: `Pour créer votre compte, choisissez un mot de passe dans les 24 heures : ${link.href}`,
    });
    if (!info.accepted.some((to) => (typeof to === 'string' ? to : to.address) === email)) {
      throw new Error('Envoi non confirmé.');
    }
  }

  async sendInvoiceEmail(opts: SendMailOptions): Promise<string[]> {
    const { transport, testRecipient } = this.getRouting();
    const to = testRecipient ?? opts.to;

    let info: SMTPTransport.SentMessageInfo;
    try {
      info = await transport.sendMail({
        from: this.from,
        to,
        ...(testRecipient ? { envelope: { from: this.from, to: [to] } } : {}),
        subject: opts.subject,
        text: opts.body,
        attachments: [
          {
            filename: opts.attachmentName,
            content: opts.pdfBuffer,
            contentType: 'application/pdf',
          },
          ...(opts.extraAttachments ?? []),
        ],
      });
    } catch (error) {
      this.logger.error("Échec d'envoi du courriel.");
      if (isConfirmedRejection(error)) throw new InvoiceEmailRejectedException();
      throw new InvoiceEmailUnconfirmedException();
    }

    const accepted = Array.isArray(info?.accepted)
      ? info.accepted
          .map((recipient) => (typeof recipient === 'string' ? recipient : recipient?.address))
          .filter((address) => Boolean(address))
      : [];
    if (accepted.length === 0 || (testRecipient && !accepted.includes(testRecipient))) {
      throw new InvoiceEmailUnconfirmedException();
    }
    return testRecipient ? [testRecipient] : accepted;
  }

  private getTestRecipient(): string {
    const recipient = this.config.get<string>('SMTP_TEST_RECIPIENT');
    // Garde une adresse simple sans syntaxe de liste, de groupe ou de nom affiché.
    if (
      typeof recipient !== 'string' ||
      /[^a-z0-9.!#$%&'*+/=?^_`{|}~@-]/i.test(recipient) ||
      !isEmail(recipient)
    ) {
      throw new ServiceUnavailableException(
        'En mode démo, SMTP_TEST_RECIPIENT doit contenir une seule adresse courriel valide.',
      );
    }
    return recipient;
  }
}
