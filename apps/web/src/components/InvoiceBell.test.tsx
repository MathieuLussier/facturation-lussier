// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '../lib/api';
import { InvoiceBell } from './InvoiceBell';

vi.mock('../lib/api', () => ({ apiFetch: vi.fn() }));
afterEach(cleanup);

it('masque la liste et le compteur précédents si la lecture est refusée', async () => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce([
      { invoiceId: 'fictive', reference: 'FAC-TEST', kind: 'OVERDUE', read: false },
    ])
    .mockRejectedValueOnce(new Error('Accès refusé'));

  render(
    <MemoryRouter>
      <InvoiceBell />
    </MemoryRouter>,
  );
  const trigger = await screen.findByRole('button', { name: /Notifications · 1/ });
  fireEvent.click(trigger);
  await screen.findByRole('alert');
  expect(screen.queryByText(/FAC-TEST/)).toBeNull();
  expect(trigger.textContent).toBe('');
  expect(trigger.getAttribute('aria-label')).toBe('Notifications');
});

it('reste sur la page choisie et actualise le compteur si le marquage finit après la navigation', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const item = { invoiceId: 'fictive', reference: 'FAC-TEST', kind: 'OVERDUE', read: false };
  vi.mocked(apiFetch)
    .mockResolvedValueOnce([item])
    .mockResolvedValueOnce([item])
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce([item])
    .mockResolvedValueOnce([{ ...item, read: true }]);

  render(
    <MemoryRouter>
      <InvoiceBell />
      <Link to="/compte">Réglages du compte</Link>
      <Routes>
        <Route path="/compte" element={<h1>Compte</h1>} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Notifications · 1/ }));
  fireEvent.click(await screen.findByRole('button', { name: /FAC-TEST/ }));
  expect(apiFetch).toHaveBeenLastCalledWith('/invoices/fictive/notifications/OVERDUE/read', {
    method: 'PATCH',
  });
  fireEvent.click(screen.getByRole('link'));
  await screen.findByRole('heading', { name: 'Compte' });
  await screen.findByRole('button', { name: /Notifications · 1/ });

  await act(async () => finish());
  screen.getByRole('heading', { name: 'Compte' });
  await screen.findByRole('button', { name: /Notifications · 0/ });
});
