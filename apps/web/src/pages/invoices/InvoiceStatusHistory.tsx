import type { InvoiceStatus, InvoiceStatusHistoryEntry } from '@facturation/core';
import { Button, Card } from '@facturation/ui';
import { apiFetch } from '../../lib/api';
import { INVOICE_STATUS_LABEL } from '../../lib/invoice-status';
import { useApiResource } from '../../lib/useApiResource';

const dateTimeFormat = new Intl.DateTimeFormat('fr-CA', {
  dateStyle: 'medium',
  timeStyle: 'long',
});

export function InvoiceStatusHistory({
  invoiceId,
  status,
}: {
  invoiceId: string;
  status: InvoiceStatus;
}) {
  const { data, loading, error, reload } = useApiResource(
    (signal) =>
      apiFetch<InvoiceStatusHistoryEntry[]>(`/invoices/${invoiceId}/status-history`, { signal }),
    [invoiceId, status],
  );

  return (
    <Card padded role="region" aria-labelledby="invoice-status-history-heading">
      <h2 id="invoice-status-history-heading" className="font-semibold text-fg">
        Historique des statuts
      </h2>
      {loading ? (
        <p role="status" className="mt-2 text-sm text-muted">
          Chargement de l’historique…
        </p>
      ) : error ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <p role="alert" className="text-danger">
            Impossible de charger l’historique.
          </p>
          <Button variant="secondary" size="sm" onClick={reload}>
            Réessayer
          </Button>
        </div>
      ) : data?.length ? (
        <ol className="mt-2 divide-y divide-border text-sm">
          {data.map((entry) => (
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
