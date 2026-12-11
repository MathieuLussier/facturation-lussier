import 'reflect-metadata';
import type { AuthTokens } from '@facturation/core';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Purchase } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { PurchaseReceiptCleanup } from './purchase-receipt-cleanup';
import { receiptPath } from './purchase-receipt-storage';
import { PurchasesService } from './purchases.service';

type ReceiptFields = Pick<Purchase, 'receiptId' | 'receiptFileName' | 'receiptMimeType'>;
type PurchaseWhere = { id: string; receiptId?: string | null };
type ReceiptTransaction = {
  $queryRaw: (sql: TemplateStringsArray, id: string) => Promise<ReceiptFields[]>;
  purchase: { update: (args: { data: ReceiptFields }) => Promise<{ id: string }> };
};

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const purchaseId = 'depense-fictive';
const endpoint = `/purchases/${purchaseId}/receipt`;
const previousId = '079cf9ad-d42c-4106-baf1-63b227fca9ae';
const previousName = 'ancien-recu.png';
const newName = 'nouveau-recu.png';

describe('Persistance des reçus de dépense', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let receiptPrisma: PrismaService;
  let accountId: string | undefined;
  let directory: string | undefined;
  let authorization: string;
  let previousFile: Buffer;
  let newFile: Buffer;
  let receipt: ReceiptFields;
  let unlocked: Promise<void>;

  const lockRequested = jest.fn();
  const runTransaction = async (
    run: (tx: ReceiptTransaction) => Promise<unknown>,
    options: { isolationLevel: string },
  ) => {
    expect(options.isolationLevel).toBe('ReadCommitted');
    const previous = unlocked;
    const finished = signal();
    unlocked = finished.promise;
    try {
      return await run({
        async $queryRaw(sql, id) {
          expect(sql.join('?')).toContain('FOR UPDATE');
          lockRequested();
          await previous;
          return id === purchaseId ? [receipt] : [];
        },
        purchase: {
          update: ({ data }) => {
            receipt = data;
            return Promise.resolve({ id: purchaseId });
          },
        },
      });
    } finally {
      finished.resolve();
    }
  };
  const transaction = jest.fn(runTransaction);

  const matches = (where: PurchaseWhere) =>
    where.id === purchaseId &&
    (where.receiptId === undefined || where.receiptId === receipt.receiptId);
  beforeAll(async () => {
    // Le client simulé reste local au registre. L'authentification utilise PostgreSQL.
    receiptPrisma = {
      client: {
        $transaction: transaction,
        purchase: {
          findUnique: ({ where }: { where: PurchaseWhere }) =>
            Promise.resolve(matches(where) ? { id: purchaseId, ...receipt } : null),
        },
      },
    } as unknown as PrismaService;
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PurchasesService)
      .useValue(new PurchasesService(receiptPrisma, new PurchaseReceiptCleanup(receiptPrisma)))
      // Les scénarios relancent la reprise eux-mêmes, sans dépendre de la minuterie.
      .overrideProvider(PurchaseReceiptCleanup)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    await app.init();
    prisma = module.get(PrismaService);
    const credentials = {
      email: `recus-${randomUUID()}@example.invalid`,
      password: randomUUID(),
    };
    const account = await module.get(AuthService).createUser({
      ...credentials,
      name: 'Compte fictif pour les reçus',
      role: 'MEMBER',
    });
    accountId = account.id;
    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .send(credentials)
      .expect(200);
    const { accessToken } = response.body as AuthTokens;
    expect(accessToken).toEqual(expect.any(String));
    authorization = `Bearer ${accessToken}`;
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
    unlocked = Promise.resolve();
    transaction.mockReset().mockImplementation(runTransaction);
    lockRequested.mockReset();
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
    try {
      if (accountId) await prisma.client.user.delete({ where: { id: accountId } });
    } finally {
      await app?.close();
    }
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

  const files = async () =>
    (await readdir(receiptPath('.'))).filter((name) => name !== '.cleanup').sort();

  async function restartCleanup() {
    const worker = new PurchaseReceiptCleanup(receiptPrisma);
    worker.onApplicationBootstrap();
    try {
      await worker.retryPending();
      expect(await readdir(receiptPath('.cleanup'))).toEqual([]);
      await worker.retryPending();
    } finally {
      await worker.onModuleDestroy();
    }
  }

  it.each([
    { outcome: 'validée', commit: true },
    { outcome: 'rejetée', commit: false },
  ])(
    'réconcilie une écriture finalement $outcome après la perte de réponse',
    async ({ commit }) => {
      let pending: ReceiptFields | undefined;
      const writePrepared = signal();
      const finishWrite = signal();
      const reconciliationWaiting = signal();
      lockRequested
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(reconciliationWaiting.resolve);
      transaction.mockImplementationOnce(async (run, options) => {
        // Le client reçoit une erreur alors que la transaction distante détient encore le verrou.
        const backend = runTransaction(async (tx) => {
          await run({
            ...tx,
            purchase: {
              update: ({ data }) => {
                pending = data;
                return Promise.resolve({ id: purchaseId });
              },
            },
          });
          writePrepared.resolve();
          await finishWrite.promise;
          if (commit && pending) receipt = pending;
        }, options);
        await Promise.race([writePrepared.promise, backend]);
        throw new Error('Réponse de persistance perdue (simulation)');
      });

      const uploading = upload(previousId).then((response) => response);
      try {
        await Promise.race([
          reconciliationWaiting.promise,
          uploading.then(() => {
            throw new Error('La réconciliation n’a pas attendu le verrou');
          }),
        ]);
        if (!pending?.receiptId) throw new Error('Aucune écriture en attente dans la simulation');
        // Une lecture ordinaire voit encore l'ancienne référence pendant l'attente du verrou.
        expect((await download(previousId).expect(200)).body).toEqual(previousFile);
        expect(await files()).toEqual(['.incoming', pending.receiptId, previousId].sort());
      } finally {
        finishWrite.resolve();
        expect((await uploading).status).toBe(500);
      }

      if (!pending?.receiptId) throw new Error('Aucun reçu proposé dans la simulation');
      const retainedId = commit ? pending.receiptId : previousId;
      const orphanId = commit ? previousId : pending.receiptId;
      const downloaded = await download(retainedId)
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      expect(downloaded.body).toEqual(commit ? newFile : previousFile);
      await download(orphanId).expect(404);
      expect(await files()).toEqual(['.incoming', retainedId]);
      expect(await readdir(receiptPath('.incoming'))).toEqual([]);
    },
  );

  it.each([
    { outcome: 'validée', commit: true },
    { outcome: 'rejetée', commit: false },
  ])('reprend une réconciliation indisponible après une écriture $outcome', async ({ commit }) => {
    const unrelatedId = 'f78e8599-2bb1-46dc-8bda-4cff4082077a';
    await writeFile(receiptPath(unrelatedId), newFile);
    transaction
      .mockImplementationOnce(async (run, options) => {
        const previous = receipt;
        await runTransaction(run, options);
        if (!commit) receipt = previous;
        throw new Error('Réponse de persistance perdue (simulation)');
      })
      .mockRejectedValueOnce(new Error('Verrou indisponible (simulation)'));

    await upload(previousId).expect(500);
    const retainedId = receipt.receiptId!;
    expect(await files()).toEqual(expect.arrayContaining([previousId, unrelatedId]));
    expect(await files()).toHaveLength(4);
    expect(await readdir(receiptPath('.cleanup'))).toHaveLength(1);
    expect((await download(retainedId).expect(200)).body).toEqual(commit ? newFile : previousFile);

    await restartCleanup();
    expect(await files()).toEqual(['.incoming', retainedId, unrelatedId].sort());
    expect((await download(retainedId).expect(200)).body).toEqual(commit ? newFile : previousFile);
  });

  it('reprend un retrait validé après la perte de réponse et une réconciliation indisponible', async () => {
    const unrelatedId = 'f78e8599-2bb1-46dc-8bda-4cff4082077a';
    await writeFile(receiptPath(unrelatedId), newFile);
    transaction
      .mockImplementationOnce(async (run, options) => {
        await runTransaction(run, options);
        throw new Error('Réponse du retrait perdue (simulation)');
      })
      .mockRejectedValueOnce(new Error('Verrou indisponible (simulation)'));

    await request(app.getHttpServer())
      .delete(`${endpoint}/${previousId}`)
      .set('Authorization', authorization)
      .expect(500);
    await download(previousId).expect(404);
    expect(await files()).toEqual(['.incoming', previousId, unrelatedId]);
    expect(await readdir(receiptPath('.cleanup'))).toHaveLength(1);

    await restartCleanup();
    expect(await files()).toEqual(['.incoming', unrelatedId]);
    await download(previousId).expect(404);
  });

  it('nettoie le fichier proposé après un refus confirmé et conserve le reçu courant', async () => {
    const unrelatedId = 'f78e8599-2bb1-46dc-8bda-4cff4082077a';
    await writeFile(receiptPath(unrelatedId), newFile);
    await upload(unrelatedId).expect(409);
    expect(await files()).toEqual(['.incoming', previousId, unrelatedId]);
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
