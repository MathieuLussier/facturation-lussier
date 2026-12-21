// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { InvitationPage } from './InvitationPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('retire le fragment et repart de zéro pour chaque ouverture dans le même onglet', async () => {
  const submit = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, status: 410 })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, status: 410 });
  vi.stubGlobal('fetch', submit);
  window.history.replaceState(null, '', '/invitation');
  render(
    <StrictMode>
      <BrowserRouter>
        <InvitationPage />
      </BrowserRouter>
    </StrictMode>,
  );
  expect(screen.queryByLabelText(/mot de passe/)).toBeNull();

  function openLink(letter: string) {
    act(() => {
      window.history.replaceState(null, '', '/invitation#invite_' + letter.repeat(43));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(window.location.hash).toBe('');
    const input = screen.getByLabelText(/mot de passe/) as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'Fictif-seulement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activer mon compte' }));
  }

  openLink('a');
  expect((await screen.findByRole('alert')).textContent).toContain('expirée');
  openLink('b');
  expect((await screen.findByRole('status')).textContent).toContain('actif');
  openLink('b');
  expect((await screen.findByRole('alert')).textContent).toContain('déjà utilisée');
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls[1]?.[0]).toBe('/api/invitations/accept');
  expect(submit.mock.calls[1]?.[1].credentials).toBe('omit');
});
