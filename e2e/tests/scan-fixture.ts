import type { Page } from '@playwright/test';

type Sample =
  | 'déguisé'
  | 'petit'
  | 'lettre'
  | 'jpeg'
  | 'tronqué'
  | 'dimensions'
  | 'bruit'
  | 'panne';

/** Double du pont uniquement. Construire les grands BMP dans Chromium évite un IPC de 34 Mo. */
export async function provideScan(page: Page, sample: Sample) {
  return page.evaluate(async (sample) => {
    const large = sample === 'lettre' || sample === 'bruit';
    const width = large ? 2550 : 192;
    const height = large ? 3300 : 112;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    ctx.font = large ? '32px sans-serif' : '14px sans-serif';
    ctx.fillStyle = 'black';
    ctx.fillText('00449', 12, 40);
    ctx.fillStyle = '#194fb5';
    ctx.fillText('CH-018', width - (large ? 180 : 75), 40);
    ctx.fillRect(12, 55, width - 24, 2);
    ctx.fillStyle = '#be2035';
    ctx.fillText('FIN', 12, height - 16);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const jpeg = sample === 'jpeg';
    let base64: string;
    if (jpeg) {
      base64 = canvas.toDataURL('image/jpeg').split(',')[1]!;
    } else {
      // BITMAPINFOHEADER, BGR 24 bits, lignes du bas vers le haut, alignées sur 4 octets.
      const stride = Math.ceil((width * 3) / 4) * 4;
      const bytes = new Uint8Array(54 + stride * height);
      const header = new DataView(bytes.buffer);
      header.setUint16(0, 0x424d);
      header.setUint32(2, bytes.length, true);
      header.setUint32(10, 54, true);
      header.setUint32(14, 40, true);
      header.setInt32(18, sample === 'dimensions' ? 5100 : width, true);
      header.setInt32(22, sample === 'dimensions' ? 6600 : height, true);
      header.setUint16(26, 1, true);
      header.setUint16(28, 24, true);
      header.setUint32(34, stride * height, true);
      header.setInt32(38, 11811, true);
      header.setInt32(42, 11811, true);
      if (sample === 'bruit') {
        for (let i = 54; i < bytes.length; i += 65536) {
          crypto.getRandomValues(bytes.subarray(i, i + 65536));
        }
      } else {
        for (let y = 0; y < height; y++) {
          let dest = 54 + (height - y - 1) * stride;
          for (let src = y * width * 4; src < (y + 1) * width * 4; src += 4) {
            bytes[dest++] = pixels[src + 2]!;
            bytes[dest++] = pixels[src + 1]!;
            bytes[dest++] = pixels[src]!;
          }
        }
      }
      const reader = new FileReader();
      const loaded = new Promise<void>((resolve, reject) => {
        reader.onload = () => resolve();
        reader.onerror = () => reject(reader.error);
      });
      reader.readAsDataURL(new Blob([sample === 'tronqué' ? bytes.slice(0, -1) : bytes]));
      await loaded;
      base64 = String(reader.result).split(',')[1]!;
    }
    const result =
      jpeg || sample === 'déguisé'
        ? { base64, mimeType: 'image/jpeg', fileName: 'bon.jpg' }
        : { base64, mimeType: 'image/bmp', fileName: 'bon.bmp' };
    Object.assign(window, {
      facturationScan: {
        listDevices: async () => [{ id: 'fictif', name: 'Scanner fictif' }],
        scan: async () => result,
      },
    });
    if (sample === 'panne' || sample === 'bruit') {
      const original = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = async function (options) {
        OffscreenCanvas.prototype.convertToBlob = original;
        if (sample === 'panne') throw new Error('Panne simulée de l’encodeur');
        const png = await original.call(this, options);
        Object.assign(window, { encodedSize: png.size });
        return png;
      };
    }
    return {
      width,
      height,
      original: jpeg ? base64 : undefined,
      pixels: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))),
    };
  }, sample);
}
