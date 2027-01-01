import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { lockReminderWitness } from './reminder-witness';

export function reminderBlocked() {
  return new ConflictException({
    statusCode: 409,
    code: 'INVOICE_REMINDER_BLOCKED',
    message: 'Rappel à vérifier. Actualisez la fiche avant toute nouvelle tentative.',
  });
}

function lockKey(id: string) {
  return Prisma.sql`hashtextextended(${'invoice-reminder:' + id}, 0)`;
}

/**
 * Une session PostgreSQL dédiée, sans transaction ouverte pendant le rendu ou le SMTP.
 * Ne jamais rendre un verrou de session au pool partagé. Une déconnexion ne prouve
 * pas que le transport est terminé. Le témoin de la tentative reste indépendant.
 */
export async function withReminderLock<T>(
  id: string,
  run: (pid: number) => Promise<T>,
): Promise<T> {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('max_idle_connection_lifetime', '0');
  url.searchParams.set('max_connection_lifetime', '0');
  const session = new PrismaClient({ datasourceUrl: url.href });
  try {
    // Une autre API peut avoir perdu sa session pendant la remise. Lire sa garde
    // dès la prise du verrou, avant qu’elle puisse disparaître pendant le rendu.
    const [lock] = await session.$queryRaw<{ acquired: boolean; pending: boolean; pid: number }[]>`
      SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(${lockKey(id)}) AS acquired,
             EXISTS (
               SELECT 1 FROM "invoice_reminder_checks"
               WHERE "invoiceId" = ${id} AND "verifiedAt" IS NULL
             ) AS pending,
             set_config('idle_session_timeout', '0', false)
    `;
    if (!lock.acquired || lock.pending) throw reminderBlocked();
    return await run(lock.pid);
  } finally {
    await session.$disconnect();
  }
}

function notAttempted() {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: 'INVOICE_REMINDER_NOT_ATTEMPTED',
    message: 'Protection du rappel indisponible. Aucun rappel envoyé.',
  });
}

export async function withProtectedReminder<T>(
  db: Prisma.TransactionClient,
  invoiceId: string,
  deliver: (attemptId: string) => Promise<T>,
): Promise<T> {
  const id = randomUUID();
  const unlock = await lockReminderWitness(id, true).catch(() => {
    throw notAttempted();
  });
  let created = false;
  let removeWitness = false;
  try {
    // Le témoin est déjà verrouillé lorsque la ligne devient visible aux autres API.
    const { count } = await db.invoiceReminderCheck
      .createMany({
        data: [{ id, invoiceId }],
        skipDuplicates: true,
      })
      .catch((error: unknown) => {
        // Une violation de clé étrangère confirme le rejet de l’insertion.
        // En cas de perte de connexion, même une lecture négative peut
        // précéder le commit. Libérer le verrou en gardant alors le témoin.
        removeWitness =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
        throw notAttempted();
      });
    if (count !== 1) {
      removeWitness = count === 0; // Doublon ignoré par PostgreSQL.
      throw reminderBlocked();
    }
    created = true;
    const result = await deliver(id);
    removeWitness = true;
    return result;
  } finally {
    if (created && !removeWitness) {
      // Refus, erreur SQL ou résultat incertain : conserver le témoin sauf si
      // la base confirme que cette tentative n’a plus besoin de vérification.
      const row = await db.invoiceReminderCheck
        .findUnique({ where: { id }, select: { id: true } })
        .catch(() => undefined);
      removeWitness = row === null;
    }
    await unlock(removeWitness);
  }
}

export async function verifyReminderCheck(
  db: PrismaClient,
  invoiceId: string,
  attemptId: string,
  actorId: string,
): Promise<void> {
  const unlock = await lockReminderWitness(attemptId, false).catch(() => {
    throw reminderBlocked();
  });
  let verified = false;
  try {
    const count = await db.$executeRaw`
      UPDATE "invoice_reminder_checks"
      SET "verifiedAt" = clock_timestamp(), "verifiedById" = ${actorId}
      WHERE "id" = ${attemptId}::uuid AND "invoiceId" = ${invoiceId}
        AND "verifiedAt" IS NULL AND pg_try_advisory_xact_lock(${lockKey(invoiceId)})
    `;
    verified = count === 1;
    if (!verified) throw reminderBlocked();
  } finally {
    await unlock(verified);
  }
}
