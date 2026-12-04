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
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

// PostgreSQL de test migré, comme pour auth.e2e.spec. Aucun transport SMTP réel.
jest.mock('nodemailer');

const firstEmail = { to: 'fiction@example.test', subject: 'Facture fictive A' };
const nextEmail = { to: 'autre-fiction@example.test', subject: 'Facture fictive B' };
const simulatedSmtpError = 'mot de passe fictif du transport';
const dueDate = new Date('2030-01-20T00:00:00.000Z');

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waiting, open };
}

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

  it('sérialise le transport et son rang entre instances pour la même facture', async () => {
    await numbering.finalizeToEnvoyee(invoiceId);
    const other = await db.invoice.create({
      data: {
        clientId,
        status: 'ENVOYEE',
        subtotalCents: 0,
        gstCents: 0,
        qstCents: 0,
        totalCents: 0,
      },
    });
    const firstPool = new PrismaClient();
    const reservationStarted = gate();
    const resumeReservation = gate();
    const delayed = firstPool.$extends({
      query: {
        async $queryRaw({ args, query }) {
          if (args.strings.join(' ').includes('nextval')) {
            reservationStarted.open();
            await resumeReservation.waiting;
          }
          return query(args);
        },
      },
    });
    const firstPrisma = { client: delayed } as PrismaService;
    const firstNumbering = new InvoiceNumberingService(firstPrisma);
    const first = new InvoicesController(
      new InvoicesService(firstPrisma, firstNumbering),
      new InvoiceMailingService(firstPrisma, firstNumbering),
      issuer,
      pdf,
      mail,
    );
    const contention = gate();
    const secondClient = db.$extends({
      query: {
        invoiceEmailReservation: {
          async createMany({ args, query }) {
            const claimed = await query(args);
            if (claimed.count === 0) contention.open();
            return claimed;
          },
        },
      },
    });
    const second = new InvoicesController(
      invoices,
      new InvoiceMailingService({ client: secondClient } as PrismaService, numbering),
      issuer,
      pdf,
      mail,
    );
    sendMail.mockImplementation(async ({ to }: { to: string }) => {
      if (to === nextEmail.to) throw new Error(simulatedSmtpError);
      return { envelope: { to: [to] } };
    });

    const firstSend = first.send(invoiceId, firstEmail);
    const otherEmail = { ...firstEmail, subject: 'Autre facture' };
    let secondSend: Promise<void> | undefined;
    try {
      await Promise.race([
        reservationStarted.waiting,
        firstSend.then(() => {
          throw new Error('Rang non intercepté');
        }),
      ]);
      secondSend = expect(second.send(invoiceId, nextEmail)).rejects.toMatchObject({
        message: INVOICE_EMAIL_ERROR,
      });
      await Promise.race([
        contention.waiting,
        secondSend.then(() => {
          throw new Error('La seconde instance a terminé avant la réservation du rang');
        }),
      ]);
      await expect(second.send(other.id, otherEmail)).resolves.toMatchObject({ sent: true });
    } finally {
      resumeReservation.open();
      await Promise.allSettled([firstSend, secondSend]);
      await firstPool.$disconnect();
      await db.invoice.delete({ where: { id: other.id } });
    }
    await expect(firstSend).resolves.toEqual({ sent: true, newStatus: 'ENVOYEE' });
    await secondSend;
    const detail = await second.findOne(invoiceId);
    expect(detail).toMatchObject({
      status: 'ENVOYEE',
      dueDate: dueDate.toISOString(),
      emailTrace: {
        subject: nextEmail.subject,
        recipients: [nextEmail.to],
        outcome: 'FAILED',
        errorMessage: INVOICE_EMAIL_ERROR,
        lastSuccessAt: expect.any(String),
      },
    });
    const trace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
    expect(trace.attemptOrder).toBeGreaterThan(trace.lastSuccessOrder!);
    expect(sendMail.mock.calls.map(([message]) => message.subject)).toEqual([
      firstEmail.subject,
      otherEmail.subject,
      nextEmail.subject,
    ]);
  });

  it('trace une acceptation tardive après la déconnexion et l’expiration de l’attente concurrente', async () => {
    await numbering.finalizeToEnvoyee(invoiceId);
    const pool = new PrismaClient();
    const first = new InvoiceMailingService({ client: pool } as PrismaService, numbering);
    const enteredTransport = gate();
    const accept = gate();
    const recipients = ['enveloppe-tardive@example.test'];
    sendMail.mockImplementationOnce(async () => {
      enteredTransport.open();
      await accept.waiting;
      return { envelope: { to: recipients } };
    });

    const slowSend = first.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail);
    let beforeAcceptance: number;
    try {
      await Promise.race([
        enteredTransport.waiting,
        slowSend.then(() => {
          throw new Error('Transport non atteint');
        }),
      ]);
      await pool.$disconnect();
      await expect(
        mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail),
      ).rejects.toMatchObject({
        message: 'Impossible de réserver l’envoi de la facture.',
      });
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(1);
      expect((await invoices.findById(invoiceId)).emailTrace).toBeNull();
      beforeAcceptance = Date.now();
    } finally {
      accept.open();
      try {
        await expect(slowSend).resolves.toEqual({ sent: true, newStatus: 'ENVOYEE' });
      } finally {
        await pool.$disconnect();
      }
    }
    expect(sendMail).toHaveBeenCalledTimes(1);
    const detail = await invoices.findById(invoiceId);
    expect(detail).toMatchObject({
      status: 'ENVOYEE',
      dueDate: dueDate.toISOString(),
      emailTrace: {
        attemptedAt: expect.any(String),
        subject: firstEmail.subject,
        recipients,
        outcome: 'SUCCEEDED',
        errorMessage: null,
        lastSuccessAt: detail.emailTrace?.attemptedAt,
      },
    });
    expect(Date.parse(detail.emailTrace!.attemptedAt)).toBeGreaterThanOrEqual(beforeAcceptance);
    expect(Date.parse(detail.emailTrace!.attemptedAt)).toBeLessThanOrEqual(Date.now());
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
  }, 15_000);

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

      const firstWriteStarted = gate();
      const resumeFirstWrite = gate();
      const firstWorker = new PrismaClient();
      const delayedClient = firstWorker.$extends({
        query: {
          async $executeRaw({ args, query }) {
            if (args.strings.join(' ').includes('INSERT INTO "invoice_email_traces"')) {
              firstWriteStarted.open();
              await resumeFirstWrite.waiting;
            }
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
        await firstWriteStarted.waiting;
        jest.setSystemTime(new Date(newerTime));
        const newerSend = mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail);
        if (newerSuccess) await expect(newerSend).resolves.toMatchObject({ sent: true });
        else await expect(newerSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      } finally {
        resumeFirstWrite.open();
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
