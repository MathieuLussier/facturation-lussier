import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';

const directory = join(process.cwd(), 'storage', 'reminder-locks');

/**
 * Le processus API garde le descripteur ouvert jusqu’à la fin de la remise.
 * flock(2) est attaché à la description de fichier partagée avec l’utilitaire,
 * donc reste détenu après sa sortie, même si la connexion PostgreSQL disparaît.
 * Le noyau le libère aussi en cas de mort de l’API. Volume privé commun aux API.
 */
export async function lockReminderWitness(attemptId: string, create: boolean) {
  const path = join(directory, attemptId);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  // Ne jamais recréer le témoin en vérification : un volume absent ou différent
  // ne peut pas prouver que la remise est terminée.
  const file = await open(path, create ? 'wx+' : 'r+', 0o600);
  try {
    const child = spawn('/usr/bin/flock', ['-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', file.fd],
      env: {},
    });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Verrou de rappel indisponible');
  } catch (error) {
    await file.close();
    if (create) await unlink(path);
    throw error;
  }

  return async (remove: boolean) => {
    try {
      if (remove) await unlink(path);
    } catch {
      // La suppression d’un fichier orphelin ne change pas le résultat SQL.
      Logger.warn('Nettoyage du témoin de rappel non confirmé.');
    } finally {
      await file.close();
    }
  };
}
