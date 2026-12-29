import { randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import PDFDocument from 'pdfkit';
import type { Invoice, InvoiceAttachment } from '@facturation/core';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { firstPageTextRows } from './test/pdf-text';

const manual = { description: 'Transport à la tonne', quantity: 12.5, unitPriceCents: 780 };
const workPeriod = { startTime: '07:00', endTime: '15:40', lunchMinutes: 30 };
const hourly = {
  description: 'Intervention fictive',
  quantity: 1,
  unitPriceCents: 13275,
  workPeriod,
};

describe('Plages horaires des factures (PostgreSQL)', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  let clientId: string;
  let projectId: string;
  const sendInvoiceEmail = jest.fn();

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

    const email = `work-period-${randomUUID()}@example.test`;
    const password = 'HeuresTest123!';
    const user = await module
      .get(AuthService)
      .createUser({ email, name: 'Membre fictif', password, role: 'MEMBER' });
    userId = user.id;
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    authorization = `Bearer ${(login.body as { accessToken: string }).accessToken}`;
    const client = await db.client.create({ data: { companyName: 'Client fictif horaire' } });
    clientId = client.id;
    const project = await db.project.create({
      data: { companyId: clientId, name: 'Chantier fictif horaire', hourlyRateCents: 13275 },
    });
    projectId = project.id;
  });

  afterAll(async () => {
    if (clientId) await db.invoice.deleteMany({ where: { clientId } });
    if (projectId) await db.project.delete({ where: { id: projectId } });
    if (clientId) await db.client.delete({ where: { id: clientId } });
    if (userId) await db.user.delete({ where: { id: userId } });
    await app?.close();
  });

  const api = () => request(app.getHttpServer());
  const create = (lines: object[]) =>
    api().post('/invoices').set({ authorization }).send({ clientId, projectId, lines });
  const edit = (invoice: Invoice, data: Record<string, unknown>) =>
    api()
      .patch(`/invoices/${invoice.id}`)
      .set({ authorization })
      .send({
        ...data,
        expectedUpdatedAt: invoice.updatedAt,
      });
  const update = (invoice: Invoice, lines: object[]) =>
    edit(invoice, { clientId, projectId, lines });
  const read = async (id: string): Promise<Invoice> => {
    const result = await api().get(`/invoices/${id}`).set({ authorization }).expect(200);
    return result.body as Invoice;
  };

  // Réinitialisation des seules fixtures : l’API ne permet pas d’effacer un taux connu.
  const resetRates = () =>
    db.project.update({
      where: { id: projectId },
      data: {
        doubleTripEnabled: false,
        doubleTripRateBps: null,
        doubleTripRateChanges: { deleteMany: {} },
      },
    });

  const configure = (data: object) =>
    api().patch(`/projects/${projectId}`).set({ authorization }).send(data);

  it('refuse le premier envoi direct sans révision ou avec la révision précédente', async () => {
    const draft = (await create([hourly]).expect(201)).body as Invoice;
    const saved = (await update(draft, [{ ...hourly, description: 'Autre ligne' }]).expect(200))
      .body as Invoice;
    for (const revision of [undefined, draft.updatedAt]) {
      const response = await api()
        .post(`/invoices/${draft.id}/send`)
        .set({ authorization })
        .send({
          to: 'destinataire@example.test',
          subject: 'Facture fictive',
          expectedFirstSendUpdatedAt: revision,
        })
        .expect(409);
      expect(response.body.code).toBe('INVOICE_FIRST_SEND_DRAFT_STALE');
    }
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
    expect(await db.invoiceEmailReservation.count({ where: { invoiceId: draft.id } })).toBe(0);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({
      status: 'BROUILLON',
      updatedAt: new Date(saved.updatedAt),
      reference: null,
    });
    // Libérer le chantier partagé avant le test d’archivage.
    await api().delete(`/invoices/${draft.id}`).set({ authorization }).expect(204);
  });

  it('réserve le taux initial au premier enregistrement sur un chantier admissible', async () => {
    const path = `/projects/${projectId}/initial-double-trip-rate`;
    const initialize = (doubleTripRateBps: unknown) =>
      api().patch(path).set({ authorization }).send({ doubleTripRateBps });
    await api().patch(path).send({ doubleTripRateBps: 0 }).expect(401);
    await initialize(0).expect(409);
    await configure({ doubleTripEnabled: true, status: 'TERMINE' }).expect(200);
    try {
      await initialize(0).expect(409);
      await configure({ status: 'ACTIF' }).expect(200);
      await api().patch(`/projects/${projectId}/archive`).set({ authorization }).expect(200);
      await initialize(0).expect(409);
      await api().patch(`/projects/${projectId}/unarchive`).set({ authorization }).expect(200);
      for (const rate of [null, undefined, -1, 0.5, '20', 10001])
        await initialize(rate).expect(400);
      await api()
        .patch(path)
        .set({ authorization })
        .send({ doubleTripRateBps: 0, doubleTripEnabled: true })
        .expect(400);

      const rates = [0, 10000];
      const results = await Promise.all(rates.map(initialize));
      expect(results.map((result) => result.status).sort()).toEqual([204, 409]);
      await initialize(2000).expect(409);
      const saved = await api().get(`/projects/${projectId}`).set({ authorization }).expect(200);
      expect(saved.body).toMatchObject({
        doubleTripEnabled: true,
        doubleTripRateBps: rates[results.findIndex((result) => result.status === 204)],
        hourlyRateCents: 13275,
      });
    } finally {
      await db.project.update({
        where: { id: projectId },
        data: {
          status: 'ACTIF',
          archivedAt: null,
          doubleTripEnabled: false,
          doubleTripRateBps: null,
        },
      });
    }
  });

  it('sérialise les changements datés et refuse la revalorisation implicite du brouillon', async () => {
    const initial = await configure({ doubleTripEnabled: true, doubleTripRateBps: 2000 }).expect(
      200,
    );
    const expectedUpdatedAt = initial.body.updatedAt;
    const wed = '2026-12-16';
    const thu = '2026-12-17';
    const change = { doubleTripRateBps: 2500, doubleTripEffectiveFrom: thu, expectedUpdatedAt };
    const day = (truck: string, workDate: string, expectedRateBps: number) => ({
      ...hourly,
      unitPriceCents: 12500,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
      workTicket: { truck, workDate },
      doubleTrip: { minutes: 150, expectedRateBps },
    });
    const a = day('A', wed, 2000);
    const b = day('B', thu, 2500);
    const old = day('B', thu, 2000);
    try {
      const draft = (await create([a, old]).expect(201)).body as Invoice;
      const ids = draft.lines.map(({ id }) => id);
      for (const doubleTripEffectiveFrom of [undefined, null, '2026-02-30', thu + 'T00:00:00Z']) {
        await configure({ ...change, doubleTripEffectiveFrom }).expect(400);
      }
      await configure({ ...change, doubleTripRateBps: 10001 }).expect(400);
      await configure({ ...change, expectedUpdatedAt: undefined }).expect(409);
      const pair = await Promise.all([configure(change), configure(change)]);
      expect(pair.map((response) => response.status).sort()).toEqual([200, 409]);
      const saved = pair.find((response) => response.status === 200)!.body;
      expect(saved.doubleTripRateChanges).toEqual([{ effectiveFrom: thu, rateBps: 2500 }]);
      await configure({
        ...change,
        doubleTripEffectiveFrom: '2026-12-18',
        doubleTripRateBps: 0,
      }).expect(409);
      for (const doubleTripEffectiveFrom of [wed, thu]) {
        await configure({
          doubleTripEffectiveFrom,
          doubleTripRateBps: 0,
          expectedUpdatedAt: saved.updatedAt,
        }).expect(409);
      }
      await create([a, old]).expect(400);
      await create([day('A', wed, 2500), b]).expect(400);
      const first = { ...a, id: ids[0] };
      const second = { ...b, id: ids[1] };
      await update(draft, [first, { ...old, id: ids[1] }]).expect(400);
      await update(draft, [first, second]).expect(409);
      await update(draft, [first, { ...second, confirmedPreviousRateBps: 0 }]).expect(409);
      expect(await read(draft.id)).toMatchObject({
        lines: draft.lines,
        updatedAt: draft.updatedAt,
      });
      const confirmed = { ...second, confirmedPreviousRateBps: 2000 };
      const invoice = (await update(draft, [first, confirmed]).expect(200)).body as Invoice;
      expect(invoice).toMatchObject({
        subtotalCents: 239063,
        lines: [
          draft.lines[0],
          {
            id: ids[1],
            amountCents: 112500,
            workTicket: b.workTicket,
            doubleTrip: { minutes: 150, rateBps: 2500, amountCents: 7813 },
          },
        ],
      });
      const moved = { ...second, workTicket: { truck: 'B', workDate: wed } };
      await update(invoice, [first, moved]).expect(400);
      const corrected = await update(invoice, [
        first,
        { ...moved, doubleTrip: a.doubleTrip, confirmedPreviousRateBps: 2500 },
      ]).expect(200);
      expect(corrected.body.subtotalCents).toBe(237500);
      const next = await configure({
        ...change,
        doubleTripRateBps: 0,
        doubleTripEffectiveFrom: '2026-12-21',
        expectedUpdatedAt: saved.updatedAt,
      }).expect(200);
      await configure({
        ...change,
        doubleTripRateBps: 10000,
        doubleTripEffectiveFrom: '2026-12-22',
        expectedUpdatedAt: next.body.updatedAt,
      }).expect(200);
      const days = await create([
        a,
        b,
        day('A', thu, 2500),
        day('A', '2026-12-21', 0),
        day('A', '2026-12-22', 10000),
      ]).expect(201);
      expect((days.body as Invoice).lines.map((line) => line.doubleTrip?.amountCents)).toEqual([
        6250, 7813, 7813, 0, 31250,
      ]);
      await configure({ doubleTripEnabled: false }).expect(200);
      await create([a]).expect(400);
    } finally {
      await resetRates();
    }
  });

  it('accepte +100 %, refuse +100,01 % et arrondit le supplément au cent à la sauvegarde', async () => {
    await configure({ doubleTripEnabled: true, doubleTripRateBps: 10000 }).expect(200);
    try {
      await configure({ doubleTripRateBps: 10001 }).expect(400);
      const project = await api().get(`/projects/${projectId}`).set({ authorization }).expect(200);
      expect(project.body).toMatchObject({ doubleTripEnabled: true, doubleTripRateBps: 10000 });

      const line = {
        ...hourly,
        unitPriceCents: 13273,
        workPeriod: { startTime: '07:00', endTime: '08:00', lunchMinutes: 0 },
      };
      const draft = (await create([line]).expect(201)).body as Invoice;
      const intervention = (expectedRateBps: number) => ({
        ...line,
        id: draft.lines[0]!.id,
        workTicket: { truck: 'A', workDate: '2026-12-15' },
        doubleTrip: { minutes: 30, expectedRateBps },
      });
      await update(draft, [intervention(10001)]).expect(400);
      await update(draft, [intervention(10000)]).expect(200);
      expect(await read(draft.id)).toMatchObject({
        subtotalCents: 19910,
        lines: [
          {
            amountCents: 13273,
            doubleTrip: { minutes: 30, rateBps: 10000, amountCents: 6637 },
          },
        ],
      });
    } finally {
      await resetRates();
    }
  });

  it('valide aussi le voyage en double lors de la création des journées', async () => {
    const doubleTrip = { minutes: 180, expectedRateBps: 2000 };
    const line = {
      ...hourly,
      unitPriceCents: 13273,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
      workTicket: { truck: 'A', workDate: '2026-12-14' },
      doubleTrip,
    };
    await create([line]).expect(400);
    await configure({ doubleTripEnabled: true, doubleTripRateBps: null }).expect(200);
    try {
      await create([line]).expect(400);
      await configure({ doubleTripRateBps: 2000 }).expect(200);
      await create([{ ...line, workTicket: null }]).expect(400);
      await create([{ ...line, workPeriod: undefined }]).expect(400);
      for (const invalid of [
        { minutes: 0 },
        { minutes: 16 },
        { minutes: 555 },
        { expectedRateBps: 0 },
        { amountCents: 1 },
      ]) {
        await create([{ ...line, doubleTrip: { ...doubleTrip, ...invalid } }]).expect(400);
      }
      const draft = (await create([line]).expect(201)).body as Invoice;
      expect(await read(draft.id)).toMatchObject({
        subtotalCents: 127421,
        lines: [
          {
            quantity: 9,
            workTicket: line.workTicket,
            doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
          },
        ],
      });
    } finally {
      await resetRates();
    }
  });

  it('valide et conserve une majoration taxable par intervention dans le brouillon', async () => {
    const draft = (await create([hourly, hourly]).expect(201)).body as Invoice;
    const interventions = ['A', 'B'].map((truck, index) => ({
      ...hourly,
      id: draft.lines[index]!.id,
      unitPriceCents: index ? 12500 : 13273,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
      workTicket: { truck, workDate: '2026-12-14' },
      doubleTrip: { minutes: index ? 120 : 180, expectedRateBps: 2000 },
    }));
    const first = interventions[0]!;
    await update(draft, interventions).expect(400);
    await configure({ doubleTripRateBps: 2000 }).expect(200);
    await update(draft, interventions).expect(400);
    await configure({ doubleTripRateBps: null }).expect(400);
    await resetRates();
    const unknown = await configure({ doubleTripEnabled: true, doubleTripRateBps: null }).expect(
      200,
    );
    expect(unknown.body.doubleTripRateBps).toBeNull();
    await update(draft, interventions).expect(400);
    for (const doubleTripRateBps of [-1, 10001, 2.5, '2000']) {
      await configure({ doubleTripRateBps }).expect(400);
    }
    await configure({ doubleTripRateBps: 2000 }).expect(200);
    for (const minutes of [0, -15, 14, 15.5, 555, '15', null]) {
      await update(draft, [{ ...first, doubleTrip: { ...first.doubleTrip, minutes } }]).expect(400);
    }
    await update(draft, [{ ...first, workTicket: null }]).expect(400);
    await update(draft, [{ ...first, workPeriod: undefined }]).expect(400);
    await update(draft, [{ ...first, doubleTrip: { minutes: 60, expectedRateBps: 3000 } }]).expect(
      400,
    );
    await update(draft, [{ ...first, doubleTrip: { ...first.doubleTrip, amountCents: 1 } }]).expect(
      400,
    );
    await update(draft, [first, first]).expect(400);
    expect((await read(draft.id)).lines).toEqual(draft.lines);

    const saved = (await update(draft, interventions).expect(200)).body as Invoice;
    const expected = {
      subtotalCents: 244921,
      gstCents: 12246,
      qstCents: 24431,
      totalCents: 281598,
      lines: [
        {
          id: first.id,
          quantity: 9,
          amountCents: 119457,
          workTicket: first.workTicket,
          doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
        },
        {
          quantity: 9,
          amountCents: 112500,
          workTicket: interventions[1]!.workTicket,
          doubleTrip: { minutes: 120, rateBps: 2000, amountCents: 5000 },
        },
      ],
    };
    expect(saved).toMatchObject(expected);
    const again = (await update(saved, interventions).expect(200)).body as Invoice;
    expect(await read(again.id)).toMatchObject(expected);
    const reordered = interventions
      .map(({ id, workPeriod, unitPriceCents }) => ({
        ...hourly,
        id,
        workPeriod,
        unitPriceCents,
      }))
      .reverse();
    const moved = (await update(again, reordered).expect(200)).body as Invoice;
    expect(moved.lines).toEqual([...saved.lines].reverse());
    const nextDay = {
      ...first,
      id: undefined,
      workTicket: { truck: 'A', workDate: '2026-12-15' },
      doubleTrip: { minutes: 15, expectedRateBps: 2000 },
    };
    const extended = (await update(moved, [...interventions, nextDay]).expect(200)).body as Invoice;
    expect(extended.lines[2]).toMatchObject({
      workTicket: nextDay.workTicket,
      doubleTrip: { minutes: 15, rateBps: 2000, amountCents: 664 },
    });
    const removed = (
      await update(extended, [{ ...first, doubleTrip: null }, interventions[1]!]).expect(200)
    ).body as Invoice;
    expect(removed.lines[0]).not.toHaveProperty('doubleTrip');
    expect(removed.subtotalCents).toBe(244921 - 7964);

    const before = await db.project.findUniqueOrThrow({ where: { id: projectId } });
    await configure({
      doubleTripRateBps: 2500,
      doubleTripEffectiveFrom: '2026-12-14',
      expectedUpdatedAt: before.updatedAt.toISOString(),
    }).expect(200);
    await update(removed, interventions).expect(400);
    expect((await read(draft.id)).lines).toEqual(removed.lines);
    await configure({ doubleTripEnabled: false }).expect(200);
    await resetRates();
    await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
    const sent = await read(draft.id);
    expect(sent.editable).toBe(true);
    const [withTrip, ordinary] = reordered;
    const trip = interventions[1]!.doubleTrip;
    for (const changes of [
      { doubleTrip: null },
      { doubleTrip: { ...trip, minutes: 15 } },
      { doubleTrip: { ...trip, expectedRateBps: 2500 } },
      { unitPriceCents: 12501 },
      { workPeriod: undefined },
      { workPeriod: { ...first.workPeriod, lunchMinutes: 45 } },
      { workTicket: { truck: 'C', workDate: '2026-12-14' } },
    ]) {
      const result = await update(sent, [{ ...withTrip, ...changes }, ordinary!]).expect(409);
      expect(result.body.message).toContain('voyage en double');
    }
    await update(sent, [ordinary!]).expect(409);
    await update(sent, [withTrip!, { ...ordinary, doubleTrip: trip }]).expect(409);
    expect(await read(draft.id)).toEqual(sent);
    const corrected = (await update(sent, reordered).expect(200)).body as Invoice;
    expect(corrected.lines).toEqual([...sent.lines].reverse());
    expect(corrected.totalCents).toBe(sent.totalCents);
    const unchanged = (
      await update(corrected, [{ ...withTrip, doubleTrip: trip }, ordinary!]).expect(200)
    ).body as Invoice;
    expect(unchanged.lines).toEqual(corrected.lines);
    for (const status of ['PAYEE', 'ANNULEE'] as const) {
      await db.invoice.update({ where: { id: draft.id }, data: { status } });
      const locked = await read(draft.id);
      expect(locked.editable).toBe(false);
      await update(locked, reordered).expect(409);
      expect(await read(draft.id)).toEqual(locked);
    }
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
  });

  describe('Carburant quotidien', () => {
    const workDate = '2026-12-16';
    const next = '2026-12-17';
    const fuel = { workDate, rateBps: 1800 };
    const service = {
      ...hourly,
      quantity: 999, // ignorée pour une ligne horaire
      unitPriceCents: 13273,
      workPeriod: { startTime: '07:00', endTime: '16:00', lunchMinutes: 0 },
      workTicket: { truck: 'A', workDate },
    };

    it('partage le taux et conserve les deux bons, les voyages et les taxes après réouverture', async () => {
      await configure({ doubleTripEnabled: true, doubleTripRateBps: 2000 }).expect(200);
      try {
        const draft = (await create([hourly, hourly]).expect(201)).body as Invoice;
        const lines = await Promise.all(
          draft.lines.map(async ({ id }, i) => {
            const truck = i ? 'B' : 'A';
            const scan = await db.invoiceAttachment.create({
              data: {
                invoiceId: draft.id,
                fileName: truck + '.pdf',
                storedName: randomUUID(),
                mimeType: 'application/pdf',
                sizeBytes: 100,
              },
            });
            return {
              ...service,
              id,
              unitPriceCents: i ? 12500 : 13273,
              workTicket: { truck, workDate, number: '0178', attachmentId: scan.id },
              doubleTrip: { minutes: i ? 120 : 180, expectedRateBps: 2000 },
            };
          }),
        );
        const save = (invoice: Invoice, rateBps: number) =>
          edit(invoice, { projectId, lines, fuelRates: [{ workDate, rateBps }] });
        const pair = await Promise.all([save(draft, 1800), save(draft, 1800)]);
        expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
        const saved = await read(draft.id);
        expect(saved).toMatchObject({
          fuelRates: [fuel],
          subtotalCents: 286673,
          gstCents: 14334,
          qstCents: 28596,
          totalCents: 329603,
          lines: [
            {
              quantity: 9,
              amountCents: 119457,
              doubleTrip: { amountCents: 7964 },
              fuelAmountCents: 21502,
            },
            {
              quantity: 9,
              amountCents: 112500,
              doubleTrip: { amountCents: 5000 },
              fuelAmountCents: 20250,
            },
          ],
        });
        const changed = (await save(saved, 2000).expect(200)).body as Invoice;
        expect(changed).toMatchObject({
          subtotalCents: 291312,
          gstCents: 14566,
          qstCents: 29058,
          totalCents: 334936,
          fuelRates: [{ workDate, rateBps: 2000 }],
        });
        expect(changed.lines).toEqual(
          saved.lines.map((line, i) => ({
            ...line,
            fuelAmountCents: i ? 22500 : 23891,
          })),
        );
        expect(changed.lines.map((line) => line.workTicket)).toEqual(
          lines.map((l) => l.workTicket),
        );
        expect((await save(changed, 2000).expect(200)).body.lines).toEqual(changed.lines);
        await save(saved, 0).expect(409);
        const single = (await update(await read(draft.id), [lines[1]!]).expect(200))
          .body as Invoice;
        expect(single.lines).toEqual([changed.lines[1]]);
        expect(single.fuelRates).toEqual(changed.fuelRates);
        const restored = (
          await update(single, [{ ...lines[0]!, id: undefined }, lines[1]!]).expect(200)
        ).body as Invoice;
        expect(restored.subtotalCents).toBe(291312);
        const removed = (
          await edit(restored, {
            projectId,
            lines: [{ ...lines[0]!, id: restored.lines[0]!.id }, lines[1]!],
            fuelRates: [{ workDate, rateBps: 0 }],
          }).expect(200)
        ).body as Invoice;
        expect(removed.fuelRates).toBeUndefined();
        expect(removed.subtotalCents).toBe(244921);
        expect(removed.lines.every((l) => l.fuelAmountCents == null)).toBe(true);
      } finally {
        await resetRates();
      }
    });

    it('affiche les cents arrondis du service de 7 h 03 et ses taxes dans le PDF', async () => {
      const line = { ...service, workPeriod: { ...service.workPeriod, endTime: '14:03' } };
      const draft = (
        await api()
          .post('/invoices')
          .set({ authorization })
          .send({ clientId, projectId, lines: [line], fuelRates: [fuel] })
          .expect(201)
      ).body as Invoice;
      const reopened = await read(draft.id);
      expect(reopened).toMatchObject({
        subtotalCents: 110419,
        gstCents: 5521,
        qstCents: 11014,
        totalCents: 126954,
        lines: [{ amountCents: 93575, fuelAmountCents: 16844 }],
      });
      const rows = firstPageTextRows(await app.get(InvoicePdfService).generate(reopened, null));
      expect(rows).toContainEqual(['Surcharge carburant · A · 2026-12-16', '18 %', '168,44 $']);
      expect(rows).toContainEqual(['Total', '1 269,54 $']);
    });

    it('recalcule durée et tarif, isole les dates et retire un jour devenu vide', async () => {
      const initial = await configure({ doubleTripEnabled: true, doubleTripRateBps: 2000 }).expect(
        200,
      );
      await configure({
        doubleTripEffectiveFrom: next,
        doubleTripRateBps: 2500,
        expectedUpdatedAt: initial.body.updatedAt,
      }).expect(200);
      try {
        const day2 = {
          ...service,
          workTicket: { truck: 'A', workDate: next },
          unitPriceCents: 12500,
          doubleTrip: { minutes: 150, expectedRateBps: 2500 },
        };
        const day1 = { ...service, doubleTrip: { minutes: 150, expectedRateBps: 2000 } };
        const draft = (await create([day1, day2]).expect(201)).body as Invoice;
        const a = { ...day1, id: draft.lines[0]!.id };
        const b = { ...day2, id: draft.lines[1]!.id };
        const otherRate = { workDate: next, rateBps: 11000 };
        const saved = (
          await edit(draft, { projectId, lines: [a, b], fuelRates: [fuel, otherRate] }).expect(200)
        ).body as Invoice;
        expect(saved.lines[1]).toMatchObject({
          doubleTrip: { amountCents: 7813 },
          fuelAmountCents: 123750,
        });
        const shortened = { ...a, workPeriod: { ...a.workPeriod, endTime: '14:03' } };
        const changed = (await update(saved, [shortened, b]).expect(200)).body as Invoice;
        expect(changed.lines[0]).toMatchObject({ amountCents: 93575, fuelAmountCents: 16844 });
        const repriced = (
          await update(changed, [{ ...shortened, unitPriceCents: 10000 }, b]).expect(200)
        ).body as Invoice;
        expect(repriced.lines[0]).toMatchObject({ amountCents: 70500, fuelAmountCents: 12690 });
        const partial = (
          await edit(repriced, {
            projectId,
            lines: [a, b],
            fuelRates: [{ workDate, rateBps: 2000 }],
          }).expect(200)
        ).body as Invoice;
        expect(partial.lines[1]).toEqual(saved.lines[1]);
        const onlyB = (await update(partial, [b]).expect(200)).body as Invoice;
        expect(onlyB.fuelRates).toEqual([otherRate]);
        const again = (await update(onlyB, [day1, b]).expect(200)).body as Invoice;
        expect(again.lines[0]?.fuelAmountCents).toBeUndefined();
        expect(again.lines[1]).toEqual(saved.lines[1]);
      } finally {
        await resetRates();
      }
    });

    it('valide toutes les dates sous une seule révision et ne facture aucune partie en cas de refus', async () => {
      const tomorrow = { ...service, workTicket: { truck: 'B', workDate: next } };
      const draft = (await create([service, tomorrow, manual]).expect(201)).body as Invoice;
      const lines = [service, tomorrow, manual].map((line, i) => ({
        ...line,
        id: draft.lines[i]!.id,
      }));
      const second = { ...fuel, workDate: next };
      const save = (fuelRates: object[]) => edit(draft, { projectId, lines, fuelRates });
      for (const invalid of [
        fuel,
        { ...second, workDate: '2026-12-18' },
        { ...second, amountCents: 1 },
        { ...second, rateBps: -1 },
      ]) {
        await save([fuel, invalid]).expect(400);
      }
      await edit(draft, {
        projectId,
        lines: [...lines, tomorrow],
        fuelRates: [fuel, second],
      }).expect(400);
      expect(await read(draft.id)).toEqual(draft);

      const rates = [fuel, second];
      const concurrent = await Promise.all([save(rates), save(rates)]);
      expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
      const reopened = await read(draft.id);
      expect(reopened.fuelRates).toEqual(rates);
      expect(reopened.lines.map((l) => l.fuelAmountCents)).toEqual([21502, 21502, undefined]);
      await save(rates.map((r) => ({ ...r, rateBps: 0 }))).expect(409);
      expect(await read(draft.id)).toEqual(reopened);
    });

    it('rejette les données incohérentes, les montants fournis et les journées ambiguës', async () => {
      const draft = (await create([service]).expect(201)).body as Invoice;
      const a = { ...service, id: draft.lines[0]!.id };
      const other = await db.project.create({
        data: { companyId: clientId, name: 'Autre chantier' },
      });
      try {
        const second = (
          await api()
            .post('/invoices')
            .set({ authorization })
            .send({ clientId, projectId: other.id, lines: [service] })
            .expect(201)
        ).body as Invoice;
        for (const fuelRates of [
          null,
          fuel,
          [null],
          [[fuel]],
          [fuel, fuel],
          [{ ...fuel, amountCents: 1 }],
          [{ ...fuel, projectId: other.id }],
          [{ ...fuel, workDate: next }],
          [{ ...fuel, workDate: '2026-02-31' }],
          ...[null, -1, 0.5, '1800', 2147483648, 2147483647].map((rateBps) => [
            { workDate, rateBps },
          ]),
        ])
          await edit(draft, { projectId, lines: [a], fuelRates }).expect(400);
        for (const lines of [
          [a, service],
          [{ ...a, fuelAmountCents: 1 }],
          [{ ...a, unitPriceCents: 210000000 }],
          [{ ...a, workPeriod: undefined }],
        ])
          await edit(draft, { projectId, lines, fuelRates: [fuel] }).expect(400);
        await edit(draft, { projectId: other.id, lines: [a], fuelRates: [fuel] }).expect(400);
        expect(await read(draft.id)).toEqual(draft);
        const ordinary = (await update(draft, [a, service]).expect(200)).body as Invoice;
        const saved = (
          await edit(ordinary, { projectId, lines: [a], fuelRates: [fuel] }).expect(200)
        ).body as Invoice;
        expect(saved.lines[0]!.fuelAmountCents).toBe(21502);
        expect(await read(second.id)).toEqual(second);
      } finally {
        await db.invoice.deleteMany({ where: { projectId: other.id } });
        await db.project.delete({ where: { id: other.id } });
      }
    });

    const correct = (invoice: Invoice, data: object = fuel) =>
      api()
        .patch(`/invoices/${invoice.id}/fuel`)
        .set({ authorization })
        .send({ expectedUpdatedAt: invoice.updatedAt, ...data });

    const issue = async (draft: Invoice) => {
      await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
      return read(draft.id);
    };

    it('corrige seulement la journée choisie, une fois par camion et une fois par version', async () => {
      const other = { workDate: next, rateBps: 1700 };
      const lines = [
        service,
        { ...service, workTicket: { truck: 'B', workDate }, unitPriceCents: 12500 },
        { ...service, workTicket: { truck: 'A', workDate: next } },
        manual,
      ];
      const draft = (
        await api()
          .post('/invoices')
          .set({ authorization })
          .send({ clientId, projectId, lines, fuelRates: [other] })
          .expect(201)
      ).body as Invoice;
      await correct(draft).expect(409);
      const sent = await issue(draft);
      expect(sent.canCorrectFuel).toBe(true);
      await api().patch(`/invoices/${sent.id}/fuel`).send(fuel).expect(401);
      for (const invalid of [
        { lines },
        { projectId },
        { dueDate: next },
        { amountCents: 1 },
        { notes: 'test' },
        { expectedUpdatedAt: undefined },
        { rateBps: -1 },
        { rateBps: 0 },
        { rateBps: 1.2 },
        { rateBps: 2147483647 },
        { workDate: '2026-12-18' },
      ])
        await correct(sent, { ...fuel, ...invalid }).expect(400);
      expect(await read(sent.id)).toEqual(sent);
      const attempts = await Promise.all([correct(sent), correct(sent)]);
      expect(attempts.map((response) => response.status).sort()).toEqual([200, 409]);
      const saved = await read(sent.id);
      expect(saved.fuelRates).toEqual([fuel, other]);
      expect(saved.lines).toEqual([
        { ...sent.lines[0], fuelAmountCents: 21502 },
        { ...sent.lines[1], fuelAmountCents: 20250 },
        ...sent.lines.slice(2),
      ]);
      await correct(saved).expect(400);
      const replacement = { ...fuel, rateBps: 2000 };
      const changed = (await correct(saved, replacement).expect(200)).body as Invoice;
      expect(changed.fuelRates).toEqual([replacement, other]);
      expect(changed.lines).toEqual([
        { ...sent.lines[0], fuelAmountCents: 23891 },
        { ...sent.lines[1], fuelAmountCents: 22500 },
        ...sent.lines.slice(2),
      ]);
      await correct(saved).expect(409);
      expect(await read(sent.id)).toEqual(changed);
      const removed = (await correct(changed, { ...fuel, rateBps: 0 }).expect(200)).body;
      expect(removed.lines).toEqual(sent.lines);
      expect(removed.fuelRates).toEqual([other]);
      expect(removed.totalCents).toBe(sent.totalCents);
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
    });

    it('garde le refus de deux interventions du même camion le même jour après envoi', async () => {
      const draft = (await create([service, service]).expect(201)).body;
      const sent = await issue(draft);
      await correct(sent).expect(400);
      expect(await read(sent.id)).toEqual(sent);
    });

    it.each(['paiement', 'annulation', 'réservation', 'date de paiement', 'mode de paiement'])(
      'refuse une correction ouverte avant %s et après relecture',
      async (action) => {
        const sent = await issue((await create([service]).expect(201)).body);
        const path = `/invoices/${sent.id}`;
        const payment = { paidAt: next, paymentMethod: 'CHEQUE', amountCents: sent.totalCents };
        if (action === 'paiement') {
          await api()
            .patch(path + '/payment')
            .set({ authorization })
            .send(payment)
            .expect(200);
        } else if (action === 'annulation') {
          await api()
            .patch(path + '/cancel')
            .set({ authorization })
            .expect(200);
        } else if (action === 'réservation') {
          await db.invoiceEmailReservation.create({
            data: { invoiceId: sent.id, token: randomUUID() },
          });
        } else {
          // Aucun paiement partiel dans le modèle. Un seul indice suffit à bloquer.
          await db.invoice.update({
            where: { id: sent.id },
            data:
              action === 'date de paiement' ? { paidAt: new Date() } : { paymentMethod: 'CHEQUE' },
          });
        }
        const latest = await read(sent.id);
        expect(latest.canCorrectFuel).toBe(false);
        await correct(sent).expect(409);
        await correct(latest).expect(409);
        expect(await read(sent.id)).toEqual(latest);
        expect(sendInvoiceEmail).not.toHaveBeenCalled();
      },
    );

    it('préserve la correction ordinaire après émission sans ouvrir la saisie de carburant dans l’édition générale', async () => {
      for (const fuelRates of [undefined, [fuel]]) {
        const draft = (
          await api()
            .post('/invoices')
            .set({ authorization })
            .send({ clientId, projectId, lines: [service, manual], fuelRates })
            .expect(201)
        ).body as Invoice;
        await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
        const sent = await read(draft.id);
        const a = { ...service, workTicket: undefined, id: draft.lines[0]!.id };
        const lines = [a, { ...manual, quantity: 5 }];
        for (const rateBps of [0, 1800])
          await edit(sent, { projectId, lines, fuelRates: [{ workDate, rateBps }] }).expect(409);
        if (fuelRates) await update(sent, [{ ...a, unitPriceCents: 1 }, manual]).expect(409);
        const corrected = (await update(sent, lines).expect(200)).body as Invoice;
        expect(corrected.lines[0]).toEqual(sent.lines[0]);
        expect(corrected.lines[1]!.quantity).toBe(5);
        expect(corrected.fuelRates).toEqual(fuelRates);
        if (!fuelRates)
          await update(corrected, [{ ...a, unitPriceCents: 13000 }, manual]).expect(200);
      }
    });
  });

  it('calcule le demi-cent à partir des minutes et conserve la ligne manuelle à la mise à jour', async () => {
    await api()
      .post('/invoices')
      .send({ clientId, projectId, lines: [hourly] })
      .expect(401);
    const response = await create([manual, hourly]).expect(201);
    const created = response.body as Invoice;
    expect(created).toMatchObject({
      emailNeedsVerification: false,
      subtotalCents: 118163,
      lines: [
        { ...manual, amountCents: 9750 },
        { quantity: 490 / 60, amountCents: 108413, unitPriceCents: 13275, workPeriod },
      ],
    });
    expect(created.lines[0]).not.toHaveProperty('workPeriod');
    expect(await read(created.id)).toEqual(created);

    const changedPeriod = { ...workPeriod, lunchMinutes: 31 };
    const result = await update(created, [manual, { ...hourly, workPeriod: changedPeriod }]).expect(
      200,
    );
    const saved = result.body as Invoice;
    expect(saved).toMatchObject({
      emailNeedsVerification: false,
      subtotalCents: 117941,
      lines: [
        { ...manual, amountCents: 9750 },
        {
          quantity: 489 / 60,
          amountCents: 108191,
          unitPriceCents: 13275,
          workPeriod: changedPeriod,
        },
      ],
    });
    expect(saved.lines[0]).not.toHaveProperty('workPeriod');
    expect(await read(created.id)).toEqual(saved);
    expect(sendInvoiceEmail).not.toHaveBeenCalled();
  });

  it('refuse les plages invalides à la création et à la modification sans écraser les lignes', async () => {
    const validPeriod = { ...workPeriod, endTime: '15:00', lunchMinutes: 31 };
    const result = await create([{ ...hourly, workPeriod: validPeriod }]).expect(201);
    const created = result.body as Invoice;
    expect(created).toMatchObject({
      subtotalCents: 99341,
      lines: [{ quantity: 449 / 60, amountCents: 99341, workPeriod: validPeriod }],
    });

    const invalidPeriods = [
      [{ ...workPeriod, endTime: '06:59' }, 'avant l’heure de début'],
      [{ ...workPeriod, lunchMinutes: 521 }, 'dépasser la durée'],
      [{ ...workPeriod, lunchMinutes: -1 }, 'nombre entier'],
      [{ ...workPeriod, lunchMinutes: 1.5 }, 'nombre entier'],
      [{ ...workPeriod, lunchMinutes: '30' }, 'nombre entier'],
      [{ ...workPeriod, startTime: '24:00' }, 'heures de début et de fin valides'],
      [{ ...workPeriod, endTime: '15:40:01' }, 'heures de début et de fin valides'],
      [{ startTime: '07:00', lunchMinutes: 30 }, 'heures de début et de fin valides'],
      [null, 'La plage horaire doit contenir'],
      [{ ...workPeriod, amountCents: 1 }, 'amountCents should not exist'],
    ] as const;

    const countBefore = await db.invoice.count({ where: { clientId } });
    for (const [invalidPeriod, message] of invalidPeriods) {
      const lines = [manual, { ...hourly, workPeriod: invalidPeriod }];
      const rejectedCreate = await create(lines).expect(400);
      expect(rejectedCreate.text).toContain(message);
      const rejectedUpdate = await update(created, lines).expect(400);
      expect(rejectedUpdate.text).toContain(message);
    }
    expect(await db.invoice.count({ where: { clientId } })).toBe(countBefore);
    expect(await read(created.id)).toEqual(created);
  });

  it.each([
    ['2026-12-10', undefined, 690, 152663],
    ['2026-03-07', 751, 751, 166159],
    ['2026-10-31', 751, 751, 166159],
  ] as const)(
    'conserve une intervention au %s après correction des notes',
    async (workDate, validatedMinutes, minutes, amountCents) => {
      const draft = (await create([hourly]).expect(201)).body as Invoice;
      const id = draft.lines[0]!.id;
      const workTicket = { truck: 'A', workDate, number: 'N41' };
      const night = { startTime: '19:00', endTime: '07:00', lunchMinutes: 30, endsNextDay: true };
      const line = { ...hourly, id, workTicket, workPeriod: night };
      // Même une quantité fournie par le client ne remplace pas le total du bon.
      if (validatedMinutes !== undefined) {
        const rejected = await update(draft, [line]).expect(400);
        expect(rejected.text).toContain('total net validé sur le bon');
      }
      for (const changes of [
        { endsNextDay: 'true' },
        { endsNextDay: false },
        { endTime: '19:01' },
        { validatedMinutes: '751' },
        { validatedMinutes: null },
      ]) {
        await update(draft, [{ ...line, workPeriod: { ...night, ...changes } }]).expect(400);
      }
      await create([{ ...hourly, workPeriod: night }]).expect(400);
      expect(await read(draft.id)).toEqual(draft);

      const period = { ...night, ...(validatedMinutes !== undefined && { validatedMinutes }) };
      const saved = (await update(draft, [{ ...line, workPeriod: period }]).expect(200))
        .body as Invoice;
      const reopened = await read(draft.id);
      expect(reopened).toEqual(saved);
      expect(reopened.subtotalCents).toBe(amountCents);
      expect(reopened.lines).toEqual([
        {
          ...hourly,
          id,
          workTicket,
          workPeriod: period,
          quantity: expect.closeTo(minutes / 60, 10),
          amountCents,
        },
      ]);
      // Après émission, le formulaire omet le bon. L'API reprend sa date sous verrou.
      await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
      const sent = await read(draft.id);
      await edit(sent, {
        projectId,
        notes: 'Correction sans incidence',
        lines: [{ ...hourly, id, workPeriod: period }],
      }).expect(200);
      const corrected = await read(draft.id);
      expect(corrected.lines).toEqual(reopened.lines);
      expect(corrected.totalCents).toBe(reopened.totalCents);
      expect(corrected.notes).toBe('Correction sans incidence');
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
    },
  );

  it('fige le lendemain et le total validé qui fondent un voyage en double émis', async () => {
    await configure({ doubleTripEnabled: true, doubleTripRateBps: 2000 }).expect(200);
    try {
      const draft = (await create([hourly]).expect(201)).body as Invoice;
      const workPeriod = {
        startTime: '19:00',
        endTime: '07:00',
        lunchMinutes: 30,
        endsNextDay: true,
        validatedMinutes: 751,
      };
      const line = { ...hourly, id: draft.lines[0]!.id, workPeriod };
      const intervention = (minutes: number) => ({
        ...line,
        workTicket: { truck: 'A', workDate: '2026-10-31', number: 'N41' },
        doubleTrip: { minutes, expectedRateBps: 2000 },
      });
      await update(draft, [intervention(765)]).expect(400);
      await update(draft, [intervention(30)]).expect(200);
      await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
      const sent = await read(draft.id);
      expect(sent).toMatchObject({
        subtotalCents: 167487,
        lines: [{ amountCents: 166159, doubleTrip: { minutes: 30, amountCents: 1328 } }],
      });
      for (const change of [{ endsNextDay: false }, { validatedMinutes: 750 }]) {
        await update(sent, [{ ...line, workPeriod: { ...workPeriod, ...change } }]).expect(409);
      }
      await edit(sent, { projectId, lines: [line], notes: 'Note corrigée' }).expect(200);
      expect((await read(sent.id)).lines).toEqual(sent.lines);
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
    } finally {
      await resetRates();
    }
  });

  it('recherche les bons renseignés avec la session membre et limite les champs retournés', async () => {
    const invoice = (await create([hourly, hourly, hourly, manual, hourly]).expect(201))
      .body as Invoice;
    const scan = await db.invoiceAttachment.create({
      data: {
        invoiceId: invoice.id,
        fileName: 'sans-numero.pdf',
        storedName: randomUUID(),
        mimeType: 'application/pdf',
        sizeBytes: 100,
      },
      select: { id: true, fileName: true },
    });
    const workDate = '2033-01-12';
    const lines = invoice.lines.map(({ id }, i) =>
      i === 3
        ? { ...manual, id }
        : {
            ...hourly,
            id,
            workTicket: {
              truck: 'Camion ' + i,
              workDate,
              ...(i === 4 ? { attachmentId: scan.id } : { number: i < 2 ? '0142' : '142' }),
            },
          },
    );
    await update(invoice, lines).expect(200);
    const search = '/invoices/work-tickets';
    await api().get(search).query({ number: '0142' }).expect(401);
    for (const query of [{}, { workDate: '2033-02-30' }, { number: '0142', workDate }]) {
      await api().get(search).query(query).set({ authorization }).expect(400);
    }
    const results = (
      await api().get(search).query({ number: '0142' }).set({ authorization }).expect(200)
    ).body;
    expect(results).toEqual(
      invoice.lines.slice(0, 2).map(({ id }, i) => ({
        id,
        truck: 'Camion ' + i,
        workDate,
        number: '0142',
        project: 'Chantier fictif horaire',
        invoiceId: invoice.id,
        reference: null,
        attachment: null,
      })),
    );
    const dated = await api().get(search).query({ workDate }).set({ authorization }).expect(200);
    expect(dated.body).toEqual([
      ...results,
      { ...results[0], id: invoice.lines[2].id, truck: 'Camion 2', number: '142' },
      {
        id: invoice.lines[4].id,
        truck: 'Camion 4',
        workDate,
        project: 'Chantier fictif horaire',
        invoiceId: invoice.id,
        reference: null,
        attachment: scan,
      },
    ]);
  });

  it('permet au membre de consulter le bon facturé avec les mêmes droits que la facture', async () => {
    const invoice = (await create([manual]).expect(201)).body as Invoice;
    const line = invoice.lines[0];
    const reference = 'TEST-' + randomUUID();
    await db.invoice.update({
      where: { id: invoice.id },
      data: {
        reference,
        status: 'ENVOYEE',
        lines: {
          update: {
            where: { id: line.id },
            data: {
              workTicketNumber: '00449',
              workTruck: 'Camion fictif',
              workDate: new Date('2032-02-03'),
            },
          },
        },
      },
    });
    const path = '/invoices/work-tickets/billed';
    const lookup = (number: string) =>
      api().get(path).query({ projectId, number }).set({ authorization });
    await lookup('   ').expect(400);
    await lookup('449').expect(200, []);
    await lookup('00449').expect(200, [
      {
        id: line.id,
        invoiceId: invoice.id,
        reference,
        truck: 'Camion fictif',
        workDate: '2032-02-03',
      },
    ]);
    expect((await read(invoice.id)).reference).toBe(reference);
  });

  it('préserve le numéro et la ligne si le scan disparaît ou si la facture est envoyée', async () => {
    const invoice = (await create([manual, hourly]).expect(201)).body as Invoice;
    const other = (await create([hourly]).expect(201)).body as Invoice;
    const document = await db.invoiceAttachment.create({
      data: {
        invoiceId: invoice.id,
        fileName: 'bon-0142.pdf',
        storedName: randomUUID(),
        mimeType: 'application/pdf',
        sizeBytes: 100,
      },
    });
    const ticket = {
      truck: 'B',
      workDate: '2026-12-07',
      number: '0142',
      attachmentId: document.id,
    };
    const id = invoice.lines[1].id;
    const inputs = [
      { ...hourly, id, workTicket: ticket },
      { ...manual, id: invoice.lines[0].id },
    ];
    const linked = (await update(invoice, inputs).expect(200)).body as Invoice;
    expect(linked.lines[0]).toMatchObject({ id, workTicket: ticket });
    await update(linked, [manual, hourly]).expect(409);
    await update(linked, [{ ...hourly, id: other.lines[0].id }]).expect(400);
    // Même une écriture SQL directe est limitée à la facture de la pièce.
    await expect(
      db.invoiceLine.update({
        where: { id: other.lines[0].id },
        data: { workAttachmentId: document.id },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await read(linked.id)).toEqual(linked);

    await db.invoice.update({ where: { id: linked.id }, data: { status: 'ENVOYEE' } });
    const sent = await read(linked.id);
    await update(sent, [{ ...hourly, id, workTicket: null }]).expect(409);
    await update(sent, [manual]).expect(409);
    const saved = (
      await edit(sent, {
        projectId,
        notes: 'Note après envoi',
        lines: [manual, { ...hourly, id }],
      }).expect(200)
    ).body as Invoice;
    expect(saved.lines[1]).toMatchObject({ id, workTicket: ticket });

    await db.invoiceAttachment.delete({ where: { id: document.id } });
    const detached = await read(saved.id);
    expect(detached.lines[1].id).toBe(id);
    expect(detached.lines[1].workTicket).toEqual({
      truck: 'B',
      workDate: '2026-12-07',
      number: '0142',
    });
  });

  it.each([{ withProject: false }, { withProject: true }])(
    'refuse une version périmée et conserve la facture enregistrée (%j)',
    async ({ withProject }) => {
      const created = (
        await api()
          .post('/invoices')
          .set({ authorization })
          .send({ clientId, projectId: withProject ? projectId : undefined, lines: [manual] })
          .expect(201)
      ).body as Invoice;
      await db.invoiceAttachment.create({
        data: {
          invoiceId: created.id,
          fileName: 'bon-fictif.pdf',
          storedName: `fictif-${created.id}.pdf`,
          mimeType: 'application/pdf',
          sizeBytes: 100,
        },
      });
      const before = await read(created.id);
      const saved = (
        await edit(before, {
          notes: 'Note fictive enregistrée',
          ...(withProject && { projectId, lines: [manual] }),
        }).expect(200)
      ).body as Invoice;
      expect(saved.updatedAt).not.toBe(before.updatedAt);
      expect(saved.lines).toMatchObject([{ ...manual, amountCents: 9750 }]);
      expect(saved.attachments).toEqual(before.attachments);

      const staleEdit = {
        notes: 'Note fictive périmée',
        ...(withProject && { projectId, lines: [{ ...manual, unitPriceCents: 1 }] }),
      };
      const conflict = await edit(before, staleEdit).expect(409);
      expect(conflict.body.message).toBe(
        'La facture a été modifiée depuis l’ouverture du formulaire.',
      );
      await api()
        .patch(`/invoices/${created.id}`)
        .set({ authorization })
        .send(staleEdit)
        .expect(400);
      expect(await read(created.id)).toEqual(saved);
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
    },
  );

  describe('Bon signé reçu après envoi', () => {
    const route = (id: string, line: string) => `/invoices/${id}/lines/${line}/work-ticket`;
    const attach = (invoice: Invoice, line: string, attachmentId: string) =>
      api()
        .patch(route(invoice.id, line))
        .set({ authorization })
        .send({ attachmentId, expectedUpdatedAt: invoice.updatedAt });

    it('complète uniquement le dixième bon, sans modifier le PDF ni le dernier envoi', async () => {
      const draft = (await create(Array(10).fill(hourly)).expect(201)).body as Invoice;
      const path = `/invoices/${draft.id}`;
      const scans: string[] = [];
      const upload = async (index: number) => {
        const doc = new PDFDocument();
        doc.text(`Bon fictif signé — intervention ${index + 1}`);
        doc.end();
        const chunks: Buffer[] = [];
        for await (const chunk of doc) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        const result = await api()
          .post(path + '/attachments')
          .set({ authorization })
          .attach('file', buffer, 'bon.pdf')
          .expect(201);
        const uploaded = (result.body as InvoiceAttachment[]).find((a) => !scans.includes(a.id))!;
        scans.push(uploaded.id);
        return buffer;
      };

      // PDFKit intègre l'heure de création dans le document et son identifiant.
      const pdf = app.get(InvoicePdfService);
      const render = pdf.generate.bind(pdf);
      const generate = jest.spyOn(pdf, 'generate').mockImplementation((invoice) => {
        jest.useFakeTimers({ now: new Date('2026-12-11T18:00:00Z'), doNotFake: ['nextTick'] });
        try {
          return render(invoice, null);
        } finally {
          jest.useRealTimers();
        }
      });
      try {
        for (let i = 0; i < 9; i++) await upload(i);
        const lines = draft.lines.map(({ id }, i) => ({
          id,
          ...hourly,
          workTicket: {
            truck: i % 2 ? 'B' : 'A',
            workDate: `2026-12-${String(7 + Math.floor(i / 2)).padStart(2, '0')}`,
            attachmentId: scans[i],
          },
        }));
        const saved = await edit(draft, { projectId, lines, dueDate: '2027-01-10' }).expect(200);
        const to = 'client-fictif@example.test';
        sendInvoiceEmail.mockResolvedValueOnce([to]);
        await api()
          .post(path + '/send')
          .set({ authorization })
          .send({
            to,
            subject: 'Semaine fictive',
            attachmentIds: scans,
            expectedFirstSendUpdatedAt: saved.body.updatedAt,
          })
          .expect(201);
        const message = sendInvoiceEmail.mock.calls[0][0];
        expect(message.extraAttachments).toHaveLength(9);
        const issued = Buffer.from(message.pdfBuffer);
        expect(issued.subarray(0, 5).toString()).toBe('%PDF-');
        const sent = await read(draft.id);
        expect(sent.emailTrace?.lastSuccessAt).toBeTruthy();
        expect(sent.lines.filter((l) => l.workTicket?.attachmentId)).toHaveLength(9);
        const last = sent.lines[9];
        expect(last.workTicket).toEqual({ truck: 'B', workDate: '2026-12-11' });

        const tenth = await upload(9);
        const before = await read(draft.id);
        expect(before).toEqual({
          ...sent,
          attachments: [...sent.attachments!, expect.objectContaining({ id: scans[9] })],
        });
        await attach(before, last.id, scans[0]).expect(409);
        await attach(before, sent.lines[0].id, scans[9]).expect(409);
        await update(before, lines).expect(409);
        expect(await read(draft.id)).toEqual(before);

        const results = await Promise.all([
          attach(before, last.id, scans[9]),
          attach(before, last.id, scans[9]),
        ]);
        expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
        const reopened = await read(draft.id);
        expect(reopened).toEqual(results.find((response) => response.status === 200)!.body);
        expect(reopened).toEqual({
          ...before,
          lines: [
            ...before.lines.slice(0, 9),
            { ...last, workTicket: { ...last.workTicket, attachmentId: scans[9] } },
          ],
        });
        const file = await api()
          .get(`${path}/attachments/${scans[9]}/download`)
          .set({ authorization })
          .expect(200);
        expect(file.body).toEqual(tenth);
        expect(sendInvoiceEmail).toHaveBeenCalledTimes(1);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(message.pdfBuffer).toEqual(issued);
        expect(await pdf.generate(reopened, null)).toEqual(issued);
      } finally {
        generate.mockRestore();
        sendInvoiceEmail.mockReset();
        for (const id of scans) {
          await api().delete(`${path}/attachments/${id}`).set({ authorization }).expect(200);
        }
      }
    }, 30_000);

    it('refuse une pièce ou ligne incompatible, un autre état et une version périmée', async () => {
      const ticket = { truck: 'A', workDate: '2026-12-07' };
      const prepare = async () => {
        const invoice = (await create([hourly, manual]).expect(201)).body as Invoice;
        await update(invoice, [{ ...hourly, workTicket: ticket }, manual]).expect(200);
        await db.invoiceAttachment.create({
          data: {
            invoiceId: invoice.id,
            fileName: 'bon.pdf',
            storedName: randomUUID(),
            mimeType: 'application/pdf',
            sizeBytes: 100,
          },
        });
        return read(invoice.id);
      };
      const draft = await prepare();
      const other = await prepare();
      const attachmentId = draft.attachments![0].id;
      const line = draft.lines[0].id;
      await api().patch(route(draft.id, line)).expect(401);
      await attach(draft, line, attachmentId).expect(409);
      expect(await read(draft.id)).toEqual(draft);

      await db.invoice.update({ where: { id: draft.id }, data: { status: 'ENVOYEE' } });
      const sent = await read(draft.id);
      await api()
        .patch(route(sent.id, line))
        .set({ authorization })
        .send({ attachmentId, expectedUpdatedAt: sent.updatedAt, notes: 'Ajout interdit' })
        .expect(400);
      await attach({ ...sent, updatedAt: '2000-01-01T00:00:00.000Z' }, line, attachmentId).expect(409);
      await attach(sent, line, other.attachments![0].id).expect(400);
      await attach(sent, other.lines[0].id, attachmentId).expect(409);
      await attach(sent, sent.lines[1].id, attachmentId).expect(409);
      expect(await read(sent.id)).toEqual(sent);
      expect(await read(other.id)).toEqual(other);

      for (const data of [
        { archivedAt: new Date() },
        { archivedAt: null, paidAt: new Date() },
        { status: 'PAYEE' as const, archivedAt: new Date() },
        { status: 'ANNULEE' as const, paidAt: null, archivedAt: null },
      ]) {
        await db.invoice.update({ where: { id: sent.id }, data });
        const before = await read(sent.id);
        await attach(before, line, attachmentId).expect(409);
        expect(await read(sent.id)).toEqual(before);
      }
      expect(sendInvoiceEmail).not.toHaveBeenCalled();
    });
  });
});
