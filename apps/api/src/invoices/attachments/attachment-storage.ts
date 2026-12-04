import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { discardUpload } from '../../uploads/upload-storage';

/** Répertoire privé des pièces jointes, servi par le téléchargement authentifié. */
export function attachmentAbsPath(storedName: string): string {
  return join(process.cwd(), 'storage', 'attachments', storedName);
}

async function stageAttachment(req: Request, file: Express.Multer.File) {
  const directory = attachmentAbsPath('.incoming');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, randomUUID());
  const handle = await open(path, 'wx', 0o600);
  const output = handle.createWriteStream();
  try {
    await pipeline(file.stream, output);
    // Multer peut avoir terminé le traitement d'une requête interrompue
    // avant que l'écriture sur disque ne se termine.
    if (req.destroyed && !req.readableEnded) {
      throw new Error('Téléversement interrompu.');
    }
    return { path, size: output.bytesWritten };
  } catch (error) {
    await discardUpload(path);
    throw error;
  }
}

export const privateAttachmentStorage: StorageEngine = {
  _handleFile(req, file, callback) {
    void stageAttachment(req, file).then((staged) => callback(null, staged), callback);
  },
  _removeFile(_req, file, callback) {
    if (!file.path) {
      callback(null);
      return;
    }
    void discardUpload(file.path).then(() => callback(null));
  },
};

/**
 * Multer décode `originalname` en latin1 ; on le réinterprète en UTF-8 pour
 * conserver les accents des noms de fichiers français.
 */
export function decodeOriginalName(name: string): string {
  return Buffer.from(name, 'latin1').toString('utf8').slice(0, 255);
}
