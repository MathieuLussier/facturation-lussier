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

  function cancelInvoice(id: string) {
    return request(app.getHttpServer())
      .patch(`/invoices/${id}/status`)
      .set('Authorization', authorization)
      .send({ status: 'ANNULEE' });
  }

  it('refuse l’annulation d’une facture payée et conserve ses données de paiement', async () => {
    const paid = await createInvoice('PAYEE');
    const response = await cancelInvoice(paid.id).expect(409);
    expect(response.body.message).toContain('PAYEE → ANNULEE');
    expect(await db.invoice.findUniqueOrThrow({ where: { id: paid.id } })).toEqual(paid);
  });

  it('autorise toujours l’annulation d’une facture envoyée', async () => {
    const sent = await createInvoice('ENVOYEE');
    const response = await cancelInvoice(sent.id).expect(200);
    expect(response.body).toMatchObject({ status: 'ANNULEE', reference: sent.reference });
  });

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
