import 'reflect-metadata';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { firstPageTextRows } from './test/pdf-text';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type { AuthUser, Invoice } from '@facturation/core';
import { PrismaClient } from '@prisma/client';
import * as nodemailer from 'nodemailer';
import PDFDocument from 'pdfkit';
import type { IssuerService } from '../issuer/issuer.service';
import { INVOICE_EMAIL_ERROR, MailService } from '../mail/mail.service';
import { ProjectsService } from '../projects/projects.service';
import { PrismaService } from '../prisma/prisma.service';
import { attachmentAbsPath } from './attachments/attachment-storage';
import { InvoiceMailingService } from './invoice-mailing.service';
import { InvoiceNumberingService } from './invoice-numbering.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

// PostgreSQL de test migré, comme pour auth.e2e.spec. Aucun transport SMTP réel.
jest.mock('nodemailer');

const emailFields = { to: 'fiction@example.test', subject: 'Facture fictive A' };
const nextEmail = { to: 'autre-fiction@example.test', subject: 'Facture fictive B', resend: true };
const simulatedSmtpError = 'mot de passe fictif du transport';
const dueDate = new Date('2030-01-20T00:00:00.000Z');
const sender: AuthUser = {
  id: 'membre-envoi',
  name: 'Membre fictif envoi',
  email: 'envoi@example.test',
  role: 'MEMBER',
  isActive: true,
};
const finalizer = { id: 'membre-reprise', name: 'Membre fictif reprise' };

function smtpRejection() {
  return Object.assign(new Error(simulatedSmtpError), {
    code: 'EMESSAGE',
    command: 'DATA',
    responseCode: 550,
  });
}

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
  const invoices = new InvoicesService(prisma);
  const pdf = {
    generate: jest.fn().mockResolvedValue(Buffer.from('PDF fictif')),
  } as unknown as InvoicePdfService;
  const issuer = { get: jest.fn().mockResolvedValue(null) } as unknown as IssuerService;
  const sendMail = jest.fn();
  const line = { description: 'Transport', quantity: 1, unitPriceCents: 10000 };
  const transport = {
    lines: { create: { ...line, amountCents: 10000 } },
    subtotalCents: 10000,
    gstCents: 500,
    qstCents: 998,
    totalCents: 11498,
  };
  let mail: MailService;
  let clientId: string;
  let invoiceId: string;
  let firstEmail: typeof emailFields & { expectedFirstSendUpdatedAt: string };

  function pdfDue(buffer: Buffer = sendMail.mock.calls.at(-1)![0].attachments[0].content) {
    return firstPageTextRows(buffer)
      .flat()
      .find((text) => text.startsWith('Échéance'));
  }

  async function readHistory() {
    return (await invoices.findById(invoiceId, { includeStatusHistory: true })).statusHistory!;
  }

  function configuredMail(mode: string, box?: string) {
    const settings: Record<string, string | undefined> = {
      NODE_ENV: 'production',
      SMTP_HOST: 'smtp.example.test',
      SMTP_DEPLOYMENT_MODE: mode,
      SMTP_TEST_RECIPIENT: box,
    };
    return new MailService({ get: (key: string) => settings[key] } as ConfigService);
  }

  beforeEach(async () => {
    sendMail.mockReset();
    jest.mocked(nodemailer.createTransport).mockReturnValue({ sendMail } as never);
    mail = configuredMail('production');
    const client = await db.client.create({
      data: { companyName: 'Client fictif', email: 'fiche-client@example.test' },
    });
    clientId = client.id;
    const invoice = await db.invoice.create({
      data: { clientId, dueDate, ...transport },
    });
    invoiceId = invoice.id;
    firstEmail = { ...emailFields, expectedFirstSendUpdatedAt: invoice.updatedAt.toISOString() };
  });

  afterEach(async () => {
    if (invoiceId) await db.invoice.delete({ where: { id: invoiceId } });
    if (clientId) await db.client.delete({ where: { id: clientId } });
    invoiceId = '';
    clientId = '';
  });

  afterAll(() => db.$disconnect());

  describe('Deux onglets sur la même facture', () => {
    const firstPool = new PrismaClient();
    afterAll(() => firstPool.$disconnect());

    const contents = Buffer.from('Bon fictif');
    const read = () => invoices.findById(invoiceId, { includeStatusHistory: true });
    const issue = () => mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
    const correction = (expectedUpdatedAt: string) => ({
      expectedUpdatedAt,
      notes: 'Note corrigée',
      lines: [{ ...line, quantity: 2 }],
      dueDate: dueDate.toISOString(),
    });
    let path: string;

    beforeEach(async () => {
      const storedName = `bon-${invoiceId}.pdf`;
      path = attachmentAbsPath(storedName);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents, { flag: 'wx' });
      await db.invoice.update({
        where: { id: invoiceId },
        data: {
          notes: 'Note initiale',
          attachments: {
            create: {
              storedName,
              fileName: 'bon.pdf',
              mimeType: 'application/pdf',
              sizeBytes: contents.length,
            },
          },
        },
      });
      firstEmail.expectedFirstSendUpdatedAt = (await read()).updatedAt;
      sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to] });
    });

    afterEach(async () => {
      await rm(path, { force: true });
    });

    async function expectPersisted(saved: Invoice) {
      expect(saved.attachments).toMatchObject([
        { fileName: 'bon.pdf', sizeBytes: contents.length },
      ]);
      expect(await read()).toEqual(saved);
      expect(await readFile(path)).toEqual(contents);
      expect(sendMail).toHaveBeenCalledTimes(1);
    }

    // Le premier onglet a lu la fiche et sa transaction est ouverte. L’autre
    // valide son action avant que PostgreSQL ne relise la facture sous verrou.
    function firstTab(transition: () => Promise<void>) {
      const paused = firstPool.$extends({
        query: {
          async $queryRaw({ args, query }) {
            await transition();
            return query(args);
          },
        },
      });
      return new InvoicesService({ client: paused } as PrismaService);
    }

    it('refuse la révision dépassée juste avant le verrou sans réserver ni numéroter', async () => {
      const draft = await read();
      const reserve = jest.fn();
      const allocate = jest.spyOn(numbering, 'reserveNumber');
      const concurrent = firstPool.$extends({
        query: {
          async $queryRaw({ args, query }) {
            await invoices.update(invoiceId, correction(draft.updatedAt));
            return query(args);
          },
          invoiceEmailReservation: {
            async createMany({ args, query }) {
              reserve();
              return query(args);
            },
          },
        },
      });
      try {
        const service = new InvoiceMailingService({ client: concurrent } as PrismaService, numbering);
        await expect(
          service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
        ).rejects.toMatchObject({
          status: 409,
          response: { code: 'INVOICE_FIRST_SEND_DRAFT_STALE' },
        });
        expect(reserve).not.toHaveBeenCalled();
        expect(allocate).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
        expect(await read()).toMatchObject({
          status: 'BROUILLON',
          reference: null,
          totalCents: 22995,
          emailTrace: null,
          emailSendBlocked: false,
        });
      } finally {
        allocate.mockRestore();
      }
    });

    it('conserve le brouillon émis pendant la suppression et invite à actualiser', async () => {
      const draft = await read();
      expect(draft.deletable).toBe(true);
      let issued!: Invoice;
      const tab = firstTab(async () => {
        await issue();
        issued = await read();
      });
      await expect(tab.remove(invoiceId)).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/actualis/i),
      });
      expect(issued).toMatchObject({
        status: 'ENVOYEE',
        reference: expect.stringMatching(/^FAC-/),
        deletable: false,
        lines: draft.lines,
        notes: draft.notes,
        totalCents: draft.totalCents,
        dueDate: draft.dueDate,
        attachments: draft.attachments,
        emailTrace: { outcome: 'SUCCEEDED' },
        statusHistory: [{ previousStatus: 'BROUILLON', newStatus: 'ENVOYEE' }],
      });
      await expectPersisted(issued);
    });

    it.each(['PAYEE', 'ANNULEE'] as const)(
      'préserve la facture devenue %s pendant la modification',
      async (status) => {
        await issue();
        // La suite CSV compare les pages des factures payées actives en parallèle.
        if (status === 'PAYEE') await invoices.archive(invoiceId);
        const sent = await read();
        expect(sent.editable).toBe(true);
        let saved!: Invoice;
        const tab = firstTab(async () => {
          saved =
            status === 'PAYEE'
              ? await invoices.recordPayment(
                  invoiceId,
                  {
                    amountCents: sent.totalCents,
                    paidAt: '2026-02-03',
                    paymentMethod: 'CHEQUE',
                  },
                  sender,
                )
              : await invoices.cancel(invoiceId, sender);
        });
        await expect(tab.update(invoiceId, correction(sent.updatedAt))).rejects.toMatchObject({
          status: 409,
          message: expect.stringMatching(/ne peut plus être modifiée/),
        });
        expect(saved).toMatchObject({
          status,
          editable: false,
          reference: sent.reference,
          paymentMethod: status === 'PAYEE' ? 'CHEQUE' : null,
          paidAt: status === 'PAYEE' ? '2026-02-03T00:00:00.000Z' : null,
          notes: sent.notes,
          lines: sent.lines,
          totalCents: sent.totalCents,
          dueDate: sent.dueDate,
          attachments: sent.attachments,
          emailTrace: sent.emailTrace,
        });
        await expectPersisted(saved);
      },
    );

    it('conserve le PDF et la ligne émise à 20 % après changement daté à 25 %', async () => {
      const projects = new ProjectsService(prisma);
      const project = await projects.create({
        companyId: clientId,
        name: 'Taux daté fictif',
        billingContactIds: [],
        hourlyRateCents: 12500,
        doubleTripEnabled: true,
        doubleTripRateBps: 2000,
      });
      await db.invoice.update({ where: { id: invoiceId }, data: { projectId: project.id } });
      const draft = await read();
      const updated = await invoices.update(invoiceId, {
        expectedUpdatedAt: draft.updatedAt,
        projectId: project.id,
        dueDate: dueDate.toISOString(),
        lines: [
          {
            id: draft.lines[0]!.id,
            description: 'Transport B',
            quantity: 9,
            unitPriceCents: 12500,
            workPeriod: { startTime: '07:00', endTime: '16:00', lunchMinutes: 0 },
            workTicket: {
              truck: 'B',
              workDate: '2026-12-17',
              attachmentId: draft.attachments![0]!.id,
            },
            doubleTrip: { minutes: 150, expectedRateBps: 2000 },
          },
        ],
      });
      firstEmail.expectedFirstSendUpdatedAt = updated.updatedAt;
      const renderer = new InvoicePdfService();
      const generate = jest.spyOn(renderer, 'generate');
      await mailing.sendInvoice(invoiceId, firstEmail, renderer, issuer, mail, sender);
      const sent = await read();
      const transmitted = sendMail.mock.calls[0]![0].attachments[0].content as Buffer;
      const original = Buffer.from(transmitted);
      expect(firstPageTextRows(original)).toContainEqual([
        'Voyage en double · B · 2026-12-17',
        '2 h 30',
        '20 %',
        '62,50 $',
      ]);
      expect(sent).toMatchObject({ status: 'ENVOYEE', subtotalCents: 118750 });
      const changed = await projects.update(project.id, {
        doubleTripRateBps: 2500,
        doubleTripEffectiveFrom: '2026-12-17',
        expectedUpdatedAt: project.updatedAt,
      });
      expect(changed.doubleTripRateChanges).toEqual([
        { effectiveFrom: '2026-12-17', rateBps: 2500 },
      ]);
      await expectPersisted({
        ...sent,
        project: {
          ...sent.project!,
          updatedAt: changed.updatedAt,
          doubleTripRateChanges: changed.doubleTripRateChanges,
        },
      });
      expect(generate).toHaveBeenCalledTimes(1);
      expect(transmitted.equals(original)).toBe(true);
    });

    it('corrige les autres lignes sans réévaluer le voyage émis ni remplacer le PDF transmis', async () => {
      const project = await db.project.create({
        data: {
          companyId: clientId,
          name: 'Chantier fictif',
          doubleTripEnabled: true,
          doubleTripRateBps: 2000,
        },
      });
      const draft = await read();
      const service = {
        description: 'Transport A',
        workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
        quantity: 9,
        unitPriceCents: 13273,
      };
      const dated = '2030-01-20T14:30:00.000Z';
      const prepared = await invoices.update(invoiceId, {
        expectedUpdatedAt: draft.updatedAt,
        projectId: project.id,
        dueDate: dated,
        lines: [line, service],
      });
      const id = prepared.lines[1]!.id;
      await invoices.update(invoiceId, {
        expectedUpdatedAt: prepared.updatedAt,
        projectId: project.id,
        dueDate: dated,
        lines: [
          line,
          {
            ...service,
            id,
            workTicket: {
              truck: 'A',
              workDate: '2026-12-14',
              attachmentId: draft.attachments![0]!.id,
            },
            doubleTrip: { minutes: 180, expectedRateBps: 2000 },
          },
        ],
      });
      const renderer = new InvoicePdfService();
      const generate = jest.spyOn(renderer, 'generate');
      firstEmail.expectedFirstSendUpdatedAt = (await read()).updatedAt;
      await mailing.sendInvoice(invoiceId, firstEmail, renderer, issuer, mail, sender);
      const sent = await read();
      const transmitted = sendMail.mock.calls[0]![0].attachments[0].content as Buffer;
      const original = Buffer.from(transmitted);
      expect(original.subarray(0, 5).toString()).toBe('%PDF-');
      expect(sent.lines[1]!.doubleTrip).toEqual({ minutes: 180, rateBps: 2000, amountCents: 7964 });
      await db.project.update({ where: { id: project.id }, data: { doubleTripRateBps: 2500 } });
      const saved = await invoices.update(invoiceId, {
        expectedUpdatedAt: sent.updatedAt,
        projectId: project.id,
        notes: 'Note corrigée',
        lines: [
          { ...service, id, description: 'Libellé corrigé' },
          { ...line, quantity: 2 },
        ],
      });
      expect(saved).toMatchObject({
        status: 'ENVOYEE',
        reference: sent.reference,
        dueDate: dated,
        emailTrace: sent.emailTrace,
        statusHistory: sent.statusHistory,
        attachments: sent.attachments,
        notes: 'Note corrigée',
        subtotalCents: 119457 + 7964 + 20000,
        project: { doubleTripRateBps: 2500 },
      });
      expect(saved.lines[0]).toEqual({ ...sent.lines[1], description: 'Libellé corrigé' });
      expect(generate).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0]![0].lines[1]!.description).toBe(service.description);
      expect(transmitted.equals(original)).toBe(true);
      await expectPersisted(saved);
    });

    it('préserve l’annulation validée pendant le rattachement du bon signé', async () => {
      await db.invoice.update({
        where: { id: invoiceId },
        data: {
          project: { create: { companyId: clientId, name: 'Chantier fictif' } },
          lines: {
            updateMany: {
              where: {},
              data: { workTruck: 'B', workDate: new Date('2026-12-11') },
            },
          },
        },
      });
      firstEmail.expectedFirstSendUpdatedAt = (await read()).updatedAt;
      await issue();
      const sent = await read();
      let cancelled!: Invoice;
      const tab = firstTab(async () => {
        cancelled = await invoices.cancel(invoiceId, sender);
      });
      await expect(
        tab.attachWorkTicket(invoiceId, sent.lines[0].id, {
          attachmentId: sent.attachments![0].id,
          expectedUpdatedAt: sent.updatedAt,
        }),
      ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/actualis/i) });
      expect(cancelled).toMatchObject({
        status: 'ANNULEE',
        lines: sent.lines,
        emailTrace: sent.emailTrace,
      });
      await expectPersisted(cancelled);
    });

    it('autorise la correction avant paiement sans renvoi ni changement d’échéance', async () => {
      await issue();
      const sent = await read();
      const saved = await invoices.update(invoiceId, correction(sent.updatedAt));
      expect(saved).toMatchObject({
        status: 'ENVOYEE',
        notes: 'Note corrigée',
        lines: [{ ...line, quantity: 2, amountCents: 20000 }],
        dueDate: sent.dueDate,
        attachments: sent.attachments,
        emailTrace: sent.emailTrace,
        statusHistory: sent.statusHistory,
      });
      await expectPersisted(saved);
    });
  });

  it('partage un compteur par année entre réservations concurrentes alternées', async () => {
    const lastNumber = async (year: number) =>
      (await db.invoiceSequence.findUnique({ where: { year } }))?.lastNumber ?? 0;
    const before = await Promise.all([lastNumber(2036), lastNumber(2037)]);
    const dates = ['2036-12-31', '2037-01-01', '2036-12-31', '2037-01-01'];
    const numbers = await Promise.all(
      dates.map((day) =>
        db.$transaction((tx) => numbering.reserveNumber(tx, new Date(day).toISOString())),
      ),
    );
    expect(numbers.map((n) => n.sequenceYear)).toEqual([2036, 2037, 2036, 2037]);
    expect(new Set(numbers.map((n) => n.reference)).size).toBe(4);
    for (const [index, start] of before.entries()) {
      const year = 2036 + index;
      const ranks = numbers.filter((n) => n.sequenceYear === year).map((n) => n.sequenceNo);
      expect(ranks.sort((a, b) => a - b)).toEqual([start + 1, start + 2]);
      expect(await lastNumber(year)).toBe(start + 2);
    }
  });

  describe('Premier envoi du brouillon', () => {
    const beforeMidnight = '2026-12-09T04:59:00.000Z'; // 8 décembre à 23 h 59
    const afterMidnight = '2026-12-09T05:01:00.000Z';
    const original = '2026-12-31T00:00:00.000Z';
    const projected = '2027-01-07T00:00:00.000Z';
    const realPdf = new InvoicePdfService();
    const read = () => invoices.findById(invoiceId, { includeStatusHistory: true });
    const preview = () => mailing.previewFirstSend(invoiceId, realPdf, issuer);

    beforeEach(async () => {
      await db.invoice.update({
        where: { id: invoiceId },
        data: {
          issueDate: new Date('2026-12-01'),
          dueDate: new Date(original),
          paymentTermDays: 30,
        },
      });
      jest.useFakeTimers({
        now: new Date(beforeMidnight),
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      [45, '2027-01-15', '2027-01-22'],
      [null, '2027-01-15', '2027-01-15'],
      [null, null, null],
    ] as const)('conserve le choix du brouillon (Net %s, date %s) malgré les réglages', async (
      paymentTermDays, date, expected,
    ) => {
      const draftDate = date ? new Date(date) : null;
      await db.invoice.update({
        where: { id: invoiceId },
        data: { paymentTermDays, dueDate: draftDate },
      });
      await db.client.update({ where: { id: clientId }, data: { paymentTermDays: 90 } });
      const { buffer, version } = await preview();
      const due = expected ? new Date(expected).toISOString() : null;
      expect(pdfDue(buffer)).toBe(expected ? 'Échéance : ' + expected : undefined);
      expect(await read()).toMatchObject({
        dueDate: draftDate?.toISOString() ?? null,
        firstSendDueDate: due,
      });
      await mailing.sendInvoice(
        invoiceId,
        { ...emailFields, firstSendPreview: version, expectedFirstSendDueDate: due },
        realPdf,
        issuer,
        mail,
        sender,
      );
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(pdfDue()).toBe(pdfDue(buffer));
      await db.client.update({ where: { id: clientId }, data: { paymentTermDays: null } });
      expect(await read()).toMatchObject({
        status: 'ENVOYEE',
        issueDate: '2026-12-01T00:00:00.000Z',
        dueDate: due,
      });
    });

    it('refuse l’ancien aperçu puis numérote selon la date corrigée, sans déplacer le travail', async () => {
      const workDate = '2026-12-31';
      const issueDate = '2027-01-01T00:00:00.000Z';
      const project = await db.project.create({
        data: {
          name: 'Chantier fictif',
          companyId: clientId,
          invoices: { connect: { id: invoiceId } },
        },
      });
      const line = {
        description: 'Transport',
        quantity: 1,
        unitPriceCents: 10000,
        workTicket: { truck: 'B', workDate },
      };
      const draft = await invoices.update(invoiceId, {
        expectedUpdatedAt: (await read()).updatedAt,
        issueDate: workDate,
        projectId: project.id,
        lines: [line],
      });
      const send = (firstSendPreview: string) =>
        mailing.sendInvoice(
          invoiceId,
          { ...emailFields, firstSendPreview },
          realPdf,
          issuer,
          mail,
          sender,
        );
      const old = await preview();
      const allocate = jest.spyOn(numbering, 'reserveNumber');
      try {
        await invoices.update(invoiceId, {
          expectedUpdatedAt: draft.updatedAt,
          projectId: project.id,
          lines: [{ ...line, id: draft.lines[0]!.id }],
          issueDate,
        });
        await expect(send(old.version)).rejects.toMatchObject({
          status: 409,
          response: { code: 'INVOICE_FIRST_SEND_PREVIEW_STALE' },
        });
        expect(sendMail).not.toHaveBeenCalled();
        expect(allocate).not.toHaveBeenCalled();
        expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);

        await send((await preview()).version);
        expect(sendMail).toHaveBeenCalledTimes(1);
        const sent = await read();
        expect(sent).toMatchObject({
          issueDate,
          reference: expect.stringMatching(/^FAC-2027-\d+$/),
          sequenceYear: 2027,
          lines: [{ workTicket: { workDate } }],
        });
        const attachment = sendMail.mock.calls[0]![0].attachments[0];
        expect(attachment.filename).toBe(`facture-${sent.reference}.pdf`);
        expect(firstPageTextRows(attachment.content).flat()).toEqual(
          expect.arrayContaining([
            `FACTURE ${sent.reference}`,
            "Date d'émission : 2027-01-01",
            workDate,
          ]),
        );
      } finally {
        allocate.mockRestore();
      }
    });

    it('rend le numéro après refus et tient compte de la nouvelle date au prochain envoi', async () => {
      jest.setSystemTime(new Date('2027-01-02T17:00:00Z'));
      const draft = await invoices.update(invoiceId, {
        expectedUpdatedAt: (await read()).updatedAt,
        issueDate: '2026-12-31',
      });
      const send = async () => {
        const dto = { ...emailFields, firstSendPreview: (await preview()).version };
        return mailing.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender);
      };
      sendMail.mockRejectedValueOnce(smtpRejection());
      await expect(send()).rejects.toMatchObject({ status: 503 });
      expect(
        firstPageTextRows(sendMail.mock.calls[0]![0].attachments[0].content).flat(),
      ).toContainEqual(expect.stringMatching(/^FACTURE FAC-2026-\d+$/));
      expect(await read()).toMatchObject({ reference: null, reservedReference: null });
      await invoices.update(invoiceId, {
        expectedUpdatedAt: draft.updatedAt,
        issueDate: '2027-01-01',
      });
      await send();
      expect(await read()).toMatchObject({ sequenceYear: 2027, status: 'ENVOYEE' });
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['UTC', '2027-01-01T04:59:00Z', '2027-01-30', '2027-01-31T05:00:00Z'],
      ['America/Toronto', '2027-01-01T04:59:00Z', '2027-01-30', '2027-01-31T05:00:00Z'],
      ['UTC', '2027-07-01T03:59:00Z', '2027-07-30', '2027-07-31T04:00:00Z'],
      ['America/Toronto', '2027-07-01T03:59:00Z', '2027-07-30', '2027-07-31T04:00:00Z'],
    ])(
      'conserve le jour Net 30 du PDF en session SQL %s à %s',
      async (zone, instant, day, midnight) => {
        jest.setSystemTime(new Date(instant));
        const { buffer, version } = await preview();
        expect(pdfDue(buffer)).toBe('Échéance : ' + day);

        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
          expect(await tx.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: zone }]);
          const client = {
            ...tx,
            $transaction: <T>(run: (connection: typeof tx) => Promise<T>) => run(tx),
          };
          const service = new InvoiceMailingService({ client } as PrismaService, numbering);
          const dto = { ...emailFields, firstSendPreview: version };
          await service.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender);
        });

        expect(pdfDue()).toBe(pdfDue(buffer));
        const sent = await read();
        expect(sent).toMatchObject({
          status: 'ENVOYEE',
          sequenceYear: 2026,
          reference: expect.stringMatching(/^FAC-2026-\d+$/),
          dueDate: day + 'T00:00:00.000Z',
          emailTrace: { lastSuccessAt: new Date(instant).toISOString() },
        });

        // Même facture, juste avant et à minuit à Montréal le lendemain de l’échéance.
        for (const [offset, count] of [
          [-60_000, 0],
          [0, 1],
        ] as const) {
          jest.setSystemTime(Date.parse(midnight) + offset);
          const { items } = await invoices.list({ overdue: true });
          const notices = await invoices.notifications(sender.id, invoiceId);
          expect(items.filter((item) => item.id === invoiceId)).toHaveLength(count);
          expect(
            notices.filter((item) => item.kind === 'OVERDUE' && item.reference === sent.reference),
          ).toHaveLength(count);
        }
        expect(sendMail).toHaveBeenCalledTimes(1);
      },
    );

    it.each([30, null])('préserve le choix après édition des notes (délai %s)', async (term) => {
      await db.invoice.update({ where: { id: invoiceId }, data: { paymentTermDays: term } });
      await invoices.update(invoiceId, {
        expectedUpdatedAt: (await read()).updatedAt,
        notes: 'Note fictive',
        dueDate: original,
      });
      const expected = term === null ? original : projected;
      const draft = await read();
      const { buffer, version } = await preview();
      expect(draft).toMatchObject({ dueDate: original, firstSendDueDate: expected });
      expect(await read()).toEqual(draft);
      expect(firstPageTextRows(buffer).flat()).toContain('FACTURE BROUILLON');
      expect(pdfDue(buffer)).toBe('Échéance : ' + expected.slice(0, 10));
      const dto = { ...emailFields, firstSendPreview: version, expectedFirstSendDueDate: expected };
      sendMail.mockRejectedValueOnce(smtpRejection());
      await expect(
        mailing.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender),
      ).rejects.toMatchObject({ status: 503 });
      expect(await read()).toMatchObject({
        dueDate: original,
        status: 'BROUILLON',
        reference: null,
      });
      await mailing.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender);
      expect(pdfDue()).toBe(pdfDue(buffer));
      expect(await read()).toMatchObject({
        status: 'ENVOYEE',
        issueDate: '2026-12-01T00:00:00.000Z',
        dueDate: expected,
        emailTrace: { lastSuccessAt: beforeMidnight, recipients: [firstEmail.to] },
      });
    });

    it.each(['jour', 'rendu', 'client', 'note', 'récapitulatif'])(
      'demande une relecture avant toute remise après changement (%s)',
      async (change) => {
        const version = change === 'récapitulatif' ? undefined : (await preview()).version;
        const draft = await read();
        const renderer = new InvoicePdfService();
        if (change === 'note') {
          await invoices.update(invoiceId, {
            expectedUpdatedAt: (await read()).updatedAt,
            notes: 'Autre note',
          });
        } else if (change === 'rendu' || change === 'client') {
          jest.spyOn(renderer, 'generate').mockImplementationOnce(async (...args) => {
            const bytes = await realPdf.generate(...args);
            if (change === 'client') {
              await db.client.update({ where: { id: clientId }, data: { city: 'Québec' } });
            } else {
              jest.setSystemTime(new Date(afterMidnight));
            }
            return bytes;
          });
        } else {
          jest.setSystemTime(new Date(afterMidnight));
        }
        const dto =
          change === 'récapitulatif'
            ? {
                ...emailFields,
                expectedFirstSendUpdatedAt: draft.updatedAt,
                expectedFirstSendDueDate: draft.firstSendDueDate,
              }
            : { ...emailFields, firstSendPreview: version };
        await expect(
          mailing.sendInvoice(invoiceId, dto, renderer, issuer, mail, sender),
        ).rejects.toMatchObject({
          status: 409,
          response: {
            code: change === 'récapitulatif'
              ? 'INVOICE_FIRST_SEND_DRAFT_STALE'
              : 'INVOICE_FIRST_SEND_PREVIEW_STALE',
          },
        });
        expect(sendMail).not.toHaveBeenCalled();
        expect(await read()).toMatchObject({
          status: 'BROUILLON',
          dueDate: original,
          emailTrace: null,
        });
        expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
        const fresh = await read();
        const retry =
          change === 'récapitulatif'
            ? {
                ...emailFields,
                expectedFirstSendUpdatedAt: fresh.updatedAt,
                expectedFirstSendDueDate: fresh.firstSendDueDate,
              }
            : { ...emailFields, firstSendPreview: (await preview()).version };
        await mailing.sendInvoice(
          invoiceId,
          retry,
          realPdf,
          issuer,
          mail,
          sender,
        );
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(pdfDue()).toBe(
          change === 'note' || change === 'client'
            ? 'Échéance : 2027-01-07'
            : 'Échéance : 2027-01-08',
        );
      },
    );

    it.each([beforeMidnight, afterMidnight])(
      'reprend le PDF remis le 8 à 23 h 59, accepté à %s, sans nouvelle remise',
      async (acceptedAt) => {
        const interrupted = db.$extends({
          query: {
            invoiceStatusHistory: {
              async create() {
                throw new Error('Interruption de la finalisation');
              },
            },
          },
        });
        const service = new InvoiceMailingService(
          { client: interrupted } as PrismaService,
          numbering,
        );
        const dto = { ...emailFields, firstSendPreview: (await preview()).version };
        sendMail.mockImplementationOnce(async () => {
          expect(new Date().toISOString()).toBe(beforeMidnight);
          jest.setSystemTime(new Date(acceptedAt));
          return { accepted: [firstEmail.to] };
        });
        await expect(
          service.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender),
        ).rejects.toMatchObject({ status: 503 });
        const proof = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
        expect(proof).toMatchObject({
          sequenceYear: 2026,
          acceptedAt: new Date(acceptedAt),
          firstSendDueDate: new Date(projected),
        });
        expect(sendMail.mock.calls[0]![0].attachments[0].filename).toBe(
          `facture-${proof.reference}.pdf`,
        );
        expect(pdfDue()).toBe('Échéance : 2027-01-07');
        jest.setSystemTime(new Date('2026-12-15T15:00:00Z'));
        expect(await read()).toMatchObject({
          status: 'BROUILLON',
          dueDate: original,
          firstSendDueDate: projected,
        });
        expect(pdfDue((await preview()).buffer)).toBe(pdfDue());
        await mailing.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender);
        expect(await read()).toMatchObject({
          status: 'ENVOYEE',
          reference: proof.reference,
          dueDate: projected,
          emailTrace: { lastSuccessAt: acceptedAt },
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
      },
    );
  });

  it.each([30, null])(
    'ne renouvelle que l’échéance avec délai explicite (%s) au renvoi corrigé accepté',
    async (paymentTermDays) => {
      const controller = new InvoicesController(
        invoices,
        mailing,
        issuer,
        new InvoicePdfService(),
        mail,
      );
      const read = () => controller.findOne(invoiceId);
      const send = () => controller.send(invoiceId, nextEmail, sender);
      const due = dueDate.toISOString();
      const line = { description: 'Heures', quantity: 1, unitPriceCents: 10000 };
      const draft = {
        expectedUpdatedAt: (await read()).updatedAt,
        issueDate: '2029-12-21',
        dueDate: due,
        paymentTermDays,
        lines: [line],
      };
      firstEmail.expectedFirstSendUpdatedAt = (await controller.update(invoiceId, draft)).updatedAt;
      sendMail
        .mockResolvedValueOnce({ accepted: [firstEmail.to] })
        .mockResolvedValueOnce({ accepted: [nextEmail.to] })
        .mockRejectedValueOnce(smtpRejection())
        .mockImplementationOnce(async () => {
          expect(await read()).toMatchObject({
            dueDate: due,
            emailTrace: { outcome: 'FAILED', lastSuccessAt: '2030-01-08T16:00:00.000Z' },
          });
          return { accepted: [nextEmail.to] };
        })
        .mockResolvedValue({ accepted: [nextEmail.to] });

      jest.useFakeTimers({
        now: new Date('2029-12-21T15:00:00Z'),
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      try {
        await controller.send(invoiceId, firstEmail, sender);
        const identicalAt = '2030-01-08T16:00:00.000Z';
        jest.setSystemTime(new Date(identicalAt));
        await send();
        const identical = await read();
        expect(identical).toMatchObject({
          status: 'ENVOYEE',
          paidAt: null,
          dueDate: due,
          emailTrace: { outcome: 'SUCCEEDED', lastSuccessAt: identicalAt },
        });
        expect(pdfDue()).toBe('Échéance : 2030-01-20');

        await controller.update(invoiceId, {
          expectedUpdatedAt: identical.updatedAt,
          dueDate: due,
          lines: [{ ...line, quantity: 2 }],
        });
        const edited = await read();
        expect(edited.totalCents).toBeGreaterThan(identical.totalCents);
        expect(edited).toMatchObject({ dueDate: due, emailTrace: identical.emailTrace });
        expect(sendMail).toHaveBeenCalledTimes(2);

        jest.setSystemTime(new Date('2030-01-09T17:00:00Z'));
        await expect(send()).rejects.toMatchObject({ status: 503 });
        expect(await read()).toMatchObject({
          dueDate: due,
          emailTrace: { outcome: 'FAILED', lastSuccessAt: identicalAt },
        });

        // Le 10 janvier à 22 h au Québec, déjà le 11 en UTC.
        const acceptedAt = '2030-01-11T03:00:00.000Z';
        jest.setSystemTime(new Date(acceptedAt));
        await send();
        const expected = paymentTermDays === null ? due : '2030-02-09T00:00:00.000Z';
        const reopened = await read();
        expect(reopened.emailTrace).toMatchObject({
          outcome: 'SUCCEEDED',
          lastSuccessAt: acceptedAt,
        });
        expect([reopened.dueDate, pdfDue()]).toEqual([
          expected,
          'Échéance : ' + expected.slice(0, 10),
        ]);

        jest.setSystemTime(new Date('2030-01-15T15:00:00Z'));
        await send();
        expect((await read()).dueDate).toBe(expected);
        expect(pdfDue()).toBe('Échéance : ' + expected.slice(0, 10));
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([30, null])(
    'conserve les preuves jusqu’au renvoi du carburant accepté (délai %s)',
    async (paymentTermDays) => {
      const realPdf = new InvoicePdfService();
      const project = await db.project.create({
        data: {
          companyId: clientId,
          name: 'Chantier fictif 188',
          invoices: { connect: { id: invoiceId } },
          hourlyRateCents: 12500,
          doubleTripEnabled: true,
          doubleTripRateBps: 2000,
          doubleTripRateChanges: {
            create: { effectiveFrom: new Date('2026-12-17'), rateBps: 2500 },
          },
        },
      });
      const read = () => invoices.findById(invoiceId, { includeStatusHistory: true });
      const send = (dto: typeof firstEmail | typeof nextEmail) =>
        mailing.sendInvoice(invoiceId, dto, realPdf, issuer, mail, sender);
      const pdfRows = () =>
        firstPageTextRows(sendMail.mock.calls.at(-1)![0].attachments[0].content);
      const workDate = '2026-12-17';
      jest.useFakeTimers({
        now: new Date('2029-12-21T15:00:00Z'),
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      try {
        const draft = await invoices.update(invoiceId, {
          expectedUpdatedAt: (await read()).updatedAt,
          projectId: project.id,
          issueDate: '2029-12-21',
          dueDate: dueDate.toISOString(),
          paymentTermDays,
          lines: ['A', 'B'].map((truck, i) => ({
            description: 'Intervention ' + truck,
            quantity: 9,
            unitPriceCents: 12500,
            workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
            workTicket: { truck, workDate: i ? workDate : '2026-12-16', number: '0188-' + truck },
            doubleTrip: { minutes: 150, expectedRateBps: i ? 2500 : 2000 },
          })),
        });
        sendMail
          .mockResolvedValueOnce({ accepted: [firstEmail.to] })
          .mockRejectedValueOnce(smtpRejection())
          .mockResolvedValueOnce({ accepted: [nextEmail.to] });
        await send({ ...firstEmail, expectedFirstSendUpdatedAt: draft.updatedAt });
        const sent = await read();
        expect(sent.subtotalCents).toBe(239063);
        expect(sent.reference).toBeTruthy();
        expect(pdfRows()).toContainEqual(['Sous-total', '2 390,63 $']);
        const before = await mailing.previewResend(invoiceId, realPdf, issuer);
        await db.project.update({
          where: { id: project.id },
          data: {
            hourlyRateCents: 20000,
            doubleTripRateChanges: {
              create: { effectiveFrom: new Date('2026-12-18'), rateBps: 4000 },
            },
          },
        });
        const correction = { expectedUpdatedAt: sent.updatedAt, workDate, rateBps: 1800 };
        await invoices.correctFuel(invoiceId, correction);
        const saved = await read();
        expect(saved).toMatchObject({
          subtotalCents: 259313,
          reference: sent.reference,
          dueDate: sent.dueDate,
          emailTrace: sent.emailTrace,
          statusHistory: sent.statusHistory,
          projectId: project.id,
        });
        expect(saved.lines).toEqual([sent.lines[0], { ...sent.lines[1], fuelAmountCents: 20250 }]);
        expect(sendMail).toHaveBeenCalledTimes(1);
        await expect(
          mailing.sendInvoice(
            invoiceId,
            { ...nextEmail, resendPreview: before.version },
            realPdf,
            issuer,
            mail,
            sender,
          ),
        ).rejects.toMatchObject({ status: 409 });
        expect(sendMail).toHaveBeenCalledTimes(1);

        jest.setSystemTime(new Date('2030-01-09T17:00:00Z'));
        await expect(send(nextEmail)).rejects.toMatchObject({ status: 503 });
        expect(await read()).toMatchObject({
          dueDate: sent.dueDate,
          emailTrace: { outcome: 'FAILED', lastSuccessAt: sent.emailTrace!.lastSuccessAt },
        });
        const acceptedAt = '2030-01-11T03:00:00.000Z'; // 10 janvier au Québec
        jest.setSystemTime(new Date(acceptedAt));
        const preview = await mailing.previewResend(invoiceId, realPdf, issuer);
        await mailing.sendInvoice(
          invoiceId,
          { ...nextEmail, resendPreview: preview.version },
          realPdf,
          issuer,
          mail,
          sender,
        );
        const expected = paymentTermDays === null ? sent.dueDate! : '2030-02-09T00:00:00.000Z';
        expect(await read()).toMatchObject({
          reference: sent.reference,
          dueDate: expected,
          emailTrace: { outcome: 'SUCCEEDED', lastSuccessAt: acceptedAt },
        });
        expect(sendMail).toHaveBeenCalledTimes(3);
        expect(pdfDue()).toBe('Échéance : ' + expected.slice(0, 10));
        const rows = pdfRows();
        expect(rows).toEqual(firstPageTextRows(preview.buffer));
        expect(rows).toContainEqual(['Sous-total', '2 593,13 $']);
        expect(
          rows.filter(([label]) => /^(Voyage en double|Surcharge carburant)/.test(label!)),
        ).toEqual([
          ['Voyage en double · A · 2026-12-16', '2 h 30', '20 %', '62,50 $'],
          ['Voyage en double · B · 2026-12-17', '2 h 30', '25 %', '78,13 $'],
          ['Surcharge carburant · B · 2026-12-17', '18 %', '202,50 $'],
        ]);
      } finally {
        jest.useRealTimers();
        await db.project.delete({ where: { id: project.id } });
      }
    },
  );

  describe('Renvoi corrigé après modification du montant', () => {
    const line = { description: 'Heures', quantity: 1, unitPriceCents: 10000 };
    const due = dueDate.toISOString();
    let controller: InvoicesController;
    const read = () => controller.findOne(invoiceId);
    const resend = () => controller.send(invoiceId, nextEmail, sender);

    beforeEach(async () => {
      controller = new InvoicesController(invoices, mailing, issuer, new InvoicePdfService(), mail);
      await controller.update(invoiceId, {
        expectedUpdatedAt: (await read()).updatedAt,
        issueDate: '2029-12-21',
        dueDate: due,
        paymentTermDays: 30,
        lines: [line],
      });
      sendMail
        .mockResolvedValueOnce({ accepted: [firstEmail.to] })
        .mockResolvedValue({ accepted: [nextEmail.to] });
      jest.useFakeTimers({
        now: new Date('2029-12-21T15:00:00Z'),
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      firstEmail.expectedFirstSendUpdatedAt = (await read()).updatedAt;
      await controller.send(invoiceId, firstEmail, sender);
      const sent = await read();
      const corrected = await controller.update(invoiceId, {
        expectedUpdatedAt: sent.updatedAt,
        dueDate: due,
        lines: [{ ...line, quantity: 2 }],
      });
      expect(corrected.totalCents).toBeGreaterThan(sent.totalCents);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const preview = () => mailing.previewResend(invoiceId, new InvoicePdfService(), issuer);

    it('bloque le rappel avant et après un refus 550, puis autorise le nouveau montant accepté', async () => {
      const remind = () => controller.remind(invoiceId, emailFields);
      const trace = () => db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
      const blocked = async (calls: number) => {
        const before = await read();
        const proof = await trace();
        expect(before).toMatchObject({ reminderRequiresResend: true, dueDate: due });
        expect(proof.lastSuccessTotalCents).toBe(11498);
        await expect(remind()).rejects.toMatchObject({
          status: 400,
          response: {
            code: 'INVOICE_REMINDER_INELIGIBLE',
            message: expect.stringMatching(/montant a changé.*Renvoyez la facture corrigée/),
          },
        });
        expect(sendMail).toHaveBeenCalledTimes(calls);
        expect(await read()).toEqual(before);
        expect(await trace()).toEqual(proof);
      };

      jest.setSystemTime(new Date('2030-01-21T15:00:00Z'));
      await blocked(1);
      sendMail.mockRejectedValueOnce(smtpRejection());
      await expect(resend()).rejects.toMatchObject({ status: 503 });
      expect((await trace()).outcome).toBe('FAILED');
      await blocked(2);

      await resend();
      const corrected = await read();
      const proof = await trace();
      expect(corrected.reminderRequiresResend).toBeFalsy();
      expect(proof.lastSuccessTotalCents).toBe(corrected.totalCents);
      const now = '2030-02-21T15:00:00.000Z';
      jest.setSystemTime(new Date(now));
      await expect(remind()).resolves.toEqual({ sent: true });
      expect(sendMail).toHaveBeenCalledTimes(4);
      expect(pdfDue()).toBe('Échéance : 2030-02-20');
      expect(await trace()).toEqual(proof);
      expect(await read()).toEqual({ ...corrected, lastReminderSentAt: now });
    });

    it('conserve le rappel historique si le total accepté est inconnu', async () => {
      await db.invoiceEmailTrace.update({
        where: { invoiceId },
        data: { lastSuccessTotalCents: null },
      });
      expect((await read()).reminderRequiresResend).toBeFalsy();
      await expect(
        controller.remind(invoiceId, { ...emailFields, expectedReminderTotalCents: 11498 }),
      ).resolves.toEqual({ sent: true });
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it('prévisualise le PDF du renvoi sans publier son échéance ni réserver un envoi', async () => {
      jest.setSystemTime(new Date('2030-01-11T03:00:00Z')); // 10 janvier au Québec
      const before = await read();
      const { buffer, version } = await preview();
      expect(pdfDue(buffer)).toBe('Échéance : 2030-02-09');
      expect(await read()).toEqual(before);
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
      expect(sendMail).toHaveBeenCalledTimes(1);
      await controller.send(invoiceId, { ...nextEmail, resendPreview: version }, sender);
      expect(pdfDue()).toBe(pdfDue(buffer));
      expect((await read()).dueDate).toBe('2030-02-09T00:00:00.000Z');
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it.each(['jour', 'montant'])(
      'refuse un aperçu périmé après changement de %s',
      async (change) => {
        jest.setSystemTime(new Date('2030-01-11T03:00:00Z'));
        const { version } = await preview();
        if (change === 'jour') {
          jest.setSystemTime(new Date('2030-01-11T05:00:00Z'));
        } else {
          await controller.update(invoiceId, {
            expectedUpdatedAt: (await read()).updatedAt,
            dueDate: due,
            lines: [{ ...line, quantity: 3 }],
          });
        }
        const before = await read();
        await expect(
          controller.send(invoiceId, { ...nextEmail, resendPreview: version }, sender),
        ).rejects.toMatchObject({
          status: 409,
          response: { code: 'INVOICE_RESEND_PREVIEW_STALE' },
        });
        expect(await read()).toEqual(before);
        expect(sendMail).toHaveBeenCalledTimes(1);
        const fresh = await preview();
        await controller.send(invoiceId, { ...nextEmail, resendPreview: fresh.version }, sender);
        expect(pdfDue()).toBe(pdfDue(fresh.buffer));
        expect(sendMail).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['identique', 'date manuelle'])(
      'invalide le PDF à minuit au Québec quand le paiement devient en retard (%s)',
      async (kind) => {
        await controller.update(invoiceId, {
          expectedUpdatedAt: (await read()).updatedAt,
          dueDate: due,
          ...(kind === 'identique' ? { lines: [line] } : { paymentTermDays: null }),
        });
        const before = await read();
        const late = (buffer: Buffer) =>
          firstPageTextRows(buffer).flat().includes('PAIEMENT EN RETARD');
        jest.setSystemTime(new Date('2030-01-21T04:59:59Z'));
        const initial = await preview();
        expect(pdfDue(initial.buffer)).toBe('Échéance : 2030-01-20');
        expect(late(initial.buffer)).toBe(false);
        jest.setSystemTime(new Date('2030-01-21T05:00:00Z'));
        await expect(
          controller.send(invoiceId, { ...nextEmail, resendPreview: initial.version }, sender),
        ).rejects.toMatchObject({
          status: 409,
          response: { code: 'INVOICE_RESEND_PREVIEW_STALE' },
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(await read()).toEqual(before);
        const fresh = await preview();
        expect(late(fresh.buffer)).toBe(true);
        expect(fresh.version).not.toBe(initial.version);
        jest.setSystemTime(new Date('2030-01-22T05:00:00Z'));
        await controller.send(invoiceId, { ...nextEmail, resendPreview: fresh.version }, sender);
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect(late(sendMail.mock.calls[1]![0].attachments[0].content)).toBe(true);
        expect(pdfDue()).toBe(pdfDue(fresh.buffer));
        expect((await read()).dueDate).toBe(due);
      },
    );

    function interruptedSend(failure: 'rang' | 'trace' | 'preuve') {
      const interrupted = db.$extends({
        query: {
          invoiceEmailReservation: {
            async update({ args, query }) {
              if (failure === 'preuve' && args.data.acceptedAt)
                throw new Error('Preuve indisponible');
              return query(args);
            },
            async delete({ args, query }) {
              const result = await query(args);
              if (failure === 'trace') throw new Error('Annulation avant validation de la trace');
              return result;
            },
          },
          async $queryRaw({ args, query }) {
            if (
              failure === 'rang' &&
              args.strings.join(' ').includes("nextval('invoice_email_attempt_order_seq')")
            ) {
              throw new Error('Classement indisponible');
            }
            return query(args);
          },
        },
      });
      const service = new InvoiceMailingService(
        { client: interrupted } as PrismaService,
        numbering,
      );
      return new InvoicesController(invoices, service, issuer, new InvoicePdfService(), mail).send(
        invoiceId,
        nextEmail,
        sender,
      );
    }

    it.each(['rang', 'trace'] as const)(
      'reprend une acceptation après panne de %s sans deuxième remise au transport',
      async (failure) => {
        const corrected = await read();
        const acceptedAt = '2030-01-10T17:00:00.000Z';
        jest.setSystemTime(new Date(acceptedAt));
        await expect(interruptedSend(failure)).rejects.toMatchObject({
          status: 503,
          response: { code: 'INVOICE_RESEND_FINALIZATION_PENDING' },
        });
        expect(pdfDue()).toBe('Échéance : 2030-02-09');
        expect(await read()).toMatchObject({ dueDate: due, emailTrace: corrected.emailTrace });
        const saved = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
        expect(saved.acceptedAt?.toISOString()).toBe(acceptedAt);
        expect(saved.acceptedAttemptOrder === null).toBe(failure === 'rang');
        jest.setSystemTime(new Date('2030-01-15T15:00:00Z'));
        await controller.update(invoiceId, {
          expectedUpdatedAt: corrected.updatedAt,
          notes: 'Après acceptation',
        });
        const pool = new PrismaClient();
        try {
          const retry = new InvoiceMailingService({ client: pool } as PrismaService, numbering);
          const restarted = new InvoicesController(invoices, retry, issuer, pdf, mail);
          const other = { ...nextEmail, to: 'nouveau@example.test', subject: 'Nouvel objet' };
          await expect(restarted.send(invoiceId, other, sender)).rejects.toMatchObject({
            status: 409,
            response: { code: 'INVOICE_PREVIOUS_RESEND_PENDING' },
          });
          expect(await read()).toMatchObject({
            dueDate: due,
            emailTrace: corrected.emailTrace,
            resendFinalizationPending: true,
          });
          expect(sendMail).toHaveBeenCalledTimes(2);
          await restarted.finalizeResend(invoiceId);
        } finally {
          await pool.$disconnect();
        }
        const reopened = await read();
        expect(reopened).toMatchObject({
          dueDate: '2030-02-09T00:00:00.000Z',
          notes: 'Après acceptation',
          emailTrace: {
            outcome: 'SUCCEEDED',
            lastSuccessAt: acceptedAt,
            recipients: [nextEmail.to],
            subject: nextEmail.subject,
          },
        });
        const trace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
        expect(trace.lastSuccessTotalCents).toBe(corrected.totalCents);
        if (saved.acceptedAttemptOrder !== null)
          expect(trace.lastSuccessOrder).toBe(saved.acceptedAttemptOrder);
        expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
        expect(sendMail).toHaveBeenCalledTimes(2);
      },
    );

    it('ne déduit aucune acceptation au redémarrage quand la preuve du renvoi manque', async () => {
      const before = await read();
      jest.setSystemTime(new Date('2030-01-10T17:00:00Z'));
      await expect(interruptedSend('preuve')).rejects.toMatchObject({
        status: 503,
        response: { code: 'INVOICE_RESEND_ACCEPTANCE_NOT_SAVED' },
      });
      expect(pdfDue()).toBe('Échéance : 2030-02-09');
      await expect(controller.finalizeResend(invoiceId)).rejects.toMatchObject({ status: 409 });
      await expect(resend()).rejects.toMatchObject({ status: 503, message: 'Envoi déjà en cours' });
      expect((await read()).resendFinalizationPending).toBeFalsy();
      expect(await read()).toMatchObject({ dueDate: due, emailTrace: before.emailTrace });
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it.each(['date manuelle', 'montant', 'PAYEE', 'ANNULEE'])(
      'finalise une seule fois et préserve la modification avant reprise (%s)',
      async (change) => {
        jest.setSystemTime(new Date('2030-01-10T17:00:00Z'));
        await expect(interruptedSend('trace')).rejects.toMatchObject({ status: 503 });
        const { updatedAt, totalCents, resendFinalizationPending } = await read();
        expect(resendFinalizationPending).toBe(true);
        jest.setSystemTime(new Date('2030-01-15T15:00:00Z'));
        if (change === 'ANNULEE') {
          await controller.cancel(invoiceId, sender);
        } else if (change === 'PAYEE') {
          await controller.recordPayment(
            invoiceId,
            {
              amountCents: totalCents,
              paidAt: '2030-01-10',
              paymentMethod: 'CHEQUE',
            },
            sender,
          );
        } else {
          await controller.update(invoiceId, {
            expectedUpdatedAt: updatedAt,
            ...(change === 'montant'
              ? { dueDate: due, lines: [{ ...line, quantity: 3 }] }
              : { dueDate: '2030-03-12', paymentTermDays: null }),
          });
        }
        const saved = await read();
        await controller.finalizeResend(invoiceId);
        await expect(controller.finalizeResend(invoiceId)).rejects.toMatchObject({ status: 409 });
        const reopened = await read();
        expect(reopened.resendFinalizationPending).toBeFalsy();
        expect(reopened).toMatchObject({
          status: saved.status,
          dueDate: saved.dueDate,
          totalCents: saved.totalCents,
          emailTrace: { outcome: 'SUCCEEDED', lastSuccessAt: '2030-01-10T17:00:00.000Z' },
        });
        const trace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
        expect(trace.lastSuccessTotalCents).toBe(totalCents);
        expect(sendMail).toHaveBeenCalledTimes(2);
      },
    );

    async function sendDuring(change: (invoice: Invoice) => Promise<Invoice>) {
      const corrected = await read();
      const entered = gate();
      const accept = gate();
      sendMail.mockImplementationOnce(async () => {
        entered.open();
        await accept.waiting;
        return { accepted: [nextEmail.to] };
      });
      const acceptedAt = '2030-01-10T17:00:00.000Z';
      jest.setSystemTime(new Date(acceptedAt));
      const pending = resend();
      try {
        await Promise.race([entered.waiting, pending]);
        expect(pdfDue()).toBe('Échéance : 2030-02-09');
        const saved = await change(corrected);
        expect(saved.updatedAt).not.toBe(corrected.updatedAt);
        expect(saved.emailTrace).toEqual(corrected.emailTrace);
      } finally {
        accept.open();
        await pending;
      }
      const reopened = await read();
      expect(reopened.emailTrace).toMatchObject({
        outcome: 'SUCCEEDED',
        lastSuccessAt: acceptedAt,
      });
      const trace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
      expect(trace.lastSuccessTotalCents).toBe(corrected.totalCents);
      expect(trace.lastSuccessOrder).toBe(trace.attemptOrder);
      return reopened;
    }

    it.each([
      ['notes', '2030-02-09'],
      ['date manuelle', '2030-03-12'],
      ['date manuelle au même jour', '2030-01-20'],
    ])(
      'respecte la sauvegarde concurrente (%s) puis le renvoi identique',
      async (change, expected) => {
        const reopened = await sendDuring(({ updatedAt }) =>
          controller.update(invoiceId, {
            expectedUpdatedAt: updatedAt,
            notes: 'Note du second onglet',
            ...(change !== 'notes' && { dueDate: expected, paymentTermDays: null }),
          }),
        );
        expect(reopened.notes).toBe('Note du second onglet');
        jest.setSystemTime(new Date('2030-01-15T15:00:00Z'));
        await resend();
        expect(sendMail).toHaveBeenCalledTimes(3);
        expect([reopened.dueDate, (await read()).dueDate, pdfDue()]).toEqual([
          expected + 'T00:00:00.000Z',
          expected + 'T00:00:00.000Z',
          'Échéance : ' + expected,
        ]);
      },
    );

    it('conserve le montant transmis comme référence si la quantité change encore', async () => {
      const reopened = await sendDuring(({ updatedAt }) =>
        controller.update(invoiceId, {
          expectedUpdatedAt: updatedAt,
          dueDate: due,
          lines: [{ ...line, quantity: 3 }],
        }),
      );
      expect(reopened.dueDate).toBe(due);
      jest.setSystemTime(new Date('2030-01-15T15:00:00Z'));
      await resend();
      expect((await read()).dueDate).toBe('2030-02-14T00:00:00.000Z');
      expect(pdfDue()).toBe('Échéance : 2030-02-14');
    });

    it.each(['PAYEE', 'ANNULEE'])('préserve le statut %s et l’échéance', async (status) => {
      const reopened = await sendDuring(({ totalCents }) =>
        status === 'ANNULEE'
          ? controller.cancel(invoiceId, sender)
          : controller.recordPayment(
              invoiceId,
              {
                amountCents: totalCents,
                paidAt: '2030-01-10',
                paymentMethod: 'CHEQUE',
              },
              sender,
            ),
      );
      expect(reopened).toMatchObject({ status, dueDate: due });
    });
  });

  it.each(['demo', 'production'])('route la facture et le rappel en mode %s', async (mode) => {
    const box = 'capture@example.test';
    const expected = mode === 'demo' ? box : firstEmail.to;
    mail = configuredMail(mode, box);
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    // En démo, même une réponse contradictoire du transport ne doit pas élargir la trace.
    sendMail.mockResolvedValue({ accepted: [expected] });
    if (mode === 'demo') {
      sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to, box] });
    }
    await controller.send(invoiceId, firstEmail, sender);
    const trace = (await controller.findOne(invoiceId)).emailTrace;
    const history = await readHistory();
    expect(trace).toMatchObject({ recipients: [expected], outcome: 'SUCCEEDED' });
    await controller.remind(invoiceId, firstEmail);
    expect(sendMail).toHaveBeenCalledTimes(2);
    for (const [message] of sendMail.mock.calls) {
      expect(message.to).toBe(expected);
      if (mode === 'demo') expect(message.envelope.to).toEqual([box]);
      expect(message).not.toHaveProperty('cc');
      expect(message).not.toHaveProperty('bcc');
    }
    expect((await controller.findOne(invoiceId)).emailTrace).toEqual(trace);
    expect(await readHistory()).toEqual(history);
  });

  it('refuse un rappel sans le bon associé même si une autre pièce porte le même nom', async () => {
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
    const line = await db.invoiceLine.create({
      data: {
        invoiceId,
        description: 'Transport',
        quantity: 1,
        unitPriceCents: 10000,
        amountCents: 10000,
        workTruck: 'B',
        workDate: new Date('2026-12-11'),
        workTicketNumber: '0142',
      },
    });
    const attach = (storedName: string) =>
      db.invoiceAttachment.create({
        data: { invoiceId, storedName, fileName: '0142.pdf', sizeBytes: 10, mimeType: 'application/pdf' },
      });
    const admin = await attach('admin.pdf');
    await controller.send(invoiceId, firstEmail, sender);
    sendMail.mockClear();

    const expectBlocked = async () => {
      const before = await controller.findOne(invoiceId);
      await expect(
        controller.remind(invoiceId, { ...firstEmail, attachmentIds: [admin.id] }),
      ).rejects.toThrow('Camion B — 2026-12-11');
      expect(sendMail).not.toHaveBeenCalled();
      expect(await controller.findOne(invoiceId)).toEqual(before);
    };
    await expectBlocked();
    const ticket = await attach('bon.pdf');
    await db.invoiceLine.update({ where: { id: line.id }, data: { workAttachmentId: ticket.id } });
    await expectBlocked();
    await controller.remind(invoiceId, { ...firstEmail, attachmentIds: [ticket.id] });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0].attachments[1].path).toBe(attachmentAbsPath('bon.pdf'));
  });

  it.each(['avant le POST', 'pendant le rendu'] as const)(
    'refuse le texte historique si le premier renvoi est accepté %s',
    async (when) => {
      const renderer = new InvoicePdfService();
      const controller = new InvoicesController(invoices, mailing, issuer, renderer, mail);
      const due = '2020-01-31T00:00:00.000Z';
      await db.invoice.update({
        where: { id: invoiceId },
        data: {
          status: 'ENVOYEE',
          reference: 'HIST-' + invoiceId,
          issueDate: new Date('2020-01-01'),
          dueDate: new Date(due),
        },
      });
      const read = () => controller.findOne(invoiceId);
      const opened = await read();
      expect(opened.emailTrace).toBeNull();
      const reminder = {
        ...emailFields,
        subject: 'Rappel',
        body: 'Montant initial : 114,98 $',
        expectedReminderTotalCents: opened.totalCents,
      };
      await controller.update(invoiceId, {
        expectedUpdatedAt: opened.updatedAt,
        dueDate: due,
        lines: [{ description: 'Transport', quantity: 2, unitPriceCents: 10000 }],
      });
      sendMail.mockResolvedValue({ accepted: [nextEmail.to] });
      let accepted!: Invoice;
      const resend = async () => {
        await controller.send(invoiceId, nextEmail, sender);
        accepted = await read();
        expect(accepted).toMatchObject({
          totalCents: 22995,
          dueDate: due,
          emailTrace: { outcome: 'SUCCEEDED' },
          lastReminderSentAt: null,
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(sendMail.mock.calls[0][0].subject).toBe(nextEmail.subject);
        sendMail.mockClear();
      };
      if (when === 'avant le POST') {
        await resend();
      } else {
        // Le PDF est déjà corrigé. Seul le montant du texte saisi est périmé.
        const render = renderer.generate.bind(renderer);
        jest.spyOn(renderer, 'generate').mockImplementationOnce(async (...args) => {
          const buffer = await render(...args);
          expect(firstPageTextRows(buffer).flat()).toContain('229,95 $');
          await resend();
          return buffer;
        });
      }
      await expect(controller.remind(invoiceId, reminder)).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'INVOICE_REMINDER_INELIGIBLE',
          message: expect.stringMatching(/montant a changé.*rouvrez le rappel/),
        },
      });
      expect(sendMail).not.toHaveBeenCalled();
      expect(await read()).toEqual(accepted);
      await expect(
        controller.remind(invoiceId, { ...emailFields, expectedReminderTotalCents: 22995 }),
      ).resolves.toEqual({ sent: true });
      expect(sendMail).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'écarte le rappel préparé avant une correction concurrente (renvoi accepté : %s)',
    async (accepted) => {
      const renderer = new InvoicePdfService();
      const controller = new InvoicesController(invoices, mailing, issuer, renderer, mail);
      const read = () => controller.findOne(invoiceId);
      sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
      await controller.send(invoiceId, firstEmail, sender);
      const before = await read();
      const reminder = { ...emailFields, subject: 'Rappel' };
      const render = renderer.generate.bind(renderer);
      const ready = gate();
      const resume = gate();
      let prepared!: Buffer;
      jest.spyOn(renderer, 'generate').mockImplementationOnce(async (...args) => {
        prepared = await render(...args);
        ready.open();
        await resume.waiting;
        return prepared;
      });
      const pending = controller.remind(invoiceId, reminder);
      let changed!: Invoice;
      try {
        await ready.waiting;
        expect(firstPageTextRows(prepared).flat()).toContain('114,98 $');
        await controller.update(invoiceId, {
          expectedUpdatedAt: before.updatedAt,
          dueDate: dueDate.toISOString(),
          lines: [{ description: 'Transport', quantity: 2, unitPriceCents: 10000 }],
        });
        if (accepted) await controller.send(invoiceId, nextEmail, sender);
        changed = await read();
        expect(changed.totalCents).toBe(22995);
        const proof = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
        expect(proof.lastSuccessTotalCents).toBe(accepted ? 22995 : 11498);
      } finally {
        resume.open();
      }
      await expect(pending).rejects.toMatchObject({
        status: 400,
        response: {
          code: 'INVOICE_REMINDER_INELIGIBLE',
          message: expect.stringMatching(accepted ? /rouvrez le rappel/ : /facture corrigée/),
        },
      });
      // Un ancien composeur peut aussi soumettre son texte après la fin du renvoi.
      await expect(
        controller.remind(invoiceId, {
          ...reminder,
          expectedReminderTotalCents: before.totalCents,
          body: 'Montant initial : 114,98 $',
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(sendMail).toHaveBeenCalledTimes(accepted ? 2 : 1);
      expect(await read()).toEqual(changed);
    },
  );

  it.each([
    ['PAYEE', /déjà payée/],
    ['ANNULEE', /annulée/],
    ['SOLDE_NUL', /aucun solde à payer/],
  ] as const)('refuse le rappel si le PDF devient caduc (%s)', async (change, reason) => {
    const renderer = new InvoicePdfService();
    const controller = new InvoicesController(invoices, mailing, issuer, renderer, mail);
    const read = () => controller.findOne(invoiceId);
    const remind = () => controller.remind(invoiceId, { ...firstEmail, subject: 'Rappel' });
    sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
    await controller.send(invoiceId, firstEmail, sender);
    // Isoler le paiement des exports CSV des factures actives exécutés en parallèle.
    if (change === 'PAYEE') await invoices.archive(invoiceId);
    await remind();
    const before = await read();
    expect(before.lastReminderSentAt).not.toBeNull();
    sendMail.mockClear();

    // Terminer la transition et la relire avant de rendre le PDF au service d’envoi.
    const render = renderer.generate.bind(renderer);
    let changed!: Invoice;
    const generate = jest.spyOn(renderer, 'generate').mockImplementationOnce(async (...args) => {
      const buffer = await render(...args);
      if (change === 'PAYEE') {
        await controller.recordPayment(
          invoiceId,
          { amountCents: before.totalCents, paidAt: '2030-01-21', paymentMethod: 'CHEQUE' },
          sender,
        );
      } else if (change === 'ANNULEE') {
        await controller.cancel(invoiceId, sender);
      } else {
        await controller.update(invoiceId, {
          expectedUpdatedAt: before.updatedAt,
          dueDate: dueDate.toISOString(),
          lines: [{ description: 'Transport offert', quantity: 1, unitPriceCents: 0 }],
        });
      }
      changed = await read();
      return buffer;
    });

    const refusal = {
      status: 400,
      response: { code: 'INVOICE_REMINDER_INELIGIBLE', message: expect.stringMatching(reason) },
    };
    await expect(remind()).rejects.toMatchObject(refusal);
    expect(changed).toMatchObject({
      status: change === 'SOLDE_NUL' ? 'ENVOYEE' : change,
      reference: before.reference,
      dueDate: before.dueDate,
      emailTrace: before.emailTrace,
      lastReminderSentAt: before.lastReminderSentAt,
    });
    // Un second clic doit être refusé dès la lecture initiale, sans nouveau rendu.
    await expect(remind()).rejects.toMatchObject(refusal);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(sendMail).not.toHaveBeenCalled();
    expect(await read()).toEqual(changed);
  });

  describe('Rappel après acceptation du relais', () => {
    const t2 = '2030-01-08T17:00:00.000Z';
    const read = () => invoices.findById(invoiceId, { includeStatusHistory: true });
    const remind = (service = mailing) =>
      service.sendReminder(invoiceId, firstEmail, pdf, issuer, mail);

    beforeEach(async () => {
      sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
      await mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
      jest.useFakeTimers({
        now: new Date('2030-01-05T16:00:00Z'),
        doNotFake: ['nextTick', 'setImmediate', 'setTimeout'],
      });
      sendMail.mockClear();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    function interceptUpdate(write: (execute: () => Promise<number>) => Promise<number>) {
      const client = db.$extends({
        query: {
          async $executeRaw({ args, query }) {
            if (
              args.strings.join(' ').includes('SET "lastReminderSentAt"') &&
              args.values.includes(invoiceId)
            ) {
              return write(() => query(args));
            }
            return query(args);
          },
        },
      });
      return new InvoiceMailingService({ client } as PrismaService, numbering);
    }

    it.each(['avant SQL', 'zéro ligne', 'après SQL'])(
      'signale la trace incertaine sans renvoi (%s)',
      async (failure) => {
        await expect(remind()).resolves.toEqual({ sent: true });
        sendMail.mockClear();
        jest.setSystemTime(new Date(t2));
        const before = await read();
        const write = jest.fn(async (execute: () => Promise<number>) => {
          if (failure === 'zéro ligne') return 0;
          if (failure === 'après SQL') await execute();
          throw new Error('Erreur SQL interne fictive');
        });
        await expect(remind(interceptUpdate(write))).rejects.toMatchObject({
          status: 503,
          response: {
            code: 'INVOICE_REMINDER_TRACE_UNCONFIRMED',
            message:
              'Rappel accepté par le relais. Enregistrement à vérifier. Ne le renvoyez pas avant vérification.',
          },
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledTimes(1);
        const { pendingReminder, ...current } = await read();
        expect(current).toEqual({
          ...before,
          lastReminderSentAt: failure === 'après SQL' ? t2 : before.lastReminderSentAt,
        });
        if (failure === 'après SQL') {
          // Le COMMIT a réussi : date et levée de la protection sont indissociables.
          expect(pendingReminder).toBeUndefined();
          return;
        }
        expect(pendingReminder).toEqual({ id: expect.any(String), startedAt: expect.any(String) });
        await expect(remind()).rejects.toMatchObject({ status: 409 });
        expect(sendMail).toHaveBeenCalledTimes(1);
        await mailing.verifyReminder(invoiceId, pendingReminder!.id, sender.id);
        expect(await read()).toEqual(before);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(await db.invoiceReminderCheck.findUnique({ where: { id: pendingReminder!.id } }))
          .toMatchObject({ invoiceId, verifiedById: sender.id, verifiedAt: expect.any(Date) });

        jest.setSystemTime(new Date('2030-01-09T17:00:00.000Z'));
        await expect(remind()).resolves.toEqual({ sent: true });
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect(await read()).toEqual({ ...before, lastReminderSentAt: new Date().toISOString() });
      },
    );

    it('préserve la vérification humaine quand la finalisation SQL reprend après une déconnexion', async () => {
      await remind();
      const t1 = await read();
      sendMail.mockClear();
      jest.setSystemTime(new Date(t2));

      const audit = () =>
        db.invoiceReminderCheck.findMany({
          where: { invoiceId },
          select: { id: true, verifiedAt: true, verifiedById: true },
        });
      let lateWrite: Promise<number> | undefined;
      const verified = await db.$transaction(async (tx) => {
        // Bloquer l’UPDATE de la facture sans empêcher l’insertion de la garde (clé étrangère).
        const [blocker] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM "invoices" WHERE "id" = ${invoiceId} FOR NO KEY UPDATE
        `;
        let blocked = false;
        const service = interceptUpdate(async (execute) => {
          // Seul le client perd la réponse. PostgreSQL poursuit la requête réelle.
          lateWrite = Promise.resolve(execute());
          for (let i = 0; i < 100; i++) {
            const waiting = await db.$queryRaw<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity
              WHERE datname = current_database() AND usename = current_user
                AND wait_event_type = 'Lock' AND ${blocker.pid} = ANY(pg_blocking_pids(pid))
                AND query LIKE '%SET "lastReminderSentAt"%'
            `;
            if (waiting.length === 1) {
              blocked = true;
              break;
            }
          }
          throw new Error('Connexion interrompue');
        });

        await expect(remind(service)).rejects.toMatchObject({
          status: 503,
          response: { code: 'INVOICE_REMINDER_TRACE_UNCONFIRMED' },
        });
        expect(blocked).toBe(true);
        const { pendingReminder, ...unchanged } = await read();
        expect(unchanged).toEqual(t1);
        const id = pendingReminder!.id;
        await mailing.verifyReminder(invoiceId, id, sender.id);
        const proof = await audit();
        expect(proof).toEqual([{ id, verifiedAt: expect.any(Date), verifiedById: sender.id }]);
        return proof;
      });

      const deleted = await lateWrite;
      expect(await audit()).toEqual(verified);
      expect(deleted).toBe(0);
      expect(await read()).toEqual({ ...t1, lastReminderSentAt: t2 });
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('n’appelle pas le transport si la protection ne peut pas être enregistrée', async () => {
      const before = await read();
      let attemptId = '';
      const client = db.$extends({
        query: {
          invoiceReminderCheck: {
            async createMany({ args }) {
              const data = Array.isArray(args.data) ? args.data[0] : args.data;
              attemptId = data.id;
              throw new Error('Écriture indisponible');
            },
          },
        },
      });
      const service = new InvoiceMailingService({ client } as PrismaService, numbering);
      await expect(remind(service)).rejects.toMatchObject({
        status: 503,
        response: { code: 'INVOICE_REMINDER_NOT_ATTEMPTED' },
      });
      expect(sendMail).not.toHaveBeenCalled();
      expect(await read()).toEqual(before);
      // Ici seul le test sait que la création simulée ne sera jamais validée.
      expect(attemptId).toBeTruthy();
      await rm(`storage/reminder-locks/${attemptId}`);
    });

    it('permet de vérifier une garde validée après l’erreur client et une lecture négative', async () => {
      await remind();
      const t1 = await read();
      sendMail.mockClear();
      const writer = new PrismaClient();
      let attemptId = '';
      try {
        // Le client perd la réponse, mais PostgreSQL ne valide la création
        // qu’après le retour du service et la lecture sur une autre session.
        await writer.$transaction(async (tx) => {
          const client = db.$extends({
            query: {
              invoiceReminderCheck: {
                async createMany({ args }) {
                  const data = Array.isArray(args.data) ? args.data[0] : args.data;
                  attemptId = data.id;
                  await tx.invoiceReminderCheck.createMany(args);
                  throw new Error('Connexion interrompue avant confirmation');
                },
              },
            },
          });
          const service = new InvoiceMailingService({ client } as PrismaService, numbering);
          await expect(remind(service)).rejects.toMatchObject({
            status: 503,
            response: { code: 'INVOICE_REMINDER_NOT_ATTEMPTED' },
          });
          expect(await db.invoiceReminderCheck.findUnique({ where: { id: attemptId } })).toBeNull();
          expect(sendMail).not.toHaveBeenCalled();
        });
      } finally {
        await writer.$disconnect();
      }

      const { pendingReminder, ...unchanged } = await read();
      expect(unchanged).toEqual(t1);
      expect(pendingReminder?.id).toBe(attemptId);
      await expect(remind()).rejects.toMatchObject({ status: 409 });
      await mailing.verifyReminder(invoiceId, attemptId, sender.id);
      expect(await read()).toEqual(t1);
      expect(sendMail).not.toHaveBeenCalled();
      await expect(readFile(`storage/reminder-locks/${attemptId}`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('nettoie le témoin si PostgreSQL refuse la clé étrangère de la garde', async () => {
      const before = await read();
      let attemptId = '';
      const client = db.$extends({
        query: {
          invoiceReminderCheck: {
            async createMany({ args, query }) {
              const data = Array.isArray(args.data) ? args.data[0] : args.data;
              attemptId = data.id;
              return query({ ...args, data: [{ ...data, invoiceId: randomUUID() }] });
            },
          },
        },
      });
      const service = new InvoiceMailingService({ client } as PrismaService, numbering);
      await expect(remind(service)).rejects.toMatchObject({
        status: 503,
        response: { code: 'INVOICE_REMINDER_NOT_ATTEMPTED' },
      });
      expect(attemptId).toBeTruthy();
      await expect(readFile(`storage/reminder-locks/${attemptId}`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(sendMail).not.toHaveBeenCalled();
      expect(await read()).toEqual(before);
    });

    it('conserve le refus certain et la garde si sa libération SQL échoue', async () => {
      await remind();
      const t1 = await read();
      sendMail.mockClear().mockRejectedValueOnce(smtpRejection());
      const client = db.$extends({
        query: {
          invoiceReminderCheck: {
            async deleteMany() {
              throw new Error('Libération indisponible');
            },
          },
        },
      });
      const service = new InvoiceMailingService({ client } as PrismaService, numbering);
      await expect(remind(service)).rejects.toMatchObject({
        status: 503,
        response: { code: 'INVOICE_REMINDER_REJECTED' },
      });
      const { pendingReminder, ...unchanged } = await read();
      expect(unchanged).toEqual(t1);
      expect(pendingReminder).toBeDefined();
      await expect(remind()).rejects.toMatchObject({ status: 409 });
      await mailing.verifyReminder(invoiceId, pendingReminder!.id, sender.id);
      expect(await read()).toEqual(t1);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('ne recrée pas un témoin absent pour autoriser la reprise', async () => {
      const attempt = await db.invoiceReminderCheck.create({
        data: { id: randomUUID(), invoiceId },
      });
      const before = await read();
      await expect(mailing.verifyReminder(invoiceId, attempt.id, sender.id))
        .rejects.toMatchObject({ status: 409 });
      await expect(remind()).rejects.toMatchObject({ status: 409 });
      expect(sendMail).not.toHaveBeenCalled();
      expect(await read()).toEqual(before);
    });

    it('bloque une seconde instance et la vérification pendant le transport', async () => {
      const entered = gate();
      const release = gate();
      const other = new PrismaClient();
      const second = new InvoiceMailingService({ client: other } as PrismaService, numbering);
      sendMail.mockImplementationOnce(async () => {
        entered.open();
        await release.waiting;
        return { accepted: [firstEmail.to] };
      });
      const pending = remind();
      try {
        await entered.waiting;
        const { pendingReminder } = await read();
        expect(pendingReminder).toBeDefined();
        await expect(second.verifyReminder(invoiceId, pendingReminder!.id, sender.id))
          .rejects.toMatchObject({ status: 409 });
        await expect(remind(second)).rejects.toMatchObject({ status: 409 });
        expect((await read()).pendingReminder).toEqual(pendingReminder);
        expect(sendMail).toHaveBeenCalledTimes(1);
      } finally {
        release.open();
        await other.$disconnect();
      }
      await expect(pending).resolves.toEqual({ sent: true });
      expect((await read()).pendingReminder).toBeUndefined();
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it.each(['acceptation', 'arrêt brutal', 'fin pendant le rendu concurrent'])(
      'protège le transport dans un autre processus après perte de la session SQL (%s)',
      async (end) => {
        jest.useRealTimers();
        await remind();
        const t1 = await read();
        sendMail.mockClear();
        const child = fork(require.resolve('../../test/reminder-process'), [invoiceId], {
          execArgv: ['--require', require.resolve('tsx/cjs')],
        });
        const exit = once(child, 'exit');
        try {
          expect(await Promise.race([once(child, 'message'), exit])).toEqual(['transport']);
          const { pendingReminder } = await read();
          const verify = () => mailing.verifyReminder(invoiceId, pendingReminder!.id, sender.id);
          // Cibler uniquement le verrou de cette facture fictive dans la base de test.
          expect(await db.$queryRaw`
            SELECT pg_terminate_backend(l.pid, 5000) AS killed
            FROM pg_locks l JOIN pg_stat_activity a ON l.pid = a.pid
            WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
              AND a.datname = current_database() AND a.usename = current_user
              AND (l.classid::bigint << 32 | l.objid::bigint)
                  = hashtextextended(${'invoice-reminder:' + invoiceId}, 0)
          `).toEqual([{ killed: true }]);
          await expect(verify()).rejects.toMatchObject({ status: 409 });
          if (end === 'fin pendant le rendu concurrent') {
            // Si B entre dans le rendu, laisser A terminer et supprimer sa garde
            // avant que B tente l’insertion unique. B doit être bloqué bien avant.
            const generate = jest.fn(async () => {
              child.send('accepter');
              expect(await exit).toEqual([0, null]);
              return Buffer.from('PDF concurrent');
            });
            const concurrentPdf = { generate } as unknown as InvoicePdfService;
            await expect(
              mailing.sendReminder(invoiceId, firstEmail, concurrentPdf, issuer, mail),
            ).rejects.toMatchObject({
              status: 409,
              response: { code: 'INVOICE_REMINDER_BLOCKED' },
            });
            expect(generate).not.toHaveBeenCalled();
          } else {
            await expect(remind()).rejects.toMatchObject({ status: 409 });
          }
          expect(await read()).toEqual({ ...t1, pendingReminder });
          expect(sendMail).not.toHaveBeenCalled();

          if (end === 'arrêt brutal') {
            child.kill('SIGKILL');
            expect(await exit).toEqual([null, 'SIGKILL']);
            await expect(remind()).rejects.toMatchObject({ status: 409 });
            await verify();
            expect(await read()).toEqual(t1);
          } else {
            const resume = Date.now();
            child.send('accepter');
            expect(await exit).toEqual([0, null]);
            const after = await read();
            expect(Date.parse(after.lastReminderSentAt!)).toBeGreaterThanOrEqual(resume);
            expect(after).toEqual({ ...t1, lastReminderSentAt: after.lastReminderSentAt });
            await expect(verify()).rejects.toMatchObject({ status: 409 });
          }
          expect(sendMail).not.toHaveBeenCalled();
          await expect(remind()).resolves.toEqual({ sent: true });
          expect(sendMail).toHaveBeenCalledTimes(1);
        } finally {
          if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
          await exit;
        }
      },
      15000,
    );

    describe.each(['UTC', 'America/Toronto'])('en session SQL %s', (zone) => {
      function remindInZone(beforeWrite?: () => Promise<void>) {
        return db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
          expect(await tx.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: zone }]);
          const client = {
            ...tx,
            async $executeRaw(...args: Parameters<typeof tx.$executeRaw>) {
              await beforeWrite?.();
              return tx.$executeRaw(...args);
            },
          };
          return remind(new InvoiceMailingService({ client } as PrismaService, numbering));
        });
      }

      it.each(['2027-01-01T04:59:00.000Z', '2027-07-01T04:59:00.123Z'])(
        'conserve le premier rappel accepté à %s, même après un refus',
        async (instant) => {
          const before = await read();
          expect(before.lastReminderSentAt).toBeNull();
          jest.setSystemTime(new Date(instant));
          await expect(remindInZone()).resolves.toEqual({ sent: true });
          const accepted = { ...before, lastReminderSentAt: instant };
          expect(await read()).toEqual(accepted);

          jest.setSystemTime(Date.parse(instant) + 60_000);
          sendMail.mockRejectedValueOnce(smtpRejection());
          await expect(remindInZone()).rejects.toMatchObject({
            response: { code: 'INVOICE_REMINDER_REJECTED' },
          });
          expect(sendMail).toHaveBeenCalledTimes(2);
          expect(await read()).toEqual(accepted);
        },
      );

      it('conserve 01:05 HNE quand le rappel de 01:55 HAE est écrit après lui', async () => {
        const before = await read();
        const started = gate();
        const resume = gate();
        const latest = '2026-11-01T06:05:00.000Z';
        jest.setSystemTime(new Date(latest));
        const delayed = remindInZone(async () => {
          started.open();
          await resume.waiting;
        });
        try {
          await started.waiting;
          expect(await read()).toEqual(before);
          // Le second transport est désormais exclu tant que le premier écrit.
          await expect(remindInZone()).rejects.toMatchObject({ status: 409 });
          expect(sendMail).toHaveBeenCalledTimes(1);
        } finally {
          resume.open();
          await expect(delayed).resolves.toEqual({ sent: true });
        }
        expect((await read()).lastReminderSentAt).toBe(latest);
        // Une autre instance peut avoir une horloge antérieure au succès enregistré.
        jest.setSystemTime(new Date('2026-11-01T05:55:00Z'));
        await expect(remindInZone()).resolves.toEqual({ sent: true });
        expect(sendMail).toHaveBeenCalledTimes(2);
        expect(await read()).toEqual({ ...before, lastReminderSentAt: latest });
      });
    });
  });

  it('conserve le dernier rappel accepté indépendamment des envois de facture', async () => {
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    const read = () => controller.findOne(invoiceId);
    const remind = () => controller.remind(invoiceId, { ...firstEmail, subject: 'Rappel fictif' });
    const t0 = '2030-01-02T15:00:00.000Z';
    const t1 = '2030-01-05T16:00:00.000Z';
    const t2 = '2030-01-08T17:00:00.000Z';
    sendMail.mockResolvedValue({ accepted: [firstEmail.to] });
    jest.useFakeTimers({ now: new Date(t0), doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    try {
      await controller.send(invoiceId, firstEmail, sender);
      const first = await read();
      expect(first.lastReminderSentAt).toBeNull();
      expect(first.emailTrace?.lastSuccessAt).toBe(t0);

      jest.setSystemTime(new Date(t1));
      await remind();
      expect(await read()).toEqual({ ...first, lastReminderSentAt: t1 });

      jest.setSystemTime(new Date(t2));
      await controller.send(invoiceId, { ...firstEmail, resend: true }, sender);
      const resent = await read();
      expect(resent).toMatchObject({
        issueDate: first.issueDate,
        dueDate: dueDate.toISOString(),
        statusHistory: first.statusHistory,
        lastReminderSentAt: t1,
        emailTrace: { subject: firstEmail.subject, attemptedAt: t2, lastSuccessAt: t2 },
      });

      sendMail.mockRejectedValueOnce(
        Object.assign(new Error(simulatedSmtpError), {
          code: 'EENVELOPE',
          command: 'RCPT TO',
          responseCode: 550,
        }),
      );
      await expect(remind()).rejects.toMatchObject({
        status: 503,
        response: {
          code: 'INVOICE_REMINDER_REJECTED',
          message: 'Le relais a refusé le rappel. Vérifiez le destinataire avant de réessayer.',
        },
      });
      expect(await read()).toEqual(resent);
      sendMail
        .mockResolvedValueOnce({ accepted: [] })
        .mockRejectedValueOnce(
          Object.assign(new Error(simulatedSmtpError), { code: 'ESOCKET', responseCode: 550 }),
        );
      let previous: string | undefined;
      for (let i = 0; i < 2; i++) {
        await expect(remind()).rejects.toMatchObject({
          status: 503,
          response: {
            code: 'INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED',
            message:
              'Acceptation du rappel par le relais non confirmée. Vérifiez avant de réessayer.',
          },
        });
        const { pendingReminder, ...unchanged } = await read();
        expect(unchanged).toEqual(resent);
        expect(pendingReminder).toBeDefined();
        if (previous) {
          await expect(controller.verifyReminder(invoiceId, previous, sender))
            .rejects.toMatchObject({ status: 409 });
          expect((await read()).pendingReminder).toEqual(pendingReminder);
        }
        await expect(remind()).rejects.toMatchObject({ status: 409 });
        previous = pendingReminder!.id;
        await controller.verifyReminder(invoiceId, previous, sender);
        expect(await read()).toEqual(resent);
      }
      expect(sendMail).toHaveBeenCalledTimes(6);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['sans hôte', () => new MailService({ get: () => undefined } as unknown as ConfigService)],
    ['mode inconnu', () => configuredMail('mode-fictif')],
    ['boîte absente', () => configuredMail('demo')],
    ['boîte invalide', () => configuredMail('demo', 'invalide')],
  ] as const)(
    'refuse le routage avant réservation et numérotation (%s)',
    async (_, unavailableMail) => {
      const controller = new InvoicesController(
        invoices,
        mailing,
        issuer,
        pdf,
        unavailableMail(),
      );
      const reserveNumber = jest.spyOn(numbering, 'reserveNumber');
      try {
        await expect(controller.send(invoiceId, firstEmail, sender)).rejects.toMatchObject({
          status: 503,
          response: {
            statusCode: 503,
            code: 'INVOICE_EMAIL_NOT_ATTEMPTED',
            message: 'Envoi indisponible. Aucun courriel n’a été envoyé lors de cette tentative.',
          },
        });
        await expect(controller.remind(invoiceId, firstEmail)).rejects.toMatchObject({
          status: 503,
        });
        expect(reserveNumber).not.toHaveBeenCalled();
        expect(sendMail).not.toHaveBeenCalled();
        expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
        expect(await controller.findOne(invoiceId)).toMatchObject({
          reference: null,
          status: 'BROUILLON',
          emailTrace: null,
        });
      } finally {
        reserveNumber.mockRestore();
      }
    },
  );

  it('trace uniquement la boîte de démo après un refus du transport', async () => {
    const box = 'capture@example.test';
    sendMail.mockRejectedValueOnce(smtpRejection());
    const controller = new InvoicesController(
      invoices,
      mailing,
      issuer,
      pdf,
      configuredMail('demo', box),
    );
    await expect(controller.send(invoiceId, firstEmail, sender)).rejects.toMatchObject({
      message: INVOICE_EMAIL_ERROR,
    });
    expect(await controller.findOne(invoiceId)).toMatchObject({
      reference: null,
      status: 'BROUILLON',
      emailTrace: { recipients: [box], outcome: 'FAILED', errorMessage: INVOICE_EMAIL_ERROR },
    });
  });

  it('expose un résultat après l’acceptation SMTP, avec l’adresse du transport', async () => {
    expect((await invoices.findById(invoiceId)).emailTrace).toBeNull();
    const recipients = ['enveloppe@example.test'];
    sendMail.mockResolvedValueOnce({ accepted: recipients });
    const before = Date.now();

    await expect(mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender)).resolves.toEqual({
      sent: true,
      newStatus: 'ENVOYEE',
    });

    const result = await invoices.findById(invoiceId);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining(emailFields));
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
    const history = await readHistory();
    expect(history).toEqual([
      expect.objectContaining({
        previousStatus: 'BROUILLON',
        newStatus: 'ENVOYEE',
        actorId: sender.id,
        actorName: sender.name,
        note: null,
      }),
    ]);
    expect(Date.parse(history[0]!.transitionedAt)).toBeGreaterThanOrEqual(sentAt);
    expect(Date.parse(history[0]!.transitionedAt)).toBeLessThanOrEqual(Date.now());
    expect(
      (await invoices.list({})).items.find((row) => row.id === invoiceId)?.emailTrace,
    ).toBeUndefined();
  });

  it('trace le rejet SMTP d’un brouillon, rend son numéro et préserve son échéance', async () => {
    const draft = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const year = draft.issueDate.getUTCFullYear();
    const counterBefore = await db.invoiceSequence.findUnique({ where: { year } });
    const release = numbering.releaseNumber.bind(numbering);
    const spy = jest.spyOn(numbering, 'releaseNumber').mockImplementationOnce(async (number) => {
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(1);
      await release(number);
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(1);
    });
    sendMail.mockRejectedValueOnce(smtpRejection());

    await expect(
      mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      message: INVOICE_EMAIL_ERROR,
    });

    const result = await invoices.findById(invoiceId, { includeStatusHistory: true });
    expect(result).toMatchObject({
      status: 'BROUILLON',
      emailNeedsVerification: false,
      emailSendBlocked: false,
      reservedReference: null,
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
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    expect(await readHistory()).toEqual([]);
    const counterAfter = await db.invoiceSequence.findUnique({ where: { year } });
    expect(counterAfter?.lastNumber).toBe(counterBefore?.lastNumber ?? 0);
    expect(JSON.stringify(result.emailTrace)).not.toContain(simulatedSmtpError);
    spy.mockRestore();
  });

  it.each(['trace', 'rang'])(
    'rend le brouillon modifiable et supprimable après un refus SMTP confirmé et une panne de %s',
    async (failure) => {
      let failureInjected = false;
      const interrupted = db.$extends({
        query: {
          async $executeRaw({ args, query }) {
            const result = await query(args);
            if (
              failure === 'trace' &&
              args.strings.join(' ').includes('INSERT INTO "invoice_email_traces"')
            ) {
              failureInjected = true;
              throw new Error('Annulation de la transaction de trace');
            }
            return result;
          },
          async $queryRaw({ args, query }) {
            if (
              failure === 'rang' &&
              args.strings.join(' ').includes("nextval('invoice_email_attempt_order_seq')")
            ) {
              failureInjected = true;
              throw new Error('Rang indisponible');
            }
            return query(args);
          },
        },
      });
      const service = new InvoiceMailingService(
        { client: interrupted } as PrismaService,
        numbering,
      );
      sendMail.mockRejectedValueOnce(smtpRejection());

      await expect(
        service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
      ).rejects.toMatchObject({
        message: INVOICE_EMAIL_ERROR,
      });
      expect(failureInjected).toBe(true);
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
      const afterRejection = await invoices.findById(invoiceId);
      expect(afterRejection).toMatchObject({
        status: 'BROUILLON',
        reference: null,
        emailTrace: null,
      });

      await expect(
        invoices.update(invoiceId, {
          expectedUpdatedAt: afterRejection.updatedAt,
          notes: 'Note après refus',
        }),
      ).resolves.toMatchObject({
        status: 'BROUILLON',
        notes: 'Note après refus',
      });
      const removedId = invoiceId;
      await invoices.remove(removedId);
      invoiceId = '';
      expect(await db.invoice.findUnique({ where: { id: removedId } })).toBeNull();
      expect(sendMail).toHaveBeenCalledTimes(1);
    },
  );

  it('garde le verrou d’un nouvel envoi demandé pendant la panne de trace du refus précédent', async () => {
    const traceStarted = gate();
    const resumeTrace = gate();
    const retryStarted = gate();
    const acceptRetry = gate();
    const interrupted = db.$extends({
      query: {
        async $executeRaw({ args, query }) {
          if (args.strings.join(' ').includes('INSERT INTO "invoice_email_traces"')) {
            traceStarted.open();
            await resumeTrace.waiting;
            await query(args);
            throw new Error('Annulation de la transaction de trace');
          }
          return query(args);
        },
      },
    });
    const first = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    sendMail.mockRejectedValueOnce(smtpRejection()).mockImplementationOnce(async () => {
      retryStarted.open();
      await acceptRetry.waiting;
      return { accepted: [nextEmail.to] };
    });

    const refused = first.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
    const rejection = expect(refused).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
    let retry: ReturnType<InvoiceMailingService['sendInvoice']> | undefined;
    try {
      await Promise.race([
        traceStarted.waiting,
        rejection.then(() => {
          throw new Error('Trace du premier envoi non atteinte');
        }),
      ]);
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
      expect(sendMail).toHaveBeenCalledTimes(1);

      retry = mailing.sendInvoice(
        invoiceId,
        { ...nextEmail, expectedFirstSendUpdatedAt: firstEmail.expectedFirstSendUpdatedAt },
        pdf,
        issuer,
        mail,
        sender,
      );
      await Promise.race([
        retryStarted.waiting,
        retry.then(() => {
          throw new Error('Transport du second envoi non atteint');
        }),
      ]);
      const newReservation = await db.invoiceEmailReservation.findUniqueOrThrow({
        where: { invoiceId },
      });
      resumeTrace.open();
      await rejection;
      expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toEqual(
        newReservation,
      );
      await expect(
        mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
      ).rejects.toMatchObject({
        message: 'Envoi déjà en cours',
      });

      acceptRetry.open();
      await expect(retry).resolves.toEqual({ sent: true, newStatus: 'ENVOYEE' });
      expect(await invoices.findById(invoiceId)).toMatchObject({
        status: 'ENVOYEE',
        reference: newReservation.reference,
        emailTrace: { subject: nextEmail.subject, outcome: 'SUCCEEDED' },
      });
      expect(sendMail).toHaveBeenCalledTimes(2);
    } finally {
      resumeTrace.open();
      acceptRetry.open();
      await Promise.allSettled([refused, retry]);
    }
  });

  it.each(['réponse sans acceptation', 'timeout'])(
    'conserve le brouillon et son numéro réservé si le résultat SMTP est inconnu (%s)',
    async (outcome) => {
      const before = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      const year = before.issueDate.getUTCFullYear();
      const counterBefore = await db.invoiceSequence.findUnique({ where: { year } });
      if (outcome === 'timeout') {
        sendMail.mockRejectedValueOnce(
          Object.assign(new Error('Délai SMTP expiré'), {
            code: 'ETIMEDOUT',
            command: 'DATA',
          }),
        );
      } else {
        sendMail.mockResolvedValueOnce({ envelope: { to: [firstEmail.to] } });
      }
      await expect(
        mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
      ).rejects.toMatchObject({
        message: INVOICE_EMAIL_ERROR,
      });
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).toEqual(before);
      const counterAfter = await db.invoiceSequence.findUniqueOrThrow({ where: { year } });
      expect(counterAfter.lastNumber).toBe((counterBefore?.lastNumber ?? 0) + 1);
      expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toMatchObject({
        reference: expect.any(String),
        sequenceNo: counterAfter.lastNumber,
        acceptedAttemptOrder: null,
      });
      const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
      const detail = await controller.findOne(invoiceId);
      expect(detail).toMatchObject({
        status: 'BROUILLON',
        reference: null,
        dueDate: dueDate.toISOString(),
        emailNeedsVerification: true,
        emailSendBlocked: true,
        reservedReference: jest.mocked(pdf.generate).mock.lastCall?.[0].reference,
        emailTrace: { lastSuccessAt: null },
        statusHistory: [],
      });
      expect(detail).not.toHaveProperty('emailReservation');
      expect(await controller.notifications(sender)).toContainEqual({
        invoiceId,
        reference: detail.reservedReference,
        kind: 'VERIFY_SEND',
        read: false,
      });
      // La projection sans réservation ne doit pas annoncer un faux négatif.
      const summary = await invoices.findById(invoiceId);
      expect(summary).not.toHaveProperty('emailNeedsVerification');
      expect(summary).not.toHaveProperty('emailSendBlocked');
      expect(summary).not.toHaveProperty('reservedReference');
      expect(await controller.findOne(invoiceId)).toEqual(detail);
      expect(sendMail).toHaveBeenCalledTimes(1);
      await expect(
        mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
      ).rejects.toMatchObject({
        message: 'Envoi déjà en cours',
      });
      expect(sendMail).toHaveBeenCalledTimes(1);
    },
  );

  it('garde le numéro et la trace si l’écriture de l’alerte échoue', async () => {
    let failureInjected = false;
    const interrupted = db.$extends({
      query: {
        invoiceEmailReservation: {
          async update({ args, query }) {
            if (args.data.needsVerification === true) {
              failureInjected = true;
              throw new Error('Écriture de l’alerte indisponible');
            }
            return query(args);
          },
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    const controller = new InvoicesController(invoices, service, issuer, pdf, mail);
    sendMail.mockResolvedValueOnce({ accepted: [] });
    await expect(controller.send(invoiceId, firstEmail, sender)).rejects.toThrow(
      INVOICE_EMAIL_ERROR,
    );
    expect(failureInjected).toBe(true);
    const reserved = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
    expect(reserved.reference).toMatch(/^FAC-\d{4}-\d+$/);
    expect(reserved.acceptedAttemptOrder).toBeNull();
    const detail = await controller.findOne(invoiceId);
    expect(detail).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      dueDate: dueDate.toISOString(),
      emailNeedsVerification: false,
      emailSendBlocked: true,
      reservedReference: reserved.reference,
      emailTrace: { outcome: 'FAILED', lastSuccessAt: null },
      statusHistory: [],
    });
    expect(await controller.findOne(invoiceId)).toEqual(detail);
    await expect(controller.send(invoiceId, nextEmail, sender)).rejects.toThrow('Envoi déjà en cours');
    expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toEqual(reserved);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('signale le blocage sans qualifier le refus SMTP si la libération du numéro échoue', async () => {
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    const release = jest
      .spyOn(numbering, 'releaseNumber')
      .mockRejectedValueOnce(new Error('Libération indisponible'));
    try {
      sendMail.mockRejectedValueOnce(smtpRejection());
      await expect(controller.send(invoiceId, firstEmail, sender)).rejects.toThrow(
        'Libération indisponible',
      );
      const detail = await controller.findOne(invoiceId);
      expect(detail).toMatchObject({
        status: 'BROUILLON',
        dueDate: dueDate.toISOString(),
        reference: null,
        reservedReference: jest.mocked(pdf.generate).mock.lastCall?.[0].reference,
        emailNeedsVerification: false,
        emailSendBlocked: true,
        emailTrace: { outcome: 'FAILED', lastSuccessAt: null },
      });
      expect(detail.reservedReference).toMatch(/^FAC-\d{4}-\d+$/);
      expect(await controller.findOne(invoiceId)).toEqual(detail);
      await expect(controller.send(invoiceId, nextEmail, sender)).rejects.toThrow(
        'Envoi déjà en cours',
      );
      expect(sendMail).toHaveBeenCalledTimes(1);
    } finally {
      release.mockRestore();
    }
  });

  it('signale le résultat inconnu même si la trace ne peut pas être écrite', async () => {
    const interrupted = db.$extends({
      query: {
        async $executeRaw({ args, query }) {
          if (args.strings.join(' ').includes('INSERT INTO "invoice_email_traces"')) {
            throw new Error('Journal indisponible');
          }
          return query(args);
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    sendMail.mockResolvedValueOnce({ accepted: [] });
    await expect(
      service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toThrow(INVOICE_EMAIL_ERROR);
    expect(await invoices.findById(invoiceId, { includeStatusHistory: true })).toMatchObject({
      status: 'BROUILLON',
      emailTrace: null,
      emailNeedsVerification: true,
      emailSendBlocked: true,
      reservedReference: jest.mocked(pdf.generate).mock.lastCall?.[0].reference,
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('garde la référence du premier brouillon quand une seconde facture est envoyée', async () => {
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    const second = await db.invoice.create({
      data: { clientId, ...transport },
    });
    try {
      sendMail.mockResolvedValueOnce({ accepted: [] });
      await expect(controller.send(invoiceId, firstEmail, sender)).rejects.toThrow(
        INVOICE_EMAIL_ERROR,
      );
      const reserved = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
      expect(reserved.reference).toMatch(/^FAC-\d{4}-\d+$/);

      sendMail.mockResolvedValueOnce({ accepted: [nextEmail.to] });
      await controller.send(
        second.id,
        { ...nextEmail, resend: false, expectedFirstSendUpdatedAt: second.updatedAt.toISOString() },
        sender,
      );
      const issued = await controller.findOne(second.id);
      expect(issued.status).toBe('ENVOYEE');
      expect(issued.reference).toMatch(/^FAC-\d{4}-\d+$/);
      expect(issued.reference).not.toBe(reserved.reference);
      expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toEqual(
        reserved,
      );
      expect((await controller.findOne(invoiceId)).emailNeedsVerification).toBe(true);
      expect(sendMail).toHaveBeenCalledTimes(2);
    } finally {
      await db.invoice.delete({ where: { id: second.id } });
    }
  });

  it('reprend avec la référence transmise après une panne, même en concurrence', async () => {
    let historyWrittenBeforeRollback = false;
    const interrupted = db.$extends({
      query: {
        invoiceStatusHistory: {
          async create({ args, query }) {
            await query(args);
            historyWrittenBeforeRollback = true;
            throw new Error('Validation de l’historique indisponible');
          },
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    const generate = jest.mocked(pdf.generate);
    generate.mockImplementationOnce(async (issued) => {
      expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toMatchObject({
        reference: issued.reference,
        acceptedAttemptOrder: null,
      });
      return Buffer.from('PDF fictif');
    });
    sendMail.mockImplementationOnce(async ({ attachments }) => {
      const reserved = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
      expect(reserved.reference).toMatch(/^FAC-\d{4}-\d+$/);
      expect(reserved.acceptedAttemptOrder).toBeNull();
      expect(generate.mock.lastCall?.[0].reference).toBe(reserved.reference);
      expect(attachments[0].filename).toBe(`facture-${reserved.reference}.pdf`);
      expect(await invoices.findById(invoiceId, { includeStatusHistory: true })).toMatchObject({
        status: 'BROUILLON',
        reference: null,
        emailNeedsVerification: false,
        emailSendBlocked: true,
        reservedReference: reserved.reference,
      });
      expect(await readHistory()).toEqual([]);
      return { accepted: [firstEmail.to] };
    });

    await expect(
      service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('mise à jour'),
    });
    expect(historyWrittenBeforeRollback).toBe(true);
    expect(await readHistory()).toEqual([]);
    const detail = await invoices.findById(invoiceId, { includeStatusHistory: true });
    expect(detail).toMatchObject({
      status: 'BROUILLON',
      emailNeedsVerification: false,
      emailSendBlocked: false,
      reservedReference: generate.mock.lastCall?.[0].reference,
      reference: null,
      emailTrace: { outcome: 'SUCCEEDED', lastSuccessAt: expect.any(String) },
    });
    const reserved = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
    const trace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
    expect(reserved).toMatchObject({
      reference: generate.mock.lastCall?.[0].reference,
      acceptedAttemptOrder: trace.lastSuccessOrder,
    });
    expect(reserved.acceptedAttemptOrder).not.toBeNull();

    const firstPool = new PrismaClient();
    const secondPool = new PrismaClient();
    const firstRecorded = gate();
    const secondUpdating = gate();
    const finish = gate();
    const paused = firstPool.$extends({
      query: {
        invoiceStatusHistory: {
          async create({ args, query }) {
            const result = await query(args);
            firstRecorded.open();
            await finish.waiting;
            return result;
          },
        },
      },
    });
    const concurrent = secondPool.$extends({
      query: {
        invoice: {
          async updateMany({ args, query }) {
            secondUpdating.open();
            return query(args);
          },
        },
      },
    });
    const retries: Promise<unknown>[] = [];
    const mailDisabled = new MailService({ get: () => undefined } as unknown as ConfigService);
    generate.mockClear();
    const beforeResume = Date.now();
    try {
      const firstRetry = new InvoiceMailingService({ client: paused } as PrismaService, numbering);
      const first = firstRetry.sendInvoice(invoiceId, firstEmail, pdf, issuer, mailDisabled, finalizer);
      retries.push(first);
      await Promise.race([firstRecorded.waiting, first]);
      expect((await invoices.findById(invoiceId)).status).toBe('BROUILLON');
      expect(await readHistory()).toEqual([]);
      const secondRetry = new InvoiceMailingService(
        { client: concurrent } as PrismaService,
        numbering,
      );
      const second = secondRetry.sendInvoice(invoiceId, firstEmail, pdf, issuer, mailDisabled, sender);
      retries.push(second);
      await Promise.race([secondUpdating.waiting, second]);
      finish.open();
      await expect(Promise.all(retries)).resolves.toEqual([
        { sent: true, newStatus: 'ENVOYEE' },
        { sent: true, newStatus: 'ENVOYEE' },
      ]);
    } finally {
      finish.open();
      await Promise.allSettled(retries);
      await Promise.all([firstPool.$disconnect(), secondPool.$disconnect()]);
    }

    await expect(mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender)).resolves.toEqual({
      sent: true,
      newStatus: 'ENVOYEE',
    });
    const issued = await invoices.findById(invoiceId);
    expect(issued).toMatchObject({
      status: 'ENVOYEE',
      reference: reserved.reference,
      sequenceYear: reserved.sequenceYear,
      sequenceNo: reserved.sequenceNo,
      dueDate: detail.dueDate,
      emailTrace: detail.emailTrace,
    });
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    expect(generate).not.toHaveBeenCalled();
    expect(sendMail).toHaveBeenCalledTimes(1);
    const history = await readHistory();
    expect(history).toEqual([
      expect.objectContaining({
        previousStatus: 'BROUILLON',
        newStatus: 'ENVOYEE',
        actorId: finalizer.id,
        actorName: finalizer.name,
        note: 'Finalisation après reprise d’un envoi accepté.',
      }),
    ]);
    expect(Date.parse(history[0]!.transitionedAt)).toBeGreaterThanOrEqual(beforeResume);
    expect(Date.parse(history[0]!.transitionedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('reprend la trace annulée depuis la preuve durable, avec le même rang et sans retransmission', async () => {
    let traceWrittenBeforeRollback = false;
    const interrupted = db.$extends({
      query: {
        async $queryRaw({ args, query }) {
          if (!args.strings.join(' ').includes('SET "acceptedAttemptOrder" = nextval')) {
            return query(args);
          }
          // La reprise relit la preuve durable, même si la session SQL a changé.
          const [, saved] = await db.$transaction([
            db.$executeRaw`SET LOCAL TIME ZONE 'America/Toronto'`,
            query(args),
          ]);
          return saved;
        },
        async $executeRaw({ args, query }) {
          const result = await query(args);
          if (args.strings.join(' ').includes('INSERT INTO "invoice_email_traces"')) {
            traceWrittenBeforeRollback = true;
            throw new Error('Validation de la trace indisponible');
          }
          return result;
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    const acceptedRecipient = 'enveloppe-reprise@example.test';
    sendMail.mockResolvedValueOnce({ accepted: [acceptedRecipient] });

    const beforeSend = Date.now();
    await expect(
      service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('écriture de la trace'),
    });
    expect(traceWrittenBeforeRollback).toBe(true);
    expect(await invoices.findById(invoiceId)).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      emailTrace: null,
    });
    const accepted = await db.invoiceEmailReservation.findUniqueOrThrow({ where: { invoiceId } });
    expect(accepted).toMatchObject({
      reference: jest.mocked(pdf.generate).mock.lastCall?.[0].reference,
      firstSendDueDate: dueDate,
      acceptedAt: expect.any(Date),
      acceptedRecipients: [acceptedRecipient],
      acceptedSubject: firstEmail.subject,
    });
    expect(accepted.acceptedAt!.getTime()).toBeGreaterThanOrEqual(beforeSend);
    expect(accepted.acceptedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(typeof accepted.acceptedAttemptOrder).toBe('bigint');
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: expect.arrayContaining([
          expect.objectContaining({ filename: `facture-${accepted.reference}.pdf` }),
        ]),
      }),
    );

    const pool = new PrismaClient();
    const retry = new InvoiceMailingService({ client: pool } as PrismaService, numbering);
    const mailDisabled = new MailService({ get: () => undefined } as unknown as ConfigService);
    jest.mocked(pdf.generate).mockClear();
    try {
      // Les options de cette demande ne peuvent pas remplacer le résultat réellement accepté.
      await expect(
        retry.sendInvoice(invoiceId, nextEmail, pdf, issuer, mailDisabled, sender),
      ).resolves.toEqual({
        sent: true,
        newStatus: 'ENVOYEE',
      });
    } finally {
      await pool.$disconnect();
    }

    expect(await invoices.findById(invoiceId)).toMatchObject({
      status: 'ENVOYEE',
      dueDate: dueDate.toISOString(),
      reference: accepted.reference,
      sequenceYear: accepted.sequenceYear,
      sequenceNo: accepted.sequenceNo,
    });
    expect(await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } })).toMatchObject({
      outcome: 'SUCCEEDED',
      attemptOrder: accepted.acceptedAttemptOrder,
      lastSuccessOrder: accepted.acceptedAttemptOrder,
      attemptedAt: accepted.acceptedAt,
      lastSuccessAt: accepted.acceptedAt,
      recipients: [acceptedRecipient],
      subject: firstEmail.subject,
    });
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    expect(jest.mocked(pdf.generate)).not.toHaveBeenCalled();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('ne déduit pas l’acceptation si aucune preuve n’a pu être enregistrée', async () => {
    const interrupted = db.$extends({
      query: {
        async $queryRaw({ args, query }) {
          if (args.strings.join(' ').includes('SET "acceptedAttemptOrder"')) {
            throw new Error('Écriture de la preuve indisponible');
          }
          return query(args);
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to] });
    await expect(
      service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('enregistrement de cette acceptation'),
    });
    const accepted = await db.invoiceEmailReservation.findUnique({ where: { invoiceId } });
    expect(accepted).toMatchObject({
      reference: expect.any(String),
      acceptedAttemptOrder: null,
      acceptedAt: null,
      acceptedRecipients: [],
      acceptedSubject: null,
    });
    expect(await invoices.findById(invoiceId)).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      emailTrace: null,
    });
    await expect(
      mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      message: 'Envoi déjà en cours',
    });
    expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toEqual(accepted);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('conserve la facture et le dernier succès après un nouvel échec', async () => {
    sendMail
      .mockResolvedValueOnce({ accepted: [firstEmail.to] })
      .mockRejectedValueOnce(smtpRejection());
    await mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
    const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const successfulTrace = (await invoices.findById(invoiceId)).emailTrace!;

    await expect(
      mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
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

  it.each(['UTC', 'America/Toronto'])(
    'conserve les instants du premier envoi, du renvoi et du refus en session SQL %s',
    async (zone) => {
      const first = new Date('2027-01-01T04:59:00Z');
      const second = new Date('2027-07-01T14:10:20.123Z');
      const rejected = new Date('2027-07-01T14:11:00Z');
      jest.useFakeTimers({
        now: first,
        doNotFake: ['clearTimeout', 'nextTick', 'setImmediate', 'setTimeout'],
      });
      try {
        // Une seule connexion, avec un fuseau limité à la transaction du test.
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
          const client = {
            ...tx,
            $transaction: <T>(run: (connection: typeof tx) => Promise<T>) => run(tx),
          };
          const service = new InvoiceMailingService({ client } as PrismaService, numbering);
          const trace = () => tx.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
          sendMail
            .mockResolvedValueOnce({ accepted: [firstEmail.to] })
            .mockResolvedValueOnce({ accepted: [nextEmail.to] })
            .mockRejectedValueOnce(smtpRejection());

          await service.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
          expect(await trace()).toMatchObject({ attemptedAt: first, lastSuccessAt: first });

          jest.setSystemTime(second);
          await service.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender);
          const success = await trace();
          expect(success).toMatchObject({ attemptedAt: second, lastSuccessAt: second });

          jest.setSystemTime(rejected);
          await expect(
            service.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
          ).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
          expect(await trace()).toMatchObject({
            attemptedAt: rejected,
            lastSuccessAt: second,
            lastSuccessOrder: success.attemptOrder,
            lastSuccessTotalCents: 11498,
          });
          expect(sendMail).toHaveBeenCalledTimes(3);
        });
      } finally {
        jest.useRealTimers();
      }
    },
  );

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
        .mockResolvedValueOnce({ accepted: [firstEmail.to] })
        .mockResolvedValueOnce({ accepted: [nextEmail.to] })
        .mockRejectedValueOnce(smtpRejection());
      await mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender);
      const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      const history = await readHistory();

      jest.setSystemTime(secondSuccessAt);
      await mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender);
      const secondTrace = await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } });
      expect(secondTrace.lastSuccessOrder).toBe(secondTrace.attemptOrder);
      expect(secondTrace.lastSuccessAt).toEqual(secondSuccessAt);

      jest.setSystemTime(failureAt);
      await expect(
        mailing.sendInvoice(invoiceId, { ...firstEmail, resend: true }, pdf, issuer, mail, sender),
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
      expect(await readHistory()).toEqual(history);
    } finally {
      jest.useRealTimers();
    }
  });

  it('conserve le 404 d’une facture absente', async () => {
    await expect(
      mailing.sendInvoice('absente', firstEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({ status: 404 });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('libère la réservation du brouillon si le PDF échoue', async () => {
    jest.mocked(pdf.generate).mockRejectedValueOnce(new Error('PDF fictif indisponible'));
    await expect(mailing.sendInvoice(invoiceId, firstEmail, pdf, issuer, mail, sender)).rejects.toThrow(
      'PDF fictif indisponible',
    );
    expect(await invoices.findById(invoiceId)).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      emailTrace: null,
    });
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('laisse intact un brouillon avec réservation historique malgré une ancienne trace de succès', async () => {
    const controller = new InvoicesController(invoices, mailing, issuer, pdf, mail);
    const reservation = await db.invoiceEmailReservation.create({
      data: { invoiceId, token: '00000000-0000-4000-8000-000000000013' },
    });
    const lastSuccessAt = new Date('2026-12-01T14:00:00Z');
    await db.invoiceEmailTrace.create({
      data: {
        invoiceId,
        attemptedAt: lastSuccessAt,
        recipients: [firstEmail.to],
        subject: firstEmail.subject,
        outcome: 'SUCCEEDED',
        lastSuccessAt,
        lastSuccessOrder: 1n,
      },
    });
    const before = await controller.findOne(invoiceId);
    expect(before).toMatchObject({
      status: 'BROUILLON',
      reference: null,
      reservedReference: null,
      emailNeedsVerification: false,
      emailSendBlocked: true,
      emailTrace: { outcome: 'SUCCEEDED' },
    });
    expect(reservation).toMatchObject({
      reference: null,
      sequenceYear: null,
      sequenceNo: null,
      acceptedAttemptOrder: null,
    });
    await expect(controller.send(invoiceId, nextEmail, sender)).rejects.toMatchObject({
      status: 503,
      message: 'Envoi déjà en cours',
    });
    expect(sendMail).not.toHaveBeenCalled();
    expect(await controller.findOne(invoiceId)).toEqual(before);
    expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toEqual(
      reservation,
    );

    const other = await db.invoice.create({ data: { clientId, ...transport } });
    try {
      sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to] });
      const dto = { ...firstEmail, expectedFirstSendUpdatedAt: other.updatedAt.toISOString() };
      await expect(controller.send(other.id, dto, sender)).resolves.toEqual({
        sent: true,
        newStatus: 'ENVOYEE',
      });
    } finally {
      await db.invoice.delete({ where: { id: other.id } });
    }
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('reprend un ancien marqueur accepté en conservant sa trace déjà enregistrée', async () => {
    const reference = 'FAC-TEST-ACCEPTATION';
    await db.invoice.update({ where: { id: invoiceId }, data: { paymentTermDays: 30 } });
    await db.invoiceEmailReservation.create({
      data: {
        invoiceId,
        token: '00000000-0000-4000-8000-000000000014',
        reference,
        acceptedAttemptOrder: 42n,
      },
    });
    const acceptedAt = new Date('2026-12-01T14:00:00Z');
    const trace = await db.invoiceEmailTrace.create({
      data: {
        invoiceId,
        attemptedAt: acceptedAt,
        attemptOrder: 42n,
        recipients: [firstEmail.to],
        subject: firstEmail.subject,
        outcome: 'SUCCEEDED',
        lastSuccessAt: acceptedAt,
        lastSuccessOrder: 42n,
      },
    });
    await expect(mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender)).resolves.toEqual({
      sent: true,
      newStatus: 'ENVOYEE',
    });
    expect(await invoices.findById(invoiceId)).toMatchObject({
      status: 'ENVOYEE',
      reference,
      dueDate: dueDate.toISOString(),
    });
    expect(await db.invoiceEmailTrace.findUniqueOrThrow({ where: { invoiceId } })).toEqual(trace);
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('conserve la réservation et le succès SMTP d’un renvoi si la transaction de trace est annulée', async () => {
    await db.invoice.update({
      where: { id: invoiceId },
      data: { status: 'ENVOYEE', reference: 'FAC-TEST-RENVOI' },
    });
    let reservationDeletedInTransaction = false;
    const interrupted = db.$extends({
      query: {
        invoiceEmailReservation: {
          async delete({ args, query }) {
            await query(args);
            reservationDeletedInTransaction = true;
            throw new Error('Interruption fictive avant la validation de la transaction');
          },
        },
      },
    });
    const service = new InvoiceMailingService({ client: interrupted } as PrismaService, numbering);
    sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to] });

    await expect(
      service.sendInvoice(invoiceId, { ...firstEmail, resend: true }, pdf, issuer, mail, sender),
    ).resolves.toEqual({
      sent: true,
      newStatus: 'ENVOYEE',
    });
    expect(reservationDeletedInTransaction).toBe(true);
    const detail = await invoices.findById(invoiceId);
    expect(detail).toMatchObject({
      status: 'ENVOYEE',
      reference: expect.any(String),
      emailTrace: null,
    });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: expect.arrayContaining([
          expect.objectContaining({ filename: `facture-${detail.reference}.pdf` }),
        ]),
      }),
    );
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(1);
    await expect(
      mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
    ).rejects.toMatchObject({
      status: 503,
      message: 'Envoi déjà en cours',
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(await invoices.findById(invoiceId)).toEqual(detail);
  });

  it.each([true, false])(
    'garde liste et fiche en brouillon jusqu’au résultat SMTP (accepté=%s)',
    async (accepted) => {
      const pool = new PrismaClient();
      const first = new InvoiceMailingService({ client: pool } as PrismaService, numbering);
      const realPdf = new InvoicePdfService();
      const generate = jest.spyOn(realPdf, 'generate');
      const renderedText = jest.spyOn(PDFDocument.prototype, 'text');
      const enteredTransport = gate();
      const completeTransport = gate();
      const recipients = ['enveloppe-tardive@example.test'];
      sendMail.mockImplementationOnce(async () => {
        enteredTransport.open();
        await completeTransport.waiting;
        if (!accepted) throw smtpRejection();
        return { accepted: recipients };
      });

      const slowSend = first.sendInvoice(invoiceId, firstEmail, realPdf, issuer, mail, sender);
      const completion = accepted
        ? expect(slowSend).resolves.toEqual({ sent: true, newStatus: 'ENVOYEE' })
        : expect(slowSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      const listed = async () => (await invoices.list({})).items.find(({ id }) => id === invoiceId);
      let reference: string | null | undefined;
      let beforeResult = 0;
      try {
        await Promise.race([
          enteredTransport.waiting,
          completion.then(() => {
            throw new Error('Transport non atteint');
          }),
        ]);
        await pool.$disconnect();
        const pending = await invoices.findById(invoiceId);
        reference = generate.mock.lastCall?.[0].reference;
        expect(reference).toMatch(/^FAC-\d{4}-\d+$/);
        expect(renderedText).toHaveBeenCalledWith(`FACTURE ${reference}`);
        expect(sendMail).toHaveBeenCalledWith(
          expect.objectContaining({
            attachments: expect.arrayContaining([
              expect.objectContaining({
                filename: `facture-${reference}.pdf`,
                content: await generate.mock.results[0].value,
              }),
            ]),
          }),
        );
        expect(pending).toMatchObject({ status: 'BROUILLON', reference: null, emailTrace: null });
        expect(await listed()).toMatchObject({ status: 'BROUILLON', reference: null });
        await expect(invoices.remove(invoiceId)).rejects.toMatchObject({ status: 409 });
        await expect(
          invoices.update(invoiceId, {
            expectedUpdatedAt: pending.updatedAt,
            notes: 'Modification concurrente',
          }),
        ).rejects.toMatchObject({
          status: 409,
        });
        await expect(
          mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
        ).rejects.toMatchObject({ status: 503, message: 'Envoi déjà en cours' });
        expect(await invoices.findById(invoiceId)).toEqual(pending);
        expect(await db.invoiceEmailReservation.findUnique({ where: { invoiceId } })).toMatchObject(
          {
            reference,
            acceptedAttemptOrder: null,
          },
        );
        beforeResult = Date.now();
      } finally {
        completeTransport.open();
        try {
          await completion;
        } finally {
          renderedText.mockRestore();
          await pool.$disconnect();
        }
      }

      expect(sendMail).toHaveBeenCalledTimes(1);
      const detail = await invoices.findById(invoiceId);
      const expectedState = {
        status: accepted ? 'ENVOYEE' : 'BROUILLON',
        reference: accepted ? reference : null,
      };
      expect(await listed()).toMatchObject(expectedState);
      expect(detail).toMatchObject({
        ...expectedState,
        dueDate: dueDate.toISOString(),
        emailTrace: {
          attemptedAt: expect.any(String),
          subject: firstEmail.subject,
          recipients: accepted ? recipients : [firstEmail.to],
          outcome: accepted ? 'SUCCEEDED' : 'FAILED',
          errorMessage: accepted ? null : INVOICE_EMAIL_ERROR,
          lastSuccessAt: accepted ? detail.emailTrace?.attemptedAt : null,
        },
      });
      expect(Date.parse(detail.emailTrace!.attemptedAt)).toBeGreaterThanOrEqual(beforeResult);
      expect(Date.parse(detail.emailTrace!.attemptedAt)).toBeLessThanOrEqual(Date.now());
      expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(0);
    },
  );

  it.each([
    { delayedSuccess: false, newerSuccess: true, newerTime: '2030-01-10T15:00:00.123Z' },
    { delayedSuccess: true, newerSuccess: true, newerTime: '2030-01-10T14:59:00.123Z' },
    { delayedSuccess: true, newerSuccess: false, newerTime: '2030-01-10T14:59:00.123Z' },
  ])(
    'garde la facture réservée pendant l’écriture de la trace (succès retardé=$delayedSuccess, succès suivant=$newerSuccess)',
    async ({ delayedSuccess, newerSuccess, newerTime }) => {
      await db.invoice.update({
        where: { id: invoiceId },
        data: { status: 'ENVOYEE', reference: 'FAC-TEST-TRACE' },
      });
      const recipients = ['enveloppe-b@example.test', 'copie-b@example.test'];
      if (delayedSuccess) sendMail.mockResolvedValueOnce({ accepted: [firstEmail.to] });
      else sendMail.mockRejectedValueOnce(smtpRejection());
      if (newerSuccess) sendMail.mockResolvedValueOnce({ accepted: recipients });
      else sendMail.mockRejectedValueOnce(smtpRejection());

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
      const delayedSend = delayedMailing.sendInvoice(
        invoiceId,
        { ...firstEmail, resend: true },
        pdf,
        issuer,
        mail,
        sender,
      );
      const delayedResult = delayedSuccess
        ? expect(delayedSend).resolves.toMatchObject({ sent: true })
        : expect(delayedSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      try {
        await firstWriteStarted.waiting;
        expect(await db.invoiceEmailReservation.count({ where: { invoiceId } })).toBe(1);
        await expect(
          mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender),
        ).rejects.toMatchObject({
          status: 503,
          message: 'Envoi déjà en cours',
        });
        expect(sendMail).toHaveBeenCalledTimes(1);
        resumeFirstWrite.open();
        await delayedResult;
        jest.setSystemTime(new Date(newerTime));
        const newerSend = mailing.sendInvoice(invoiceId, nextEmail, pdf, issuer, mail, sender);
        if (newerSuccess) await expect(newerSend).resolves.toMatchObject({ sent: true });
        else await expect(newerSend).rejects.toMatchObject({ message: INVOICE_EMAIL_ERROR });
      } finally {
        resumeFirstWrite.open();
        await Promise.allSettled([delayedResult]);
        jest.useRealTimers();
        await firstWorker.$disconnect();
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
