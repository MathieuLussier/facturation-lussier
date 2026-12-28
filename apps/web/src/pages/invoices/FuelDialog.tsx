import { useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import {
  formatCents,
  formatFuelRate,
  parseFuelRate,
  priceFuel,
  type FuelService,
} from '@facturation/core';

interface Props {
  workDate: string;
  rateBps?: number;
  services: (FuelService | null)[];
  onConfirm: (rateBps: number) => void;
  onCancel: () => void;
}

export function FuelDialog({ workDate, rateBps, services, onConfirm, onCancel }: Props) {
  const [value, setValue] = useState(rateBps ? String(rateBps / 100).replace('.', ',') : '');
  const rate = parseFuelRate(value);
  const day = services.filter((s): s is FuelService => s?.workDate === workDate);
  const preview = rate === null ? null : priceFuel(day, [{ workDate, rateBps: rate }]);
  const valid = preview && 'amounts' in preview;
  return (
    <Modal open title="Surcharge carburant" onClose={onCancel}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && rate !== null) onConfirm(rate);
        }}
      >
        <p>Le {workDate} · Tous les camions de cette journée sur la facture</p>
        <Input
          autoFocus
          id="fuel-percent"
          label="Pourcentage (%)"
          inputMode="decimal"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          error={
            value && rate === null
              ? 'Saisissez un pourcentage positif ou nul avec au plus deux décimales.'
              : undefined
          }
        />
        <p className="text-sm text-muted">
          Sur le service avant taxes, hors voyage en double. Indiquez 0 % pour retirer la surcharge.
        </p>
        {preview && 'error' in preview && <p role="alert">{preview.error}</p>}
        {valid && rate !== null && (
          <div aria-live="polite">
            {rate === 0 ? (
              <p>Aucune surcharge pour cette journée.</p>
            ) : (
              <ul>
                {day.map((service, i) => (
                  <li key={service.truck} className="flex justify-between gap-2 text-sm">
                    <span>
                      {service.truck} · {formatCents(service.amountCents!)} × {formatFuelRate(rate)}
                    </span>
                    <strong>{formatCents(preview.amounts[i]!)}</strong>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 font-semibold">
              Surcharge du jour avant taxes ·{' '}
              {formatCents(preview.amounts.reduce<number>((sum, n) => sum + (n ?? 0), 0))}
            </p>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Annuler
          </Button>
          <Button type="submit" disabled={!valid}>
            Confirmer
          </Button>
        </div>
      </form>
    </Modal>
  );
}
