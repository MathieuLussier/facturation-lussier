// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkDaysDialog, type WorkDay } from './WorkDaysDialog';

afterEach(cleanup);

const rate = { hourlyRateCents: 13273, doubleTripEnabled: true, doubleTripRateBps: 2000 };
const dates = Array.from({ length: 7 }, (_, i) => '2026-12-' + (14 + i));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });
const minutes = () => screen.getAllByLabelText('Durée en double (minutes)');

function openDays(
  project: Parameters<typeof WorkDaysDialog>[0]['project'],
  onConfigureRate?: () => void,
) {
  const onAdd = vi.fn<(days: WorkDay[]) => void>();
  const onCancel = vi.fn();
  render(
    <WorkDaysDialog
      open
      onConfigureRate={onConfigureRate}
      project={project}
      dates={dates}
      weekDate={dates[0]!}
      onWeekChange={vi.fn()}
      onAdd={onAdd}
      onCancel={onCancel}
    />,
  );
  change(screen.getByLabelText(/Quels camions/), 'A');
  click('Suivant');
  fireEvent.click(screen.getByLabelText(/lundi/));
  fireEvent.click(screen.getByLabelText(/mardi/));
  click('Suivant');
  for (const input of screen.getAllByLabelText('Début')) change(input, '07:00');
  for (const input of screen.getAllByLabelText('Fin')) change(input, '08:00');
  return { onAdd, onCancel };
}

it('permet de revenir sur une durée invalide et ne retient que les journées cochées', () => {
  const { onAdd } = openDays(rate);
  change(minutes()[0]!, '30');
  change(minutes()[1]!, '16');
  click('Suivant');
  expect(screen.getByRole('alert').textContent).toContain('15 minutes');
  click('Retour');
  click('Suivant');
  expect(screen.getByDisplayValue('16')).toBe(minutes()[1]);
  change(minutes()[1]!, '45');
  click('Retour');
  fireEvent.click(screen.getByLabelText(/lundi/));
  click('Suivant');
  click('Suivant');
  click('Ajouter à la facture');
  expect(onAdd).toHaveBeenCalledWith([
    {
      truck: 'A',
      workDate: dates[1],
      period: { startTime: '07:00', endTime: '08:00', lunchMinutes: 0 },
      doubleTrip: { minutes: 45, expectedRateBps: 2000 },
    },
  ]);
});

it('distingue un taux de 0 % d’une durée effacée', () => {
  const { onAdd } = openDays({ ...rate, doubleTripRateBps: 0 });
  change(minutes()[0]!, '60');
  change(minutes()[1]!, '30');
  change(minutes()[1]!, '');
  click('Suivant');
  expect(screen.getAllByText(/en double à 0 %/)).toHaveLength(1);
  click('Ajouter à la facture');
  expect(onAdd.mock.calls[0]![0].map((day) => day.doubleTrip)).toEqual([
    { minutes: 60, expectedRateBps: 0 },
    undefined,
  ]);
});

it.each([
  { ...rate, doubleTripEnabled: false },
  { ...rate, doubleTripRateBps: null },
  { ...rate, hourlyRateCents: null },
])('ne propose pas la durée si le chantier ou le tarif ne le permet pas (%j)', (project) => {
  const { onAdd, onCancel } = openDays(project);
  expect(screen.queryByLabelText(/Durée en double/)).toBeNull();
  click('Suivant');
  expect(screen.queryByText(/Supplément de/)).toBeNull();
  click('Annuler');
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onAdd).not.toHaveBeenCalled();
});

it('permet de confirmer des journées ordinaires sans configurer le taux proposé', () => {
  const configure = vi.fn();
  const { onAdd } = openDays({ ...rate, doubleTripRateBps: null }, configure);
  expect(screen.getByRole('button', { name: 'Ajouter un taux de voyage en double' })).toBeDefined();
  click('Suivant');
  click('Ajouter à la facture');
  expect(configure).not.toHaveBeenCalled();
  expect(onAdd.mock.calls[0]![0].map((day) => day.doubleTrip)).toEqual([undefined, undefined]);
});
