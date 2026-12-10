import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma, type Purchase } from '@prisma/client';
import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { discardUpload } from '../uploads/upload-storage';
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

  async record(intent: CleanupIntent): Promise<string> {
    const directory = receiptPath('.cleanup');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Rend durables le journal et le répertoire du fichier proposé avant l'écriture SQL.
    await syncReceiptStorage();
    const id = randomUUID();
    const name = `${id}.json`;
    const staging = join(directory, `${id}.tmp`);
    const handle = await open(staging, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(intent));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(staging, join(directory, name));
      await syncReceiptPath(directory);
      return name;
    } finally {
      await discardUpload(staging);
    }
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
      const entries = await ignoreMissing(readdir(receiptPath('.cleanup')));
      for (const name of entries ?? []) {
        if (name.endsWith('.json') && isUUID(name.slice(0, -5), '4')) {
          await this.reconcile(name);
        }
      }
    } catch {
      this.logger.warn('Lecture du journal des reçus indisponible. La reprise sera retentée.');
    }
  }

  async reconcile(name: string): Promise<void> {
    const directory = receiptPath('.cleanup');
    const path = join(directory, name);
    try {
      const contents = await ignoreMissing(readFile(path, 'utf8'));
      if (contents === undefined) return;
      const { purchaseId, previousId, proposedId } = parseIntent(contents);
      await this.prisma.client.$transaction(async (tx) => {
        // La même ligne était verrouillée avant de publier l'intention. La version
        // lue ici est celle disponible après la fin de l'écriture initiale.
        const current = await lockReceipt(tx, purchaseId);
        if (!current) throw new Error('Dépense indisponible pour la réconciliation.');
        for (const candidate of [previousId, proposedId]) {
          if (candidate && candidate !== current.receiptId) await removeReceiptFile(candidate);
        }
        await syncReceiptPath(receiptPath('.'));
      }, receiptTransactionOptions);
      await ignoreMissing(unlink(path));
      await syncReceiptPath(directory);
    } catch {
      this.logger.warn('Réconciliation du reçu non confirmée. La reprise sera retentée.');
    }
  }
}
