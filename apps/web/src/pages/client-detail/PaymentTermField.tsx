import { PAYMENT_TERM_DAYS } from '@facturation/core';

interface Props {
  value: number | null;
  onChange: (days: number | null) => void;
  fallback: string;
  disabled: boolean;
}

export function PaymentTermField({ value, onChange, fallback, disabled }: Props) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium text-fg">
      Délai des nouvelles factures
      <select
        className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
      >
        <option value="">{fallback}</option>
        {PAYMENT_TERM_DAYS.map((days) => (
          <option key={days} value={days}>
            Net {days} jours
          </option>
        ))}
      </select>
    </label>
  );
}
