import { randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Invoice, InvoiceNotification, InvoiceStatus } from '@facturation/core';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoicesService } from './invoices.service';

describe('Actions de facture (PostgreSQL)', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  let clientId: string;
  const sendInvoiceEmail = jest.fn();
  const paidAt = new Date('2026-02-03T14:00:00Z');
  const actorName = 'Membre fictif';

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ resolveRecipient: (to: string) => to, sendInvoiceEmail })
      .overrideProvider(InvoicePdfService)
      .useValue({ generate: async () => Buffer.from('PDF fictif') })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    db = module.get(PrismaService).client;

    const email = `invoice-actions-${randomUUID()}@example.test`;
    const password = 'FactureTest123!';
    const user = await module
      .get(AuthService)
      .createUser({ email, name: actorName, password, role: 'MEMBER' });
    userId = user.id;
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    authorization = `Bearer ${(login.body as { accessToken: string }).accessToken}`;
    const client = await db.client.create({ data: { companyName: 'Client fictif actions' } });
    clientId = client.id;
  }, 30_000);

  afterAll(async () => {
    try {
      if (clientId) {
        await db.invoice.deleteMany({ where: { clientId } });
        await db.client.delete({ where: { id: clientId } });
      }
      if (userId) await db.user.delete({ where: { id: userId } });
    } finally {
      await app?.close();
    }
  });

  function createInvoice(status: InvoiceStatus, archived = status === 'PAYEE') {
    return db.invoice.create({
      data: {
        clientId,
        status,
        archivedAt: archived ? new Date() : null,
        reference: status === 'BROUILLON' ? null : `FAC-2026-${randomUUID()}`,
        paidAt: status === 'PAYEE' ? paidAt : null,
        paymentMethod: status === 'PAYEE' ? 'CHEQUE' : null,
        lines: {
          create: { description: 'Transport', quantity: 1, unitPriceCents: 10000, amountCents: 10000 },
        },
        subtotalCents: 10000,
        gstCents: 500,
        qstCents: 998,
        totalCents: 11498,
      },
    });
  }

  it('isole les lectures, filtre les avis et exige une session active', async () => {
    const auth = app.get(AuthService);
    const email = `avis-${randomUUID()}@example.test`;
    const password = 'FactureTest123!';
    const other = await auth.createUser({ email, password, name: 'Autre membre', role: 'MEMBER' });
    try {
      const token = `Bearer ${(await auth.login(email, password)).tokens.accessToken}`;
      const draft = await createInvoice('BROUILLON');
      const sent = await createInvoice('ENVOYEE');
      const reference = `FAC-${randomUUID()}`;
      await db.invoiceEmailReservation.create({
        data: { invoiceId: draft.id, token: randomUUID(), reference, needsVerification: true },
      });
      await db.invoice.update({
        where: { id: sent.id },
        data: { dueDate: new Date('2000-01-01') },
      });

      const path = '/invoices/notifications';
      const list = async (session: string) => {
        const response = await request(app.getHttpServer())
          .get(path)
          .set('Authorization', session)
          .expect('Cache-Control', 'private, no-store')
          .expect(200);
        return (response.body as InvoiceNotification[]).filter((item) =>
          [draft.id, sent.id].includes(item.invoiceId),
        );
      };
      const verify = { invoiceId: draft.id, reference, kind: 'VERIFY_SEND', read: false };
      const overdue = { invoiceId: sent.id, reference: sent.reference, kind: 'OVERDUE', read: false };
      const read = `/invoices/${draft.id}/notifications/VERIFY_SEND/read`;
      await request(app.getHttpServer()).get(path).expect(401);
      await request(app.getHttpServer()).patch(read).expect(401);
      expect(await list(authorization)).toHaveLength(2);
      expect(await list(authorization)).toEqual(expect.arrayContaining([verify, overdue]));
      for (let i = 0; i < 2; i++) {
        await request(app.getHttpServer()).patch(read).set('Authorization', authorization).expect(204);
      }
      expect(await db.invoiceNotificationRead.count({ where: { invoiceId: draft.id } })).toBe(1);
      expect(await list(authorization)).toEqual(
        expect.arrayContaining([{ ...verify, read: true }, overdue]),
      );
      expect(await list(token)).toEqual(expect.arrayContaining([verify, overdue]));

      await db.invoice.update({ where: { id: sent.id }, data: { archivedAt: new Date() } });
      await db.invoiceEmailReservation.update({
        where: { invoiceId: draft.id },
        data: { needsVerification: false },
      });
      expect(await list(authorization)).toEqual([]);
      await request(app.getHttpServer()).patch(read).set('Authorization', authorization).expect(404);
      await db.user.update({ where: { id: other.id }, data: { isActive: false } });
      await request(app.getHttpServer()).get(path).set('Authorization', token).expect(401);
      await request(app.getHttpServer()).patch(read).set('Authorization', token).expect(401);
    } finally {
      await db.user.delete({ where: { id: other.id } });
    }
  }, 30000);

  function action(id: string, name: string) {
    return request(app.getHttpServer())
      .patch(`/invoices/${id}/${name}`)
      .set('Authorization', authorization);
  }

  function detail(id: string) {
    return request(app.getHttpServer())
      .get(`/invoices/${id}`)
      .set('Authorization', authorization);
  }

  async function history(id: string) {
    const { body } = await detail(id).expect(200);
    return (body as Invoice).statusHistory;
  }

  const payment = { paidAt: '2026-02-03', paymentMethod: 'CHEQUE', amountCents: 11498 };

  it('refuse l’ancienne route de statut et le statut dans la modification ordinaire', async () => {
    const draft = await createInvoice('BROUILLON');
    await action(draft.id, 'status').send({ status: 'ENVOYEE' }).expect(404);
    await request(app.getHttpServer())
      .patch(`/invoices/${draft.id}`)
      .set('Authorization', authorization)
      .send({ status: 'ENVOYEE', expectedUpdatedAt: draft.updatedAt.toISOString() })
      .expect(400);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).toEqual(draft);
  });

  it.each(['BROUILLON', 'PAYEE', 'ANNULEE'] as const)(
    'refuse paiement et annulation sur une facture %s et préserve ses données',
    async (status) => {
      const invoice = await createInvoice(status);
      await action(invoice.id, 'payment').send(payment).expect(409);
      await action(invoice.id, 'cancel').expect(409);
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toEqual(invoice);
    },
  );

  it('exclut les factures en retard archivées du compteur et du montant du tableau de bord', async () => {
    const dueDate = new Date('2000-01-01');
    const active = await createInvoice('ENVOYEE');
    const archived = await createInvoice('ENVOYEE');
    await db.invoice.updateMany({
      where: { id: { in: [active.id, archived.id] } },
      data: { dueDate },
    });
    await db.invoice.update({
      where: { id: archived.id },
      data: { totalCents: 23000 },
    });
    await action(archived.id, 'archive').expect(200);

    const list = async (archivedOnly: boolean) => {
      const response = await request(app.getHttpServer())
        .get('/invoices')
        .query({ overdue: true, archivedOnly, pageSize: 500 })
        .set('Authorization', authorization)
        .expect(200);
      return response.body as { items: { id: string; totalCents: number }[]; total: number };
    };
    const activeList = await list(false);
    const archivedList = await list(true);
    expect(activeList.items.map(({ id }) => id)).toContain(active.id);
    expect(activeList.items.map(({ id }) => id)).not.toContain(archived.id);
    expect(archivedList.items).toContainEqual(expect.objectContaining({
      id: archived.id, totalCents: 23000, dueDate: dueDate.toISOString(),
    }));

    const stats = await request(app.getHttpServer())
      .get('/invoices/stats')
      .set('Authorization', authorization)
      .expect(200);
    expect(stats.body).toMatchObject({
      overdueCount: activeList.total,
      overdueCents: activeList.items.reduce((sum, invoice) => sum + invoice.totalCents, 0),
    });
  });

  it('exige une date, un mode et le total courant pour enregistrer le paiement', async () => {
    // La suite CSV compare les pages des factures payées actives pendant cette suite.
    const sent = await createInvoice('ENVOYEE', true);
    await action(sent.id, 'payment')
      .send({ ...payment, paidAt: '2026-02-30' })
      .expect(400);
    await action(sent.id, 'payment')
      .send({ ...payment, paymentMethod: undefined })
      .expect(400);
    await action(sent.id, 'payment')
      .send({ ...payment, amountCents: undefined })
      .expect(400);
    await action(sent.id, 'payment')
      .send({ ...payment, amountCents: 11000 })
      .expect(409);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual(sent);
    expect(await history(sent.id)).toEqual([]);

    const beforePayment = Date.now();
    const response = await action(sent.id, 'payment').send(payment).expect(200);
    expect(response.body).toMatchObject({
      status: 'PAYEE',
      reference: sent.reference,
      totalCents: sent.totalCents,
      paidAt: '2026-02-03T00:00:00.000Z',
      paymentMethod: 'CHEQUE',
    });
    await action(sent.id, 'payment')
      .send({ ...payment, paymentMethod: 'CARTE' })
      .expect(409);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual({
      ...sent,
      status: 'PAYEE',
      paidAt: new Date('2026-02-03'),
      paymentMethod: 'CHEQUE',
      updatedAt: expect.any(Date),
    });
    const entries = (await history(sent.id))!;
    expect(entries).toEqual([
      {
        id: expect.any(String),
        previousStatus: 'ENVOYEE',
        newStatus: 'PAYEE',
        actorId: userId,
        actorName,
        transitionedAt: expect.any(String),
        note: null,
      },
    ]);
    expect(response.body.statusHistory).toEqual(entries);
    expect(Date.parse(entries[0]!.transitionedAt)).toBeGreaterThanOrEqual(beforePayment);
    expect(Date.parse(entries[0]!.transitionedAt)).toBeLessThanOrEqual(Date.now());
    const csv = await request(app.getHttpServer())
      .get('/invoices/export.csv')
      .query({ archivedOnly: true, status: 'PAYEE' })
      .set('Authorization', authorization)
      .expect(200);
    expect(csv.text.split('\r\n').find((line) => line.startsWith(`"${sent.reference}";`)))
      .toMatch(/;"2026-02-03";"CHEQUE"$/);
  });

  function groupPayment() {
    return request(app.getHttpServer()).post('/invoices/payments').set('Authorization', authorization);
  }

  const deposit = { paidAt: '2026-12-11', paymentMethod: 'DEPOT_DIRECT' };

  function selection(invoice: Awaited<ReturnType<typeof createInvoice>>) {
    return {
      id: invoice.id,
      amountCents: invoice.totalCents,
      expectedUpdatedAt: invoice.updatedAt.toISOString(),
    };
  }

  it('valide la session, le mode, la date et chaque sélection avant tout paiement', async () => {
    const sent = await createInvoice('ENVOYEE', true);
    const item = selection(sent);
    const body = { ...deposit, invoices: [item] };
    await request(app.getHttpServer()).post('/invoices/payments').send(body).expect(401);
    for (const invalid of [
      { paymentMethod: 'INCONNU' },
      { paidAt: '2026-02-30' },
      { invoices: [] },
      { invoices: [item, item] },
      { invoices: [item, { ...item, id: 'autre', expectedUpdatedAt: undefined }] },
      { invoices: [{ ...item, amountCents: -1 }] },
      { invoices: [null] },
    ]) {
      await groupPayment().send({ ...body, ...invalid }).expect(400);
    }
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual(sent);
    expect(await history(sent.id)).toEqual([]);
  });

  it('signale les factures inadmissibles et les changements sans écraser de paiement', async () => {
    const sent = () => createInvoice('ENVOYEE', true);
    const changed = await sent();
    const amount = await sent();
    const paid = await sent();
    const other = await sent();
    const draft = await createInvoice('BROUILLON', true);
    const cancelled = await createInvoice('ANNULEE', true);
    const inconsistent = await db.invoice.update({
      where: { id: (await sent()).id },
      data: { paidAt, paymentMethod: 'CHEQUE' },
    });
    const correction = await request(app.getHttpServer())
      .patch(`/invoices/${changed.id}`)
      .set('Authorization', authorization)
      .send({ notes: 'Correction fictive', expectedUpdatedAt: changed.updatedAt.toISOString() })
      .expect(200);
    expect(correction.body).toMatchObject({ status: changed.status, totalCents: changed.totalCents });
    await action(paid.id, 'payment').send(payment).expect(200);
    const before = await db.invoice.findUniqueOrThrow({ where: { id: paid.id } });
    const invoices = [
      selection(changed),
      { ...selection(amount), amountCents: amount.totalCents - 1 },
      ...[paid, draft, cancelled, inconsistent, other].map(selection),
    ];
    const response = await groupPayment().send({ ...deposit, invoices }).expect(200);
    expect(response.body).toEqual([
      { id: changed.id, recorded: false, reason: expect.stringContaining('modifiée') },
      { id: amount.id, recorded: false, reason: expect.stringContaining('intégral') },
      ...[paid, draft, cancelled, inconsistent].map(({ id }) => ({
        id, recorded: false, reason: expect.any(String),
      })),
      { id: other.id, recorded: true },
    ]);
    for (const invoice of [amount, draft, cancelled, inconsistent, before]) {
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toEqual(invoice);
    }
    expect(await history(paid.id)).toHaveLength(1);
    expect(await history(changed.id)).toEqual([]);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: changed.id } })).toMatchObject({
      status: 'ENVOYEE', notes: 'Correction fictive', paidAt: null, paymentMethod: null,
    });
    expect(await history(other.id)).toEqual([
      expect.objectContaining({ previousStatus: 'ENVOYEE', newStatus: 'PAYEE', actorId: userId }),
    ]);
  });

  it('sérialise deux confirmations concurrentes et conserve une seule transition', async () => {
    const sent = await createInvoice('ENVOYEE', true);
    const body = { ...deposit, invoices: [selection(sent)] };
    const responses = await Promise.all([groupPayment().send(body), groupPayment().send(body)]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    expect(responses.map(({ body }) => body[0].recorded).sort()).toEqual([false, true]);
    expect(await history(sent.id)).toHaveLength(1);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({
      paidAt: new Date(deposit.paidAt), paymentMethod: deposit.paymentMethod, status: 'PAYEE',
    });
  });

  it('annule une facture envoyée en préservant sa référence, ses dates et ses montants', async () => {
    const sent = await createInvoice('ENVOYEE');
    await request(app.getHttpServer()).patch(`/invoices/${sent.id}/cancel`).expect(401);
    const response = await action(sent.id, 'cancel').expect(200);
    expect(response.body).toMatchObject({ status: 'ANNULEE', reference: sent.reference });
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual({
      ...sent,
      status: 'ANNULEE',
      updatedAt: expect.any(Date),
    });
    await action(sent.id, 'cancel').expect(409);
    const entries = await history(sent.id);
    expect(response.body.statusHistory).toEqual(entries);
    expect(entries).toEqual([
      expect.objectContaining({
        previousStatus: 'ENVOYEE',
        newStatus: 'ANNULEE',
        actorId: userId,
        actorName,
      }),
    ]);
  });

  it('sérialise un paiement et une annulation concurrents', async () => {
    const sent = await createInvoice('ENVOYEE', true);
    const results = await Promise.all([
      action(sent.id, 'payment').send(payment),
      action(sent.id, 'cancel'),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({
      status: results[0].status === 200 ? 'PAYEE' : 'ANNULEE',
      paymentMethod: results[0].status === 200 ? 'CHEQUE' : null,
      reference: sent.reference,
    });
    expect(await history(sent.id)).toEqual([
      expect.objectContaining({
        previousStatus: 'ENVOYEE',
        newStatus: results[0].status === 200 ? 'PAYEE' : 'ANNULEE',
        actorId: userId,
      }),
    ]);
  });

  it.each(['paiement', 'annulation'])(
    'annule le changement et son historique si la transaction du parcours %s échoue',
    async (flow) => {
      const sent = await createInvoice('ENVOYEE');
      const interrupted = db.$extends({
        query: {
          invoiceStatusHistory: {
            async create({ args, query }) {
              await query(args);
              throw new Error('Validation de l’historique indisponible');
            },
          },
        },
      });
      const invoices = new InvoicesService({ client: interrupted } as PrismaService);
      const actor = { id: userId, name: actorName };
      const transition =
        flow === 'paiement'
          ? invoices.recordPayment(sent.id, { ...payment, paymentMethod: 'CHEQUE' }, actor)
          : invoices.cancel(sent.id, actor);
      await expect(transition).rejects.toThrow('Validation de l’historique indisponible');
      expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual(sent);
      expect(await history(sent.id)).toEqual([]);
    },
  );

  it('expose la chronologie depuis la fiche authentifiée et ignore les mises à jour sans transition', async () => {
    const draft = await createInvoice('BROUILLON');
    await request(app.getHttpServer()).get(`/invoices/${draft.id}`).expect(401);
    await detail('absente').expect(404);
    expect(await history(draft.id)).toEqual([]);
    sendInvoiceEmail.mockResolvedValueOnce(['destinataire@example.test']);
    try {
      await request(app.getHttpServer())
        .post(`/invoices/${draft.id}/send`)
        .set('Authorization', authorization)
        .send({
          to: 'destinataire@example.test',
          subject: 'Facture fictive',
          expectedFirstSendUpdatedAt: draft.updatedAt.toISOString(),
        })
        .expect(201);
      expect(sendInvoiceEmail).toHaveBeenCalledTimes(1);
    } finally {
      sendInvoiceEmail.mockClear();
    }
    await action(draft.id, 'archive').expect(200);
    await action(draft.id, 'payment').send(payment).expect(200);
    const entries = (await history(draft.id))!;
    expect(entries).toEqual([
      expect.objectContaining({ previousStatus: 'BROUILLON', newStatus: 'ENVOYEE', actorId: userId }),
      expect.objectContaining({ previousStatus: 'ENVOYEE', newStatus: 'PAYEE', actorId: userId }),
    ]);
    expect(Date.parse(entries[1]!.transitionedAt)).toBeGreaterThanOrEqual(
      Date.parse(entries[0]!.transitionedAt),
    );
  });

  it('supprime le brouillon et refuse de supprimer une facture envoyée', async () => {
    const draft = await createInvoice('BROUILLON');
    const sent = await createInvoice('ENVOYEE');
    const remove = (id: string) =>
      request(app.getHttpServer()).delete(`/invoices/${id}`).set('Authorization', authorization);
    await remove(draft.id).expect(204);
    await remove(sent.id).expect(409);
    expect(await db.invoice.findUnique({ where: { id: draft.id } })).toBeNull();
    expect(await db.invoice.findUniqueOrThrow({ where: { id: sent.id } })).toEqual(sent);
  });

  it.each(['PAYEE', 'ANNULEE'] as const)(
    'refuse l’envoi d’une facture %s avant le transport',
    async (status) => {
      const invoice = await createInvoice(status);
      await request(app.getHttpServer())
        .post(`/invoices/${invoice.id}/send`)
        .set('Authorization', authorization)
        .send({ to: 'destinataire@example.test', subject: 'Facture fictive' })
        .expect(409);
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toEqual(invoice);
    },
  );

  it('refuse toujours le rappel d’un brouillon avant le transport', async () => {
    const draft = await createInvoice('BROUILLON');
    await request(app.getHttpServer())
      .post(`/invoices/${draft.id}/remind`)
      .set('Authorization', authorization)
      .send({ to: 'destinataire@example.test', subject: 'Rappel fictif' })
      .expect(400);
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
  });
});
