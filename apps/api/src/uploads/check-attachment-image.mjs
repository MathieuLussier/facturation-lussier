import process from 'node:process';
import sharp from 'sharp';

// Une page légale de 8,5 × 14 pouces à 600 ppp mesure 5 100 × 8 400 pixels.
const MAX_DIMENSION = 10_000;
const MAX_PIXELS = 48_000_000;

sharp.concurrency(1);
try {
  const image = sharp(process.argv[2], { failOn: 'warning', limitInputPixels: MAX_PIXELS });
  const { width, height } = await image.metadata();
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error('Dimensions invalides');
  }
  // Décoder chaque ligne. Un seul canal de sortie borne le tampon à un octet par pixel.
  await image.greyscale().removeAlpha().raw({ depth: 'uchar' }).toBuffer();
} catch {
  process.exitCode = 2;
}
