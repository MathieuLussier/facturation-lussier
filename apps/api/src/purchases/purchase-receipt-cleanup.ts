import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma, type Purchase } from '@prisma/client';
import { isUUID } from 'class-validator';
import { lstat, open, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { createLockedReceiptDirectory, tryLockReceiptDirectory } from './purchase-receipt-lock';
import { removeAbandonedReceiptUploads } from './purchase-receipt-staging';
import {
  ignoreMissing,
  receiptPath,
  removeReceiptFile,
  syncReceiptPath,
  syncReceiptStorage,
} from './purchase-receipt-storage';

export const receiptTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

export async function lockReceipt(tx: Prisma.TransactionClient, id: string) {
  const [current] = await tx.$queryRaw<Array<Pick<Purchase, 'receiptId'>>>`
    SELECT "receiptId" FROM "purchases" WHERE "id" = ${id} FOR UPDATE
  `;
  return current;
}

interface CleanupIntent {
  purchaseId: string;
  previousId: string | null;
  proposedId: string | null;
}

type OperationKind = 'write' | 'remove';

function readOperationName(name: string) {
  const separator = name.indexOf('-');
  const kind = name.slice(0, separator);
  const id = name.slice(separator + 1);
  if ((kind === 'write' || kind === 'remove') && isUUID(id, '4')) return { kind, id };
}

function parseIntent(contents: string): CleanupIntent {
  const intent = JSON.parse(contents) as Partial<CleanupIntent> | null;
  if (
    typeof intent?.purchaseId !== 'string' ||
    !intent.purchaseId ||
    (intent.previousId !== null && !isUUID(intent.previousId, '4')) ||
    (intent.proposedId !== null && !isUUID(intent.proposedId, '4')) ||
    intent.previousId === intent.proposedId
  ) {
    throw new Error('Opération de réconciliation de reçu invalide.');
  }
  return intent as CleanupIntent;
}

@Injectable()
export class PurchaseReceiptCleanup implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PurchaseReceiptCleanup.name);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    void this.retryPending();
    this.timer = setInterval(() => void this.retryPending(), 5_000).unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.pending;
  }

  async begin(kind: OperationKind) {
    const root = receiptPath('.cleanup');
    const directory = await createLockedReceiptDirectory(root, `${kind}-`);
    try {
      // Le nom de l'opération désigne le reçu proposé avant la création de
      // son répertoire définitif ou l'écriture du journal.
      await syncReceiptStorage();
      await syncReceiptPath(root);
      return directory;
    } catch (error) {
      await directory.lock.close();
      throw error;
    }
  }

  async record(directory: string, intent: CleanupIntent): Promise<void> {
    const staging = join(directory, 'intent.tmp');
    const handle = await open(staging, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(intent));
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Le répertoire définitif doit survivre à l'arrêt avant que PostgreSQL
    // puisse recevoir sa référence.
    await syncReceiptStorage();
    await rename(staging, join(directory, 'intent.json'));
    await syncReceiptPath(directory);
  }

  async retryPending(): Promise<void> {
    this.pending ??= this.drain().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async drain(): Promise<void> {
    try {
      await removeAbandonedReceiptUploads();
    } catch {
      this.logger.warn('Lecture des téléversements indisponible. La reprise sera retentée.');
    }
    try {
      const entries = await ignoreMissing(
        readdir(receiptPath('.cleanup'), { withFileTypes: true }),
      );
      for (const entry of entries ?? []) {
        if (entry.isDirectory()) await this.reconcile(entry.name);
      }
    } catch {
      this.logger.warn('Lecture du journal des reçus indisponible. La reprise sera retentée.');
    }
  }

  async reconcile(name: string): Promise<void> {
    const operation = readOperationName(name);
    if (!operation) return;
    const root = receiptPath('.cleanup');
    try {
      // Le verrou disque couvre les écritures qui peuvent continuer après
      // l'expiration de la transaction PostgreSQL.
      const directory = await tryLockReceiptDirectory(join(root, name));
      if (!directory) return;
      try {
        const journal = join(directory.path, 'intent.json');
        const contents = await ignoreMissing(readFile(journal, 'utf8'));
        if (contents !== undefined) {
          const intent = parseIntent(contents);
          if (intent.proposedId !== (operation.kind === 'write' ? operation.id : null)) {
            throw new Error('Le journal ne correspond pas à l’opération de reçu.');
          }
          await this.reconcileRecordedIntent(intent);
        } else if (operation.kind === 'write') {
          await this.removeUnjournaledDirectory(operation.id);
        }
        await ignoreMissing(unlink(join(directory.path, 'intent.tmp')));
        await ignoreMissing(unlink(journal));
        await rmdir(directory.path);
        await syncReceiptPath(root);
      } finally {
        await directory.lock.close();
      }
    } catch {
      this.logger.warn('Réconciliation du reçu non confirmée. La reprise sera retentée.');
    }
  }

  private async reconcileRecordedIntent({ purchaseId, previousId, proposedId }: CleanupIntent) {
    await this.prisma.client.$transaction(async (tx) => {
      // Le verrou SQL attend la fin de l'écriture initiale, même si le
      // client en a perdu la réponse après la libération du verrou disque.
      const current = await lockReceipt(tx, purchaseId);
      if (!current) throw new Error('Dépense indisponible pour la réconciliation.');
      for (const candidate of [previousId, proposedId]) {
        if (candidate && candidate !== current.receiptId) await removeReceiptFile(candidate);
      }
      await syncReceiptPath(receiptPath('.'));
    }, receiptTransactionOptions);
  }

  private async removeUnjournaledDirectory(id: string) {
    const path = receiptPath(id);
    // Avant la publication du journal, le producteur n'a pu créer qu'un
    // répertoire vide. Un journal déjà traité peut aussi avoir laissé sa case vide.
    if (
      (await ignoreMissing(lstat(path)))?.isDirectory() &&
      (await ignoreMissing(readdir(path)))?.length === 0
    ) {
      const referenced = await this.prisma.client.purchase.findFirst({
        where: { receiptId: id },
        select: { id: true },
      });
      if (!referenced) await ignoreMissing(rmdir(path));
    }
    await syncReceiptPath(receiptPath('.'));
  }
}
