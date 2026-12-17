import type { Invoice } from './invoice';

const quebecDate = new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Jour civil au Québec, représenté à minuit UTC comme les dates d'échéance. */
export function quebecCivilDay(now: Date): Date {
  const parts = quebecDate.formatToParts(now);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  const day = Number(parts.find((part) => part.type === 'day')?.value);
  return new Date(Date.UTC(year, month - 1, day));
}

export function isInvoiceOverdue(
  invoice: Pick<Invoice, 'status' | 'totalCents' | 'dueDate'>,
  civilDay: Date,
): boolean {
  return (
    invoice.status === 'ENVOYEE' &&
    invoice.totalCents > 0 &&
    invoice.dueDate !== null &&
    Date.parse(invoice.dueDate.slice(0, 10)) < civilDay.getTime()
  );
}

const montrealClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

function offsetAt(instant: number): number {
  const parts = montrealClock.formatToParts(instant);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return (
    Date.UTC(
      value('year'),
      value('month') - 1,
      value('day'),
      value('hour'),
      value('minute'),
      value('second'),
    ) - instant
  );
}

/**
 * Début et fin civils représentés en UTC, sans dépendre du fuseau du poste.
 * Sur au plus une journée, Montréal change d'heure au plus une fois.
 * Essayer les deux décalages aux bornes inclut les heures répétées ou inexistantes.
 */
export function crossesMontrealClockChange(start: number, end: number): boolean {
  const margin = 12 * 3600000;
  const before = offsetAt(start - margin);
  const after = offsetAt(end + margin);
  if (before === after) return false;
  const offsets = [before, after].flatMap((offset) => [
    offsetAt(start - offset),
    offsetAt(end - offset),
  ]);
  return new Set(offsets).size > 1;
}
