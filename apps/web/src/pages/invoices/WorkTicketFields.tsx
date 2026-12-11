import type { InvoiceAttachment, InvoiceWorkTicket } from '@facturation/core';
import { Button, Input } from '@facturation/ui';

interface Props {
  index: number;
  ticket?: InvoiceWorkTicket | null;
  attachments: InvoiceAttachment[];
  usedIds: Set<string>;
  onChange: (ticket: InvoiceWorkTicket | null) => void;
}

export function WorkTicketFields({ index, ticket, attachments, usedIds, onChange }: Props) {
  if (!ticket) {
    return (
      <div className="col-span-12">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => onChange({ truck: '', workDate: '' })}
        >
          Ajouter un bon de travail
        </Button>
      </div>
    );
  }
  const setAttachment = (id: string | undefined) => onChange({ ...ticket, attachmentId: id });
  return (
    <fieldset className="col-span-12 grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
      <legend className="px-1 text-sm font-medium">Bon de travail</legend>
      <Input
        id={`work-truck-${index}`}
        label="Camion ou plaque"
        value={ticket.truck}
        maxLength={100}
        onChange={(e) => onChange({ ...ticket, truck: e.target.value })}
      />
      <Input
        id={`work-date-${index}`}
        label="Date des travaux"
        type="date"
        value={ticket.workDate}
        onChange={(e) => onChange({ ...ticket, workDate: e.target.value })}
      />
      <Input
        id={`work-number-${index}`}
        label="Numéro du bon"
        value={ticket.number ?? ''}
        maxLength={100}
        onChange={(e) => onChange({ ...ticket, number: e.target.value || undefined })}
      />
      <label className="flex flex-col gap-1 text-sm font-medium">
        Pièce jointe du bon
        <select
          value={ticket.attachmentId ?? ''}
          className="rounded-lg border border-border bg-surface px-3 py-2"
          onChange={(e) => setAttachment(e.target.value || undefined)}
        >
          <option value="">Aucune pièce associée</option>
          {ticket.attachmentId && !attachments.some((item) => item.id === ticket.attachmentId) && (
            <option value={ticket.attachmentId} disabled>
              Pièce supprimée
            </option>
          )}
          {attachments.map((attachment) => (
            <option
              key={attachment.id}
              value={attachment.id}
              disabled={usedIds.has(attachment.id) && attachment.id !== ticket.attachmentId}
            >
              {attachment.fileName}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        {ticket.attachmentId && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setAttachment(undefined)}
          >
            Dissocier le scan
          </Button>
        )}
        <Button type="button" variant="secondary" size="sm" onClick={() => onChange(null)}>
          Supprimer le bon de cette ligne
        </Button>
      </div>
    </fieldset>
  );
}
