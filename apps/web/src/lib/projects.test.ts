import { expect, it } from 'vitest';
import { parseDoubleTripRate } from './projects';

it.each([
  ['0', 0],
  ['0,01', 1],
  [' 20,5 ', 2050],
  ['23.45', 2345],
  ['100,00', 10000],
] as const)('convertit %s en points de base sans arrondi', (value, bps) => {
  expect(parseDoubleTripRate(value)).toBe(bps);
});

it.each(['', ' ', '-1', '20,000', '100,01', '1e2', '12.3.4'])(
  'ne présume aucun taux pour « %s »',
  (value) => expect(parseDoubleTripRate(value)).toBeNull(),
);
