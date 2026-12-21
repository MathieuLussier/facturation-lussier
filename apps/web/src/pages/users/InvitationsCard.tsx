import { useState, type FormEvent } from 'react';
import { Badge, Button, Card, Input } from '@facturation/ui';
import type { AuthUser, UserInvitation } from '@facturation/core';
import { useToast } from '../../components/Toast';
import { apiFetch } from '../../lib/api';
import { useApiResource } from '../../lib/useApiResource';

const labels = {
  PENDING: 'En attente',
  EXPIRED: 'Expirée',
  FAILED: 'Envoi refusé ou non confirmé',
  SENDING: 'Envoi en cours',
};

export function InvitationsCard({
  users,
  refreshUsers,
}: {
  users: AuthUser[];
  refreshUsers: () => void;
}) {
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const invitations = useApiResource(
    (signal) => apiFetch<UserInvitation[]>('/invitations', { signal }),
    [users],
  );

  async function send(path: string, form?: HTMLFormElement) {
    const data = form && new FormData(form);
    setBusy(true);
    setError('');
    try {
      await apiFetch<void>(path, {
        method: 'POST',
        body: data && JSON.stringify({ email: data.get('email'), role: data.get('role') }),
      });
      form?.reset();
      notify(form ? 'Invitation envoyée.' : 'Invitation renvoyée. L’ancien lien est invalidé.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Envoi impossible.');
    } finally {
      setBusy(false);
      invitations.reload();
      if (!form) refreshUsers();
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send('/invitations', event.currentTarget);
  }

  return (
    <Card>
      <div className="space-y-3 px-4 py-4">
        <h2 className="text-sm font-semibold text-fg">Inviter par courriel</h2>
        <p className="text-sm text-muted">
          La personne aura 24 heures pour choisir son mot de passe.
        </p>
        <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-auto">
            <Input
              id="invite-email"
              name="email"
              type="email"
              label="Adresse courriel"
              autoComplete="off"
              required
              maxLength={255}
              disabled={busy}
            />
          </div>
          <label className="flex flex-col gap-1.5 text-sm font-medium text-fg">
            Rôle
            <select
              name="role"
              disabled={busy}
              className="rounded-lg border border-border bg-surface px-3 py-2"
            >
              <option value="MEMBER">MEMBER</option>
              <option value="ADMIN">ADMIN</option>
            </select>
          </label>
          <Button type="submit" disabled={busy}>
            Envoyer l’invitation
          </Button>
        </form>
        {(error || invitations.error) && (
          <p className="text-sm text-danger" role="alert">
            {error || invitations.error}
          </p>
        )}
      </div>
      {invitations.data && !invitations.error && (
        <ul>
          {invitations.data.map(({ id, email, role, status }) => (
            <li
              key={id}
              className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-sm"
            >
              <span className="mr-auto break-all text-fg">{email}</span>
              <Badge tone={role === 'ADMIN' ? 'brand' : 'neutral'}>{role}</Badge>
              <Badge tone={status === 'FAILED' ? 'danger' : 'warning'}>{labels[status]}</Badge>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || invitations.loading}
                onClick={() => void send(`/invitations/${id}/resend`)}
              >
                Renvoyer l’invitation
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
