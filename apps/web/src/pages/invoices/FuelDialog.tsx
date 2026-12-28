import { useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import {
  formatCents,
  formatFuelRate,
  parseFuelRate,
  priceFuel,
  type FuelRate,
  type Invoice,
  type FuelService,
} from '@facturation/core';
import { workWeekDates } from './work-week';

const scopes = [
  { weekly: false, label: 'Une journée' },
  { weekly: true, label: 'Tous les camions, toute la semaine' },
];

interface Props {
  correction?: Invoice;
  saving?: boolean;
  initialDate?: string;
  rates: FuelRate[];
  services: (FuelService | null)[];
  hasUndatedHours: boolean;
  onConfirm: (changes: FuelRate[]) => void;
  onCancel: () => void;
}

export function FuelDialog({
  correction,
  saving,
  initialDate,
  rates,
  services,
  hasUndatedHours,
  onConfirm,
  onCancel,
}: Props) {
  const [weekly, setWeekly] = useState(false);
  const [date, setDate] = useState(initialDate ?? '');
  const [input, setInput] = useState<string>();
  const [accepted, setAccepted] = useState(false);
  const current = rates.find((r) => r.workDate === date)?.rateBps;
  const value = input ?? (!weekly && current ? String(current / 100).replace('.', ',') : '');
  const rate = parseFuelRate(value);

  const identified = services.filter((s): s is FuelService => s !== null);
  const dates = [...new Set(identified.map((s) => s.workDate))].sort();
  const selected = weekly ? identified : identified.filter((s) => s.workDate === date);
  const days = weekly ? dates : date ? [date] : [];
  const week = workWeekDates(dates[0] ?? '');
  let problem = '';
  if (!dates.length) problem = 'Ajoutez un service horaire avec camion et date de travaux.';
  else if (weekly && hasUndatedHours)
    problem =
      'Indiquez le camion et la date de chaque service horaire avant de traiter la semaine.';
  else if (weekly && dates.some((day) => !week.includes(day)))
    problem = 'Les services couvrent plusieurs semaines. Choisissez une journée à la fois.';

  const changes = rate === null ? [] : days.map((workDate) => ({ workDate, rateBps: rate }));
  const preview = !problem && changes.length ? priceFuel(selected, changes) : null;
  // Un taux enregistré peut donner zéro cent et n’avoir aucune sous-ligne visible.
  const replaced =
    weekly && rate !== null
      ? rates.filter((r) => days.includes(r.workDate) && r.rateBps > 0 && r.rateBps !== rate)
      : [];
  const previewCents =
    preview && 'amounts' in preview
      ? preview.amounts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
      : null;
  const previousCents = correction?.lines.reduce(
    (sum, line) => sum + (line.workTicket?.workDate === date ? (line.fuelAmountCents ?? 0) : 0),
    0,
  );
  const ready =
    !saving &&
    previewCents !== null &&
    previewCents !== previousCents &&
    (!replaced.length || accepted);

  return (
    <Modal
      open
      title={correction ? 'Corriger la surcharge carburant' : 'Surcharge carburant'}
      onClose={() => {
        if (!saving) onCancel();
      }}
      size="lg"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) onConfirm(changes);
        }}
      >
        {correction ? (
          <p className="text-sm">
            Facture {correction.reference} · La correction s’applique à tous les camions du jour.
            Enregistrez puis renvoyez la facture par courriel. Aucun envoi automatique.
          </p>
        ) : (
          <fieldset className="space-y-2 text-sm">
            <legend className="mb-1 font-medium">Appliquer à cette facture</legend>
            {scopes.map((scope) => (
              <label key={scope.label} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="fuel-scope"
                  checked={weekly === scope.weekly}
                  onChange={() => {
                    setWeekly(scope.weekly);
                    setAccepted(false);
                  }}
                />
                {scope.label}
              </label>
            ))}
          </fieldset>
        )}
        {!weekly && (
          <label className="block text-sm font-medium">
            Date des travaux
            <select
              className="mt-1 block w-full rounded-lg border border-border bg-surface px-3 py-2"
              disabled={saving}
              value={date}
              onChange={(event) => {
                setDate(event.target.value);
                if (date) setInput(undefined);
              }}
            >
              <option value="">Choisir une journée</option>
              {dates.map((day) => (
                <option key={day}>{day}</option>
              ))}
            </select>
          </label>
        )}
        {problem ? (
          <p role="alert">{problem}</p>
        ) : (
          days.length > 0 && (
            <p className="text-sm font-medium" aria-live="polite">
              {days.length} jour{days.length > 1 ? 's' : ''} · {selected.length} service
              {selected.length > 1 ? 's' : ''}
            </p>
          )
        )}
        <Input
          autoFocus
          id="fuel-percent"
          label="Pourcentage (%)"
          inputMode="decimal"
          disabled={saving}
          value={value}
          onChange={(event) => {
            setInput(event.target.value);
            setAccepted(false);
          }}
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
        {preview && 'amounts' in preview && rate !== null && (
          <div aria-live="polite">
            {rate === 0 ? (
              <p>Aucune surcharge pour les services sélectionnés.</p>
            ) : (
              <ul className="max-h-40 overflow-y-auto">
                {selected.map((service, i) => (
                  <li
                    key={service.workDate + service.truck}
                    className="flex justify-between gap-2 text-sm"
                  >
                    <span>
                      {weekly && service.workDate + ' · '}
                      {service.truck} · {formatCents(service.amountCents!)} × {formatFuelRate(rate)}
                    </span>
                    <strong>{formatCents(preview.amounts[i]!)}</strong>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 font-semibold">
              Surcharge {weekly ? 'de la semaine' : 'du jour'} avant taxes ·{' '}
              {formatCents(previewCents!)}
            </p>
            {correction && previousCents !== undefined && previewCents !== null && (
              <p className="text-sm">
                {previousCents === previewCents
                  ? 'La correction doit modifier le montant de la facture.'
                  : `Sous-total avant taxes · ${formatCents(correction.subtotalCents)} → ${formatCents(correction.subtotalCents - previousCents + previewCents)}`}
              </p>
            )}
            {replaced.length > 0 && (
              <div className="mt-3 space-y-2 rounded-lg border border-warning/40 bg-warning-soft p-3 text-sm">
                <p role="alert">
                  {rate === 0 ? 'Taux à retirer' : 'Taux à remplacer par ' + formatFuelRate(rate)}
                  {' — '}
                  {replaced
                    .map((r) => r.workDate + ' (' + formatFuelRate(r.rateBps) + ')')
                    .join(', ')}
                </p>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                  />
                  {rate === 0
                    ? 'Je confirme le retrait des taux'
                    : 'Je confirme le remplacement des taux'}
                </label>
              </div>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={saving} onClick={onCancel}>
            Annuler
          </Button>
          <Button type="submit" disabled={!ready}>
            {correction ? 'Enregistrer la correction' : 'Confirmer'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
