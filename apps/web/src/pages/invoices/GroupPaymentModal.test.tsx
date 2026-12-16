// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Invoice } from '@facturation/core';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupPaymentModal } from './GroupPaymentModal';

const date = '2026-12-01T00:00:00.000Z';
const invoices: Invoice[] = ['A', 'B', 'C'].map((id, index) => ({
  id,
  number: index + 1,
  reference: `FAC-TEST-${id}`,
  sequenceYear: null,
  sequenceNo: null,
  status: 'ENVOYEE',
  clientId: 'client-fictif',
  projectId: null,
  billingContactId: null,
  issueDate: date,
  dueDate: null,
  notes: null,
  archivedAt: null,
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 20000,
  gstCents: 1000,
  qstCents: 1995,
  totalCents: 22995,
  lines: [],
  createdAt: date,
  updatedAt: date,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function confirmPayment(response: Response | Error) {
  const request = vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal('fetch', request);
  const reload = vi.fn();
  render(<GroupPaymentModal invoices={invoices} onClose={vi.fn()} onSubmitted={reload} />);
  fireEvent.change(screen.getByLabelText('Date réelle de réception'), {
    target: { value: '2026-12-11' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Vérifier les factures' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirmer le paiement intégral' }));
  const alert = await screen.findByRole('alert');
  expect(request).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
  return alert.textContent;
}

it.each([
  ['HTTP 500', new Response(null, { status: 500 }), 3],
  ['connexion coupée', new TypeError('Failed to fetch'), 3],
  ['réponse incomplète', Response.json([{ id: 'A', recorded: true }]), 2],
] as const)('annonce un résultat incertain sans compteur (%s)', async (_, response, missing) => {
  const alert = await confirmPayment(response);
  expect(alert).toContain('Un ou plusieurs paiements peuvent avoir été enregistrés.');
  expect(alert).toContain('Actualisez la liste avant de réessayer.');
  expect(alert).not.toMatch(/\d+ sur 3/);
  expect(
    screen.getAllByText('Résultat incertain. Vérifiez la fiche avant de réessayer.'),
  ).toHaveLength(missing);
  expect(screen.queryByRole('button', { name: /Confirmer|Réessayer/ })).toBeNull();
});

it('conserve le bilan de zéro paiement quand les trois refus sont explicites', async () => {
  const refusals = invoices.map(({ id }) => ({ id, recorded: false, reason: 'Facture modifiée' }));
  expect(await confirmPayment(Response.json(refusals))).toBe('Paiements confirmés : 0 sur 3');
  expect(screen.queryByText(/Résultat incertain/)).toBeNull();
});
