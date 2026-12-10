import { randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { InvoiceStatus } from '@facturation/core';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

describe('Actions de facture (PostgreSQL)', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  let clientId: string;
  const sendInvoiceEmail = jest.fn();
  const paidAt = new Date('2026-02-03T14:00:00Z');

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ resolveRecipient: (to: string) => to, sendInvoiceEmail })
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
      .createUser({ email, name: 'Membre fictif', password, role: 'MEMBER' });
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

  function createInvoice(status: InvoiceStatus) {
    return db.invoice.create({
      data: {
        clientId,
        status,
        reference: status === 'BROUILLON' ? null : `FAC-2026-${randomUUID()}`,
        paidAt: status === 'PAYEE' ? paidAt : null,
        paymentMethod: status === 'PAYEE' ? 'CHEQUE' : null,
        subtotalCents: 10000,
        gstCents: 500,
        qstCents: 998,
        totalCents: 11498,
      },
    });
  }

  function action(id: string, name: string) {
    return request(app.getHttpServer())
      .patch(`/invoices/${id}/${name}`)
      .set('Authorization', authorization);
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
    const sent = await createInvoice('ENVOYEE');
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
  });

  it('sérialise un paiement et une annulation concurrents', async () => {
    const sent = await createInvoice('ENVOYEE');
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
