import { describe, expect, it } from 'vitest';
import {
  computeInvoiceTotals,
  computeLineAmountCents,
  formatCents,
  priceDoubleTrip,
} from './invoice';

describe('computeLineAmountCents', () => {
  it('arrondit quantité × prix unitaire au cent', () => {
    expect(computeLineAmountCents(2.5, 4000)).toBe(10000);
    expect(computeLineAmountCents(1.333, 100)).toBe(133);
  });
});

describe('computeInvoiceTotals', () => {
  it('applique TPS 5 % et TVQ 9,975 % sur le sous-total', () => {
    expect(computeInvoiceTotals([{ quantity: 1, unitPriceCents: 10000 }])).toEqual({
      subtotalCents: 10000,
      gstCents: 500,
      qstCents: 998, // round(997.5)
      totalCents: 11498,
    });
  });

  it('somme plusieurs lignes (dont quantités décimales)', () => {
    const t = computeInvoiceTotals([
      { quantity: 2, unitPriceCents: 5000 },
      { quantity: 0.5, unitPriceCents: 10000 },
    ]);
    expect(t.subtotalCents).toBe(15000);
    expect(t.gstCents).toBe(750);
    expect(t.qstCents).toBe(1496); // round(1496.25)
    expect(t.totalCents).toBe(17246);
  });

  it('retourne des zéros sans ligne', () => {
    expect(computeInvoiceTotals([])).toEqual({
      subtotalCents: 0,
      gstCents: 0,
      qstCents: 0,
      totalCents: 0,
    });
  });
});

describe('formatCents', () => {
  it('formate un montant en devise canadienne', () => {
    expect(formatCents(11498)).toContain('114,98');
  });
});

describe('Voyage en double', () => {
  it.each([
    [180, 13273, 2000, 7964],
    [120, 12500, 2000, 5000],
    [150, 12500, 1500, 4688],
    [150, 12500, 2500, 7813],
    [15, 12500, 1250, 391],
    [15, 12500, 0, 0],
  ])(
    'arrondit une seule fois (%i min, %i cents, %i points de base)',
    (minutes, price, rateBps, amountCents) => {
      expect(
        priceDoubleTrip(
          { minutes, expectedRateBps: rateBps },
          { doubleTripEnabled: true, doubleTripRateBps: rateBps },
          '2026-12-16',
          540,
          price,
        ),
      ).toEqual({ minutes, rateBps, amountCents });
    },
  );
});

describe('Majoration par date locale de travaux', () => {
  const project = {
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
    doubleTripRateChanges: [
      { effectiveFrom: '2026-12-17', rateBps: 2500 },
      { effectiveFrom: '2026-12-22', rateBps: 0 },
    ],
  };
  it.each([
    ['2026-12-16', 2000, 6250],
    ['2026-12-17', 2500, 7813],
    ['2026-12-21', 2500, 7813],
    ['2026-12-22', 0, 0],
  ] as const)('retient le taux applicable le %s', (date, expectedRateBps, amountCents) => {
    expect(priceDoubleTrip({ minutes: 150, expectedRateBps }, project, date, 540, 12500)).toEqual({
      minutes: 150,
      rateBps: expectedRateBps,
      amountCents,
    });
  });

  it('signale le taux périmé sans produire de montant', () => {
    expect(
      priceDoubleTrip({ minutes: 150, expectedRateBps: 2000 }, project, '2026-12-17', 540, 12500),
    ).toMatchObject({ code: 'DOUBLE_TRIP_RATE_CHANGED' });
  });
});
