import { useRef, useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import {
  computeHourlyLineAmountCents,
  formatBillableMinutes,
  formatCents,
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
}

interface Props {
  weekDate: string;
  onWeekChange: (date: string) => void;
  dates: string[];
  rate: number | null;
  onCancel: () => void;
  onAdd: (days: WorkDay[]) => void;
}

type Draft = WorkPeriodDraft & { workDate: string };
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

export function WorkDaysDialog({ weekDate, onWeekChange, dates, rate, onCancel, onAdd }: Props) {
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
  const truck = trucks[choosingDays ? step - 1 : step - trucks.length - 1] ?? '';
  const key = (plate: string, date: string) => JSON.stringify([plate, date]);
  const rows = trucks.flatMap((plate) =>
    dates
      .filter((date) => selected.has(key(plate, date)))
      .map((workDate) => {
        const id = key(plate, workDate);
        const draft = drafts.get(id) ?? EMPTY_WORK_PERIOD;
        const { workPeriod: period, result } = readWorkPeriod(draft, workDate);
        const change = (changes: Partial<WorkPeriodDraft>) =>
          setDrafts(new Map(drafts).set(id, { ...changePeriod(draft, changes), workDate }));
        return { truck: plate, workDate, period, draft, id, result, change };
      }),
  );
  const hasOtherWeekHours =
    summary &&
    Array.from(drafts.values()).some(
      ({ workDate, startTime, endTime, lunchMinutes }) =>
        !dates.includes(workDate) && (startTime || endTime || Number(lunchMinutes) > 0),
    );
  const currentRows = rows.filter((row) => row.truck === truck);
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
    if (step > trucks.length && !summary) {
      for (const row of currentRows)
        if ('error' in row.result) {
          problem = label(row.workDate) + ' — ' + row.result.error;
          break;
        }
    }
    setError(problem);
    if (problem) return;
    if (!summary) setStep(step + 1);
    else if (!confirmed.current) {
      confirmed.current = true;
      onAdd(rows.map(({ truck, workDate, period }) => ({ truck, workDate, period })));
    }
  }
  return (
    <Modal open onClose={onCancel} title="Ajouter des journées" size="xl">
      <div className="space-y-4">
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
                    .filter((row) => row.truck === plate)
                    .map(({ workDate, period, result }) => (
                      <li key={workDate}>
                        {label(workDate)} — {period.startTime} à {period.endTime}
                        {period.endsNextDay && ' (lendemain)'}, pause {period.lunchMinutes} min
                        {'billableMinutes' in result && (
                          <>
                            {' '}
                            — {formatBillableMinutes(result.billableMinutes)} —{' '}
                            {rate === null
                              ? 'Prix à compléter'
                              : formatCents(
                                  computeHourlyLineAmountCents(result.billableMinutes, rate),
                                )}
                          </>
                        )}
                      </li>
                    ))}
                </ul>
              </section>
            ))}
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
            {currentRows.map(({ id, workDate, draft, result, change }) => (
              <fieldset key={id} className="grid gap-2 sm:grid-cols-3">
                <legend>{label(workDate)}</legend>
                {(['startTime', 'endTime', 'lunchMinutes'] as const).map((field) => (
                  <Input
                    key={field}
                    id={field + workDate}
                    label={
                      { startTime: 'Début', endTime: 'Fin', lunchMinutes: 'Lunch (minutes)' }[field]
                    }
                    type={field === 'lunchMinutes' ? 'number' : 'time'}
                    value={draft[field]}
                    onChange={(e) => change({ [field]: e.target.value })}
                  />
                ))}
                <OvernightFields
                  id={'validated-minutes-' + workDate}
                  draft={draft}
                  requiresManualTotal={result.requiresManualTotal}
                  onChange={change}
                />
              </fieldset>
            ))}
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
