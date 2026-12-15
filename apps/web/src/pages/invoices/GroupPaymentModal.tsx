import { useRef, useState } from 'react';
import { Button, Modal } from '@facturation/ui';
import {
  formatCents,
  formatInvoiceRef,
  type Invoice,
  type InvoicePaymentResult,
  type PaymentMethod,
} from '@facturation/core';
import { PaymentFields } from '../../components/PaymentModal';
import { recordInvoicePayments } from '../../lib/invoices';
import { PAYMENT_METHOD_LABEL } from '../../lib/payment-method';

interface Props {
  invoices: Invoice[];
  onClose: () => void;
  onSubmitted: () => void;
}

export function GroupPaymentModal({ invoices, onClose, onSubmitted }: Props) {
  const [paidAt, setPaidAt] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('VIREMENT');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  const [results, setResults] = useState<Map<string, InvoicePaymentResult> | null>(null);

  async function confirm() {
    if (submitted.current) return;
    submitted.current = true;
    setBusy(true);
    try {
      const response = await recordInvoicePayments({
        paidAt,
        paymentMethod: method,
        invoices: invoices.map(({ id, totalCents, updatedAt }) => ({
          id,
          amountCents: totalCents,
          expectedUpdatedAt: updatedAt,
        })),
      });
      setResults(new Map(response.map((result) => [result.id, result])));
    } catch {
      // Une interruption peut survenir après la validation de certaines transactions.
      setResults(new Map());
    } finally {
      setBusy(false);
      onSubmitted();
    }
  }

  const count = invoices.length;
  const complete = invoices.every(({ id }) => typeof results?.get(id)?.recorded === 'boolean');
  const recorded = invoices.filter(({ id }) => results?.get(id)?.recorded === true).length;
  const title = results
    ? 'Résultat du paiement'
    : review
      ? 'Confirmer le paiement'
      : 'Marquer comme payées';
  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      size="lg"
    >
      <div className="space-y-4 text-sm text-fg">
        {results ? (
          <p role={recorded === count ? 'status' : 'alert'} className="font-medium">
            {complete
              ? `Paiements confirmés : ${recorded} sur ${count}`
              : 'Résultat incertain. Un ou plusieurs paiements peuvent avoir été enregistrés. Actualisez la liste avant de réessayer.'}
          </p>
        ) : (
          <p className="font-medium">
            {count} {count === 1 ? 'facture sélectionnée' : 'factures sélectionnées'}
          </p>
        )}
        {review ? (
          <>
            <p>
              Réception le <strong>{paidAt}</strong> — {PAYMENT_METHOD_LABEL[method]}
            </p>
            <ul className="max-h-64 divide-y divide-border overflow-y-auto">
              {invoices.map((invoice) => {
                const result = results?.get(invoice.id);
                return (
                  <li key={invoice.id} className="py-2">
                    <div className="flex justify-between gap-3">
                      <span className="break-words">
                        {formatInvoiceRef(invoice)} · {invoice.client?.companyName}
                      </span>
                      <strong className="whitespace-nowrap">
                        {formatCents(invoice.totalCents)}
                      </strong>
                    </div>
                    {results &&
                      (result?.recorded === true ? (
                        <span className="text-success">Paiement enregistré</span>
                      ) : (
                        <span className="text-danger">
                          {result?.recorded === false
                            ? `Non enregistré — ${result.reason}`
                            : 'Résultat incertain. Vérifiez la fiche avant de réessayer.'}
                        </span>
                      ))}
                  </li>
                );
              })}
            </ul>
            {!results && (
              <p>
                Chaque facture sera réglée en totalité. Les factures modifiées seront signalées et
                ignorées.
              </p>
            )}
          </>
        ) : (
          <PaymentFields
            grouped
            paidAt={paidAt}
            setPaidAt={setPaidAt}
            method={method}
            setMethod={setMethod}
          />
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {results ? (
            <Button onClick={onClose}>Terminer</Button>
          ) : (
            <>
              <Button variant="secondary" onClick={onClose} disabled={busy}>
                Annuler
              </Button>
              {review ? (
                <>
                  <Button variant="secondary" disabled={busy} onClick={() => setReview(false)}>
                    Modifier
                  </Button>
                  <Button disabled={busy} onClick={() => void confirm()}>
                    {busy ? 'Enregistrement…' : 'Confirmer le paiement intégral'}
                  </Button>
                </>
              ) : (
                <Button disabled={!paidAt} onClick={() => setReview(true)}>
                  Vérifier les factures
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
