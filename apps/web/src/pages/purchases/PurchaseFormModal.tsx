import { useState, type FormEvent } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import type { Purchase, PurchaseInput } from '@facturation/core';
import { createPurchase, updatePurchase } from '../../lib/purchases';
import { centsToInput, dollarsToCents } from '../../lib/invoices';

const amounts = [
  ['subtotalCents', 'Montant avant taxes'],
  ['gstCents', 'TPS saisie'],
  ['qstCents', 'TVQ saisie'],
  ['totalCents', 'Total du reçu'],
] as const;

const credits = [
  ['declaredGstCreditCents', 'Crédit de TPS déclaré'],
  ['declaredQstCreditCents', 'Crédit de TVQ déclaré'],
] as const;

type AmountKey = (typeof amounts | typeof credits)[number][0];

export function PurchaseFormModal({
  purchase,
  onClose,
  onSaved,
}: {
  purchase: Purchase | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (key: keyof PurchaseInput) => String(data.get(key) ?? '').trim();
    const cents = (key: AmountKey) => {
      const value = dollarsToCents(field(key));
      if (value > 2_147_483_647)
        throw new Error('Le montant maximal par champ est de 21 474 836,47 $.');
      return value;
    };
    setError('');
    setSaving(true);
    try {
      const input: Required<PurchaseInput> = {
        date: field('date'),
        supplier: field('supplier'),
        description: field('description'),
        subtotalCents: cents('subtotalCents'),
        gstCents: cents('gstCents'),
        qstCents: cents('qstCents'),
        totalCents: cents('totalCents'),
        declaredGstCreditCents: field('declaredGstCreditCents')
          ? cents('declaredGstCreditCents')
          : null,
        declaredQstCreditCents: field('declaredQstCreditCents')
          ? cents('declaredQstCreditCents')
          : null,
        receiptRef: field('receiptRef') || null,
      };
      if (purchase) {
        const changes = Object.fromEntries(
          Object.entries(input).filter(
            ([key, value]) => purchase[key as keyof PurchaseInput] !== value,
          ),
        );
        if (Object.keys(changes).length) await updatePurchase(purchase.id, changes);
      } else {
        await createPurchase(input);
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible d’enregistrer la dépense.');
    } finally {
      setSaving(false);
    }
  };

  const amountInput = (key: AmountKey, label: string, required: boolean) => {
    const value = purchase?.[key];
    return (
      <Input
        key={key}
        id={key}
        name={key}
        label={label + ' ($)'}
        inputMode="decimal"
        maxLength={12}
        pattern="[0-9]+([.,][0-9]{1,2})?"
        title="Montant en dollars, au plus deux décimales."
        defaultValue={value == null ? '' : centsToInput(value)}
        required={required}
        placeholder={required ? undefined : 'Non confirmé'}
      />
    );
  };

  return (
    <Modal
      open
      size="xl"
      onClose={() => {
        if (!saving) onClose();
      }}
      title={purchase ? 'Modifier la dépense' : 'Nouvelle dépense'}
    >
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={saving} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              id="date"
              name="date"
              label="Date du reçu"
              type="date"
              defaultValue={purchase?.date}
              required
            />
            <Input
              id="supplier"
              name="supplier"
              label="Fournisseur"
              maxLength={255}
              pattern=".*\S.*"
              defaultValue={purchase?.supplier}
              required
            />
          </div>
          <Input
            id="description"
            name="description"
            label="Description"
            maxLength={2000}
            pattern=".*\S.*"
            defaultValue={purchase?.description}
            required
          />
          <div className="grid grid-cols-2 gap-3">
            {amounts.map(([key, label]) => amountInput(key, label, true))}
          </div>
          <Input
            id="receiptRef"
            name="receiptRef"
            label="Référence du reçu (facultative)"
            maxLength={255}
            defaultValue={purchase?.receiptRef ?? ''}
          />
          <fieldset className="space-y-2 border-t border-border pt-2">
            <legend className="font-medium">Crédits admissibles déclarés</legend>
            <p className="text-sm text-muted">
              Laissez le montant vide si l’admissibilité reste à confirmer. Saisissez 0 pour un
              crédit déclaré nul.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              {credits.map(([key, label]) => amountInput(key, label, false))}
            </div>
          </fieldset>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              Annuler
            </Button>
            <Button type="submit">{saving ? 'Enregistrement…' : 'Enregistrer'}</Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}
