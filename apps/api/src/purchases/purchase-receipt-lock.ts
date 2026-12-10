import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, mkdir, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ignoreMissing } from './purchase-receipt-storage';

const conflictExitCode = 75;
export type LockedReceiptDirectory = { path: string; lock: FileHandle };

export async function tryLockReceiptDirectory(
  path: string,
): Promise<LockedReceiptDirectory | undefined> {
  const lock = await ignoreMissing(
    open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  );
  if (!lock) return;
  let acquired = false;
  try {
    // L'API conserve le descripteur hérité par flock. Le noyau libère le
    // verrou à sa fermeture, même après un arrêt sans exécution de finally.
    const flock = spawn('flock', ['-nx', '-E', String(conflictExitCode), '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd],
    });
    const [code] = (await once(flock, 'exit')) as [number | null, NodeJS.Signals | null];
    if (code === conflictExitCode) return;
    if (code !== 0) throw new Error('Verrou disque du reçu indisponible.');

    // Le nom peut avoir été retiré entre open et flock.
    const opened = await lock.stat({ bigint: true });
    const current = await ignoreMissing(lstat(path, { bigint: true }));
    acquired = current?.dev === opened.dev && current.ino === opened.ino;
    if (acquired) return { path, lock };
  } finally {
    if (!acquired) await lock.close();
  }
}

export async function createLockedReceiptDirectory(root: string, prefix: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (;;) {
    const id = randomUUID();
    const name = prefix + id;
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    const directory = await tryLockReceiptDirectory(path);
    if (directory) return { ...directory, id, name };
  }
}
