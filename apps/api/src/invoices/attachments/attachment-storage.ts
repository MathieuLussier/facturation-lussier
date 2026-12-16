import { join } from 'node:path';
import { privateUploadStorage } from '../../uploads/upload-storage';
export { decodeOriginalName } from '../../uploads/upload-storage';

/** Répertoire privé des pièces jointes, servi par le téléchargement authentifié. */
export function attachmentAbsPath(storedName: string): string {
  return join(process.cwd(), 'storage', 'attachments', storedName);
}

export const privateAttachmentStorage = privateUploadStorage(() => attachmentAbsPath('.incoming'));
