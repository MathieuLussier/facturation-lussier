import { describe, expect, it } from 'vitest';
import { MAX_INVOICE_INT, parseFuelRate, priceFuel } from './invoice-fuel';
import { computeHourlyLineAmountCents } from './invoice';

const workDate = '2026-12-16';
const service = { truck: 'A', workDate, amountCents: computeHourlyLineAmountCents(423, 13273) };
const rate = { workDate, rateBps: 1800 };

describe('Carburant sur le service normal HT', () => {
  it('arrondit le service puis le supplément, même au demi-cent', () => {
    expect(service.amountCents).toBe(93575);
    expect(priceFuel([service, null], [rate])).toEqual({ amounts: [16844, null] });
    expect(priceFuel([service], [])).toEqual({ amounts: [null] });
    expect(priceFuel([service], [{ ...rate, rateBps: 0 }])).toEqual({ amounts: [null] });
  });

  it('accepte plus de 100 % et refuse les dépassements techniques', () => {
    expect(parseFuelRate('101,25')).toBe(10125);
    expect(parseFuelRate('21474836.47')).toBe(MAX_INVOICE_INT);
    expect(priceFuel([service], [{ ...rate, rateBps: 20000 }])).toEqual({ amounts: [187150] });
    for (const value of ['', '-1', '1.234', '1e2', 'NaN', 'Infinity', '21474836.48'])
      expect(parseFuelRate(value)).toBeNull();
    for (const rateBps of [NaN, Infinity, -1, 1.25, MAX_INVOICE_INT, MAX_INVOICE_INT + 1])
      expect(priceFuel([service], [{ workDate, rateBps }])).toHaveProperty('error');
  });

  it('ne choisit pas de règle pour deux interventions du même camion', () => {
    const lines = [service, { ...service, truck: ' a ' }];
    expect(priceFuel(lines, [rate])).toHaveProperty('error');
    expect(priceFuel(lines, [])).toEqual({ amounts: [null, null] });
    expect(priceFuel(lines, [{ ...rate, rateBps: 0 }])).toEqual({ amounts: [null, null] });
  });
});
