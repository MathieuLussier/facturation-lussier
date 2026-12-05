import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import * as nodemailer from 'nodemailer';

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
  private readonly transporter: nodemailer.Transporter | null;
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

  /** Indique si un transport SMTP est configuré (utilisé pour valider avant d'agir). */
  get isConfigured(): boolean {
    return this.transporter !== null;
  }

  /** Envoie un courriel avec la facture en pièce jointe (PDF). */
  async sendInvoiceEmail(opts: SendMailOptions): Promise<void> {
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
    const to = mode === 'demo' ? this.getTestRecipient() : opts.to;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to,
        ...(mode === 'demo' ? { envelope: { from: this.from, to: [to] } } : {}),
        subject: opts.subject,
        text: opts.body,
        attachments: [
          { filename: opts.attachmentName, content: opts.pdfBuffer, contentType: 'application/pdf' },
          ...(opts.extraAttachments ?? []),
        ],
      });
    } catch (err) {
      if (mode === 'demo') {
        // La réponse SMTP peut contenir l'adresse de test.
        this.logger.error("Échec d'envoi du courriel SMTP en mode démo.");
      } else {
        this.logger.error(
          `Échec d'envoi du courriel à ${opts.to}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
      throw new ServiceUnavailableException(
        "Impossible d'envoyer le courriel. Vérifiez la configuration SMTP.",
      );
    }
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
