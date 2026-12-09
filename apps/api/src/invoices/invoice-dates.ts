import { quebecCivilDay } from '@facturation/core';

/** Minuit UTC représentant le jour civil au Québec, comme les échéances en base. */
export function startOfTodayUtc(now: Date): Date {
  return quebecCivilDay(now);
}
