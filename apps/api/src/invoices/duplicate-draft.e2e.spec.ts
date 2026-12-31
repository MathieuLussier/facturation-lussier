import { randomUUID } from 'node:crypto';
import { rm, truncate } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Invoice, InvoiceWorkTicket } from '@facturation/core';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { writeUpload } from '../uploads/upload-storage';
import { attachmentAbsPath } from './attachments/attachment-storage';
import { InvoiceNumberingService } from './invoice-numbering.service';
import { InvoicePdfService } from './invoice-pdf.service';

const period = { startTime: '07:00', endTime: '15:00', lunchMinutes: 30 };
const hourly = {
  description: 'Transport fictif',
  workPeriod: period,
  quantity: 7.5,
  unitPriceCents: 12000,
};

describe('Deux brouillons du même chantier (API et PostgreSQL)', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  let clientId: string;
  let projectId: string;
  const files: string[] = [];
  const message = { to: 'test@example.test', subject: 'Facture fictive' };
  const sendInvoiceEmail = jest.fn().mockResolvedValue([message.to]);
  const api = () => request(app.getHttpServer());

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
    const email = randomUUID() + '@example.test';
    const password = 'TravauxFictifs227!';
    userId = (
      await module
        .get(AuthService)
        .createUser({ email, name: 'Membre fictif', password, role: 'MEMBER' })
    ).id;
    const login = await api().post('/auth/login').send({ email, password }).expect(200);
    authorization = 'Bearer ' + login.body.accessToken;
    clientId = (await db.client.create({ data: { companyName: '227 fictif' } })).id;
  }, 15000);

  const project = async () =>
    (await db.project.create({ data: { companyId: clientId, name: randomUUID() } })).id;
  beforeEach(async () => {
    sendInvoiceEmail.mockClear();
    projectId = await project();
  });
  afterAll(async () => {
    if (clientId) {
      await db.invoice.deleteMany({ where: { clientId } });
      await db.project.deleteMany({ where: { companyId: clientId } });
      await db.client.delete({ where: { id: clientId } });
    }
    if (userId) await db.user.delete({ where: { id: userId } });
    for (const path of files) await rm(path, { force: true });
    await app?.close();
  });

  async function read(id: string): Promise<Invoice> {
    return (
      await api()
        .get('/invoices/' + id)
        .set({ authorization })
        .expect(200)
    ).body;
  }

  // Les fichiers fictifs sont publiés directement ici. Le test Chromium utilise le téléversement réel.
  async function prepare(scans = ['A', 'B'], site = projectId, workDate = '2026-12-07') {
    const response = await api()
      .post('/invoices')
      .set({ authorization })
      .send({ clientId, projectId: site, lines: [] })
      .expect(201);
    const id = response.body.id as string;
    const lines: (typeof hourly & { workTicket: Required<InvoiceWorkTicket> })[] = [];
    const paths = [];
    for (const [i, scan] of scans.entries()) {
      const storedName = randomUUID() + '.pdf';
      const path = attachmentAbsPath(storedName);
      const contents = Buffer.from('%PDF-' + '0'.repeat(65536) + scan);
      await writeUpload(path, contents);
      paths.push(path);
      files.push(path);
      const file = await db.invoiceAttachment.create({
        data: {
          invoiceId: id,
          storedName,
          fileName: '0142.pdf',
          sizeBytes: contents.length,
          mimeType: 'application/pdf',
        },
      });
      lines.push({
        ...hourly,
        workTicket: { truck: i ? 'B' : 'A', number: '0142', workDate, attachmentId: file.id },
      });
    }
    const before = await read(id);
    const save = (items: object[] = lines, version = before.updatedAt) =>
      api()
        .patch('/invoices/' + id)
        .set({ authorization })
        .send({ projectId: site, lines: items, expectedUpdatedAt: version, notes: 'À conserver' });
    return { before, lines, save, paths, id };
  }

  it.each([false, true])(
    'ne peut pas émettre un brouillon sans ligne (scan = %s)',
    async (scan) => {
      const { id, save } = await prepare([]);
      const path = '/invoices/' + id;
      if (scan) {
        const png = await sharp({
          create: { width: 80, height: 50, channels: 3, background: 'white' },
        })
          .png()
          .toBuffer();
        await api()
          .post(path + '/attachments')
          .set({ authorization })
          .attach('file', png, 'bon.png')
          .expect(201);
        const file = await db.invoiceAttachment.findFirstOrThrow({ where: { invoiceId: id } });
        files.push(attachmentAbsPath(file.storedName));
      }
      const before = await read(id);
      expect(before.lines).toHaveLength(0);
      expect(before.attachments).toHaveLength(scan ? 1 : 0);
      const generate = jest.spyOn(app.get(InvoicePdfService), 'generate');
      const number = jest.spyOn(app.get(InvoiceNumberingService), 'reserveNumber');
      try {
        const preview = await api()
          .get(path + '/first-send-pdf')
          .set({ authorization })
          .expect(409);
        const attempt = await api()
          .post(path + '/send')
          .set({ authorization })
          .send({ ...message, expectedFirstSendUpdatedAt: before.updatedAt, resend: scan })
          .expect(409);
        for (const result of [preview, attempt]) {
          expect(result.body.code).toBe('INVOICE_EMPTY_DRAFT');
        }
        expect(generate).not.toHaveBeenCalled();
        expect(number).not.toHaveBeenCalled();
        expect(sendInvoiceEmail).not.toHaveBeenCalled();
        expect(
          await db.invoiceEmailReservation.findUnique({ where: { invoiceId: id } }),
        ).toBeNull();
        expect(await read(id)).toEqual(before);
      } finally {
        generate.mockRestore();
        number.mockRestore();
      }
      await save([hourly], before.updatedAt).expect(200);
    },
  );

  it('permet le premier envoi après ajout d’une ligne, même à zéro dollar', async () => {
    const { id, save } = await prepare([]);
    await save([{ description: 'Transport offert', quantity: 1, unitPriceCents: 0 }]).expect(200);
    const path = '/invoices/' + id;
    const preview = await api()
      .get(path + '/first-send-pdf')
      .set({ authorization })
      .expect(200);
    await api()
      .post(path + '/send')
      .set({ authorization })
      .send({ ...message, firstSendPreview: preview.headers['x-first-send-preview'] })
      .expect(201);
    expect(sendInvoiceEmail).toHaveBeenCalledTimes(1);
    expect(await read(id)).toMatchObject({
      totalCents: 0,
      status: 'ENVOYEE',
      reference: expect.stringMatching(/^FAC-/),
    });
  });

  it('réserve le départ vide au chantier et refuse les pièces étrangères dès la création', async () => {
    const a = await prepare(['A']);
    const post = (data: object) => api().post('/invoices').set({ authorization }).send(data);
    await post({ clientId, lines: [] }).expect(400);
    await post({ clientId, projectId, lines: a.lines }).expect(400);
    expect(await db.invoice.count({ where: { projectId } })).toBe(1);
    expect(await read(a.id)).toEqual(a.before);
  });

  it('fait attendre les deux PATCH de deux IDs sur le même verrou puis annule intégralement le perdant', async () => {
    const drafts = await Promise.all([prepare(), prepare()]);
    let pending!: Promise<request.Response[]>;
    await db.$transaction(async (tx) => {
      const key = 'draft-work:' + projectId;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      pending = Promise.all(drafts.map((d) => d.save()));
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 2; i++) {
        const [row] = await tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks w JOIN pg_locks held
            USING (locktype, database, classid, objid, objsubid)
          WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory' AND NOT w.granted`;
        waiting = row!.n;
        if (waiting < 2) await pause(20);
      }
      expect(waiting).toBe(2);
    });
    const results = await pending;
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.findIndex((r) => r.status === 200);
    const loser = drafts[1 - winner]!;
    expect(results[1 - winner]!.body).toMatchObject({
      code: 'DUPLICATE_DRAFT',
      existingDraftId: drafts[winner]!.id,
    });
    expect(await read(loser.id)).toEqual(loser.before);
    expect(await read(drafts[winner]!.id)).toEqual(results[winner]!.body);
    expect(await db.invoice.count({ where: { projectId } })).toBe(2);
    expect(await db.invoiceAttachment.count({ where: { invoice: { projectId } } })).toBe(4);
    await loser.save([loser.lines[0]!]).expect(200);
  }, 10000);

  it('compare les paires intervention/bon des deux carnets 0142, et préserve les autres refus', async () => {
    const a = await prepare();
    const first = (await a.save().expect(200)).body;
    const b = await prepare();
    const [x, y] = b.lines;
    await api()
      .patch('/invoices/' + b.id)
      .send({})
      .expect(401);
    await api()
      .get('/invoices/' + a.id)
      .expect(401);
    await b.save(a.lines).expect(400);
    await b.save([x!, x!]).expect(400);
    const conflict = await b.save([y!, x!]).expect(409);
    expect(conflict.body).toMatchObject({ code: 'DUPLICATE_DRAFT', existingDraftId: a.id });
    expect(await read(b.id)).toEqual(b.before);
    const crossed = b.lines.map((line, i) => ({
      ...line,
      workTicket: {
        ...line.workTicket,
        attachmentId: b.lines[1 - i]!.workTicket.attachmentId,
      },
    }));
    await b.save(crossed).expect(200);
    expect((await read(b.id)).lines.map((l) => l.workTicket)).toEqual(
      crossed.map((l) => l.workTicket),
    );
    expect((await b.save().expect(409)).body.code).toBeUndefined();
    expect(await read(a.id)).toEqual(first);
  });

  it('contrôle aussi les associations conservées quand seuls les horaires changent', async () => {
    const a = await prepare(['A']);
    const b = await prepare(['A']);
    await a.save().expect(200);
    const saved: Invoice = (
      await b.save([{ ...b.lines[0], workPeriod: { ...period, lunchMinutes: 0 } }]).expect(200)
    ).body;
    const changed = {
      ...hourly,
      id: saved.lines[0]!.id,
      description: 'Autre libellé',
      unitPriceCents: 8000,
    };
    const result = await b.save([changed], saved.updatedAt).expect(409);
    expect(result.body.code).toBe('DUPLICATE_DRAFT');
    expect(await read(b.id)).toEqual(saved);
    await db.invoice.update({ where: { id: a.id }, data: { archivedAt: new Date() } });
    const hidden = await b.save([changed], saved.updatedAt).expect(409);
    expect(hidden.body.existingDraftId).toBeUndefined();
    expect(JSON.stringify(hidden.body)).not.toContain(a.id);
  });

  it('laisse deux portions distinctes et un autre chantier, même à date ou preuve identique', async () => {
    const a = await prepare(['30'], projectId, '2026-11-30');
    const b = await prepare(['01'], projectId, '2026-12-01');
    const c = await prepare(['30'], await project(), '2026-11-30');
    for (const draft of [a, b, c]) {
      await draft.save().expect(200);
      expect(await read(draft.id)).toMatchObject({ subtotalCents: 90000, totalCents: 103478 });
    }
    expect(await db.invoice.count({ where: { projectId } })).toBe(2);
  });

  it('distingue rescannage, pièce absente ou tronquée, référence manquante et travaux additionnels', async () => {
    const a = await prepare(['A']);
    await a.save().expect(200);
    const rescan = await prepare(['Z']);
    await rescan.save().expect(200);
    const b = await prepare(['A']);
    const input = b.lines[0]!;
    const partial: Invoice = (
      await b
        .save([{ ...input, workTicket: { ...input.workTicket, number: undefined } }])
        .expect(200)
    ).body;
    const full = { ...input, id: partial.lines[0]!.id };
    await b.save([full], partial.updatedAt).expect(409);
    await b.save([full, hourly], partial.updatedAt).expect(200);
    const missing = await prepare(['A']);
    await rm(missing.paths[0]!);
    await missing.save().expect(200);
    const shortened = await prepare(['A']);
    await truncate(shortened.paths[0]!, 10);
    await shortened.save().expect(200);
  });

  it('conserve la multiplicité des lignes identiques et de leurs preuves', async () => {
    const a = await prepare();
    const b = await prepare(['B', 'A']);
    const c = await prepare(['A', 'A']);
    for (const draft of [a, b, c]) draft.lines[1]!.workTicket.truck = 'A';
    await a.save().expect(200);
    await b.save().expect(409);
    await c.save().expect(200);
  });

  it.each(['ENVOYEE', 'PAYEE'] as const)('ne bloque pas sur une facture %s', async (status) => {
    const a = await prepare();
    await a.save().expect(200);
    await db.invoice.update({ where: { id: a.id }, data: { status } });
    const b = await prepare();
    await b.save().expect(200);
  });
});
