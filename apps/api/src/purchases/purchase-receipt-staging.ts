import { Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { stageUpload } from '../uploads/upload-storage';
import { ignoreMissing, receiptPath, syncReceiptPath } from './purchase-receipt-storage';

const logger = new Logger('PurchaseReceiptStaging');
const prefix = 'upload-';
const conflictExitCode = 75;
type StagingDirectory = { path: string; lock: FileHandle };
const active = new Map<string, StagingDirectory>();

async function tryLock(path: string): Promise<StagingDirectory | undefined> {
  const lock = await ignoreMissing(
    open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  );
  if (!lock) return;
  let acquired = false;
  try {
    // L'API garde le même descripteur ouvert après la sortie de flock. Le noyau
    // libère le verrou même si l'API s'arrête sans exécuter ses blocs finally.
    const flock = spawn('flock', ['-nx', '-E', String(conflictExitCode), '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd],
    });
    const [code] = (await once(flock, 'exit')) as [number | null, NodeJS.Signals | null];
    if (code === conflictExitCode) return;
    if (code !== 0) throw new Error('Verrou du téléversement de reçu indisponible.');

    // Une autre instance peut avoir retiré le répertoire entre open et flock.
    // Vérifier son identité avant tout accès par chemin, y compris avant mkdir.
    const opened = await lock.stat({ bigint: true });
    const current = await ignoreMissing(lstat(path, { bigint: true }));
    acquired = current?.dev === opened.dev && current.ino === opened.ino;
    if (acquired) return { path, lock };
  } finally {
    if (!acquired) await lock.close();
  }
}

async function createStagingDirectory(): Promise<StagingDirectory> {
  const root = receiptPath('.incoming');
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (;;) {
    const path = join(root, `${prefix}${randomUUID()}`);
    await mkdir(path, { mode: 0o700 });
    const directory = await tryLock(path);
    if (directory) return directory;
  }
}

async function removeStagingDirectory({ path, lock }: StagingDirectory): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } finally {
    await lock.close();
  }
}

async function discardStagingDirectory(directory: StagingDirectory): Promise<void> {
  try {
    await removeStagingDirectory(directory);
  } catch {
    logger.warn('Nettoyage du téléversement incomplet. La reprise sera retentée.');
  }
}

async function stageReceipt(req: Request, file: Express.Multer.File) {
  const directory = await createStagingDirectory();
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
      const directory = await tryLock(join(root, entry.name));
      if (directory) await removeStagingDirectory(directory);
    } catch {
      logger.warn('Réconciliation du téléversement indisponible. La reprise sera retentée.');
    }
  }
  await syncReceiptPath(root);
}
