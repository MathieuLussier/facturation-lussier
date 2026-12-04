import { BadRequestException } from '@nestjs/common';
import { extname } from 'node:path';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

const signatures = {
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff]),
  'application/pdf': Buffer.from('%PDF-'),
};

type UploadMimeType = keyof typeof signatures;
type UploadTypes = Readonly<Record<string, UploadMimeType | undefined>>;

const logoTypes: UploadTypes = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

// Le scanner de bureau joint des PDF. Les images PNG et JPEG peuvent être jointes à la main.
const attachmentTypes: UploadTypes = { ...logoTypes, '.pdf': 'application/pdf' };

export function logoMimeType(fileName: string): UploadMimeType | undefined {
  return logoTypes[extname(fileName).toLowerCase()];
}

export function matchesFileSignature(data: Buffer, mimeType: UploadMimeType): boolean {
  const signature = signatures[mimeType];
  return data.subarray(0, signature.length).equals(signature);
}

export function validateUpload(file: Express.Multer.File | undefined, kind: 'logo' | 'attachment') {
  if (!file) {
    throw new BadRequestException('Aucun fichier fourni.');
  }
  const extension = extname(file.originalname).toLowerCase();
  const mimeType = (kind === 'logo' ? logoTypes : attachmentTypes)[extension];
  const declaredType = file.mimetype.toLowerCase();
  // Un client qui ne connaît pas le type peut déclarer un flux binaire générique.
  if (
    !mimeType ||
    !matchesFileSignature(file.buffer, mimeType) ||
    (declaredType !== mimeType && declaredType !== 'application/octet-stream')
  ) {
    const formats = kind === 'logo' ? 'PNG ou JPEG' : 'PDF, PNG ou JPEG';
    throw new BadRequestException(
      `Fichier invalide. Utilisez ${formats} avec une extension et un type correspondants.`,
    );
  }
  return { extension, mimeType };
}
