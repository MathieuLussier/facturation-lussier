// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FuelService } from '@facturation/core';
import { afterEach, expect, it, vi } from 'vitest';
import { FuelDialog } from './FuelDialog';

afterEach(cleanup);

const tuesday = { workDate: '2026-12-01', truck: 'A', amountCents: 4000 };
const wednesday = { workDate: '2026-12-02', truck: 'A', amountCents: 12000 };

function openWeek(services: (FuelService | null)[], hasUndatedHours = false) {
  const confirm = vi.fn();
  render(
    <FuelDialog
      services={services}
      hasUndatedHours={hasUndatedHours}
      rates={[
        { workDate: tuesday.workDate, rateBps: 1 },
        { workDate: wednesday.workDate, rateBps: 1800 },
      ]}
      onCancel={vi.fn()}
      onConfirm={confirm}
    />,
  );
  fireEvent.click(screen.getByLabelText('Tous les camions, toute la semaine'));
  const input = screen.getByLabelText('Pourcentage (%)');
  const button = screen.getByRole('button', { name: 'Confirmer' }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: '18' } });
  return { input, button, confirm };
}

it('compte les services seuls et exige un nouvel accord après modification du taux', () => {
  const { input, button, confirm } = openWeek([
    tuesday,
    null,
    wednesday,
    { ...wednesday, truck: 'B', amountCents: 14000 },
  ]);
  expect(screen.getByText('2 jours · 3 services')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('2026-12-01 (0,01 %)');
  expect(screen.getByRole('alert').textContent).not.toContain('2026-12-02');
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(button.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '0' } });
  expect(button.disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('2026-12-02 (18 %)');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledWith([
    { workDate: tuesday.workDate, rateBps: 0 },
    { workDate: wednesday.workDate, rateBps: 0 },
  ]);
});

it.each([
  { services: [null], error: 'Ajoutez un service' },
  {
    services: [wednesday, { ...wednesday, truck: ' a ' }, tuesday],
    error: 'Plusieurs interventions',
  },
  { services: [wednesday, { ...tuesday, amountCents: null }], error: 'Vérifiez le camion' },
  { services: [wednesday, { ...tuesday, workDate: '2026-12-07' }], error: 'plusieurs semaines' },
  { services: [wednesday, null], hasUndatedHours: true, error: 'chaque service horaire' },
])('bloque toute application partielle ($error)', ({ services, hasUndatedHours, error }) => {
  const { button, confirm } = openWeek(services, hasUndatedHours);
  expect(screen.getByRole('alert').textContent).toContain(error);
  expect(button.disabled).toBe(true);
  fireEvent.submit(button.form!);
  expect(confirm).not.toHaveBeenCalled();
});
