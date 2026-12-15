import { Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { stageUpload } from '../uploads/upload-storage';
import {
  createLockedReceiptDirectory,
  tryLockReceiptDirectory,
  type LockedReceiptDirectory,
} from './purchase-receipt-lock';
import { ignoreMissing, receiptPath, syncReceiptPath } from './purchase-receipt-storage';

const logger = new Logger('PurchaseReceiptStaging');
const prefix = 'upload-';
const active = new Map<string, LockedReceiptDirectory>();

async function removeStagingDirectory({ path, lock }: LockedReceiptDirectory): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } finally {
    await lock.close();
  }
}

async function discardStagingDirectory(directory: LockedReceiptDirectory): Promise<void> {
  try {
    await removeStagingDirectory(directory);
  } catch {
    logger.warn('Nettoyage du téléversement incomplet. La reprise sera retentée.');
  }
}

async function stageReceipt(req: Request, file: Express.Multer.File) {
  const directory = await createLockedReceiptDirectory(receiptPath('.incoming'), prefix);
  try {
    const staged = await stageUpload(directory.path, req, file);
    if (req.res?.destroyed) throw new Error('Téléversement interrompu.');
    active.set(staged.path, directory);
    return staged;
  } catch (error) {
    await discardStagingDirectory(directory);
    throw error;
  }
}

export async function finishReceiptUpload(path: string): Promise<void> {
  const directory = active.get(path);
  if (directory) {
    active.delete(path);
    await discardStagingDirectory(directory);
  }
}

export const receiptUploadStorage: StorageEngine = {
  _handleFile(req, file, callback) {
    void stageReceipt(req, file).then((staged) => callback(null, staged), callback);
  },
  _removeFile(_req, file, callback) {
    void finishReceiptUpload(file.path).then(() => callback(null));
  },
};

export async function removeAbandonedReceiptUploads(): Promise<void> {
  const root = receiptPath('.incoming');
  const entries = await ignoreMissing(readdir(root, { withFileTypes: true }));
  if (!entries) return;
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(prefix) ||
      !isUUID(entry.name.slice(prefix.length), '4')
    ) {
      continue;
    }
    try {
      const directory = await tryLockReceiptDirectory(join(root, entry.name));
      if (directory) await removeStagingDirectory(directory);
    } catch {
      logger.warn('Réconciliation du téléversement indisponible. La reprise sera retentée.');
    }
  }
  await syncReceiptPath(root);
}
