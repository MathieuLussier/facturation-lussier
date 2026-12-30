import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { InvoiceNumberingService } from './invoice-numbering.service';
import { InvoiceMailingService } from './invoice-mailing.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { InvoicePdfService } from './invoice-pdf.service';
import type { IssuerService } from '../issuer/issuer.service';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { MailService } from '../mail/mail.service';

jest.mock('nodemailer');
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: jest.fn(() => ({
    $queryRaw: jest.fn().mockResolvedValue([{ acquired: true, pid: 123 }]),
    $disconnect: jest.fn().mockResolvedValue(undefined),
  })),
}));

const invoiceVersion = '2026-02-01T00:00:00.000Z';
const sender = { id: 'u1', name: 'Membre fictif' };

function makeClientRow() {
  return {
    id: 'cl1',
    companyName: 'Acme',
    email: null,
    phone: null,
    addressLine: null,
    city: null,
    province: 'QC',
    postalCode: null,
    country: 'Canada',
    neq: null,
    contactName: null,
    notes: null,
    archivedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function makeInvoiceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv1',
    number: 1,
    reference: null,
    sequenceYear: null,
    sequenceNo: null,
    status: 'BROUILLON',
    clientId: 'cl1',
    projectId: null,
    billingContactId: null,
    issueDate: new Date('2026-02-01T00:00:00.000Z'),
    dueDate: null,
    notes: null,
    paidAt: null,
    paymentMethod: null,
    subtotalCents: 10000,
    gstCents: 500,
    qstCents: 998,
    totalCents: 11498,
    createdById: 'u1',
    archivedAt: null,
    createdAt: new Date('2026-02-01T00:00:00.000Z'),
    updatedAt: new Date(invoiceVersion),
    client: makeClientRow(),
    lines: [
      {
        id: 'l1',
        invoiceId: 'inv1',
        description: 'Service',
        quantity: 1,
        unitPriceCents: 10000,
        amountCents: 10000,
        position: 0,
      },
    ],
    ...overrides,
  };
}

function makePrisma() {
  const invoice = {
    findMany: jest.fn(),
    count: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
    groupBy: jest.fn(),
    aggregate: jest.fn(),
  };
  const invoiceLine = { deleteMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) };
  const reserveEmail = jest.fn().mockResolvedValue({ count: 1 });
  const invoiceAttachment = { findMany: jest.fn().mockResolvedValue([]) };
  const client = { findUnique: jest.fn() };
  const project = { findUnique: jest.fn() };
  const contact = { findUnique: jest.fn() };
  const executeRaw = jest.fn().mockResolvedValue(1);
  const queryRaw = jest.fn((strings: unknown): Promise<Array<Record<string, unknown>>> => {
    const text = Array.isArray(strings) ? strings.join(' ') : String(strings);
    if (text.includes('FOR UPDATE')) {
      return Promise.resolve([makeInvoiceRow()]);
    }
    if (text.includes('nextval')) {
      return Promise.resolve([{ attemptOrder: 1n }]);
    }
    return Promise.resolve([{ lastNumber: 1 }]);
  });
  // $transaction supporte les deux formes : tableau (Promise.all) et callback interactif.
  const c: Record<string, unknown> = {
    invoice,
    invoiceLine,
    invoiceFuelRate: { findMany: jest.fn().mockResolvedValue([]) },
    invoiceAttachment,
    invoiceReminderCheck: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    invoiceEmailReservation: {
      createMany: reserveEmail,
      findUnique: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    client,
    project,
    contact,
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
  };
  c.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => Promise<unknown>)(c)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return {
    prisma: { client: c } as unknown as PrismaService,
    invoice,
    invoiceLine,
    client,
    project,
    contact,
    executeRaw,
    queryRaw,
    reserveEmail,
  };
}

describe('InvoicesService', () => {
  it.each([
    ['2026-12-06T04:59Z', '2026-12-05'],
    ['2026-12-06T05:00Z', '2026-12-06'],
  ])('liste et tableau de bord utilisent le même filtre à %s', async (instant, civilDay) => {
    jest.useFakeTimers().setSystemTime(new Date(instant!));
    try {
      const { prisma, invoice } = makePrisma();
      invoice.count.mockResolvedValue(0);
      invoice.findMany.mockResolvedValue([]);
      invoice.aggregate.mockResolvedValue({ _sum: { totalCents: 0 }, _count: { _all: 0 } });
      const service = new InvoicesService(prisma);
      await service.list({ overdue: true });
      await service.stats();
      const where = {
        status: 'ENVOYEE',
        totalCents: { gt: 0 },
        dueDate: { lt: new Date(civilDay!) },
        archivedAt: null,
      };
      expect(invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(invoice.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('stats agrège les montants et compte par statut', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.count
      .mockResolvedValueOnce(0) // BROUILLON
      .mockResolvedValueOnce(1) // ENVOYEE
      .mockResolvedValueOnce(2) // PAYEE
      .mockResolvedValueOnce(0); // ANNULEE
    invoice.aggregate
      .mockResolvedValueOnce({ _sum: { totalCents: 11498 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 5000 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 5000 }, _count: { _all: 1 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 16498 } });
    invoice.findMany.mockResolvedValue([makeInvoiceRow()]);

    const res = await new InvoicesService(prisma).stats();

    expect(res.paidCents).toBe(11498);
    expect(res.outstandingCents).toBe(5000);
    expect(res.overdueCents).toBe(5000);
    expect(res.overdueCount).toBe(1);
    expect(res.currentMonthCents).toBe(16498);
    expect(res.countByStatus.PAYEE).toBe(2);
    expect(res.countByStatus.ENVOYEE).toBe(1);
    expect(res.countByStatus.BROUILLON).toBe(0);
    expect(res.recent).toHaveLength(1);
  });

  it('create calcule les totaux côté serveur et crée les lignes', async () => {
    const { prisma, invoice, client } = makePrisma();
    client.findUnique.mockResolvedValue(makeClientRow());
    invoice.create.mockResolvedValue(makeInvoiceRow());

    const res = await new InvoicesService(prisma).create(
      { clientId: 'cl1', lines: [{ description: 'Service', quantity: 1, unitPriceCents: 10000 }] },
      'u1',
    );

    const arg = invoice.create.mock.calls[0][0];
    expect(arg.data.subtotalCents).toBe(10000);
    expect(arg.data.gstCents).toBe(500);
    expect(arg.data.qstCents).toBe(998);
    expect(arg.data.totalCents).toBe(11498);
    expect(arg.data.lines.create[0].amountCents).toBe(10000);
    expect(res.totalCents).toBe(11498);
    expect(res.lines).toHaveLength(1);
    expect(res.client?.companyName).toBe('Acme');
  });

  it('create lève NotFound si le client est absent', async () => {
    const { prisma, invoice, client } = makePrisma();
    client.findUnique.mockResolvedValue(null);
    await expect(
      new InvoicesService(prisma).create(
        { clientId: 'x', lines: [{ description: 'a', quantity: 1, unitPriceCents: 1 }] },
        'u1',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(invoice.create).not.toHaveBeenCalled();
  });

  it('findById lève NotFound si absente', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(null);
    await expect(new InvoicesService(prisma).findById('x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('findById mappe la facture (dates ISO, lignes, client)', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow());
    const res = await new InvoicesService(prisma).findById('inv1');
    expect(res.issueDate).toBe('2026-02-01T00:00:00.000Z');
    expect(res.lines[0].description).toBe('Service');
    expect(res.client?.companyName).toBe('Acme');
  });

  it('list retourne une page mappée', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findMany.mockResolvedValue([makeInvoiceRow()]);
    invoice.count.mockResolvedValue(1);
    const res = await new InvoicesService(prisma).list({});
    expect(res.total).toBe(1);
    expect(res.items[0].number).toBe(1);
  });

  it('remove supprime quand la facture est BROUILLON', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'BROUILLON' }));
    invoice.delete.mockResolvedValue(makeInvoiceRow());
    await new InvoicesService(prisma).remove('inv1');
    expect(invoice.delete).toHaveBeenCalledWith({ where: { id: 'inv1' } });
  });

  it("remove lève ConflictException si la facture n'est pas BROUILLON", async () => {
    const { prisma, invoice, queryRaw } = makePrisma();
    queryRaw.mockResolvedValueOnce([{ status: 'ENVOYEE' }]);
    await expect(new InvoicesService(prisma).remove('inv1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(invoice.delete).not.toHaveBeenCalled();
  });

  it('archive positionne archivedAt et retourne la facture', async () => {
    const { prisma, invoice } = makePrisma();
    const archived = makeInvoiceRow({ archivedAt: new Date('2026-03-01T00:00:00.000Z') });
    invoice.findUnique.mockResolvedValue(makeInvoiceRow());
    invoice.update.mockResolvedValue(archived);
    const res = await new InvoicesService(prisma).archive('inv1');
    const call = invoice.update.mock.calls[0][0];
    expect(call.data.archivedAt).toBeInstanceOf(Date);
    expect(res.archivedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it('unarchive efface archivedAt et retourne la facture', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ archivedAt: new Date() }));
    invoice.update.mockResolvedValue(makeInvoiceRow({ archivedAt: null }));
    const res = await new InvoicesService(prisma).unarchive('inv1');
    const call = invoice.update.mock.calls[0][0];
    expect(call.data.archivedAt).toBeNull();
    expect(res.archivedAt).toBeNull();
  });

  it('list filtre archivedAt: null par défaut', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findMany.mockResolvedValue([makeInvoiceRow()]);
    invoice.count.mockResolvedValue(1);
    await new InvoicesService(prisma).list({});
    const [findManyCall, countCall] = invoice.findMany.mock.calls[0][0]
      ? [invoice.findMany.mock.calls[0][0], invoice.count.mock.calls[0][0]]
      : [null, null];
    expect(findManyCall?.where).toEqual({ archivedAt: null });
    expect(countCall?.where).toEqual({ archivedAt: null });
  });

  it('list ne montre que les archivées quand archivedOnly est vrai', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findMany.mockResolvedValue([makeInvoiceRow()]);
    invoice.count.mockResolvedValue(1);
    await new InvoicesService(prisma).list({
      archivedOnly: true,
    });
    const findManyArg = invoice.findMany.mock.calls[0][0];
    expect(findManyArg?.where?.archivedAt).toEqual({ not: null });
  });

  it('list filtre par statut', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findMany.mockResolvedValue([]);
    invoice.count.mockResolvedValue(0);
    await new InvoicesService(prisma).list({
      status: 'ENVOYEE',
    });
    expect(invoice.findMany.mock.calls[0][0]?.where).toMatchObject({ status: 'ENVOYEE' });
  });

  it.each([
    ['2026-12-04T04:59:59.999Z', '2026-12-03'],
    ['2026-12-04T05:00:00.000Z', '2026-12-04'],
    ['2026-07-04T03:59:59.999Z', '2026-07-03'],
    ['2026-07-04T04:00:00.000Z', '2026-07-04'],
  ])(
    'list filtre les factures en retard selon le jour civil au Québec à %s',
    async (now, expectedDay) => {
      jest.useFakeTimers().setSystemTime(new Date(now));
      try {
        const { prisma, invoice } = makePrisma();
        invoice.findMany.mockResolvedValue([]);
        invoice.count.mockResolvedValue(0);
        await new InvoicesService(prisma).list({
          overdue: true,
        });
        const where = {
          archivedAt: null,
          status: 'ENVOYEE',
          totalCents: { gt: 0 },
          dueDate: { lt: new Date(expectedDay) },
        };
        expect(invoice.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
        expect(invoice.count).toHaveBeenCalledWith({ where });
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('toInvoice: deletable est vrai pour BROUILLON, faux sinon', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'BROUILLON' }));
    const brouillon = await new InvoicesService(prisma).findById('inv1');
    expect(brouillon.deletable).toBe(true);

    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'ENVOYEE' }));
    const envoyee = await new InvoicesService(prisma).findById('inv1');
    expect(envoyee.deletable).toBe(false);
  });

  it('stats: recent porte archivedAt: null, les agrégats non', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(0);
    invoice.aggregate
      .mockResolvedValueOnce({ _sum: { totalCents: 0 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 0 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 0 }, _count: { _all: 0 } })
      .mockResolvedValueOnce({ _sum: { totalCents: 0 } });
    invoice.findMany.mockResolvedValue([]);

    await new InvoicesService(prisma).stats();

    const recentArg = invoice.findMany.mock.calls[0][0];
    expect(recentArg.where).toEqual({ archivedAt: null });

    // Les agrégats count/aggregate ne doivent pas filtrer archivedAt
    const payeeAggCall = invoice.aggregate.mock.calls[0][0];
    expect(payeeAggCall.where).not.toHaveProperty('archivedAt');
  });

  // --- Édition de facture ------------------------------------------------

  it('update lève ConflictException si la facture est PAYEE', async () => {
    const { prisma, invoiceLine, queryRaw } = makePrisma();
    queryRaw.mockResolvedValueOnce([makeInvoiceRow({ status: 'PAYEE' })]);
    await expect(
      new InvoicesService(prisma).update('inv1', {
        expectedUpdatedAt: invoiceVersion,
        lines: [{ description: 'a', quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(invoiceLine.deleteMany).not.toHaveBeenCalled();
  });

  it('update lève ConflictException si la facture est ANNULEE', async () => {
    const { prisma, queryRaw } = makePrisma();
    queryRaw.mockResolvedValueOnce([makeInvoiceRow({ status: 'ANNULEE' })]);
    await expect(
      new InvoicesService(prisma).update('inv1', {
        expectedUpdatedAt: invoiceVersion,
        lines: [{ description: 'a', quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('update recalcule les totaux et remplace les lignes (BROUILLON)', async () => {
    const { prisma, invoice, invoiceLine, client } = makePrisma();
    client.findUnique.mockResolvedValue(makeClientRow());
    invoice.update.mockResolvedValue(makeInvoiceRow({ subtotalCents: 20000 }));

    await new InvoicesService(prisma).update('inv1', {
      expectedUpdatedAt: invoiceVersion,
      lines: [{ description: 'Service', quantity: 2, unitPriceCents: 10000 }],
    });

    expect(invoiceLine.deleteMany).toHaveBeenCalledWith({ where: { invoiceId: 'inv1' } });
    const arg = invoice.update.mock.calls[0][0];
    expect(arg.data.subtotalCents).toBe(20000);
    expect(arg.data.gstCents).toBe(1000);
    expect(arg.data.qstCents).toBe(1995);
    expect(arg.data.totalCents).toBe(22995);
    expect(arg.data.lines.create[0].amountCents).toBe(20000);
  });

  it('update sans lignes modifie l’en-tête seul si la facture était déjà sans projet', async () => {
    const { prisma, invoice, invoiceLine, client } = makePrisma();
    const original = makeInvoiceRow();
    client.findUnique.mockResolvedValue(makeClientRow());
    invoice.update.mockResolvedValue({ ...original, notes: 'Note mise à jour' });

    const updated = await new InvoicesService(prisma).update('inv1', {
      expectedUpdatedAt: invoiceVersion,
      notes: 'Note mise à jour',
    });

    expect(invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inv1' },
        data: {
          clientId: 'cl1',
          notes: 'Note mise à jour',
          updatedAt: expect.any(Date),
        },
      }),
    );
    expect(invoiceLine.deleteMany).not.toHaveBeenCalled();
    expect(updated.notes).toBe('Note mise à jour');
    expect(updated.lines[0]?.id).toBe('l1');
  });

  it.each([
    { currentProject: 'projet1', requestedProject: undefined },
    { currentProject: null, requestedProject: 'projet1' },
  ])('update sans lignes refuse un projet existant ou demandé (%j)', async (example) => {
    const { prisma, invoice, invoiceLine, queryRaw } = makePrisma();
    queryRaw.mockResolvedValueOnce([makeInvoiceRow({ projectId: example.currentProject })]);

    await expect(
      new InvoicesService(prisma).update('inv1', {
        expectedUpdatedAt: invoiceVersion,
        projectId: example.requestedProject,
        notes: 'Note mise à jour',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(invoice.update).not.toHaveBeenCalled();
    expect(invoiceLine.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    { lines: undefined },
    { lines: [{ description: 'Service', quantity: 2, unitPriceCents: 10000 }] },
  ])('update refuse une version périmée sous verrou (%j)', async ({ lines }) => {
    const { prisma, invoice, invoiceLine, queryRaw } = makePrisma();
    await expect(
      new InvoicesService(prisma).update('inv1', {
        expectedUpdatedAt: '2026-01-31T00:00:00.000Z',
        notes: 'Note fictive',
        lines,
      }),
    ).rejects.toThrow('La facture a été modifiée depuis l’ouverture du formulaire.');
    expect(queryRaw.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
    );
    expect(invoice.update).not.toHaveBeenCalled();
    expect(invoiceLine.deleteMany).not.toHaveBeenCalled();
  });

  it('update est autorisé pour une facture ENVOYEE', async () => {
    const { prisma, invoice, client, queryRaw } = makePrisma();
    client.findUnique.mockResolvedValue(makeClientRow());
    invoice.update.mockResolvedValue(
      makeInvoiceRow({ status: 'ENVOYEE', reference: 'FAC-2026-0003' }),
    );
    queryRaw.mockResolvedValueOnce([makeInvoiceRow({ status: 'ENVOYEE' })]);
    const res = await new InvoicesService(prisma).update('inv1', {
      expectedUpdatedAt: invoiceVersion,
      lines: [{ description: 'a', quantity: 1, unitPriceCents: 5000 }],
    });
    expect(res.status).toBe('ENVOYEE');
  });

  // --- Paiement (« marquer payée ») --------------------------------------

  // --- Envoi par courriel ------------------------------------------------

  function fakePdf() {
    return {
      generate: jest.fn().mockResolvedValue(Buffer.from('pdf')),
    } as unknown as InvoicePdfService;
  }
  function fakeIssuer() {
    return { get: jest.fn().mockResolvedValue(null) } as unknown as IssuerService;
  }
  function fakeMail(configured = true) {
    return {
      resolveRecipient: (to: string) => {
        if (!configured) throw new ServiceUnavailableException();
        return to;
      },
      sendInvoiceEmail: jest.fn().mockResolvedValue(['client@example.test']),
    } as unknown as MailService;
  }

  it.each([
    { SMTP_DEPLOYMENT_MODE: '' },
    { SMTP_DEPLOYMENT_MODE: 'inconnu' },
    { SMTP_DEPLOYMENT_MODE: 'demo' },
    { SMTP_DEPLOYMENT_MODE: 'demo', SMTP_TEST_RECIPIENT: 'invalide' },
  ])('refuse le routage avant la numérotation', async (routing) => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow());
    const numbering = new InvoiceNumberingService(prisma);
    const reserveNumber = jest.spyOn(numbering, 'reserveNumber');
    const sendMail = jest.fn();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const mail = new MailService(new ConfigService({ ...routing, SMTP_HOST: 'smtp.example.test' }));
    await expect(
      new InvoiceMailingService(prisma, numbering).sendInvoice(
        'inv1',
        { to: 'client@example.test', subject: 'Facture' },
        fakePdf(),
        fakeIssuer(),
        mail,
        sender,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(reserveNumber).not.toHaveBeenCalled();
    expect(invoice.findUnique).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each(['sendInvoice', 'sendReminder'] as const)(
    'capture le courrier de %s en démo',
    async (method) => {
      const { prisma, invoice, queryRaw } = makePrisma();
      const row = makeInvoiceRow({ status: 'ENVOYEE', reference: 'FAC-2026-0001' });
      invoice.findUnique.mockResolvedValue(row);
      if (method === 'sendReminder') queryRaw.mockResolvedValueOnce([row]);
      const testRecipient = 'capture@example.test';
      const sendMail = jest.fn().mockResolvedValue({ accepted: [testRecipient] });
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
      const mail = new MailService(
        new ConfigService({
          NODE_ENV: 'production',
          SMTP_HOST: 'smtp.example.test',
          SMTP_DEPLOYMENT_MODE: 'demo',
          SMTP_TEST_RECIPIENT: testRecipient,
        }),
      );
      const delivery = jest.spyOn(mail, 'sendInvoiceEmail');
      const mailing = new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma));
      const args = [
        'inv1',
        { to: 'client@example.test', subject: 'Document', resend: true },
        fakePdf(),
        fakeIssuer(),
        mail,
      ] as const;
      if (method === 'sendInvoice') await mailing.sendInvoice(...args, sender);
      else await mailing.sendReminder(...args);
      expect(sendMail).toHaveBeenCalledTimes(1);
      const [message] = sendMail.mock.calls[0];
      expect(message.to).toBe(testRecipient);
      expect(message.envelope.to).toEqual([testRecipient]);
      expect(message).not.toHaveProperty('cc');
      expect(message).not.toHaveProperty('bcc');
      await expect(delivery.mock.results[0].value).resolves.toEqual([testRecipient]);
    },
  );

  it('sendInvoice garde le succès SMTP si le rang de la trace ne peut pas être attribué', async () => {
    const { prisma, invoice, executeRaw, queryRaw } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'ENVOYEE' }));
    queryRaw.mockResolvedValueOnce([{ id: 'inv1' }]).mockRejectedValueOnce(new Error('rang indisponible'));
    const service = new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma));

    await expect(
      service.sendInvoice(
        'inv1',
        { to: 'client@example.test', subject: 'Facture fictive', resend: true },
        fakePdf(),
        fakeIssuer(),
        fakeMail(),
        sender,
      ),
    ).resolves.toEqual({ sent: true, newStatus: 'ENVOYEE' });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(invoice.update).not.toHaveBeenCalled();
  });

  it('sendInvoice ne passe pas au transport quand le verrou est indisponible', async () => {
    const { prisma, invoice, reserveEmail } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'ENVOYEE' }));
    reserveEmail.mockRejectedValueOnce(new Error('réservation indisponible'));
    const mail = fakeMail();
    const service = new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma));

    await expect(
      service.sendInvoice(
        'inv1',
        { to: 'a@example.test', subject: 'Facture' },
        fakePdf(),
        fakeIssuer(),
        mail,
        sender,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(mail.sendInvoiceEmail).not.toHaveBeenCalled();
    expect(invoice.update).not.toHaveBeenCalled();
  });

  it('sendInvoice écarte une réservation occupée sans la libérer', async () => {
    const { prisma, invoice, reserveEmail, executeRaw, queryRaw } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow());
    reserveEmail.mockResolvedValueOnce({ count: 0 });
    const mail = fakeMail();
    const service = new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma));

    await expect(
      service.sendInvoice(
        'inv1',
        { to: 'a@example.test', subject: 'Facture', expectedFirstSendUpdatedAt: invoiceVersion },
        fakePdf(),
        fakeIssuer(),
        mail,
        sender,
      ),
    ).rejects.toMatchObject({ status: 503, message: 'Envoi déjà en cours' });

    expect(invoice.update).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(prisma.client.invoiceEmailReservation.deleteMany).not.toHaveBeenCalled();
    expect(mail.sendInvoiceEmail).not.toHaveBeenCalled();
  });

  it('sendInvoice lève 503 si le courriel n’est pas configuré', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow());
    await expect(
      new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma)).sendInvoice(
        'inv1',
        { to: 'a@b.com', subject: 'S' },
        fakePdf(),
        fakeIssuer(),
        fakeMail(false),
        sender,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('sendReminder rejette une facture non ENVOYEE', async () => {
    const { prisma, invoice } = makePrisma();
    invoice.findUnique.mockResolvedValue(makeInvoiceRow({ status: 'BROUILLON' }));
    await expect(
      new InvoiceMailingService(prisma, new InvoiceNumberingService(prisma)).sendReminder(
        'inv1',
        { to: 'a@b.com', subject: 'Rappel' },
        fakePdf(),
        fakeIssuer(),
        fakeMail(),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
