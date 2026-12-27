import { useRef, useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import {
  computeHourlyLineAmountCents,
  computeInvoiceTotalsFromAmounts,
  formatBillableMinutes,
  formatCents,
  formatDoubleTripRate,
  priceDoubleTrip,
  doubleTripRateOn,
  type DoubleTripSchedule,
  type DoubleTripInput,
  type Project,
  type InvoiceWorkPeriod,
} from '@facturation/core';
import {
  changePeriod,
  EMPTY_WORK_PERIOD,
  OvernightFields,
  readWorkPeriod,
  type WorkPeriodDraft,
} from './OvernightFields';

export interface WorkDay {
  truck: string;
  workDate: string;
  period: InvoiceWorkPeriod;
  doubleTrip?: DoubleTripInput;
}

interface Props {
  open: boolean;
  onConfigureRate?: () => void;
  rateMessage?: string;
  weekDate: string;
  onWeekChange: (date: string) => void;
  dates: string[];
  project: Pick<Project, 'hourlyRateCents'> & DoubleTripSchedule;
  onCancel: () => void;
  onAdd: (days: WorkDay[]) => void;
}

type Draft = { workDate: string; period: WorkPeriodDraft; doubleMinutes: string };
const dateLabel = new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'UTC',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});
const label = (date: string) =>
  dateLabel
    .formatToParts(new Date(date + 'T00:00:00Z'))
    .map((part) => (part.type === 'year' ? date.slice(0, 4) : part.value))
    .join('');

export function WorkDaysDialog({
  open,
  onConfigureRate,
  rateMessage,
  weekDate,
  onWeekChange,
  dates,
  project,
  onCancel,
  onAdd,
}: Props) {
  const { hourlyRateCents: rate, doubleTripEnabled, doubleTripRateBps } = project;
  const canAddTrip = doubleTripEnabled && doubleTripRateBps != null && rate != null;
  const [plates, setPlates] = useState('');
  const trucks = [
    ...new Set(
      plates
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  ];
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const [selected, setSelected] = useState(new Set<string>());
  const [error, setError] = useState('');
  const confirmed = useRef(false);
  const choosingDays = step > 0 && step <= trucks.length;
  const summary = step === 2 * trucks.length + 1;
  const enteringHours = step > trucks.length && !summary;
  const truck = trucks[choosingDays ? step - 1 : step - trucks.length - 1] ?? '';
  const key = (plate: string, date: string) => JSON.stringify([plate, date]);
  const rows = trucks.flatMap((plate) =>
    dates
      .filter((date) => selected.has(key(plate, date)))
      .map((workDate) => {
        const id = key(plate, workDate);
        const { period: draft, doubleMinutes } = drafts.get(id) ?? {
          period: EMPTY_WORK_PERIOD,
          doubleMinutes: '',
        };
        const { workPeriod: period, result } = readWorkPeriod(draft, workDate);
        const billable = 'billableMinutes' in result ? result.billableMinutes : null;
        const amount =
          billable !== null && rate !== null ? computeHourlyLineAmountCents(billable, rate) : null;
        const dayRate = doubleTripRateOn(project, workDate);
        const doubleTrip =
          canAddTrip && dayRate != null && doubleMinutes !== ''
            ? {
                minutes: /^\d+$/.test(doubleMinutes) ? Number(doubleMinutes) : NaN,
                expectedRateBps: dayRate,
              }
            : undefined;
        const preview =
          doubleTrip && rate !== null && billable !== null
            ? priceDoubleTrip(doubleTrip, project, workDate, billable, rate)
            : null;
        const tripError = preview && 'error' in preview ? preview.error : undefined;
        const trip = preview && 'amountCents' in preview ? preview : null;
        const save = (period: WorkPeriodDraft, minutes: string) =>
          setDrafts(new Map(drafts).set(id, { workDate, period, doubleMinutes: minutes }));
        const change = (changes: Partial<WorkPeriodDraft>) =>
          save(changePeriod(draft, changes), doubleMinutes);
        const changeTrip = (value: string) => save(draft, value);
        return {
          day: { truck: plate, workDate, period, doubleTrip },
          dayRate,
          draft,
          id,
          result,
          change,
          billable,
          amount,
          doubleMinutes,
          changeTrip,
          trip,
          tripError,
        };
      }),
  );
  const hasOtherWeekHours =
    summary &&
    Array.from(drafts.values()).some(
      ({ workDate, period, doubleMinutes }) =>
        !dates.includes(workDate) &&
        (period.startTime || period.endTime || Number(period.lunchMinutes) > 0 || doubleMinutes),
    );
  const currentRows = rows.filter((row) => row.day.truck === truck);
  const totalMinutes = rows.reduce((sum, row) => sum + (row.billable ?? 0), 0);
  const subtotal =
    summary && rate !== null
      ? computeInvoiceTotalsFromAmounts(
          rows.map(({ amount, trip }) => (amount ?? 0) + (trip?.amountCents ?? 0)),
        ).subtotalCents
      : null;

  function next() {
    let problem = '';
    if (!step && (!trucks.length || trucks.some((p) => p.length > 100)))
      problem = 'Indiquez au moins une plaque, de 100 caractères maximum chacune.';
    if (!step && !weekDate) problem = 'Choisissez une date dans la semaine travaillée.';
    if (!step && weekDate && dates.length !== 7)
      problem =
        'Les dates des travaux sont prises en charge de 0100 à 9999. Choisissez une semaine entièrement dans cet intervalle.';
    if (choosingDays && !currentRows.length)
      problem = 'Choisissez au moins une journée pour ce camion.';
    if (enteringHours) {
      for (const row of currentRows)
        if ('error' in row.result) {
          problem = label(row.day.workDate) + ' — ' + row.result.error;
          break;
        }
    }
    setError(problem);
    if (problem || (enteringHours && currentRows.some((row) => row.tripError))) return;
    if (!summary) setStep(step + 1);
    else if (!confirmed.current) {
      confirmed.current = true;
      onAdd(rows.map(({ day }) => day));
    }
  }
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title="Ajouter des journées"
      size={canAddTrip ? '3xl' : 'xl'}
    >
      <div className="space-y-4">
        {rateMessage && (
          <p role="status" className="text-sm">
            {rateMessage}
          </p>
        )}
        {!rateMessage && doubleTripEnabled && !canAddTrip && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="text-sm">
              {doubleTripRateBps == null
                ? 'Pourcentage de majoration inconnu.'
                : 'Taux horaire inconnu.'}{' '}
              Les journées seront ajoutées sans supplément.
              {!onConfigureRate &&
                ' Pour un voyage en double, vérifiez les taux dans le brouillon.'}
            </p>
            {enteringHours && onConfigureRate && (
              <Button autoFocus variant="secondary" size="sm" onClick={onConfigureRate}>
                Ajouter un taux de voyage en double
              </Button>
            )}
          </div>
        )}
        {step === 0 ? (
          <>
            <Input
              id="work-week"
              type="date"
              label="Une date de la semaine travaillée"
              value={weekDate}
              onChange={(event) => onWeekChange(event.target.value)}
            />
            {dates.length === 7 && (
              <p>
                {label(dates[0]!)} au {label(dates[6]!)}
              </p>
            )}
            {selected.size > 0 && (
              <p>
                Seules les journées de la semaine affichée seront ajoutées. Les saisies des autres
                semaines restent disponibles dans cette fenêtre.
              </p>
            )}
            <label className="grid gap-2">
              Quels camions ont travaillé sur ce chantier? Une plaque par ligne.
              <textarea
                autoFocus
                className="rounded border p-2"
                rows={4}
                value={plates}
                onChange={(e) => setPlates(e.target.value)}
              />
            </label>
          </>
        ) : summary ? (
          <>
            <h3>Récapitulatif par camion</h3>
            {hasOtherWeekHours && (
              <p role="alert" className="rounded border border-border p-3">
                Seules les journées de la semaine affichée seront ajoutées. Si vous confirmez, les
                saisies des autres semaines seront perdues. Utilisez « Retour » pour les retrouver.
              </p>
            )}
            {trucks.map((plate) => (
              <section key={plate}>
                <strong>{plate}</strong>
                <ul>
                  {rows
                    .filter((row) => row.day.truck === plate)
                    .map(({ day: { workDate, period }, billable, amount, trip }) => (
                      <li key={workDate}>
                        {label(workDate)} — {period.startTime} à {period.endTime}
                        {period.endsNextDay && ' (lendemain)'}, pause {period.lunchMinutes} min
                        {billable !== null && (
                          <>
                            {' '}
                            — {formatBillableMinutes(billable)} —{' '}
                            {amount === null ? 'Prix à compléter' : formatCents(amount)}
                          </>
                        )}
                        {trip && (
                          <p className="text-sm">
                            Dont {formatBillableMinutes(trip.minutes)} en double à{' '}
                            {formatDoubleTripRate(trip.rateBps)} · Supplément de{' '}
                            {formatCents(trip.amountCents)}
                          </p>
                        )}
                      </li>
                    ))}
                </ul>
              </section>
            ))}
            <p className="font-medium">
              Total des journées · {formatBillableMinutes(totalMinutes)}
              {subtotal !== null && ` — ${formatCents(subtotal)} HT`}
            </p>
          </>
        ) : choosingDays ? (
          <fieldset className="grid gap-2">
            <legend>Journées du camion {truck}</legend>
            {dates.map((date) => {
              const id = key(truck, date);
              return (
                <label key={date} className="flex gap-2 rounded p-1 has-checked:bg-surface-2">
                  <input
                    type="checkbox"
                    checked={selected.has(id)}
                    onChange={(e) => {
                      const updated = new Set(selected);
                      if (e.target.checked) updated.add(id);
                      else updated.delete(id);
                      setSelected(updated);
                    }}
                  />
                  {label(date)}
                </label>
              );
            })}
          </fieldset>
        ) : (
          <>
            <h3>Heures du camion {truck}</h3>
            {canAddTrip && (
              <p className="text-sm text-muted">
                Voyage en double. Indiquez la durée déjà comprise dans les heures facturables, par
                tranches de 15 minutes. Laissez le champ vide si aucun supplément ne s’applique.
              </p>
            )}
            {currentRows.map(
              ({
                id,
                day: { workDate },
                dayRate,
                draft,
                result,
                change,
                doubleMinutes,
                changeTrip,
                tripError,
              }) => (
                <fieldset
                  key={id}
                  className={canAddTrip ? 'grid gap-2 sm:grid-cols-4' : 'grid gap-2 sm:grid-cols-3'}
                >
                  <legend>
                    {label(workDate)}
                    {canAddTrip &&
                      dayRate != null &&
                      ' · Voyage en double à ' + formatDoubleTripRate(dayRate)}
                  </legend>
                  {(['startTime', 'endTime', 'lunchMinutes'] as const).map((field) => (
                    <Input
                      key={field}
                      id={field + workDate}
                      label={
                        { startTime: 'Début', endTime: 'Fin', lunchMinutes: 'Lunch (minutes)' }[
                          field
                        ]
                      }
                      type={field === 'lunchMinutes' ? 'number' : 'time'}
                      autoFocus={
                        !!rateMessage &&
                        !canAddTrip &&
                        id === currentRows[0]?.id &&
                        field === 'startTime'
                      }
                      value={draft[field]}
                      onChange={(e) => change({ [field]: e.target.value })}
                    />
                  ))}
                  {canAddTrip && (
                    <Input
                      id={'double-minutes-' + workDate}
                      label="Durée en double (minutes)"
                      autoFocus={!!rateMessage && id === currentRows[0]?.id}
                      inputMode="numeric"
                      value={doubleMinutes}
                      error={tripError}
                      onChange={(e) => changeTrip(e.target.value)}
                    />
                  )}
                  <OvernightFields
                    id={'validated-minutes-' + workDate}
                    draft={draft}
                    requiresManualTotal={result.requiresManualTotal}
                    onChange={change}
                  />
                </fieldset>
              ),
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Annuler
          </Button>
          {step > 0 && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setError('');
                setStep(step - 1);
              }}
            >
              Retour
            </Button>
          )}
          <Button type="button" onClick={next}>
            {summary ? 'Ajouter à la facture' : 'Suivant'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
