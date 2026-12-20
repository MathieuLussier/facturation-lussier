import type { InvoiceEmailTrace } from '@facturation/core';
import { Card } from '@facturation/ui';

const dateTimeFormat = new Intl.DateTimeFormat('fr-CA', {
  dateStyle: 'medium',
  timeStyle: 'long',
});

function EmailTime({ date }: { date: string }) {
  return <time dateTime={date}>{dateTimeFormat.format(new Date(date))}</time>;
}

export function InvoiceEmailTraceCard({
  trace,
  lastReminderSentAt,
}: {
  trace: InvoiceEmailTrace | null;
  lastReminderSentAt?: string | null;
}) {
  const failed = trace?.outcome === 'FAILED';
  return (
    <Card padded role="region" aria-labelledby="invoice-email-trace-heading">
      <h2 id="invoice-email-trace-heading" className="font-semibold text-fg">
        Dernier essai d’envoi par courriel
      </h2>
      {trace ? (
        <dl className="mt-3 space-y-2 text-sm">
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <dt className="text-muted">Résultat</dt>
            <dd className={failed ? 'font-medium text-danger' : 'font-medium text-success'}>
              {failed ? 'Envoi non confirmé. Vérifiez avant de renvoyer.' : 'Réussi'}
            </dd>
          </div>
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <dt className="text-muted">Date et heure</dt>
            <dd className="text-fg">
              <EmailTime date={trace.attemptedAt} />
            </dd>
          </div>
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <dt className="text-muted">Destinataires</dt>
            <dd className="break-words text-fg">{trace.recipients.join(', ')}</dd>
          </div>
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <dt className="text-muted">Sujet</dt>
            <dd className="break-words text-fg">{trace.subject}</dd>
          </div>
          {failed && trace.lastSuccessAt && (
            <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
              <dt className="text-muted">Dernier envoi réussi</dt>
              <dd className="text-fg">
                <EmailTime date={trace.lastSuccessAt} />
              </dd>
            </div>
          )}
        </dl>
      ) : (
        <p className="mt-2 text-sm text-muted">Aucun essai d’envoi enregistré.</p>
      )}
      {lastReminderSentAt && (
        <dl className="mt-3 grid grid-cols-1 gap-x-4 text-sm sm:grid-cols-[12rem_minmax(0,1fr)]">
          <dt className="text-muted">Dernier rappel envoyé</dt>
          <dd className="text-fg">
            <EmailTime date={lastReminderSentAt} />
          </dd>
        </dl>
      )}
    </Card>
  );
}
