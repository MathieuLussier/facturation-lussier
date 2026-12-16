import type { InvoiceLine, InvoiceWorkTicket } from '@facturation/core';

type TruckDay = Pick<InvoiceWorkTicket, 'truck' | 'workDate'>;

export function workTicketCoverage(
  lines: Pick<InvoiceLine, 'workTicket'>[],
  selectedIds: string[],
) {
  const selected = new Set(selectedIds);
  const days = new Map<string, TruckDay>();
  const covered = new Set<string>();
  let unverifiable = lines.length === 0;

  for (const { workTicket } of lines) {
    if (!workTicket?.truck || !workTicket.workDate) {
      // Les anciennes lignes libres ne distinguent pas travaux et suppléments.
      unverifiable = true;
      continue;
    }
    const { truck, workDate, attachmentId } = workTicket;
    const key = JSON.stringify([truck, workDate]);
    days.set(key, { truck, workDate });
    if (attachmentId && selected.has(attachmentId)) covered.add(key);
  }

  const missing = [...days].filter(([key]) => !covered.has(key)).map(([, day]) => day);
  return { missing, unverifiable, expected: days.size, attached: covered.size };
}
