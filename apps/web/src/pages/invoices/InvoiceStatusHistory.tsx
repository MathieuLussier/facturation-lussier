import type { InvoiceStatusHistoryEntry } from '@facturation/core';
import { Card } from '@facturation/ui';
import { INVOICE_STATUS_LABEL } from '../../lib/invoice-status';

const dateTimeFormat = new Intl.DateTimeFormat('fr-CA', {
  dateStyle: 'medium',
  timeStyle: 'long',
});

export function InvoiceStatusHistory({ entries }: { entries: InvoiceStatusHistoryEntry[] }) {
  return (
    <Card padded role="region" aria-labelledby="invoice-status-history-heading">
      <h2 id="invoice-status-history-heading" className="font-semibold text-fg">
        Historique des statuts
      </h2>
      {entries.length ? (
        <ol className="mt-2 divide-y divide-border text-sm">
          {entries.map((entry) => (
            <li key={entry.id} className="space-y-1 py-2">
              <p className="font-medium text-fg">
                {INVOICE_STATUS_LABEL[entry.previousStatus]} →{' '}
                {INVOICE_STATUS_LABEL[entry.newStatus]}
              </p>
              <p className="break-words text-muted">
                <time dateTime={entry.transitionedAt}>
                  {dateTimeFormat.format(new Date(entry.transitionedAt))}
                </time>
                {' · '}
                {entry.actorName}
              </p>
              {entry.note && <p className="break-words text-muted">{entry.note}</p>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-2 text-sm text-muted">Aucun changement de statut enregistré.</p>
      )}
    </Card>
  );
}
