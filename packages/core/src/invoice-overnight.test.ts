import { describe, expect, it } from 'vitest';
import { validateInvoiceWorkPeriod } from './invoice';

const night = { startTime: '19:00', endTime: '07:00', lunchMinutes: 30, endsNextDay: true };
const day = '2026-12-10';

describe('Quart de nuit à Montréal', () => {
  it('exige le lendemain explicite et la date du bon, avec une limite de 24 h', () => {
    expect(validateInvoiceWorkPeriod(night)).toHaveProperty('error');
    expect(validateInvoiceWorkPeriod(night, '2026-02-30')).toHaveProperty('error');
    expect(validateInvoiceWorkPeriod({ ...night, endsNextDay: false }, day)).toHaveProperty(
      'error',
    );
    expect(validateInvoiceWorkPeriod({ ...night, endTime: '19:01' }, day)).toHaveProperty('error');
    expect(validateInvoiceWorkPeriod({ ...night, endTime: '19:00' }, day)).toEqual({
      billableMinutes: 1410,
    });
    expect(validateInvoiceWorkPeriod({ ...night, lunchMinutes: 721 }, day)).toHaveProperty('error');
    expect(validateInvoiceWorkPeriod({ ...night, validatedMinutes: 751 }, day)).toHaveProperty(
      'error',
    );
  });

  it.each(['2026-03-07', '2026-10-31'])('attend le total du bon le %s', (workDate) => {
    for (const validatedMinutes of [undefined, -1, 751.5, 1441]) {
      const result = validateInvoiceWorkPeriod({ ...night, validatedMinutes }, workDate);
      expect(result).toMatchObject({
        error: expect.stringContaining('Montréal'),
        requiresManualTotal: true,
      });
      expect(result).not.toHaveProperty('billableMinutes');
    }
    expect(validateInvoiceWorkPeriod({ ...night, validatedMinutes: 751 }, workDate)).toMatchObject({
      billableMinutes: 751,
    });
  });

  it('distingue les bornes ambiguës ou inexistantes des plages hors transition', () => {
    const ending = (workDate: string, endTime: string) =>
      validateInvoiceWorkPeriod({ ...night, endTime }, workDate);
    expect(ending('2026-10-31', '01:30')).toHaveProperty('requiresManualTotal', true);
    expect(ending('2026-03-07', '02:30')).toHaveProperty('requiresManualTotal', true);
    expect(ending('2026-03-07', '01:59')).toEqual({ billableMinutes: 389 });
    expect(ending('2026-10-31', '00:00')).toEqual({ billableMinutes: 270 });
    for (const date of ['2026-03-08', '2026-11-01', '2026-12-06', day]) {
      expect(validateInvoiceWorkPeriod(night, date)).toEqual({ billableMinutes: 690 });
    }
  });
});
