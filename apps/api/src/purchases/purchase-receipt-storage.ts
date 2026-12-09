import { lstat, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { privateUploadStorage } from '../uploads/upload-storage';

export function receiptPath(receiptId: string): string {
  return join(process.cwd(), 'storage', 'purchase-receipts', receiptId);
}

export const receiptUploadStorage = privateUploadStorage(() => receiptPath('.incoming'));

export async function ignoreMissing<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function syncReceiptPath(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function prepareReceiptDirectory(receiptId: string): Promise<void> {
  await mkdir(receiptPath(receiptId), { mode: 0o700 });
}

export async function publishReceipt(receiptId: string, tempPath: string): Promise<void> {
  const directory = receiptPath(receiptId);
  const file = join(directory, 'file');
  // Le répertoire est créé avant le journal. Une reprise qui le retire empêche
  // une publication tardive si la transaction d'origine a déjà expiré.
  await rename(tempPath, file);
  await syncReceiptPath(file);
  await syncReceiptPath(directory);
  await syncReceiptPath(dirname(tempPath));
}

export async function receiptDownloadPath(receiptId: string): Promise<string> {
  const path = receiptPath(receiptId);
  const entry = await ignoreMissing(lstat(path));
  return entry?.isDirectory() ? join(path, 'file') : path;
}

export async function removeReceiptFile(receiptId: string): Promise<void> {
  const path = receiptPath(receiptId);
  const entry = await ignoreMissing(lstat(path));
  if (entry?.isDirectory()) {
    await ignoreMissing(unlink(join(path, 'file')));
    await ignoreMissing(rmdir(path));
  } else {
    await ignoreMissing(unlink(path));
  }
}

export async function syncReceiptStorage(): Promise<void> {
  const root = receiptPath('.');
  await syncReceiptPath(root);
  await syncReceiptPath(dirname(root));
}
