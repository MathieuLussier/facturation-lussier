import { useState } from 'react';
import { Button } from '@facturation/ui';
import {
  formatCents,
  type InvoiceAttachment,
  type InvoiceLine,
  type InvoiceWorkTicket,
} from '@facturation/core';

export function WorkTicketDetail({
  ticket,
  attachments,
  compare,
  available,
  disabled,
  onAssociate,
  onPreview,
}: {
  compare: boolean;
  available: InvoiceAttachment[];
  disabled: boolean;
  onAssociate?: (attachmentId: string) => void;
  ticket: InvoiceWorkTicket;
  attachments: InvoiceAttachment[];
  onPreview: (attachment: InvoiceAttachment) => void;
}) {
  const [choice, setChoice] = useState('');
  const selected = available.find((item) => item.id === choice);
  const attachment = attachments.find((item) => item.id === ticket.attachmentId);
  return (
    <div className="mt-1 text-xs text-muted">
      <p>
        {ticket.truck} · {ticket.workDate}
        {ticket.number && ` · Bon ${ticket.number}`}
      </p>
      {attachment ? (
        <button
          type="button"
          className="text-brand underline"
          onClick={() => onPreview(attachment)}
        >
          {compare ? 'Voir le bon' : attachment.fileName}
        </button>
      ) : (
        <p>Pièce manquante</p>
      )}
      {onAssociate &&
        (available.length === 0 ? (
          <p>Ajoutez le bon signé dans « Pièces jointes » pour l’associer ici.</p>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label={`Bon signé pour ${ticket.truck} le ${ticket.workDate}`}
              className="max-w-56 rounded-lg border border-border bg-surface px-2 py-2 text-fg"
              disabled={disabled}
              value={selected?.id ?? ''}
              onChange={(event) => setChoice(event.target.value)}
            >
              <option value="">Choisir le bon signé</option>
              {available.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {index + 1} · {item.fileName}
                </option>
              ))}
            </select>
            {selected && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => onPreview(selected)}
                >
                  Vérifier le bon
                </Button>
                <Button size="sm" disabled={disabled} onClick={() => onAssociate(selected.id)}>
                  Confirmer l’association
                </Button>
              </>
            )}
          </div>
        ))}
    </div>
  );
}

export function WorkTicketLineSummary({
  line,
  ticket,
  quantity,
}: {
  line: InvoiceLine;
  ticket: InvoiceWorkTicket;
  quantity: string | number;
}) {
  return (
    <section aria-label="Ligne de facture" className="p-4">
      <h3 className="mb-2 font-semibold">{line.description}</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt>Plaque</dt>
        <dd>{ticket.truck}</dd>
        <dt>Date des travaux</dt>
        <dd>{ticket.workDate}</dd>
        <dt>Début</dt>
        <dd>{line.workPeriod?.startTime ?? '—'}</dd>
        <dt>Fin</dt>
        <dd>
          {line.workPeriod?.endTime ?? '—'}
          {line.workPeriod?.endsNextDay && ' (lendemain)'}
        </dd>
        <dt>Pause</dt>
        <dd>{line.workPeriod ? `${line.workPeriod.lunchMinutes} min` : '—'}</dd>
        <dt>Heures facturables</dt>
        <dd>{line.workPeriod ? quantity : '—'}</dd>
        {line.workPeriod?.endsNextDay && (
          <>
            <dt>Montant HT</dt>
            <dd>{formatCents(line.amountCents)}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
