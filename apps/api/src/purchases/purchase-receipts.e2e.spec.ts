import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Purchase } from '@prisma/client';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { receiptPath } from './purchase-receipt-storage';

type ReceiptFields = Pick<Purchase, 'receiptId' | 'receiptFileName' | 'receiptMimeType'>;
type PurchaseWhere = { id: string; receiptId?: string | null };

const purchaseId = 'depense-fictive';
const endpoint = `/purchases/${purchaseId}/receipt`;
const previousId = '079cf9ad-d42c-4106-baf1-63b227fca9ae';
const previousName = 'ancien-recu.png';
const newName = 'nouveau-recu.png';

describe('Persistance des reçus de dépense', () => {
  let app: INestApplication;
  let directory: string | undefined;
  let authorization: string;
  let previousFile: Buffer;
  let newFile: Buffer;
  let receipt: ReceiptFields;

  const matches = (where: PurchaseWhere) =>
    where.id === purchaseId &&
    (where.receiptId === undefined || where.receiptId === receipt.receiptId);
  const updateMany = jest.fn(({ where, data }: { where: PurchaseWhere; data: ReceiptFields }) => {
    if (!matches(where)) return Promise.resolve({ count: 0 });
    receipt = data;
    return Promise.resolve({ count: 1 });
  });

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({
        client: {
          purchase: {
            updateMany,
            findUnique: ({ where }: { where: PurchaseWhere }) =>
              Promise.resolve(matches(where) ? { id: purchaseId, ...receipt } : null),
          },
          user: {
            findUnique: () => ({
              id: 'compte-fictif',
              email: 'compte@example.invalid',
              role: 'MEMBER',
              isActive: true,
            }),
          },
        },
      })
      .overrideProvider(MailService)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    await app.init();
    const jwt = module.get(JwtService);
    const secret = process.env.JWT_ACCESS_SECRET;
    authorization = `Bearer ${jwt.sign({ sub: 'compte-fictif' }, { secret })}`;
    previousFile = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    newFile = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
  });

  beforeEach(async () => {
    const testDirectory = await mkdtemp(join(tmpdir(), 'facturation-recus-test-'));
    directory = testDirectory;
    jest.spyOn(process, 'cwd').mockReturnValue(testDirectory);
    receipt = {
      receiptId: previousId,
      receiptFileName: previousName,
      receiptMimeType: 'image/png',
    };
    await mkdir(receiptPath('.incoming'), { recursive: true });
    await writeFile(receiptPath(previousId), previousFile);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    await app?.close();
  });

  const upload = (replaces: string, fileName = newName, file = newFile) =>
    request(app.getHttpServer())
      .put(`${endpoint}?replaces=${replaces}`)
      .set('Authorization', authorization)
      .attach('file', file, fileName);

  const download = (receiptId: string) =>
    request(app.getHttpServer())
      .get(`${endpoint}/${receiptId}`)
      .set('Authorization', authorization);

  const files = async () => (await readdir(receiptPath('.'))).sort();

  it('permet de télécharger le nouveau reçu quand l’écriture aboutit après la perte de réponse', async () => {
    let pending: ReceiptFields | undefined;
    updateMany.mockImplementationOnce(({ data }) => {
      pending = data;
      return Promise.reject(new Error('Réponse de persistance perdue (simulation)'));
    });

    await upload(previousId).expect(500);
    // La référence visible avant que l'écriture initiale aboutisse reste l'ancienne.
    expect((await download(previousId).expect(200)).body).toEqual(previousFile);
    expect(await readdir(receiptPath('.incoming'))).toEqual([]);
    if (!pending?.receiptId) throw new Error('Aucune écriture en attente dans la simulation');

    receipt = pending;
    const downloaded = await download(pending.receiptId)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(downloaded.body).toEqual(newFile);
    await download(previousId).expect(404);
  });

  it('nettoie le fichier proposé après un refus confirmé et conserve le reçu courant', async () => {
    await upload('f78e8599-2bb1-46dc-8bda-4cff4082077a').expect(409);
    expect(await files()).toEqual(['.incoming', previousId]);
    expect(await readdir(receiptPath('.incoming'))).toEqual([]);
    expect((await download(previousId).expect(200)).body).toEqual(previousFile);
  });

  it('conserve le gagnant de deux remplacements concurrents puis permet de le retirer', async () => {
    const [first, second] = await Promise.all([
      upload(previousId, 'recu-a.png'),
      upload(previousId, 'recu-b.png', previousFile),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const id: string = winner.body.id;
    expect(await files()).toEqual(['.incoming', id]);
    expect(await readdir(receiptPath('.incoming'))).toEqual([]);
    expect((await download(id).expect(200)).body).toEqual(
      winner === first ? newFile : previousFile,
    );
    await download(previousId).expect(404);

    await request(app.getHttpServer()).delete(`${endpoint}/${id}`).expect(401);
    await request(app.getHttpServer())
      .delete(`${endpoint}/${id}`)
      .set('Authorization', authorization)
      .expect(204);
    await download(id).expect(404);
    expect(await files()).toEqual(['.incoming']);
  });
});
