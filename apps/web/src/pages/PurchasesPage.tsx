import { useState, type FormEvent } from 'react';
import { Button, Card, Input } from '@facturation/ui';
import { formatCents, type Purchase } from '@facturation/core';
import { listPurchases } from '../lib/purchases';
import { useApiResource } from '../lib/useApiResource';
import { PurchaseFormModal } from './purchases/PurchaseFormModal';
import { PurchaseReceiptModal } from './purchases/PurchaseReceiptModal';
import { useToast } from '../components/Toast';

const credit = (cents: number | null) => (cents === null ? 'Non confirmé' : formatCents(cents));

export function PurchasesPage() {
  const [period, setPeriod] = useState({ from: '', to: '' });
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Purchase | null>(null);
  const [receiptPurchase, setReceiptPurchase] = useState<Purchase | null>(null);
  const [open, setOpen] = useState(false);
  const { notify } = useToast();
  const { data, loading, error, reload } = useApiResource(
    (signal) => listPurchases(page, period.from, period.to, signal),
    [page, period.from, period.to],
  );

  const filter = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const from = String(fields.get('from'));
    const to = String(fields.get('to'));
    if (from && to && from > to) {
      notify('La fin de la période doit suivre ou égaler son début.', 'error');
      return;
    }
    setPage(1);
    setPeriod({ from, to });
  };

  const showForm = (purchase: Purchase | null) => {
    setEditing(purchase);
    setOpen(true);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Registre des achats</h1>
        <Button onClick={() => showForm(null)}>Nouvelle dépense</Button>
      </div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={filter}>
        <Input id="from" name="from" type="date" label="Du" />
        <Input id="to" name="to" type="date" label="Au" />
        <Button type="submit" variant="secondary">
          Filtrer
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {loading && <p className="text-muted">Chargement…</p>}
      {!loading && !error && data && (
        <>
          {!data.items.length && <p>Aucune dépense pour cette période.</p>}
          {data.items.map((p) => (
            <Card key={p.id} role="article" aria-label={p.supplier} className="space-y-3 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 break-words">
                  <time className="text-sm text-muted" dateTime={p.date}>
                    {p.date}
                  </time>
                  <h2 className="font-semibold">{p.supplier}</h2>
                  <p>{p.description}</p>
                </div>
                <Button size="sm" variant="secondary" onClick={() => showForm(p)}>
                  Modifier
                </Button>
              </div>
              <dl className="grid grid-cols-2 gap-3 border-t border-border pt-3 text-sm sm:grid-cols-4">
                {[
                  ['Avant taxes', formatCents(p.subtotalCents)],
                  ['TPS saisie', formatCents(p.gstCents)],
                  ['TVQ saisie', formatCents(p.qstCents)],
                  ['Total du reçu', formatCents(p.totalCents)],
                  ['Crédit de TPS déclaré', credit(p.declaredGstCreditCents)],
                  ['Crédit de TVQ déclaré', credit(p.declaredQstCreditCents)],
                  ['Référence du reçu', p.receiptRef ?? '—'],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-muted">{label}</dt>
                    <dd className="break-words tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
              <Button variant="secondary" onClick={() => setReceiptPurchase(p)}>
                {p.receipt ? 'Voir le reçu' : 'Joindre un reçu'}
              </Button>
            </Card>
          ))}
          {(page > 1 || page * data.pageSize < data.total) && (
            <div className="flex items-center justify-center gap-3">
              <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
                Précédent
              </Button>
              <span>Page {page}</span>
              <Button
                variant="secondary"
                disabled={page * data.pageSize >= data.total}
                onClick={() => setPage(page + 1)}
              >
                Suivant
              </Button>
            </div>
          )}
        </>
      )}
      {open && (
        <PurchaseFormModal
          purchase={editing}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            notify('Dépense enregistrée', 'success');
            reload();
          }}
        />
      )}
      {receiptPurchase && (
        <PurchaseReceiptModal
          purchase={receiptPurchase}
          onClose={() => {
            setReceiptPurchase(null);
            reload();
          }}
        />
      )}
    </div>
  );
}
