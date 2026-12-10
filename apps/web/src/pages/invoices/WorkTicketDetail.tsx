import type { InvoiceAttachment, InvoiceWorkTicket } from '@facturation/core';

export function WorkTicketDetail({
  ticket,
  attachments,
  onPreview,
}: {
  ticket: InvoiceWorkTicket;
  attachments: InvoiceAttachment[];
  onPreview: (attachment: InvoiceAttachment) => void;
}) {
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
          {attachment.fileName}
        </button>
      ) : (
        <p>Pièce manquante</p>
      )}
    </div>
  );
}
