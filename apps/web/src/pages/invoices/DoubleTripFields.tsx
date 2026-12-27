import {
  formatCents,
  formatDoubleTripRate,
  type DoubleTrip,
  type DoubleTripInput,
} from '@facturation/core';
import { Button, Input } from '@facturation/ui';

interface Props {
  index: number;
  rateBps: number | null;
  input?: DoubleTripInput | null;
  preview?: DoubleTrip | { error: string } | null;
  billableMinutes?: number | null;
  showErrors: boolean;
  onChange: (input: DoubleTripInput | null) => void;
}

export function DoubleTripFields({
  index,
  rateBps,
  input,
  preview,
  billableMinutes,
  showErrors,
  onChange,
}: Props) {
  if (!input) {
    if (rateBps == null) return null;
    return (
      <div className="col-span-12">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => onChange({ minutes: NaN, expectedRateBps: rateBps })}
        >
          + Ajouter un voyage en double
        </Button>
      </div>
    );
  }
  const empty = Number.isNaN(input.minutes);
  return (
    <fieldset className="col-span-12 flex flex-wrap items-center gap-3 rounded-lg border border-border p-3 text-sm">
      <legend className="px-1 font-medium">Voyage en double</legend>
      <Input
        id={`double-trip-${index}`}
        type="number"
        label="Durée en double (minutes)"
        min={15}
        step={15}
        max={billableMinutes ?? undefined}
        value={empty ? '' : input.minutes}
        onChange={(e) => onChange({ ...input, minutes: e.target.valueAsNumber })}
      />
      <span>{formatDoubleTripRate(input.expectedRateBps)}</span>
      {rateBps != null && input.expectedRateBps !== rateBps && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => onChange({ ...input, expectedRateBps: rateBps })}
        >
          Accepter le taux de {formatDoubleTripRate(rateBps)} pour cette journée
        </Button>
      )}
      <span>{preview && 'amountCents' in preview ? formatCents(preview.amountCents) : '—'}</span>
      <Button type="button" variant="secondary" size="sm" onClick={() => onChange(null)}>
        Retirer le voyage en double
      </Button>
      <p className="w-full text-xs text-muted">
        Par tranches de 15 minutes, déjà incluses dans la durée facturable.
      </p>
      {preview && 'error' in preview && (showErrors || !empty) && (
        <p role="alert" className="text-danger">
          {preview.error}
        </p>
      )}
    </fieldset>
  );
}
