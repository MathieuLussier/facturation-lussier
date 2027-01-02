// Seconde API du test PostgreSQL. Aucun transport réseau.
import '../src/test-setup';
import { once } from 'node:events';
import type { IssuerService } from '../src/issuer/issuer.service';
import type { MailService } from '../src/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { InvoiceMailingService } from '../src/invoices/invoice-mailing.service';
import { InvoiceNumberingService } from '../src/invoices/invoice-numbering.service';
import type { InvoicePdfService } from '../src/invoices/invoice-pdf.service';

const prisma = new PrismaService();
const mailing = new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma));
const mail = {
  resolveRecipient: (to: string) => to,
  async sendInvoiceEmail() {
    const resume = once(process, 'message');
    process.send!('transport');
    await resume;
    return ['fiction@example.test'];
  },
};

void mailing
  .sendReminder(
    process.argv[2],
    { to: 'fiction@example.test', subject: 'Rappel fictif', body: 'Message relu' },
    { generate: async () => Buffer.from('PDF fictif') } as unknown as InvoicePdfService,
    { get: async () => null } as unknown as IssuerService,
    mail as unknown as MailService,
  )
  .finally(() => prisma.onModuleDestroy());
