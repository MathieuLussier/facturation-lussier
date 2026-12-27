import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { InvoiceAttachment, IssuerProfile } from '@prisma/client';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

jest.mock('./upload-validation', () => ({
  ...jest.requireActual('./upload-validation'),
  MAX_LOGO_BYTES: 512,
  MAX_ATTACHMENT_BYTES: 4096,
}));

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwSJgAAAHkASHKbNIyAAAAAElFTkSuQmCC',
  'base64',
);
const date = new Date('2026-01-01T00:00:00Z');
const baseProfile: IssuerProfile = {
  id: 'issuer-test',
  slot: 1,
  legalName: 'Entreprise fictive',
  email: null,
  phone: null,
  addressLine: null,
  city: null,
  province: 'QC',
  postalCode: null,
  country: 'Canada',
  gstNumber: null,
  qstNumber: null,
  logoPath: null,
  reminderSubject: null,
  reminderBody: null,
  createdAt: date,
  updatedAt: date,
};
const attachmentsUrl = '/invoices/facture-fictive/attachments';

describe('Téléversements API', () => {
  let app: INestApplication;
  let directory: string;
  let pdf: Buffer;
  let profile: IssuerProfile;
  let rows: InvoiceAttachment[];
  let admin: string;
  let member: string;

  const prisma = {
    authSession: {
      findUnique: ({ where }: { where: { id: string; userId: string } }) => {
        const roles = { 'admin-test': 'ADMIN', 'member-test': 'MEMBER' } as const;
        const role = roles[where.userId as keyof typeof roles];
        if (!role || where.id !== `session-${where.userId}`) return null;

        return {
          user: {
            id: where.userId,
            email: 'fictif@example.invalid',
            name: 'Compte fictif',
            role,
            isActive: true,
          },
        };
      },
    },
    issuerProfile: {
      findFirst: (args?: { where: { logoPath: string } }) =>
        !args || args.where.logoPath === profile.logoPath ? profile : null,
      updateManyAndReturn: ({ data }: { data: { logoPath: string } }) => {
        profile = { ...profile, logoPath: data.logoPath };
        return [profile];
      },
    },
    invoice: {
      findUnique: ({ where }: { where: { id: string } }) =>
        where.id === 'facture-fictive' ? { id: where.id } : null,
    },
    invoiceAttachment: {
      create: ({ data }: { data: Omit<InvoiceAttachment, 'id' | 'createdAt'> }) => {
        const row = { ...data, id: 'piece-fictive', createdAt: date };
        rows.push(row);
        return row;
      },
      findMany: ({ where }: { where: { invoiceId: string } }) =>
        rows.filter((row) => row.invoiceId === where.invoiceId),
      findUnique: ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id),
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({ client: prisma })
      .overrideProvider(MailService)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();

    const jwt = moduleRef.get(JwtService);
    const secret = process.env.JWT_ACCESS_SECRET;
    admin = `Bearer ${jwt.sign({ sub: 'admin-test', sid: 'session-admin-test' }, { secret })}`;
    member = `Bearer ${jwt.sign({ sub: 'member-test', sid: 'session-member-test' }, { secret })}`;

    const doc = new PDFDocument();
    const chunks = doc.toArray();
    doc.text('Document fictif');
    doc.end();
    pdf = Buffer.concat(await chunks);
  });

  beforeEach(async () => {
    profile = { ...baseProfile };
    rows = [];
    directory = await mkdtemp(join(tmpdir(), 'facturation-upload-test-'));
    jest.spyOn(process, 'cwd').mockReturnValue(directory);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('publie le PNG validé sous un nom serveur et conserve son URL', async () => {
    const response = await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', admin)
      .attach('logo', png, { filename: 'Image fictive.PNG', contentType: 'image/png' })
      .expect(201);
    const { logoPath } = response.body;
    expect(logoPath).toMatch(/^uploads\/logo-[0-9a-f-]{36}\.png$/);

    const image = await request(app.getHttpServer())
      .get(`/${logoPath}`)
      .expect('Content-Type', 'image/png')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200);
    expect(image.body).toEqual(png);
  });

  it('remplace le logo par un JPEG décodable', async () => {
    const uploads = join(directory, 'uploads');
    await mkdir(uploads);
    await writeFile(join(uploads, 'logo-123.png'), png);
    profile.logoPath = 'uploads/logo-123.png';
    const jpeg = await sharp(png).jpeg().toBuffer();

    const response = await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', admin)
      .attach('logo', jpeg, 'logo.jpg')
      .expect(201);

    expect(await readdir(uploads)).toEqual([response.body.logoPath.slice('uploads/'.length)]);
    const image = await request(app.getHttpServer())
      .get(`/${response.body.logoPath}`)
      .expect('Content-Type', 'image/jpeg')
      .expect(200);
    expect(image.body).toEqual(jpeg);
  });

  it('refuse une image locale incomplète et conserve le logo courant', async () => {
    const uploads = join(directory, 'uploads');
    await mkdir(uploads);
    await writeFile(join(uploads, 'logo-123.png'), png);
    profile.logoPath = 'uploads/logo-123.png';

    await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', admin)
      .attach('logo', png.subarray(0, 45), 'image-incomplete.png')
      .expect(400);

    expect(profile.logoPath).toBe('uploads/logo-123.png');
    expect(await readdir(uploads)).toEqual(['logo-123.png']);
    const image = await request(app.getHttpServer()).get('/uploads/logo-123.png').expect(200);
    expect(image.body).toEqual(png);
  });

  it('refuse un logo dont un côté dépasse la limite', async () => {
    const image = await sharp({
      create: { width: 4097, height: 1, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer();

    await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', admin)
      .attach('logo', image, 'logo-large.png')
      .expect(400);

    expect(profile.logoPath).toBeNull();
    expect(await readdir(directory)).toEqual([]);
  });

  it('sert un ancien logo valide et refuse les autres fichiers du répertoire public', async () => {
    const uploads = join(directory, 'uploads');
    await mkdir(uploads);
    await writeFile(join(uploads, 'logo-123.png'), png);
    await writeFile(join(uploads, 'logo-456.png'), png);
    await writeFile(join(uploads, 'document.pdf'), pdf);
    profile.logoPath = 'uploads/logo-123.png';

    await request(app.getHttpServer()).get('/uploads/logo-123.png').expect(200);
    await request(app.getHttpServer()).get('/uploads/logo-456.png').expect(404);
    await request(app.getHttpServer()).get('/uploads/document.pdf').expect(404);

    await writeFile(join(uploads, 'logo-123.png'), Buffer.from('Fichier fictif'));
    await request(app.getHttpServer()).get('/uploads/logo-123.png').expect(404);
  });

  it("garde l'écriture du logo réservée aux administrateurs", async () => {
    await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', member)
      .attach('logo', png, 'logo.png')
      .expect(403);
    expect(profile.logoPath).toBeNull();
  });

  it.each([
    ['logo.jpg', 'image/jpeg'],
    ['logo.png', 'image/jpeg'],
    ['logo.txt', 'image/png'],
  ])('refuse un logo PNG annoncé comme %s (%s)', async (filename, contentType) => {
    await request(app.getHttpServer())
      .post('/issuer/logo')
      .set('Authorization', admin)
      .attach('logo', png, { filename, contentType })
      .expect(400);
    expect(profile.logoPath).toBeNull();
    expect(await readdir(directory)).toEqual([]);
  });

  it('stocke le PDF et conserve son nom affiché pour le téléchargement authentifié', async () => {
    const response = await request(app.getHttpServer())
      .post(attachmentsUrl)
      .set('Authorization', member)
      .attach('file', pdf, { filename: 'Réception.pdf', contentType: 'application/octet-stream' })
      .expect(201);
    expect(response.body).toEqual([
      expect.objectContaining({ fileName: 'Réception.pdf', mimeType: 'application/pdf' }),
    ]);
    expect(response.body[0]).not.toHaveProperty('storedName');
    const [{ storedName, sizeBytes }] = rows;
    expect(storedName).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    expect(sizeBytes).toBe(pdf.length);
    expect(await readFile(join(directory, 'storage', 'attachments', storedName))).toEqual(pdf);
    expect(await readdir(join(directory, 'storage', 'attachments', '.incoming'))).toEqual([]);

    const download = `${attachmentsUrl}/piece-fictive/download`;
    await request(app.getHttpServer()).get(download).expect(401);
    await request(app.getHttpServer()).get(`/uploads/${storedName}`).expect(404);
    await request(app.getHttpServer()).get(`/storage/attachments/${storedName}`).expect(404);
    await request(app.getHttpServer())
      .get('/invoices/autre-facture/attachments/piece-fictive/download')
      .set('Authorization', member)
      .expect(404);
    const downloaded = await request(app.getHttpServer())
      .get(download)
      .set('Authorization', member)
      .expect('Cache-Control', 'private, no-store')
      .expect('Content-Disposition', /^attachment;/)
      .expect(200);
    expect(downloaded.body).toEqual(pdf);
  });

  it.each(['png', 'jpeg'] as const)(
    'joint et retélécharge un %s lisible à l’identique',
    async (format) => {
      const image = await sharp(png).toFormat(format).toBuffer();
      const fileName = `bon-fictif.${format}`;
      const mimeType = `image/${format}`;
      const response = await request(app.getHttpServer())
        .post(attachmentsUrl)
        .set('Authorization', member)
        .attach('file', image, { filename: fileName, contentType: mimeType })
        .expect(201);

      expect(response.body).toEqual([
        expect.objectContaining({ fileName, mimeType, sizeBytes: image.length }),
      ]);
      const downloaded = await request(app.getHttpServer())
        .get(`${attachmentsUrl}/${response.body[0].id}/download`)
        .set('Authorization', member)
        .expect('Content-Type', mimeType)
        .expect(200);
      expect(downloaded.body).toEqual(image);
      expect(await readdir(join(directory, 'storage', 'attachments', '.incoming'))).toEqual([]);
    },
  );

  it.each(['pdf', 'png'])(
    'refuse un %s incomplet et nettoie le dépôt avant toute création de métadonnées',
    async (format) => {
      const create = jest.spyOn(prisma.invoiceAttachment, 'create');
      const incomplete =
        format === 'png' ? png.subarray(0, 45) : pdf.subarray(0, Math.floor(pdf.length / 2));
      await request(app.getHttpServer())
        .post(attachmentsUrl)
        .set('Authorization', member)
        .attach('file', incomplete, `bon-incomplet.${format}`)
        .expect(400);

      expect(create).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
      const attachments = join(directory, 'storage', 'attachments');
      expect(await readdir(attachments)).toEqual(['.incoming']);
      expect(await readdir(join(attachments, '.incoming'))).toEqual([]);
    },
  );

  it("conserve l'accès authentifié aux pièces jointes existantes d'un autre format", async () => {
    const contents = 'Document texte fictif';
    const storedName = 'ancien-document.txt';
    const attachments = join(directory, 'storage', 'attachments');
    await mkdir(attachments, { recursive: true });
    await writeFile(join(attachments, storedName), contents);
    rows.push({
      id: 'piece-ancienne',
      invoiceId: 'facture-fictive',
      fileName: 'Notes.txt',
      storedName,
      mimeType: 'text/plain',
      sizeBytes: Buffer.byteLength(contents),
      createdAt: date,
    });

    const response = await request(app.getHttpServer())
      .get(`${attachmentsUrl}/piece-ancienne/download`)
      .set('Authorization', member)
      .expect('Content-Disposition', /Notes\.txt/)
      .expect(200);
    expect(response.text).toBe(contents);
  });

  it.each([
    ['document.png', 'image/png'],
    ['document.pdf', 'image/png'],
    ['document.txt', 'application/pdf'],
  ])('refuse un PDF annoncé comme %s (%s)', async (filename, contentType) => {
    await request(app.getHttpServer())
      .post(attachmentsUrl)
      .set('Authorization', member)
      .attach('file', pdf, { filename, contentType })
      .expect(400);
    expect(rows).toEqual([]);
    const attachments = join(directory, 'storage', 'attachments');
    expect(await readdir(attachments)).toEqual(['.incoming']);
    expect(await readdir(join(attachments, '.incoming'))).toEqual([]);
  });

  it("supprime le fichier temporaire si la facture n'existe pas", async () => {
    await request(app.getHttpServer())
      .post('/invoices/facture-absente/attachments')
      .set('Authorization', member)
      .attach('file', pdf, 'document.pdf')
      .expect(404);

    expect(rows).toEqual([]);
    const attachments = join(directory, 'storage', 'attachments');
    expect(await readdir(attachments)).toEqual(['.incoming']);
    expect(await readdir(join(attachments, '.incoming'))).toEqual([]);
  });

  it('annule la promotion après une erreur de persistance et conserve le fichier existant', async () => {
    const attachments = join(directory, 'storage', 'attachments');
    await mkdir(attachments, { recursive: true });
    const existing = 'ancien-document.pdf';
    await writeFile(join(attachments, existing), pdf);
    jest.spyOn(prisma.invoiceAttachment, 'create').mockImplementationOnce(() => {
      throw new Error('Erreur de persistance simulée');
    });

    await request(app.getHttpServer())
      .post(attachmentsUrl)
      .set('Authorization', member)
      .attach('file', pdf, 'document.pdf')
      .expect(500);

    expect(rows).toEqual([]);
    expect(await readdir(attachments)).toEqual(['.incoming', existing]);
    expect(await readdir(join(attachments, '.incoming'))).toEqual([]);
    expect(await readFile(join(attachments, existing))).toEqual(pdf);
  });

  it.each([
    ['/issuer/logo', 'logo', 'logo.png', 513],
    [attachmentsUrl, 'file', 'document.pdf', 4097],
  ])('refuse un fichier dépassant le seuil sur %s', async (url, field, fileName, size) => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', admin)
      .attach(field, Buffer.alloc(size), fileName)
      .expect(413);
    expect(profile.logoPath).toBeNull();
    expect(rows).toEqual([]);
    if (field === 'file') {
      const attachments = join(directory, 'storage', 'attachments');
      expect(await readdir(attachments)).toEqual(['.incoming']);
      expect(await readdir(join(attachments, '.incoming'))).toEqual([]);
    } else {
      expect(await readdir(directory)).toEqual([]);
    }
  });
});
