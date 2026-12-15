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
          540,
          price,
        ),
      ).toEqual({ minutes, rateBps, amountCents });
    },
  );
});
