import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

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
 * Ne jamais rendre un verrou de session au pool partagé. La déconnexion (y compris
 * à la mort du processus) rend la vérification possible, sans lever le blocage durable.
 */
export async function withReminderLock<T>(id: string, run: (pid: number) => Promise<T>): Promise<T> {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('max_idle_connection_lifetime', '0');
  url.searchParams.set('max_connection_lifetime', '0');
  const session = new PrismaClient({ datasourceUrl: url.href });
  try {
    const [lock] = await session.$queryRaw<{ acquired: boolean; pid: number }[]>`
      SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(${lockKey(id)}) AS acquired,
             set_config('idle_session_timeout', '0', false)
    `;
    if (!lock.acquired) throw reminderBlocked();
    return await run(lock.pid);
  } finally {
    await session.$disconnect();
  }
}

export async function protectReminder(db: PrismaClient, invoiceId: string): Promise<string> {
  const id = randomUUID();
  try {
    // Autocommit avant remise. L’index unique partiel protège aussi après un crash.
    const { count } = await db.invoiceReminderCheck.createMany({
      data: [{ id, invoiceId }],
      skipDuplicates: true,
    });
    if (count === 1) return id;
  } catch {
    throw new ServiceUnavailableException({
      statusCode: 503,
      code: 'INVOICE_REMINDER_NOT_ATTEMPTED',
      message: 'Protection du rappel indisponible. Aucun rappel envoyé.',
    });
  }
  throw reminderBlocked();
}

export async function verifyReminderCheck(
  db: PrismaClient,
  invoiceId: string,
  attemptId: string,
  actorId: string,
): Promise<void> {
  // Le test du verrou et la clôture de CETTE tentative sont une seule instruction.
  const verified = await db.$executeRaw`
    UPDATE "invoice_reminder_checks"
    SET "verifiedAt" = clock_timestamp(), "verifiedById" = ${actorId}
    WHERE "id" = ${attemptId}::uuid AND "invoiceId" = ${invoiceId}
      AND "verifiedAt" IS NULL AND pg_try_advisory_xact_lock(${lockKey(invoiceId)})
  `;
  if (verified !== 1) throw reminderBlocked();
}
