/**
 * Pont vers les fonctions natives exposées par la coquille Electron (« desktop/ »).
 *
 * En navigateur classique, `window.facturationScan` est absent : l'app ouvre
 * le sélecteur de fichiers. Le preload expose le scanner dans l'app de bureau.
 */

export interface DesktopScanResult {
  /** Document numérisé encodé en base64 (sans préfixe data:). */
  base64: string;
  mimeType: string;
  fileName: string;
}

export interface ScanDevice {
  id: string;
  name: string;
}

export type ScanColorMode = 'color' | 'gray' | 'bw';
export type ScanSource = 'flatbed' | 'adf';

export interface ScanOptions {
  deviceId?: string;
  dpi?: number;
  colorMode?: ScanColorMode;
  source?: ScanSource;
}

export interface FacturationScanApi {
  listDevices: () => Promise<ScanDevice[]>;
  scan: (opts?: ScanOptions) => Promise<DesktopScanResult>;
}

declare global {
  interface Window {
    facturationScan?: FacturationScanApi;
  }
}

/** Vrai uniquement dans l'app de bureau (scanner natif disponible). */
export function isDesktopScanAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.facturationScan?.listDevices === 'function' &&
    typeof window.facturationScan.scan === 'function'
  );
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Comme dans le pont desktop, accepter la page brute à 300 ppp avant compression.
// 12 Mpx suffisent même au format légal à 300 ppp et bornent chaque surface à 48 Mo.
const MAX_BMP_BYTES = 40 * 1024 * 1024;
const MAX_BMP_PIXELS = 12_000_000;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const TOO_LARGE = 'Numérisation trop grande. Réduis la résolution et relance la numérisation.';
const INVALID_BMP = 'BMP illisible ou non pris en charge. Relance la numérisation ou annule.';

async function bmpToPng(bytes: Uint8Array<ArrayBuffer>): Promise<Blob> {
  // Contrôler le BITMAPINFOHEADER avant de confier les pixels à Chromium.
  const header = new DataView(bytes.buffer);
  if (bytes.length < 54 || header.getUint16(0) !== 0x424d || header.getUint32(14, true) < 40) {
    throw new Error(INVALID_BMP);
  }
  const width = header.getInt32(18, true);
  const height = Math.abs(header.getInt32(22, true));
  const depth = header.getUint16(28, true);
  const offset = header.getUint32(10, true);
  const stride = Math.ceil((width * depth) / 32) * 4;
  if (width > 10_000 || height > 10_000 || width * height > MAX_BMP_PIXELS) {
    throw new Error(TOO_LARGE);
  }
  if (
    width <= 0 ||
    !height ||
    header.getUint32(2, true) !== bytes.length ||
    header.getUint16(26, true) !== 1 ||
    ![1, 4, 8, 16, 24, 32].includes(depth) ||
    header.getUint32(30, true) !== 0 ||
    offset < 14 + header.getUint32(14, true) ||
    offset + stride * height > bytes.length
  ) {
    throw new Error(INVALID_BMP);
  }

  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/bmp' })).catch(() => {
    throw new Error(INVALID_BMP);
  });
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw new Error();
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error();
    context.drawImage(bitmap, 0, 0);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    if (!png.size || png.type !== 'image/png') throw new Error();
    return png;
  } catch {
    throw new Error('Conversion en PNG impossible. Relance la numérisation ou annule.');
  } finally {
    bitmap.close();
  }
}

/** Un seul fichier pour l'aperçu et l'envoi. Seul le repli BMP est réencodé. */
export async function desktopScanResultToFile(result: DesktopScanResult): Promise<File> {
  const { base64, mimeType, fileName } = result;
  const bmp = mimeType === 'image/bmp';
  if (bmp !== /\.bmp$/i.test(fileName)) throw new Error(INVALID_BMP);
  const limit = bmp ? MAX_BMP_BYTES : MAX_ATTACHMENT_BYTES;
  if (base64.length > 4 * Math.ceil(limit / 3)) throw new Error(TOO_LARGE);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeBase64(base64);
  } catch {
    throw new Error('Numérisation illisible. Relance la numérisation ou annule.');
  }
  if (bytes.length > limit) throw new Error(TOO_LARGE);
  if (!bmp) {
    // Un pilote peut renvoyer des octets BMP malgré le nom JPEG demandé.
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) throw new Error(INVALID_BMP);
    return new File([bytes], fileName, { type: mimeType });
  }
  const png = await bmpToPng(bytes);
  if (png.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('Le PNG dépasse 15 Mio. Réduis la résolution et relance la numérisation.');
  }
  return new File([png], fileName.replace(/\.bmp$/i, '.png'), { type: png.type });
}

/** Liste les scanners disponibles (app de bureau). */
export function listScanDevices(): Promise<ScanDevice[]> {
  if (!window.facturationScan) throw new Error('Scanner de bureau indisponible.');
  return withTimeout(
    window.facturationScan.listDevices(),
    30_000,
    'Délai dépassé lors de la détection des scanners.',
  );
}

/** Rejette si la promesse ne se résout pas dans le délai imparti. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Déclenche une numérisation avec les options choisies (app de bureau). */
export function scanViaDesktop(opts?: ScanOptions): Promise<DesktopScanResult> {
  if (!window.facturationScan) throw new Error('Scanner de bureau indisponible.');
  // Filet de sécurité : le dialogue ne doit jamais rester bloqué indéfiniment.
  return withTimeout(
    window.facturationScan.scan(opts),
    150_000,
    'Délai de numérisation dépassé. Vérifie que le scanner est prêt, puis réessaie.',
  );
}
