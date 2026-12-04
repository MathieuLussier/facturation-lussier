import { join } from 'node:path';

/** Répertoire privé des pièces jointes, servi par le téléchargement authentifié. */
export function attachmentAbsPath(storedName: string): string {
  return join(process.cwd(), 'storage', 'attachments', storedName);
}

/**
 * Multer décode `originalname` en latin1 ; on le réinterprète en UTF-8 pour
 * conserver les accents des noms de fichiers français.
 */
export function decodeOriginalName(name: string): string {
  return Buffer.from(name, 'latin1').toString('utf8').slice(0, 255);
}
