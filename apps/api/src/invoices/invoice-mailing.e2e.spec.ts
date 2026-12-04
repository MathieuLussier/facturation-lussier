import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import * as nodemailer from 'nodemailer';
import type { IssuerService } from '../issuer/issuer.service';
import { INVOICE_EMAIL_ERROR, MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceMailingService } from './invoice-mailing.service';
import { InvoiceNumberingService } from './invoice-numbering.service';
import type { InvoicePdfService } from './invoice-pdf.service';
import { InvoicesService } from './invoices.service';

// PostgreSQL de test migré, comme pour auth.e2e.spec. Aucun transport SMTP réel.
jest.mock('nodemailer');

const firstEmail = { to: 'fiction@example.test', subject: 'Facture fictive A' };
const nextEmail = { to: 'autre-fiction@example.test', subject: 'Facture fictive B' };
const simulatedSmtpError = 'mot de passe fictif du transport';
const dueDate = new Date('2030-01-20T00:00:00.000Z');

describe('Trace d’envoi de facture (PostgreSQL)', () => {
  const prisma = new PrismaService();
  const db = prisma.client;
  const numbering = new InvoiceNumberingService(prisma);
  const mailing = new InvoiceMailingService(prisma, numbering);
  const invoices = new InvoicesService(prisma, numbering);
  const pdf = {
    generate: jest.fn().mockResolvedValue(Buffer.from('PDF fictif')),
  } as unknown as InvoicePdfService;
  const issuer = { get: jest.fn().mockResolvedValue(null) } as unknown as IssuerService;
  const sendMail = jest.fn();
  let mail: MailService;
  let clientId: string;
  let invoiceId: string;

  beforeEach(async () => {
    sendMail.mockReset();
    jest.mocked(nodemailer.createTransport).mockReturnValue({ sendMail } as never);
    const config = {
      get: (key: string) => (key === 'SMTP_HOST' ? 'smtp.example.test' : undefined),
    };
    mail = new MailService(config as ConfigService);
    const client = await db.client.create({
      data: { companyName: 'Client fictif', email: 'fiche-client@example.test' },
    });
    clientId = client.id;
    const invoice = await db.invoice.create({
      data: {
        clientId,
        dueDate,
        subtotalCents: 10000,
        gstCents: 500,
        qstCents: 998,
        totalCents: 11498,
      },
    });
    invoiceId = invoice.id;
  });

  afterEach(async () => {
    if (invoiceId) await db.invoice.delete({ where: { id: invoiceId } });
    if (clientId) await db.client.delete({ where: { id: clientId } });
    invoiceId = '';
    clientId = '';
  });

  afterAll(() => db.$disconnect());

  it('expose un résultat après l’acceptation SMTP, avec l’adresse du transport', async () => {
    expect((await invoices.findById(invoiceId)).emailTrace).toBeNull();
    const recipients = ['enveloppe@example.test'];
    sendMail.mockResolvedValueOnce({ envelope: { to: recipients } });
    const before = Date.now();

    await expect(mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail)).resolves.toEqual({
      sent: true,
      newStatus: 'ENVOYEE',
    });

    const result = await invoices.findById(invoiceId);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining(firstEmail));
    expect(result).toMatchObject({ status: 'ENVOYEE', clientId, dueDate: dueDate.toISOString() });
    expect(result.emailTrace).toEqual({
      attemptedAt: expect.any(String),
      recipients,
      subject: firstEmail.subject,
      outcome: 'SUCCEEDED',
      errorMessage: null,
      lastSuccessAt: result.emailTrace?.attemptedAt,
    });
    const sentAt = Date.parse(result.emailTrace!.lastSuccessAt!);
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(sentAt).toBeLessThanOrEqual(Date.now());
    expect(
      (await invoices.list({})).items.find((row) => row.id === invoiceId)?.emailTrace,
    ).toBeUndefined();
  });

  it('trace le rejet SMTP d’un brouillon, rend son numéro et préserve son échéance', async () => {
    const year = new Date().getFullYear();
    const counterBefore = await db.invoiceSequence.findUnique({ where: { year } });
    sendMail.mockRejectedValueOnce(new Error(simulatedSmtpError));

    await expect(
      mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail),
    ).rejects.toMatchObject({
      message: INVOICE_EMAIL_ERROR,
    });

    const result = await invoices.findById(invoiceId);
    expect(result).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      sequenceYear: null,
      sequenceNo: null,
      dueDate: dueDate.toISOString(),
      emailTrace: {
        attemptedAt: expect.any(String),
        recipients: [firstEmail.to],
        subject: firstEmail.subject,
        outcome: 'FAILED',
        errorMessage: INVOICE_EMAIL_ERROR,
        lastSuccessAt: null,
      },
    });
    const counterAfter = await db.invoiceSequence.findUnique({ where: { year } });
    expect(counterAfter?.lastNumber).toBe(counterBefore?.lastNumber ?? 0);
    expect(JSON.stringify(result.emailTrace)).not.toContain(simulatedSmtpError);
  });

  it('conserve la facture et le dernier succès après un nouvel échec', async () => {
    sendMail
      .mockResolvedValueOnce({ envelope: { to: [firstEmail.to] } })
      .mockRejectedValueOnce(new Error(simulatedSmtpError));
    await mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail);
    const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const successfulTrace = (await invoices.findById(invoiceId)).emailTrace!;

    await expect(
      mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail),
    ).rejects.toMatchObject({
      message: INVOICE_EMAIL_ERROR,
    });

    const invoiceAfter = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const failedTrace = (await invoices.findById(invoiceId)).emailTrace!;
    expect(invoiceAfter).toEqual(invoiceBefore);
    expect(failedTrace).toMatchObject({
      recipients: [nextEmail.to],
      subject: nextEmail.subject,
      outcome: 'FAILED',
      errorMessage: INVOICE_EMAIL_ERROR,
      lastSuccessAt: successfulTrace.lastSuccessAt,
    });
    expect(failedTrace.attemptedAt > successfulTrace.attemptedAt).toBe(true);
  });

  it('conserve le second succès après un recul de l’heure civile puis un rejet', async () => {
    const firstSuccessAt = new Date('2030-01-10T15:00:00.000Z');
    const secondSuccessAt = new Date('2030-01-10T14:59:00.000Z');
    const failureAt = new Date('2030-01-10T14:58:00.000Z');
    jest.useFakeTimers({
      now: firstSuccessAt,
      doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
    });
    try {
      sendMail
        .mockResolvedValueOnce({ envelope: { to: [firstEmail.to] } })
        .mockResolvedValueOnce({ envelope: { to: [nextEmail.to] } })
        .mockRejectedValueOnce(new Error(simulatedSmtpError));
      await mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail);
      const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });

      jest.setSystemTime(secondSuccessAt);
      await mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail);
      const secondTrace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
      expect(secondTrace.lastSuccessOrder).toBe(secondTrace.attemptOrder);
      expect(secondTrace.lastSuccessAt).toEqual(secondSuccessAt);

      jest.setSystemTime(failureAt);
      await expect(
        mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail),
      ).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });

      const invoice = await invoices.findById(invoiceId);
      expect(invoice.dueDate).toBe(dueDate.toISOString());
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).toEqual(
        invoiceBefore,
      );
      expect(invoice.emailTrace).toEqual({
        attemptedAt: failureAt.toISOString(),
        recipients: [firstEmail.to],
        subject: firstEmail.subject,
        outcome: 'FAILED',
        errorMessage: INVOICE_EMAIL_ERROR,
        lastSuccessAt: secondSuccessAt.toISOString(),
      });
      const failedTrace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
      expect(failedTrace.attemptOrder).toBeGreaterThan(secondTrace.attemptOrder);
      expect(failedTrace.lastSuccessOrder).toBe(secondTrace.attemptOrder);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    { delayedSuccess: false, newerSuccess: true, newerTime: '2030-01-10T15:00:00.123Z' },
    { delayedSuccess: true, newerSuccess: true, newerTime: '2030-01-10T14:59:00.123Z' },
    { delayedSuccess: true, newerSuccess: false, newerTime: '2030-01-10T14:59:00.123Z' },
  ])(
    'ordonne les écritures inversées (succès retardé=$delayedSuccess, succès suivant=$newerSuccess)',
    async ({ delayedSuccess, newerSuccess, newerTime }) => {
      await numbering.finalizeToEnvoyee(invoiceId);
      const recipients = ['enveloppe-b@example.test', 'copie-b@example.test'];
      if (delayedSuccess) sendMail.mockResolvedValueOnce({ envelope: { to: [firstEmail.to] } });
      else sendMail.mockRejectedValueOnce(new Error(simulatedSmtpError));
      if (newerSuccess) sendMail.mockResolvedValueOnce({ envelope: { to: recipients } });
      else sendMail.mockRejectedValueOnce(new Error(simulatedSmtpError));

      let signalFirstWrite!: () => void;
      const firstWriteStarted = new Promise<void>((resolve) => {
        signalFirstWrite = resolve;
      });
      let releaseFirstWrite!: () => void;
      const firstWriteCanResume = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      const firstWorker = new PrismaClient();
      const delayedClient = firstWorker.$extends({
        query: {
          async $executeRaw({ args, query }) {
            signalFirstWrite();
            await firstWriteCanResume;
            return query(args);
          },
        },
      });
      const delayedMailing = new InvoiceMailingService(
        { client: delayedClient } as PrismaService,
        numbering,
      );

      const delayedTime = '2030-01-10T15:00:00.123Z';
      jest.useFakeTimers({
        now: new Date(delayedTime),
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      const delayedSend = delayedMailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail);
      const delayedResult = delayedSuccess
        ? expect(delayedSend).resolves.toMatchObject({ sent: true })
        : expect(delayedSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      try {
        await firstWriteStarted;
        jest.setSystemTime(new Date(newerTime));
        const newerSend = mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail);
        if (newerSuccess) await expect(newerSend).resolves.toMatchObject({ sent: true });
        else await expect(newerSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      } finally {
        releaseFirstWrite();
        jest.useRealTimers();
        try {
          await delayedResult;
        } finally {
          await firstWorker.$disconnect();
        }
      }

      const invoice = await invoices.findById(invoiceId);
      expect(invoice.dueDate).toBe(dueDate.toISOString());
      expect(invoice.emailTrace).toEqual({
        attemptedAt: newerTime,
        recipients: newerSuccess ? recipients : [nextEmail.to],
        subject: nextEmail.subject,
        outcome: newerSuccess ? 'SUCCEEDED' : 'FAILED',
        errorMessage: newerSuccess ? null : INVOICE_EMAIL_ERROR,
        lastSuccessAt: newerSuccess ? newerTime : delayedTime,
      });
    },
  );
});
