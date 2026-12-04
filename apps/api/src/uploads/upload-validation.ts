import { BadRequestException } from '@nestjs/common';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import sharp from 'sharp';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_LOGO_DIMENSION = 4096;
const MAX_LOGO_PIXELS = 4 * 1024 * 1024;
const LOGO_DECODE_TIMEOUT_SECONDS = 3;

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

export async function validateLogoUpload(file: Express.Multer.File | undefined) {
  if (!file) {
    throw new BadRequestException('Aucun fichier fourni.');
  }
  const format = validateUpload(file, file.buffer, 'logo');
  try {
    const image = sharp(file.buffer, { failOn: 'warning', limitInputPixels: MAX_LOGO_PIXELS });
    const { width, height } = await image.metadata();
    if (!width || !height || width > MAX_LOGO_DIMENSION || height > MAX_LOGO_DIMENSION) {
      throw new Error('Dimensions invalides');
    }
    // La lecture des métadonnées seule ne décode pas les pixels.
    await image.timeout({ seconds: LOGO_DECODE_TIMEOUT_SECONDS }).raw().toBuffer();
  } catch {
    throw new BadRequestException(
      'Logo illisible ou trop grand. Utilisez une image PNG ou JPEG de 4 096 pixels maximum par côté et de 4 194 304 pixels au total.',
    );
  }
  return format;
}

export async function validateAttachmentUpload(file: Express.Multer.File) {
  const prefix = Buffer.alloc(signatures['image/png'].length);
  const handle = await open(file.path, 'r');
  try {
    const { bytesRead } = await handle.read(prefix);
    return validateUpload(file, prefix.subarray(0, bytesRead), 'attachment');
  } finally {
    await handle.close();
  }
}

function validateUpload(file: Express.Multer.File, header: Buffer, kind: 'logo' | 'attachment') {
  const extension = extname(file.originalname).toLowerCase();
  const mimeType = (kind === 'logo' ? logoTypes : attachmentTypes)[extension];
  const declaredType = file.mimetype.toLowerCase();
  // Un client qui ne connaît pas le type peut déclarer un flux binaire générique.
  if (
    !mimeType ||
    !matchesFileSignature(header, mimeType) ||
    (declaredType !== mimeType && declaredType !== 'application/octet-stream')
  ) {
    const formats = kind === 'logo' ? 'PNG ou JPEG' : 'PDF, PNG ou JPEG';
    throw new BadRequestException(
      `Fichier invalide. Utilisez ${formats} avec une extension et un type correspondants.`,
    );
  }
  return { extension, mimeType };
}
