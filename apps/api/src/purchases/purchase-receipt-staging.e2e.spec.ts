import 'reflect-metadata';
import type { AuthTokens } from '@facturation/core';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  lockReceipt,
  PurchaseReceiptCleanup,
  receiptTransactionOptions,
} from './purchase-receipt-cleanup';
import { removeAbandonedReceiptUploads } from './purchase-receipt-staging';
import { prepareReceiptDirectory, receiptPath } from './purchase-receipt-storage';

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function readUploadResponse(client: ClientRequest) {
  const [response] = (await once(client, 'response')) as [IncomingMessage];
  return {
    status: response.statusCode,
    body: JSON.parse(await text(response)) as { id: string },
  };
}

describe('Reprise des téléversements de reçus', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cleanup: PurchaseReceiptCleanup;
  let accountId: string;
  let authorization: string;
  let directory: string;
  let previousFile: Buffer;
  let proposedFile: Buffer;
  const purchases: string[] = [];

  const api = () => request(app.getHttpServer());
  const endpoint = (id: string) => `/purchases/${id}/receipt`;
  const upload = (id: string) => api().put(endpoint(id)).set('Authorization', authorization);
  const download = (id: string, receiptId: string) =>
    api()
      .get(`${endpoint(id)}/${receiptId}`)
      .set('Authorization', authorization);

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    prisma = module.get(PrismaService);
    cleanup = module.get(PurchaseReceiptCleanup);
    // Les tests pilotent le redémarrage du worker sur leur volume jetable.
    jest.spyOn(cleanup, 'onApplicationBootstrap').mockImplementationOnce(() => undefined);
    await app.listen(0, '127.0.0.1');
    const credentials = { email: `recus-${randomUUID()}@example.invalid`, password: randomUUID() };
    const account = await module.get(AuthService).createUser({
      ...credentials,
      name: 'Compte fictif pour la reprise des reçus',
      role: 'MEMBER',
    });
    accountId = account.id;
    const response = await api().post('/auth/login').send(credentials).expect(200);
    authorization = `Bearer ${(response.body as AuthTokens).accessToken}`;
    const picture = (background: string) =>
      sharp({ create: { width: 8, height: 8, channels: 3, background } })
        .png()
        .toBuffer();
    previousFile = await picture('white');
    proposedFile = await picture('red');
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'facturation-reprise-recus-'));
    jest.spyOn(process, 'cwd').mockReturnValue(directory);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.client.purchase.deleteMany({ where: { id: { in: purchases.splice(0) } } });
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    try {
      if (accountId) await prisma.client.user.delete({ where: { id: accountId } });
    } finally {
      await app?.close();
    }
  });

  async function purchaseWithReceipt() {
    const { id } = await prisma.client.purchase.create({
      data: {
        date: new Date('2032-04-21'),
        supplier: 'Fournisseur fictif',
        description: 'Dépense de test',
        subtotalCents: 100,
        gstCents: 5,
        qstCents: 10,
        totalCents: 115,
      },
    });
    purchases.push(id);
    const response = await upload(id).attach('file', previousFile, 'recu-fictif.png').expect(200);
    return { id, receiptId: (response.body as { id: string }).id };
  }

  it('synchronise la racine vide et le reçu publié avant la première référence SQL', async () => {
    expect(await readdir(directory)).toEqual([]);
    const completed: string[] = [];
    const open = fs.open.bind(fs);
    jest.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (typeof path === 'string') {
        const sync = handle.sync.bind(handle);
        jest.spyOn(handle, 'sync').mockImplementation(async () => {
          await sync();
          completed.push(path);
        });
      }
      return handle;
    });

    const transaction = prisma.client.$transaction.bind(prisma.client);
    jest.spyOn(prisma.client, '$transaction').mockImplementationOnce((run, options) =>
      transaction(async (tx) => {
        const update = tx.purchase.update.bind(tx.purchase);
        jest.spyOn(tx.purchase, 'update').mockImplementationOnce((input) => {
          completed.push('SQL');
          return update(input);
        });
        return run(tx);
      }, options),
    );

    const purchase = await purchaseWithReceipt();
    const sql = completed.indexOf('SQL');
    expect(sql).toBeGreaterThanOrEqual(0);
    const beforeSql = completed.slice(0, sql);
    const storageChain = [receiptPath('.'), join(directory, 'storage'), directory];
    expect(beforeSql.filter((path) => storageChain.includes(path)).slice(-3)).toEqual(storageChain);
    const publishedFile = beforeSql.indexOf(receiptPath(join(purchase.receiptId, 'file')));
    expect(publishedFile).toBeGreaterThan(beforeSql.lastIndexOf(directory));
    expect(beforeSql.indexOf(receiptPath(purchase.receiptId))).toBeGreaterThan(publishedFile);
    expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
      previousFile,
    );
  });

  it.each(['avant le journal', 'pendant son écriture', 'après le journal'])(
    'retire au redémarrage les résidus abandonnés %s',
    async (phase) => {
      const purchase = await purchaseWithReceipt();
      const otherPurchase = await purchaseWithReceipt();
      const intake = receiptPath(join('.incoming', `upload-${randomUUID()}`));
      await mkdir(intake);
      await writeFile(join(intake, randomUUID()), proposedFile);
      // Un arrêt après la suppression d'un journal peut laisser sa case vide
      // alors que le reçu qu'il proposait est toujours associé à la dépense.
      await mkdir(receiptPath(join('.cleanup', `write-${purchase.receiptId}`)));
      // Le scénario de redémarrage laisse le répertoire sans descripteur ouvert.
      const proposedId = await prisma.client.$transaction(async (tx) => {
        await lockReceipt(tx, purchase.id);
        const pending = await cleanup.begin('write');
        try {
          await prepareReceiptDirectory(pending.id);
          if (phase === 'pendant son écriture') {
            await writeFile(join(pending.path, 'intent.tmp'), '{"purchaseId":');
            expect(await readdir(pending.path)).toEqual(['intent.tmp']);
          } else if (phase === 'après le journal') {
            await cleanup.record(pending.path, {
              purchaseId: purchase.id,
              previousId: purchase.receiptId,
              proposedId: pending.id,
            });
          } else {
            expect(await readdir(pending.path)).toEqual([]);
          }
          return pending.id;
        } finally {
          await pending.lock.close();
        }
      }, receiptTransactionOptions);
      const removal = await cleanup.begin('remove');
      try {
        await writeFile(join(removal.path, 'intent.tmp'), '{"purchaseId":');
      } finally {
        await removal.lock.close();
      }

      const restarted = new PurchaseReceiptCleanup(prisma);
      restarted.onApplicationBootstrap();
      try {
        for (let run = 0; run < 2; run++) {
          await restarted.retryPending();
          expect(await readdir(receiptPath('.incoming'))).toEqual([]);
          expect(await readdir(receiptPath('.cleanup'))).toEqual([]);
          expect(await readdir(receiptPath('.'))).not.toContain(proposedId);
          expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
            previousFile,
          );
          expect(
            (await download(otherPurchase.id, otherPurchase.receiptId).expect(200)).body,
          ).toEqual(previousFile);
          await download(purchase.id, otherPurchase.receiptId).expect(404);
        }
      } finally {
        await restarted.onModuleDestroy();
      }
    },
  );

  it('préserve un reçu actif pendant la réception et après la journalisation', async () => {
    const purchase = await purchaseWithReceipt();
    const record = cleanup.record.bind(cleanup);
    const journaled = signal();
    const publish = signal();
    jest.spyOn(cleanup, 'record').mockImplementationOnce(async (path, intent) => {
      await record(path, intent);
      journaled.resolve();
      await publish.promise;
    });

    const { client, finish } = await openUpload(purchase);
    const uploading = readUploadResponse(client);
    const firstChunk = proposedFile.subarray(0, 16);
    const rest = proposedFile.subarray(firstChunk.length);
    client.write(firstChunk);

    try {
      const staged = await Promise.race([
        waitForStagedBytes(),
        uploading.then(() => {
          throw new Error('Téléversement terminé avant la pause');
        }),
      ]);
      await removeAbandonedReceiptUploads();
      expect(await readFile(staged)).toEqual(firstChunk);

      finish(rest);
      await Promise.race([
        journaled.promise,
        uploading.then(() => {
          throw new Error('Journalisation interrompue');
        }),
      ]);
      await removeAbandonedReceiptUploads();
      expect(await readFile(staged)).toEqual(proposedFile);
      expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
        previousFile,
      );
    } finally {
      if (!client.writableEnded) finish(rest);
      publish.resolve();
      await uploading;
    }

    const response = await uploading;
    expect(response.status).toBe(200);
    const newId = response.body.id;
    await removeAbandonedReceiptUploads();
    expect(await readdir(receiptPath('.incoming'))).toEqual([]);
    expect((await download(purchase.id, newId).expect(200)).body).toEqual(proposedFile);
  });

  it.each(['intent.tmp', 'intent.json'])(
    'protège %s et le répertoire définitif pendant une écriture dont PostgreSQL a expiré',
    async (journal) => {
      const purchase = await purchaseWithReceipt();
      const transaction = prisma.client.$transaction.bind(prisma.client);
      let backendPid = 0;
      jest.spyOn(prisma.client, '$transaction').mockImplementationOnce((run, options) =>
        transaction(async (tx) => {
          const [backend] = await tx.$queryRaw<
            Array<{ pid: number }>
          >`SELECT pg_backend_pid() AS pid`;
          backendPid = backend.pid;
          await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '750ms'`;
          return run(tx);
        }, options),
      );

      const record = cleanup.record.bind(cleanup);
      const prepared = signal();
      const finish = signal();
      let pendingPath = '';
      let proposedId: string | null = null;
      jest.spyOn(cleanup, 'record').mockImplementationOnce(async (path, intent) => {
        pendingPath = path;
        proposedId = intent.proposedId;
        const partial = join(path, 'intent.tmp');
        if (journal === 'intent.tmp') await writeFile(partial, '{"purchaseId":');
        else await record(path, intent);
        prepared.resolve();
        await finish.promise;
        if (journal === 'intent.tmp') {
          await unlink(partial);
          await record(path, intent);
        }
      });

      const uploading = upload(purchase.id)
        .query({ replaces: purchase.receiptId })
        .attach('file', proposedFile, 'nouveau-recu.png')
        .then((response) => response);
      try {
        await Promise.race([
          prepared.promise,
          uploading.then(() => {
            throw new Error('Le téléversement a terminé avant la pause sur disque');
          }),
        ]);
        await waitForBackendToClose(backendPid);
        if (!proposedId) throw new Error('La fixture doit créer un répertoire définitif');
        const pendingJournal = join(pendingPath, journal);
        const journalBytes = await readFile(pendingJournal);
        await cleanup.retryPending();
        expect(await readFile(pendingJournal)).toEqual(journalBytes);
        expect(await readdir(receiptPath(proposedId))).toEqual([]);
        expect(await readdir(receiptPath('.incoming'))).toHaveLength(1);
        expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
          previousFile,
        );
      } finally {
        finish.resolve();
        await uploading;
      }

      expect((await uploading).status).toBe(500);
      await cleanup.retryPending();
      await cleanup.retryPending();
      expect(await readdir(receiptPath('.cleanup'))).toEqual([]);
      expect(await readdir(receiptPath('.incoming'))).toEqual([]);
      expect(await readdir(receiptPath('.'))).not.toContain(proposedId);
      expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
        previousFile,
      );
    },
  );

  async function waitForBackendToClose(pid: number) {
    expect(pid).toBeGreaterThan(0);
    for (let attempt = 0; attempt < 120; attempt++) {
      const [backend] = await prisma.client.$queryRaw<Array<{ active: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}) AS active
      `;
      if (!backend.active) return;
      await delay(20);
    }
    throw new Error('PostgreSQL n’a pas expiré la transaction de la fixture');
  }

  it('libère un temporaire après la coupure du client en cours de réception', async () => {
    const purchase = await purchaseWithReceipt();
    const { client } = await openUpload(purchase);
    client.on('error', () => undefined);
    try {
      client.write(proposedFile);
      await waitForStagedBytes();
    } finally {
      client.destroy();
    }

    const intake = receiptPath('.incoming');
    for (let attempt = 0; attempt < 100 && (await readdir(intake)).length; attempt++) {
      await delay(20);
    }
    expect(await readdir(intake)).toEqual([]);
    expect((await download(purchase.id, purchase.receiptId).expect(200)).body).toEqual(
      previousFile,
    );
  });

  async function openUpload(purchase: { id: string; receiptId: string }) {
    const boundary = `recu-${randomUUID()}`;
    const url = new URL(
      `${endpoint(purchase.id)}?replaces=${purchase.receiptId}`,
      await app.getUrl(),
    );
    const client = httpRequest(url, {
      method: 'PUT',
      headers: {
        Authorization: authorization,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
    });
    client.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="nouveau-recu.png"\r\nContent-Type: image/png\r\n\r\n`,
    );
    return {
      client,
      finish(bytes: Buffer) {
        client.write(bytes);
        client.end(`\r\n--${boundary}--\r\n`);
      },
    };
  }

  async function waitForStagedBytes(): Promise<string> {
    const root = receiptPath('.incoming');
    for (let attempt = 0; attempt < 100; attempt++) {
      const [name] = await readdir(root);
      if (name) {
        const [file] = await readdir(join(root, name));
        if (file) {
          const path = join(root, name, file);
          if ((await readFile(path)).length > 0) return path;
        }
      }
      await delay(20);
    }
    throw new Error('Aucun octet reçu pendant le téléversement');
  }
});
