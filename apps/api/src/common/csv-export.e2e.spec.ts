import { randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { DirectoryPage, Invoice, Paginated } from '@facturation/core';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';

const invoiceHeader =
  '\uFEFF"Référence";"Client";"Statut";"Date de facturation";"Échéance";' +
  '"Sous-total (CAD)";"TPS (CAD)";"TVQ (CAD)";"Total (CAD)";"Date de paiement";"Mode de paiement"\r\n';
const clientHeader =
  '\uFEFF"Type";"Nom";"Courriel";"Téléphone";"Adresse";"Ville";"Province";"Code postal";"Pays"\r\n';

describe('Exports CSV', () => {
  let app: INestApplication;
  let db: PrismaService['client'];
  let authorization: string;
  let userId: string;
  const marker = randomUUID();
  const clientName = `Érable; "Nord" ${marker}`;
  const archivedName = `Érable Sud ${marker}`;
  const contactName = `Érable contact ${marker}`;
  const clientIds: string[] = [];
  const paidReference = `FAC-2026-0001-${marker}`;
  const oldPaidReference = `FAC-2026-0002-${marker}`;
  const archivedReference = `FAC-2026-0003-${marker}`;
  const lateReference = `FAC-2026-0004-${marker}`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    db = module.get(PrismaService).client;

    const email = `csv-${marker}@example.test`;
    const password = 'CsvTest123!';
    const user = await module
      .get(AuthService)
      .createUser({ email, name: 'Membre CSV', password, role: 'MEMBER' });
    userId = user.id;
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    authorization = `Bearer ${(login.body as { accessToken: string }).accessToken}`;

    const client = await db.client.create({
      data: {
        companyName: clientName,
        city: 'Québec',
        phone: '+123',
        addressLine: '1 rue des Pins; "entrée"\r\nBureau 2',
        notes: 'Note fictive interne',
        createdById: userId,
        contacts: { create: { name: contactName } },
      },
    });
    clientIds.push(client.id);
    const other = await db.client.create({
      data: { companyName: `Z${marker}`, type: 'INDIVIDUAL', city: '  =1+1' },
    });
    clientIds.push(other.id);
    const archived = await db.client.create({
      data: { companyName: archivedName, archivedAt: new Date() },
    });
    clientIds.push(archived.id);

    const invoice = {
      clientId: client.id,
      issueDate: new Date('2026-01-05'),
      dueDate: new Date('2026-02-05'),
      subtotalCents: 10000,
      gstCents: 500,
      qstCents: 998,
      totalCents: 11498,
      notes: 'Note fictive interne',
      createdById: userId,
    };
    await db.invoice.createMany({
      data: [
        { ...invoice, reference: oldPaidReference, status: 'PAYEE' },
        {
          ...invoice,
          reference: paidReference,
          status: 'PAYEE',
          paidAt: new Date('2026-01-20'),
          paymentMethod: 'CHEQUE',
        },
        { ...invoice, reference: archivedReference, status: 'PAYEE', archivedAt: new Date() },
        {
          ...invoice,
          reference: lateReference,
          status: 'ENVOYEE',
          dueDate: new Date('2000-01-01'),
        },
        { ...invoice, status: 'BROUILLON', dueDate: new Date('2000-01-01') },
      ],
    });
  }, 30_000);

  afterAll(async () => {
    try {
      if (db) {
        await db.invoice.deleteMany({ where: { clientId: { in: clientIds } } });
        await db.contact.deleteMany({ where: { companyId: { in: clientIds } } });
        await db.client.deleteMany({ where: { id: { in: clientIds } } });
        if (userId) await db.user.delete({ where: { id: userId } });
      }
    } finally {
      await app?.close();
    }
  });

  function get(path: string) {
    return request(app.getHttpServer()).get(path).set('Authorization', authorization);
  }

  it.each(['invoices', 'clients'])('protège /%s/export.csv comme la liste', async (resource) => {
    await request(app.getHttpServer()).get(`/${resource}/export.csv`).expect(401);
    await get(`/${resource}/export.csv`).query({ champInconnu: 'invalide' }).expect(400);
  });

  it('exporte les factures payées de toutes les pages et leurs champs comptables', async () => {
    const page = await get('/invoices').query({ status: 'PAYEE', pageSize: 1 }).expect(200);
    const listed = page.body as Paginated<Invoice>;
    expect(listed.items).toHaveLength(1);
    expect(listed.total).toBeGreaterThan(1);
    const second = await get('/invoices')
      .query({ status: 'PAYEE', page: 2, pageSize: 1 })
      .expect(200);
    const otherPage = second.body as Paginated<Invoice>;

    const csv = await get('/invoices/export.csv')
      .query({ status: 'PAYEE', page: 2, pageSize: 1 })
      .expect('Content-Type', 'text/csv; charset=utf-8')
      .expect('Content-Disposition', 'attachment; filename="factures.csv"')
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(csv.text.startsWith(invoiceHeader)).toBe(true);
    const rows = csv.text.slice(invoiceHeader.length).trimEnd().split('\r\n');
    expect(rows).toHaveLength(listed.total);
    expect(rows[0]).toMatch(`"${listed.items[0]!.reference}";`);
    expect(rows[1]).toMatch(`"${otherPage.items[0]!.reference}";`);
    expect(csv.text).toContain(
      `"${paidReference}";"${clientName.replaceAll('"', '""')}";"PAYEE";"2026-01-05";"2026-02-05";100,00;5,00;9,98;114,98;"2026-01-20";"CHEQUE"\r\n`,
    );
    expect(csv.text).toContain(';100,00;5,00;9,98;114,98;;\r\n');
    expect(csv.text).not.toContain(archivedReference);
    expect(csv.text).not.toContain(lateReference);
    expect(csv.text).not.toContain('Note fictive interne');
  });

  it('reprend les filtres de retard et d’archivage des factures', async () => {
    const overdueQuery = { overdue: true };
    const list = await get('/invoices').query(overdueQuery).expect(200);
    const listed = list.body as Paginated<Invoice>;
    const csv = await get('/invoices/export.csv').query(overdueQuery).expect(200);
    expect(csv.text).toContain(lateReference);
    expect(csv.text).not.toContain('"BROUILLON"');
    expect(csv.text).not.toContain(paidReference);
    expect(csv.text.trimEnd().split('\r\n')).toHaveLength(listed.total + 1);

    const archived = await get('/invoices/export.csv')
      .query({ archivedOnly: true, status: 'PAYEE' })
      .expect(200);
    expect(archived.text).toContain(archivedReference);
    expect(archived.text).not.toContain(paidReference);
  });

  it('respecte la recherche des clients et échappe les cellules textuelles', async () => {
    const query = { search: marker, page: 2, pageSize: 1 };
    const page = await get('/clients/directory').query(query).expect(200);
    expect(page.body as DirectoryPage).toMatchObject({
      total: 3,
      clientTotal: 2,
    });
    expect((page.body as DirectoryPage).items).toHaveLength(1);
    const csv = await get('/clients/export.csv')
      .query(query)
      .expect('Content-Type', 'text/csv; charset=utf-8')
      .expect('Content-Disposition', 'attachment; filename="clients.csv"')
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(csv.text.startsWith(clientHeader)).toBe(true);
    expect(csv.text).toContain(
      `"COMPANY";"${clientName.replaceAll('"', '""')}";;"'+123";"1 rue des Pins; ""entrée""\r\nBureau 2";"Québec";"QC";;"Canada"\r\n`,
    );
    expect(csv.text).toContain(`"INDIVIDUAL";"Z${marker}";;;;"'  =1+1";"QC";;"Canada"\r\n`);
    expect(csv.text).not.toContain(archivedName);
    expect(csv.text).not.toContain(contactName);
    expect(csv.text).not.toContain('Note fictive interne');

    const archived = await get('/clients/export.csv')
      .query({ search: `  érable sud ${marker}  `, archivedOnly: true })
      .expect(200);
    expect(archived.text).toBe(clientHeader + `"COMPANY";"${archivedName}";;;;;"QC";;"Canada"\r\n`);
    const empty = await get('/clients/export.csv')
      .query({ search: `absent-${marker}` })
      .expect(200);
    expect(empty.text).toBe(clientHeader);
  });

  it('distingue une recherche qui trouve uniquement un contact dans l’annuaire', async () => {
    const query = { search: `  ${contactName.toUpperCase()}  ` };
    const page = await get('/clients/directory').query(query).expect(200);
    expect(page.body as DirectoryPage).toMatchObject({
      items: [expect.objectContaining({ name: contactName, kind: 'contact' })],
      total: 1,
      clientTotal: 0,
    });
    const csv = await get('/clients/export.csv').query(query).expect(200);
    expect(csv.text).toBe(clientHeader);
  });
});
