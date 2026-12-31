import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../app.module';
import { MailService, type SendMailOptions } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { withProtectedReminder } from './reminder-check';
import { firstPageTextRows } from './test/pdf-text';

it('réserve le modèle à l’admin et permet au membre de corriger un rappel incomplet', async () => {
  const db = new PrismaClient();
  const delivery = jest.fn(async (message: SendMailOptions) => [message.to]);
  const rollback = new Error('Fin des données fictives');
  try {
    // Isoler le singleton et les sessions des autres tests PostgreSQL.
    await db.$transaction(
      async (client) => {
        const module = await Test.createTestingModule({ imports: [AppModule] })
          .overrideProvider(PrismaService)
          .useValue({ client })
          .overrideProvider(MailService)
          .useValue({
            resolveRecipient: (to: string) => to,
            sendInvoiceEmail: delivery,
          })
          .compile();
        const app = module.createNestApplication();
        app.useGlobalPipes(
          new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
        );
        await app.init();
        try {
          const api = request(app.getHttpServer());
          const session = async (role: 'ADMIN' | 'MEMBER') => {
            const { id, userId } = await client.authSession.create({
              data: {
                expiresAt: new Date(Date.now() + 60000),
                user: {
                  create: {
                    name: role,
                    role,
                    email: randomUUID() + '@example.invalid',
                    passwordHash: 'test',
                  },
                },
              },
            });
            return (
              'Bearer ' +
              module
                .get(JwtService)
                .sign({ sub: userId, sid: id }, { secret: process.env.JWT_ACCESS_SECRET })
            );
          };
          const admin = await session('ADMIN');
          const member = await session('MEMBER');
          const template = {
            legalName: 'Entreprise fictive',
            reminderSubject: 'Rappel {{numero_facture}}',
            reminderBody: 'Bonjour {{nom_client}}, échéance {{date_echeance}} : {{solde_restant}}.',
          };
          await api.get('/issuer').expect(401);
          await api.put('/issuer').set('Authorization', member).send(template).expect(403);
          await api.put('/issuer').set('Authorization', admin).send(template).expect(200);
          await api
            .put('/issuer')
            .set('Authorization', admin)
            .send({ ...template, reminderSubject: '{{inconnue}}' })
            .expect(400);
          const result = await api.get('/issuer').set('Authorization', member).expect(200);
          expect(result.body).toMatchObject(template);
          const reference = 'FAC-159';
          const invoice = await client.invoice.create({
            data: {
              reference,
              status: 'ENVOYEE',
              subtotalCents: 10000,
              totalCents: 11498,
              client: { create: { companyName: 'Client fictif' } },
            },
          });
          const path = '/invoices/' + invoice.id + '/remind';
          const reviewed = { to: 'test@example.invalid', subject: 'Relu', body: 'Texte corrigé' };
          await api.post(path).send(reviewed).expect(401);
          const send = (data: object) => api.post(path).set('Authorization', member).send(data);
          await send({ ...reviewed, subject: '{{numero_facture}}', body: '{{inconnue}}' }).expect(
            400,
          );
          // Le corps omis utilise le modèle enregistré, dont l’échéance est indisponible.
          await send({ to: reviewed.to, subject: reviewed.subject }).expect(400);
          expect(delivery).not.toHaveBeenCalled();
          await send(reviewed).expect(201);
          expect(delivery).toHaveBeenCalledTimes(1);
          const [message] = delivery.mock.calls[0];
          expect(message).toMatchObject({ ...reviewed, attachmentName: 'facture-FAC-159.pdf' });
          const pdf = firstPageTextRows(message.pdfBuffer).flat().join(' ');
          expect(pdf).toContain(reference);
          expect(pdf).toContain('114,98 $');
          expect(await client.issuerProfile.findFirst()).toMatchObject(template);
          const saved = await client.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
          expect(saved).toEqual({ ...invoice, lastReminderSentAt: expect.any(Date) });

          // Après interruption, les mêmes droits suffisent pour vérifier sans envoyer.
          await expect(
            withProtectedReminder(client, invoice.id, async () => {
              throw new Error('Interruption fictive');
            }),
          ).rejects.toThrow('Interruption fictive');
          const attempt = await client.invoiceReminderCheck.findFirstOrThrow({
            where: { invoiceId: invoice.id, verifiedAt: null },
          });
          const verify = `/invoices/${invoice.id}/reminders/${attempt.id}/verify`;
          await api.post(verify).expect(401);
          await api.post(verify).set('Authorization', member).expect(204);
          await api.post(verify).set('Authorization', admin).expect(409);
          expect(delivery).toHaveBeenCalledTimes(1);
          expect(await client.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toEqual(saved);
        } finally {
          await app.close();
        }
        throw rollback;
      },
      { timeout: 15000 },
    );
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    await db.$disconnect();
  }
}, 20000);
