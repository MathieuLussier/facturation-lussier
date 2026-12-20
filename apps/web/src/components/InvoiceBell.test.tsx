// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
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
