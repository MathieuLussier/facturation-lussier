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
