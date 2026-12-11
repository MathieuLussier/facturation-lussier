import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';

export async function discardUpload(filePath: string): Promise<void> {
  await unlink(filePath).catch(() => undefined);
}

export async function writeUpload(filePath: string, contents: Buffer): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const file = await open(filePath, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
  } catch (error) {
    await discardUpload(filePath);
    throw error;
  }
}

export async function stageUpload(directory: string, req: Request, file: Express.Multer.File) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, randomUUID());
  const handle = await open(path, 'wx', 0o600);
  const output = handle.createWriteStream();
  try {
    await pipeline(file.stream, output);
    // Multer peut terminer le traitement d'une requête interrompue avant la fin de l'écriture.
    if (req.destroyed && !req.readableEnded) {
      throw new Error('Téléversement interrompu.');
    }
    return { path, size: output.bytesWritten };
  } catch (error) {
    await discardUpload(path);
    throw error;
  }
}

export function privateUploadStorage(directory: () => string): StorageEngine {
  return {
    _handleFile(req, file, callback) {
      void stageUpload(directory(), req, file).then((staged) => callback(null, staged), callback);
    },
    _removeFile(_req, file, callback) {
      if (!file.path) {
        callback(null);
        return;
      }
      void discardUpload(file.path).then(() => callback(null));
    },
  };
}

/** Multer lit le nom original en latin1. Le décodage UTF-8 conserve les accents. */
export function decodeOriginalName(name: string): string {
  return Buffer.from(name, 'latin1').toString('utf8').slice(0, 255);
}
