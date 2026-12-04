import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_LOGO_DIMENSION = 4096;
const MAX_LOGO_PIXELS = 4 * 1024 * 1024;
const LOGO_DECODE_TIMEOUT_SECONDS = 3;

const runCheck = promisify(execFile);
const MAX_CONCURRENT_PDF_CHECKS = 2;
let activePdfChecks = 0;
const MAX_CONCURRENT_ATTACHMENT_IMAGE_CHECKS = 2;
const ATTACHMENT_IMAGE_TIMEOUT_MS = 10_000;
let activeAttachmentImageChecks = 0;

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
    const format = validateUpload(file, prefix.subarray(0, bytesRead), 'attachment');
    if (format.mimeType === 'application/pdf') {
      await validatePdf(file.path);
    } else {
      await validateAttachmentImage(file.path);
    }
    return format;
  } finally {
    await handle.close();
  }
}

async function validateAttachmentImage(path: string): Promise<void> {
  if (activeAttachmentImageChecks >= MAX_CONCURRENT_ATTACHMENT_IMAGE_CHECKS) {
    throw new ServiceUnavailableException(
      'Vérification des images occupée. Réessayez dans un instant.',
    );
  }
  activeAttachmentImageChecks++;
  try {
    await runCheck(process.execPath, [require.resolve('./check-attachment-image.mjs'), path], {
      env: {},
      timeout: ATTACHMENT_IMAGE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const { code, signal } = error as { code?: number | string; signal?: string };
    if (code === 2 || signal === 'SIGKILL' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new BadRequestException('Image illisible ou trop grande à vérifier.');
    }
    throw error;
  } finally {
    activeAttachmentImageChecks--;
  }
}

async function validatePdf(path: string): Promise<void> {
  if (activePdfChecks >= MAX_CONCURRENT_PDF_CHECKS) {
    throw new ServiceUnavailableException(
      'Vérification des PDF occupée. Réessayez dans un instant.',
    );
  }
  activePdfChecks++;
  try {
    const { stdout } = await runCheck(
      process.execPath,
      [
        '--max-old-space-size=32',
        '--wasm-max-mem-pages=2048', // 128 Mio de mémoire linéaire pour qpdf.
        require.resolve('./check-pdf.mjs'),
        path,
      ],
      { env: {}, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024, windowsHide: true },
    );
    // --show-npages écrit le nombre de pages après le rapport de --check.
    if (!/^[1-9]\d*$/.test(stdout.trimEnd().split('\n').at(-1) ?? '')) {
      throw new BadRequestException('PDF sans page lisible.');
    }
  } catch (error) {
    const { code, signal } = error as { code?: number | string; signal?: string };
    // qpdf signale les erreurs et avertissements avec les statuts 2 et 3.
    if (
      code === 2 ||
      code === 3 ||
      code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      signal === 'SIGKILL' ||
      signal === 'SIGABRT'
    ) {
      throw new BadRequestException('PDF illisible ou trop complexe à vérifier.');
    }
    throw error;
  } finally {
    activePdfChecks--;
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
