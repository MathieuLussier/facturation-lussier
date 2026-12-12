import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { passwordResetLengthError } from '@facturation/core';
import { Button, Card, Input } from '@facturation/ui';
import { buildApiPath } from '../lib/api';

export function PasswordResetPage({ confirm }: { confirm: boolean }) {
  const [token] = useState(() => window.location.hash.slice(1));
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (confirm && window.location.hash) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, [confirm]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') ?? '');
    const lengthError = confirm && passwordResetLengthError(password);
    if (lengthError) {
      setError(lengthError);
      return;
    }
    setError('');
    setBusy(true);
    try {
      const response = await fetch(
        buildApiPath('/auth/password-reset/' + (confirm ? 'confirm' : 'request')),
        {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            confirm ? { token, password } : { email: data.get('email') },
          ),
        },
      );
      if (response.ok) setDone(true);
      else if (response.status === 429) setError('Trop de demandes. Réessayez plus tard.');
      else if (confirm && response.status === 400)
        setError('Lien invalide ou expiré, ou mot de passe non conforme.');
      else setError('La demande a échoué. Réessayez.');
    } catch {
      setError('Connexion indisponible. Réessayez.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen grid place-items-center bg-canvas p-4">
      <div className="w-full max-w-sm">
        <Card padded>
          <div className="space-y-4">
            <h1 className="text-2xl font-bold text-brand">
              {confirm ? 'Nouveau mot de passe' : 'Mot de passe oublié'}
            </h1>
            {done ? (
              <p role="status">
                {confirm
                  ? 'Mot de passe modifié. Connectez-vous de nouveau.'
                  : 'Si un compte est admissible, vous recevrez un lien de réinitialisation.'}
              </p>
            ) : (
              <form onSubmit={(event) => void submit(event)} className="space-y-4">
                {confirm ? (
                  <Input
                    id="password"
                    name="password"
                    label="Nouveau mot de passe (8 caractères minimum, 72 octets UTF-8 maximum)"
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                  />
                ) : (
                  <Input
                    id="email"
                    name="email"
                    label="Adresse e-mail"
                    type="email"
                    required
                    maxLength={255}
                    autoComplete="email"
                  />
                )}
                <Button type="submit" disabled={busy}>
                  {confirm ? 'Confirmer le changement' : 'Demander un lien'}
                </Button>
              </form>
            )}
            {error && <p role="alert">{error}</p>}
            <Link className="text-brand underline" to="/login">
              Retour à la connexion
            </Link>
          </div>
        </Card>
      </div>
    </main>
  );
}
