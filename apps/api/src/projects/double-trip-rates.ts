import type { DoubleTripRateChange } from '@prisma/client';

export const rateChanges = {
  orderBy: { effectiveFrom: 'asc' },
  select: { effectiveFrom: true, rateBps: true },
} as const;

export type RateChangeRow = Pick<DoubleTripRateChange, 'effectiveFrom' | 'rateBps'>;

export function toRateChanges(rows: RateChangeRow[]) {
  return rows.map(({ effectiveFrom, rateBps }) => ({
    effectiveFrom: effectiveFrom.toISOString().slice(0, 10),
    rateBps,
  }));
}
