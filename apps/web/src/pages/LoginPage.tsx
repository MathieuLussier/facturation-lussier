import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, Card, Input } from '@facturation/ui';
import { LogIn } from 'lucide-react';
import { ApiError, ApiNetworkError } from '../lib/api';
import { useAuth } from '../auth/AuthContext';

function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiNetworkError) {
    return 'Connexion réseau indisponible. Vérifiez votre connexion Internet et réessayez.';
  }
  if (error instanceof ApiError) {
    if (error.code === 'TOTP_INVALID') {
      return 'Code incorrect, expiré ou déjà utilisé. Essayez le prochain code ou un code de secours.';
    }
    if (error.status === 401 || error.status === 403) {
      return 'Identifiants incorrects. Vérifiez votre adresse e-mail et votre mot de passe.';
    }
    if (error.status === 429) {
      return 'Trop de tentatives, réessayez plus tard.';
    }
    if (error.status >= 500) {
      return 'Le serveur rencontre un problème. Réessayez dans quelques instants.';
    }
  }
  return 'Impossible de vous connecter. Réessayez dans quelques instants.';
}

/** Valide les champs du formulaire côté client. */
function validateForm(email: string, password: string): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!email.trim()) {
    errors.email = "L'adresse e-mail est requise.";
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = 'Adresse e-mail invalide.';
  }
  // En dev, on autorise un mot de passe vide (raccourci de connexion local).
  if (!password && !import.meta.env.DEV) {
    errors.password = 'Le mot de passe est requis.';
  }
  return errors;
}

export function LoginPage() {
  const navigate = useNavigate();
  const { login, logoutUnconfirmed, automaticRenewalAvailable } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setGlobalError('');

    const errors = validateForm(email, password);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setLoading(true);
    try {
      await login({
        email,
        password,
        code: code?.trim(),
        ...(rememberMe && automaticRenewalAvailable && { rememberMe: true }),
      });
      void navigate('/', { replace: true });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'TOTP_REQUIRED') {
        setCode('');
      } else {
        if (error instanceof ApiError && error.status === 401 && error.code !== 'TOTP_INVALID') {
          setCode(null);
        }
        setGlobalError(loginErrorMessage(error));
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="min-h-screen grid place-items-center bg-canvas p-4">
      <div className="w-full max-w-sm">
        <Card padded>
          <div className="space-y-6">
            <div className="text-center">
              <img
                src="/lussier_facturation_monogram.svg"
                alt="Lussier Facturation"
                className="mx-auto mb-3 h-14 w-14"
              />
              <h1 className="text-2xl font-bold text-brand">Lussier Facturation</h1>
              <p className="mt-1 text-sm text-muted">
                {code === null ? 'Connectez-vous à votre compte' : 'Double authentification'}
              </p>
            </div>

            {!automaticRenewalAvailable && (
              <p className="text-sm text-muted">
                Le renouvellement automatique est indisponible dans ce navigateur. Connectez-vous de
                nouveau dans un nouvel onglet, après un rechargement ou à l’expiration de la
                session.
              </p>
            )}

            {logoutUnconfirmed && (
              <p role="status" className="rounded-lg border border-border px-4 py-3 text-sm">
                Déconnexion locale effectuée. La révocation de la session côté serveur reste à
                confirmer.
              </p>
            )}

            {globalError && (
              <div
                role="alert"
                className="rounded-lg border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger"
              >
                {globalError}
              </div>
            )}

            <form
              onSubmit={(e) => {
                void handleSubmit(e);
              }}
              noValidate
              className="space-y-4"
            >
              {code !== null ? (
                <>
                  <p className="text-sm">
                    Saisissez les six chiffres de votre application ou un code de secours pour{' '}
                    {email}.
                  </p>
                  <Input
                    id="code"
                    label="Code de vérification ou de secours"
                    autoComplete="one-time-code"
                    autoFocus
                    maxLength={64}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    disabled={loading}
                  />
                </>
              ) : (
                <>
                  <Input
                    id="email"
                    label="Adresse e-mail"
                    type="email"
                    autoComplete="email"
                    placeholder="vous@exemple.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    error={fieldErrors.email}
                    disabled={loading}
                  />

                  <Input
                    id="password"
                    label="Mot de passe"
                    type="password"
                    autoComplete="current-password"
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    error={fieldErrors.password}
                    disabled={loading}
                  />

                  {import.meta.env.DEV && (
                    <p className="text-xs text-muted">
                      Dev : laissez le mot de passe vide pour vous connecter.
                    </p>
                  )}
                </>
              )}

              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  disabled={loading || !automaticRenewalAvailable}
                  className="h-4 w-4 accent-brand"
                />
                Rester connecté sur ce navigateur (30 jours max.)
              </label>

              <Button type="submit" className="w-full" disabled={loading || code?.trim() === ''}>
                <LogIn className="h-4 w-4" aria-hidden="true" />
                {loading ? 'Connexion…' : code === null ? 'Se connecter' : 'Vérifier'}
              </Button>
            </form>
            {code === null ? (
              <Link to="/mot-de-passe-oublie" className="text-brand underline">
                Mot de passe oublié
              </Link>
            ) : (
              <Button
                variant="ghost"
                disabled={loading}
                onClick={() => {
                  setCode(null);
                  setPassword('');
                  setRememberMe(false);
                  setGlobalError('');
                }}
              >
                Retour à la connexion
              </Button>
            )}
          </div>
        </Card>
      </div>
    </main>
  );
}
