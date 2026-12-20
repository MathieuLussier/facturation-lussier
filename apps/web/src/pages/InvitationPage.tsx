import { useLayoutEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { passwordResetLengthError } from '@facturation/core';
import { Button, Card, Input } from '@facturation/ui';
import { buildApiPath } from '../lib/api';

const invalidLink =
  'Invitation invalide, expirée ou déjà utilisée. Demandez un nouveau lien à votre administrateur.';

export function InvitationPage() {
  const [link, setLink] = useState({ token: '', version: 0 });

  useLayoutEffect(() => {
    // Même un lien rouvert dans le même onglet doit repartir d’un formulaire vierge.
    function readLink() {
      const token = window.location.hash.slice(1);
      if (!token) return;
      window.history.replaceState(window.history.state, '', window.location.pathname);
      setLink((previous) => ({ token, version: previous.version + 1 }));
    }
    readLink();
    window.addEventListener('hashchange', readLink);
    return () => window.removeEventListener('hashchange', readLink);
  }, []);
  return <InvitationForm key={link.version} token={link.token} />;
}

function InvitationForm({ token }: { token: string }) {
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/^invite_[A-Za-z0-9_-]{43}$/.test(token) ? '' : invalidLink);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = String(new FormData(event.currentTarget).get('password') ?? '');
    const lengthError = passwordResetLengthError(password);
    if (lengthError) {
      setError(lengthError);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await fetch(buildApiPath('/invitations/accept'), {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });
      if (response.ok) setDone(true);
      else if (response.status === 410) setError(invalidLink);
      else if (response.status === 409) setError('Un compte existe déjà pour cette adresse.');
      else if (response.status === 429) setError('Trop de demandes. Réessayez plus tard.');
      else if (response.status === 400)
        setError('Le mot de passe doit contenir au moins 8 caractères.');
      else setError('Activation impossible. Réessayez plus tard.');
    } catch {
      setError('Connexion indisponible. Réessayez.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center bg-canvas p-4">
      <div className="w-full max-w-sm">
        <Card padded>
          <div className="space-y-4">
            <h1 className="text-2xl font-bold text-brand">Accepter l’invitation</h1>
            {done ? (
              <p role="status">Votre compte est actif. Vous pouvez vous connecter.</p>
            ) : (
              error !== invalidLink && (
                <form onSubmit={(event) => void submit(event)} className="space-y-4">
                  <Input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    label="Choisissez un mot de passe (8 caractères minimum, 72 octets UTF-8 maximum)"
                    required
                    minLength={8}
                  />
                  <Button type="submit" disabled={busy}>
                    Activer mon compte
                  </Button>
                </form>
              )
            )}
            {error && (
              <p role="alert" className="text-danger">
                {error}
              </p>
            )}
            <Link className="text-brand underline" to="/login">
              Se connecter
            </Link>
          </div>
        </Card>
      </div>
    </main>
  );
}
