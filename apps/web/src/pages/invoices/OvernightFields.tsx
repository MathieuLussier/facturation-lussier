import { validateInvoiceWorkPeriod, type InvoiceWorkPeriod } from '@facturation/core';
import { Input } from '@facturation/ui';

export type WorkPeriodDraft = Omit<InvoiceWorkPeriod, 'lunchMinutes' | 'validatedMinutes'> & {
  lunchMinutes: string;
  validatedMinutes?: string;
};

export const EMPTY_WORK_PERIOD: WorkPeriodDraft = { startTime: '', endTime: '', lunchMinutes: '0' };

export function periodDraft(period: InvoiceWorkPeriod): WorkPeriodDraft {
  return {
    ...period,
    lunchMinutes: String(period.lunchMinutes),
    validatedMinutes: period.validatedMinutes?.toString(),
  };
}

// Un total lu sur le bon ne doit jamais être proposé pour une nouvelle plage.
export function changePeriod(draft: WorkPeriodDraft, changes: Partial<WorkPeriodDraft>) {
  return { ...draft, validatedMinutes: undefined, ...changes };
}

const minutes = (value: string) => (/^\d+$/.test(value) ? Number(value) : NaN);

export function readWorkPeriod(draft: WorkPeriodDraft, workDate?: string) {
  const workPeriod: InvoiceWorkPeriod = {
    startTime: draft.startTime,
    endTime: draft.endTime,
    lunchMinutes: minutes(draft.lunchMinutes),
    ...(draft.endsNextDay && { endsNextDay: true }),
    ...(draft.validatedMinutes && { validatedMinutes: minutes(draft.validatedMinutes) }),
  };
  const result = validateInvoiceWorkPeriod(workPeriod, workDate);
  return { workPeriod, result };
}

export function OvernightFields({
  id,
  draft,
  requiresManualTotal,
  readOnly,
  onChange,
}: {
  id: string;
  draft: WorkPeriodDraft;
  requiresManualTotal?: boolean;
  readOnly?: boolean;
  onChange: (changes: Partial<WorkPeriodDraft>) => void;
}) {
  return (
    <div className="col-span-full grid gap-2 text-sm">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          disabled={readOnly}
          checked={draft.endsNextDay ?? false}
          onChange={(e) => onChange({ endsNextDay: e.target.checked })}
        />
        Fin le lendemain
      </label>
      {requiresManualTotal && (
        <>
          <p role="status">
            Changement d’heure à Montréal. Saisissez le total net validé sur le bon, pause déjà
            déduite.
          </p>
          <Input
            id={id}
            label="Total validé sur le bon (minutes)"
            inputMode="numeric"
            readOnly={readOnly}
            value={draft.validatedMinutes ?? ''}
            onChange={(e) => onChange({ validatedMinutes: e.target.value })}
          />
        </>
      )}
    </div>
  );
}
