import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Invoice, Project } from '@facturation/core';
import type { Prisma } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

// Observer une attente PostgreSQL réelle, sans présumer de la vitesse des requêtes.
async function blockedBy(tx: Prisma.TransactionClient, blocker: number) {
  const deadline = Date.now() + 2000;
  do {
    const [waiter] = await tx.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_locks WHERE NOT granted AND ${blocker}::int = ANY(pg_blocking_pids(pid))
    `;
    if (waiter) return waiter.pid;
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error(`Aucune requête en attente du processus ${blocker}`);
}

describe('Archivage et rattachement de factures (PostgreSQL)', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  let clientId: string;
  let a: string;
  let b: string;
  const sendInvoiceEmail = jest.fn();
  const api = () => request(app.getHttpServer());
  const line = { description: 'Service ordinaire', quantity: 1, unitPriceCents: 12500 };
  const create = (projectId: string, lines: object[] = [line]) =>
    api().post('/invoices').set({ authorization }).send({ clientId, projectId, lines });
  const archive = (id: string) => api().patch(`/projects/${id}/archive`).set({ authorization });
  const read = async <T>(path: string) =>
    (await api().get(path).set({ authorization }).expect(200)).body as T;

  async function send(draft: Invoice) {
    const path = `/invoices/${draft.id}`;
    const to = 'fiction@example.test';
    sendInvoiceEmail.mockResolvedValueOnce([to]);
    await api()
      .post(path + '/send')
      .set({ authorization })
      .send({
        to,
        subject: 'Facture fictive',
        expectedFirstSendUpdatedAt: draft.updatedAt,
      })
      .expect(201);
    return read<Invoice>(path);
  }

  async function raceWithArchive(attach: request.Test, archiveFirst: boolean) {
    const [first, second] = archiveFirst ? [archive(b), attach] : [attach, archive(b)];
    // Mettre les deux appels HTTP en file sur la même ligne avant de la libérer.
    const pending = await db.$transaction(async (tx) => {
      const [gate] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid FROM projects WHERE id = ${b} FOR UPDATE
      `;
      const firstRequest = Promise.resolve(first);
      const firstPid = await blockedBy(tx, gate!.pid);
      const secondRequest = Promise.resolve(second);
      await blockedBy(tx, firstPid);
      return [firstRequest, secondRequest] as const;
    });
    return Promise.all(pending);
  }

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
    const email = `archive-${randomUUID()}@example.test`;
    const password = 'ProjetTest123!';
    const user = await module
      .get(AuthService)
      .createUser({ email, name: 'Membre fictif', password, role: 'MEMBER' });
    userId = user.id;
    const login = await api().post('/auth/login').send({ email, password }).expect(200);
    authorization = `Bearer ${login.body.accessToken}`;
    clientId = (await db.client.create({ data: { companyName: 'Client fictif archivage' } })).id;
  });

  beforeEach(async () => {
    sendInvoiceEmail.mockReset();
    const project = (name: string) =>
      db.project.create({
        data: {
          companyId: clientId,
          name,
          hourlyRateCents: 12500,
          doubleTripEnabled: true,
          doubleTripRateBps: 2000,
        },
      });
    a = (await project('A')).id;
    b = (await project('B')).id;
  });

  afterAll(async () => {
    if (clientId) {
      await db.invoice.deleteMany({ where: { clientId } });
      await db.project.deleteMany({ where: { companyId: clientId } });
      await db.client.delete({ where: { id: clientId } });
    }
    if (userId) await db.user.delete({ where: { id: userId } });
    await app?.close();
  });

  it.each([
    ['POST', true],
    ['POST', false],
    ['PATCH', true],
    ['PATCH', false],
  ] as const)('%s concurrent, archivage en premier = %s', async (method, archiveFirst) => {
    const draft = method === 'PATCH' ? ((await create(a).expect(201)).body as Invoice) : null;
    const attach = draft
      ? api()
          .patch(`/invoices/${draft.id}`)
          .set({ authorization })
          .send({
            projectId: b,
            expectedUpdatedAt: draft.updatedAt,
            lines: [line],
          })
      : create(b);
    const [winner, loser] = await raceWithArchive(attach, archiveFirst);
    expect(winner.status).toBe(archiveFirst || draft ? 200 : 201);
    expect(loser.status).toBe(409);
    expect(loser.body.message).toContain(archiveFirst ? 'a été archivé' : 'brouillon');

    const target = await read<Project>(`/projects/${b}`);
    expect(Boolean(target.archivedAt)).toBe(archiveFirst);
    const linked = await db.invoice.findMany({ where: { projectId: b } });
    if (archiveFirst) {
      expect(linked).toHaveLength(0);
      if (draft) expect(await read<Invoice>(`/invoices/${draft.id}`)).toMatchObject(draft);
    } else {
      expect(linked).toMatchObject([{ id: draft?.id ?? winner.body.id, status: 'BROUILLON' }]);
    }
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'facture envoyée impayée, archivage en premier = %s',
    async (archiveFirst) => {
      const sent = await send((await create(a).expect(201)).body as Invoice);
      expect(sent).toMatchObject({ status: 'ENVOYEE', paidAt: null, projectId: a });
      const path = `/invoices/${sent.id}`;
      const edit = (invoice: Invoice, notes: string) =>
        api()
          .patch(path)
          .set({ authorization })
          .send({
            projectId: b,
            expectedUpdatedAt: invoice.updatedAt,
            dueDate: invoice.dueDate,
            notes,
            lines: [line],
          });
      const results = await raceWithArchive(edit(sent, 'Transfert'), archiveFirst);
      const [archiving, transfer] = archiveFirst ? results : [results[1], results[0]];
      expect(archiving.status).toBe(200);
      const archived = await read<Project>(`/projects/${b}`);
      expect(archived.archivedAt).toBeTruthy();
      if (archiveFirst) {
        expect(transfer.status).toBe(409);
        expect(transfer.body.message).toContain('a été archivé');
        expect(await read<Invoice>(path)).toEqual(sent);
        await api().patch(`/projects/${b}/unarchive`).set({ authorization }).expect(200);
        await edit(sent, 'Transfert').expect(200);
      } else {
        expect(transfer.status).toBe(200);
        const linked = await read<Invoice>(path);
        expect(linked).toMatchObject({ projectId: b, notes: 'Transfert' });
        await edit(linked, 'Note corrigée').expect(200);
        expect(await read<Project>(`/projects/${b}`)).toEqual(archived);
      }
      expect(await read<Invoice>(path)).toMatchObject({
        projectId: b,
        notes: archiveFirst ? 'Transfert' : 'Note corrigée',
        status: 'ENVOYEE',
        paidAt: null,
        reference: sent.reference,
        totalCents: sent.totalCents,
        dueDate: sent.dueDate,
        emailTrace: sent.emailTrace,
        statusHistory: sent.statusHistory,
      });
      expect(sendInvoiceEmail).toHaveBeenCalledTimes(1);
    },
  );

  it('préserve le bon et le lien historique sans réactiver le chantier', async () => {
    const workTicket = { truck: 'A197', workDate: '2026-12-14' };
    const draft = (await create(a, [{ ...line, workTicket }]).expect(201)).body as Invoice;
    const path = `/invoices/${draft.id}`;
    const before = await read<Invoice>(path);
    const edit = (projectId: string) =>
      api()
        .patch(path)
        .set({ authorization })
        .send({
          projectId,
          expectedUpdatedAt: draft.updatedAt,
          notes: 'Note conservée',
          lines: [{ ...line, id: draft.lines[0]!.id }],
        });
    await archive(a).expect(409);
    for (const archived of [false, true]) {
      if (archived) await archive(b).expect(200);
      const refusal = await edit(b).expect(400);
      expect(refusal.body.message).toContain('Les bons de travail appartiennent au chantier');
      expect(await read<Invoice>(path)).toEqual(before);
    }

    // État antérieur à #197, désormais impossible à produire par l’API.
    await db.project.update({ where: { id: a }, data: { archivedAt: new Date() } });
    const historical = await read<Project>(`/projects/${a}`);
    await edit(a).expect(200);
    expect(await read<Invoice>(path)).toMatchObject({
      projectId: a,
      status: 'BROUILLON',
      notes: 'Note conservée',
      lines: before.lines,
    });
    expect(await read<Project>(`/projects/${a}`)).toEqual(historical);
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
  });

  it('autorise l’archivage après le dernier brouillon malgré une facture envoyée impayée', async () => {
    const draft = (await create(b).expect(201)).body as Invoice;
    const path = `/invoices/${draft.id}`;
    const project = await read<Project>(`/projects/${b}`);
    const before = await read<Invoice>(path);
    await archive(b).expect(409);
    expect(await read<Project>(`/projects/${b}`)).toEqual(project);
    expect(await read<Invoice>(path)).toEqual(before);
    expect(sendInvoiceEmail).not.toHaveBeenCalled();

    const other = (await create(b).expect(201)).body as Invoice;
    const otherPath = `/invoices/${other.id}`;
    await api()
      .patch(otherPath + '/archive')
      .set({ authorization })
      .expect(200);
    const hidden = await read<Invoice>(otherPath);
    expect(hidden.status).toBe('BROUILLON');
    expect(hidden.archivedAt).toBeTruthy();

    const sent = await send(draft);
    expect(sent).toMatchObject({ status: 'ENVOYEE', paidAt: null, projectId: b });
    expect(sent.statusHistory).toHaveLength(1);
    await archive(b).expect(409);
    expect(await read<Invoice>(otherPath)).toEqual(hidden);
    expect(await read<Project>(`/projects/${b}`)).toEqual(project);
    await api()
      .patch(otherPath + '/unarchive')
      .set({ authorization })
      .expect(200);
    await api().delete(otherPath).set({ authorization }).expect(204);
    await archive(b).expect(200);
    const archived = await read<Project>(`/projects/${b}`);
    expect(archived.archivedAt).toBeTruthy();
    expect(await read<Invoice>(path)).toEqual({
      ...sent,
      project: { ...sent.project, archivedAt: archived.archivedAt, updatedAt: archived.updatedAt },
    });
    expect(sendInvoiceEmail).toHaveBeenCalledTimes(1);
  });
});
