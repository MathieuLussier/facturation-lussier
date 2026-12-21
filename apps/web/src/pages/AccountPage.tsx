import { useEffect, useState, type FormEvent } from 'react';
import { Button, Card, Input } from '@facturation/ui';
import { ApiError, apiFetch } from '../lib/api';

type Pairing = { qr: string; setup: string };
type Step = 'loading' | 'inactive' | 'active' | 'rotate' | Pairing | { codes: string[] };

function RecoveryCodes({ codes, close }: { codes: string[]; close: () => void }) {
  const [message, setMessage] = useState('');
  const text = codes.join('\n');

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setMessage('Codes copiés.');
    } catch {
      setMessage('Copie indisponible. Sélectionnez les codes ou téléchargez le fichier.');
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'lussier-codes-de-secours.txt';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <>
      <h3 className="font-semibold">Vos codes de secours</h3>
      <p>
        Chaque code remplace une seule fois le code de votre application. Conservez-les en lieu sûr,
        séparément de votre téléphone. Cet affichage unique se fermera après 10 minutes ou dès
        que vous quitterez cette page.
      </p>
      <pre className="whitespace-pre-wrap break-all rounded-lg bg-surface-2 p-3 text-xs leading-6 sm:text-sm">
        {text}
      </pre>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => void copy()}>
          Copier
        </Button>
        <Button variant="secondary" onClick={download}>
          Télécharger (.txt)
        </Button>
        <Button onClick={close}>J’ai enregistré mes codes</Button>
      </div>
      {message && <p role="status">{message}</p>}
    </>
  );
}

export function AccountPage() {
  const [step, setStep] = useState<Step>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void apiFetch<{ enabled: boolean }>('/auth/totp').then(
      ({ enabled }) => {
        if (current) setStep(enabled ? 'active' : 'inactive');
      },
      () => {
        if (current) setError('État indisponible. Rechargez la page.');
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof step !== 'object') return;
    const hideSecrets = () => {
      setStep('codes' in step ? 'active' : 'inactive');
      setError('');
    };
    const timeout = window.setTimeout(hideSecrets, 10 * 60_000);
    window.addEventListener('pagehide', hideSecrets);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('pagehide', hideSecrets);
    };
  }, [step]);

  const pairing = typeof step === 'object' && 'qr' in step ? step : null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const code = form.get('code');
    if (pairing) event.currentTarget.reset();
    setError('');
    setBusy(true);
    try {
      if (step === 'inactive') {
        setStep(await apiFetch<Pairing>('/auth/totp/setup', { method: 'POST' }));
      } else {
        const path = pairing ? 'confirm' : 'recovery-codes';
        setStep(
          await apiFetch<{ codes: string[] }>('/auth/totp/' + path, {
            method: 'POST',
            body: JSON.stringify(
              pairing
                ? { code, setup: pairing.setup, currentPassword: form.get('currentPassword') }
                : { code },
            ),
          }),
        );
      }
    } catch (err) {
      setError(
        err instanceof ApiError && [400, 409, 429].includes(err.status)
          ? err.message
          : 'Opération non confirmée. Rechargez la page pour vérifier l’état de votre compte.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <h1 className="text-2xl font-bold">Réglages du compte</h1>
      <Card padded className="space-y-4 text-sm">
        <h2 className="text-lg font-semibold">Double authentification</h2>
        {step === 'loading' && !error && <p role="status">Chargement…</p>}
        {step === 'inactive' && (
          <form onSubmit={(e) => void submit(e)} className="space-y-4">
            <p>
              Option facultative. Ajoutez un code temporaire à votre mot de passe à chaque nouvelle
              connexion.
            </p>
            <Button type="submit" disabled={busy}>
              Configurer une application
            </Button>
          </form>
        )}
        {step === 'active' && (
          <>
            <p>La double authentification est activée.</p>
            <Button variant="secondary" onClick={() => setStep('rotate')}>
              Régénérer les codes de secours
            </Button>
          </>
        )}
        {(pairing || step === 'rotate') && (
          <form onSubmit={(e) => void submit(e)} className="space-y-4">
            {pairing ? (
              <>
                <p>
                  Scannez ce QR avec Google Authenticator, Microsoft Authenticator ou une autre
                  application TOTP. Confirmez dans les 10 minutes.
                </p>
                <img src={pairing.qr} alt="QR d’appairage TOTP" className="mx-auto max-w-full" />
                <Input
                  id="current-password"
                  name="currentPassword"
                  type="password"
                  label="Mot de passe actuel"
                  autoComplete="current-password"
                  maxLength={128}
                  required
                  disabled={busy}
                />
              </>
            ) : (
              <p>
                Confirmez avec un nouveau code de votre application. Tous les anciens codes de
                secours seront invalidés.
              </p>
            )}
            <Input
              id="code"
              name="code"
              label="Code de l’application"
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              disabled={busy}
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {pairing ? 'Activer' : 'Confirmer la régénération'}
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setStep(pairing ? 'inactive' : 'active');
                  setError('');
                }}
              >
                Annuler
              </Button>
            </div>
          </form>
        )}
        {typeof step === 'object' && 'codes' in step && (
          <RecoveryCodes codes={step.codes} close={() => setStep('active')} />
        )}
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
      </Card>
    </div>
  );
}
