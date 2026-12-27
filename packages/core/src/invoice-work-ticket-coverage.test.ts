import { describe, expect, it } from 'vitest';
import { workTicketCoverage } from './invoice-work-ticket-coverage';

const a = { truck: 'A', workDate: '2026-12-07' };
const b = { ...a, truck: 'B' };
const lines = [a, b].map((day) => ({
  workTicket: { ...day, number: '0142', attachmentId: day.truck },
}));

describe('Bons sélectionnés par camion et jour', () => {
  it('compte chaque journée une fois, même avec plusieurs lignes et le même numéro', () => {
    expect(
      workTicketCoverage(
        [...lines, ...lines, { workTicket: { ...a, workDate: '2026-12-08' } }],
        ['A', 'autre'],
      ),
    ).toEqual({
      missing: [b, { ...a, workDate: '2026-12-08' }],
      unverifiable: false,
      expected: 3,
      attached: 1,
    });
  });
  it('accepte le scan sans numéro et signale le numéro sans scan', () => {
    const tickets = [
      { workTicket: { ...a, attachmentId: 'scan' } },
      { workTicket: { ...b, number: '0142' } },
    ];
    expect(workTicketCoverage(tickets, ['scan']).missing).toEqual([b]);
    expect(workTicketCoverage(tickets, []).missing).toEqual([a, b]);
  });
  it('préserve les manques connus sans attribuer de bon aux lignes libres', () => {
    expect(workTicketCoverage([{}, {}, ...lines], ['A'])).toEqual({
      missing: [b],
      unverifiable: true,
      expected: 2,
      attached: 1,
    });
    expect(workTicketCoverage([], [])).toEqual({
      missing: [],
      unverifiable: true,
      expected: 0,
      attached: 0,
    });
  });
});
