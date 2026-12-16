import { describe, expect, it } from 'vitest';
import { isInvoiceOverdue, quebecCivilDay } from './invoice-dates';

describe('retard au Québec en heure avancée', () => {
  const invoice = { status: 'ENVOYEE' as const, totalCents: 100, dueDate: '2026-07-01' };

  it('garde le 1er juillet comme jour d’échéance jusqu’à minuit', () => {
    const before = quebecCivilDay(new Date('2026-07-02T03:59Z'));
    const midnight = quebecCivilDay(new Date('2026-07-02T04:00Z'));
    expect(isInvoiceOverdue(invoice, before)).toBe(false);
    expect(isInvoiceOverdue(invoice, midnight)).toBe(true);
    expect(isInvoiceOverdue({ ...invoice, status: 'PAYEE' }, midnight)).toBe(false);
    expect(isInvoiceOverdue({ ...invoice, totalCents: 0 }, midnight)).toBe(false);
    expect(isInvoiceOverdue({ ...invoice, dueDate: null }, midnight)).toBe(false);
  });
});
