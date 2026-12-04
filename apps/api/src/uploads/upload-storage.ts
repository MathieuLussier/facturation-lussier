import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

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
