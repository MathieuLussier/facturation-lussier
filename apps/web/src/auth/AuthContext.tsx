import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthUser } from '@facturation/core';
import {
  clearAccessSession,
  getAccessToken,
  login as apiLogin,
  logout as apiLogout,
  me,
  refreshDelayMs,
  refreshTokens,
  registerRefreshFn,
  registerSessionCheck,
  setAccessToken,
} from '../lib/api';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  user: AuthUser | null;
  status: AuthStatus;
  logoutUnconfirmed: boolean;
  automaticRenewalAvailable: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Contexte
// ---------------------------------------------------------------------------

export const AuthContext = createContext<AuthContextValue | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

interface AuthProviderProps {
  children: ReactNode;
}

const SESSION_KEY = 'facturation.auth.logout';
const SESSION_COOKIE_LOCK = 'facturation.auth.cookie';
type LogoutMarker = 'unconfirmed' | 'confirmed';
type BrowserSession = { generation: string; logout: LogoutMarker | null };

// La génération ne change qu'à la connexion ou à la déconnexion. Elle ne
// contient aucune identité et reste disponible si un événement arrive en retard.
function readBrowserSession(): BrowserSession | null | undefined {
  try {
    const stored = window.localStorage.getItem(SESSION_KEY);
    if (stored === 'unconfirmed' || stored === 'confirmed') {
      return { generation: 'legacy', logout: stored };
    }
    const [generation, status] = stored?.split(':') ?? [];
    if (generation && (status === 'active' || status === 'unconfirmed' || status === 'confirmed')) {
      return { generation, logout: status === 'active' ? null : status };
    }
    return null;
  } catch {
    return undefined;
  }
}

function newBrowserSession(logout: LogoutMarker | null): BrowserSession {
  const generation = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
    value.toString(16).padStart(8, '0'),
  ).join('');
  return { generation, logout };
}

function writeBrowserSession(session: BrowserSession): boolean {
  try {
    window.localStorage.setItem(SESSION_KEY, `${session.generation}:${session.logout ?? 'active'}`);
    return true;
  } catch {
    return false;
  }
}

// La file locale ne sert qu'aux actions explicites de connexion et de
// déconnexion. Le renouvellement exige le verrou partagé entre onglets.
let sessionCookieQueue: Promise<void> = Promise.resolve();

async function withSessionCookie<T>(run: () => Promise<T>): Promise<T> {
  if (navigator.locks) return await navigator.locks.request(SESSION_COOKIE_LOCK, run);
  const queued = sessionCookieQueue.then(run);
  sessionCookieQueue = queued.then(() => undefined, () => undefined);
  return queued;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(
    () => readBrowserSession()?.logout === 'unconfirmed',
  );
  const sharedSession = useRef(readBrowserSession());
  const refreshBlocked = useRef(Boolean(sharedSession.current?.logout));
  const authGeneration = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const performRefreshRef = useRef<(() => Promise<string | null>) | null>(null);
  const inFlightRefreshRef = useRef<Promise<string | null> | null>(null);

  const clearIdentity = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    clearAccessSession();
    setUser(null);
    setStatus('unauthenticated');
  }, []);

  const checkSharedSession = useCallback((): boolean => {
    const current = readBrowserSession();
    if (current === undefined) return true;

    const previous = sharedSession.current;
    sharedSession.current = current;
    if (previous?.generation !== current?.generation) {
      authGeneration.current += 1;
      refreshBlocked.current = true;
      clearIdentity();
      setLogoutUnconfirmed(current?.logout === 'unconfirmed');
      return false;
    }
    if (previous?.logout !== current?.logout) {
      setLogoutUnconfirmed(current?.logout === 'unconfirmed');
    }
    return true;
  }, [clearIdentity]);

  const scheduleRefresh = useCallback((expiresInSec: number) => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    if (!navigator.locks) return;
    refreshTimerRef.current = setTimeout(() => {
      void performRefreshRef.current?.();
    }, refreshDelayMs(expiresInSec));
  }, []);

  const performRefresh = useCallback(async (): Promise<string | null> => {
    if (!checkSharedSession() || refreshBlocked.current) {
      return null;
    }
    const locks = navigator.locks;
    if (!locks) {
      clearIdentity();
      return null;
    }
    if (inFlightRefreshRef.current) {
      return inFlightRefreshRef.current;
    }

    const generation = authGeneration.current;
    const isCurrent = () =>
      generation === authGeneration.current && checkSharedSession() && !refreshBlocked.current;

    const run = Promise.resolve(locks.request(SESSION_COOKIE_LOCK, async () => {
      if (!isCurrent()) return null;
      const tokens = await refreshTokens(getAccessToken());
      if (!isCurrent()) return null;
      if (!tokens) {
        clearIdentity();
        return null;
      }
      setAccessToken(tokens.accessToken);
      scheduleRefresh(tokens.expiresInSec);
      return tokens.accessToken;
    }));
    inFlightRefreshRef.current = run;
    try {
      return await run;
    } catch {
      if (isCurrent()) clearIdentity();
      return null;
    } finally {
      inFlightRefreshRef.current = null;
    }
  }, [checkSharedSession, clearIdentity, scheduleRefresh]);

  performRefreshRef.current = performRefresh;

  useEffect(() => {
    registerRefreshFn(performRefresh);
    registerSessionCheck(checkSharedSession);
    let mounted = true;
    const generation = authGeneration.current;
    const isCurrent = () =>
      mounted && generation === authGeneration.current && checkSharedSession();

    const syncSession = (event: StorageEvent) => {
      if (event.key === SESSION_KEY || event.key === null) checkSharedSession();
    };
    window.addEventListener('storage', syncSession);
    window.addEventListener('pageshow', checkSharedSession);
    document.addEventListener('visibilitychange', checkSharedSession);

    const silentRefresh = async () => {
      const newToken = await performRefresh();
      if (!isCurrent()) return;
      if (!newToken) {
        clearIdentity();
        return;
      }
      try {
        const userData = await me();
        if (!isCurrent()) return;
        setUser(userData);
        setStatus('authenticated');
      } catch {
        if (isCurrent()) clearIdentity();
      }
    };

    if (navigator.locks) {
      void silentRefresh();
    } else {
      clearIdentity();
    }

    return () => {
      mounted = false;
      window.removeEventListener('storage', syncSession);
      window.removeEventListener('pageshow', checkSharedSession);
      document.removeEventListener('visibilitychange', checkSharedSession);
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, [checkSharedSession, clearIdentity, performRefresh]);

  const login = useCallback(
    (email: string, password: string): Promise<void> => {
      checkSharedSession();
      const generation = ++authGeneration.current;
      refreshBlocked.current = true;
      clearIdentity();
      const isCurrent = () => generation === authGeneration.current && checkSharedSession();

      return withSessionCookie(async () => {
        if (!isCurrent()) return;
        const tokens = await apiLogin({ email, password });
        if (!isCurrent()) return;

        const session = newBrowserSession(null);
        if (writeBrowserSession(session)) sharedSession.current = session;
        setLogoutUnconfirmed(false);
        setAccessToken(tokens.accessToken);
        try {
          const userData = await me();
          if (!isCurrent()) return;
          refreshBlocked.current = false;
          setUser(userData);
          setStatus('authenticated');
          scheduleRefresh(tokens.expiresInSec);
        } catch (error) {
          if (isCurrent()) clearIdentity();
          throw error;
        }
      });
    },
    [checkSharedSession, clearIdentity, scheduleRefresh],
  );

  const logout = useCallback(async (): Promise<void> => {
    if (!checkSharedSession()) return;
    const accessToken = getAccessToken();
    const generation = ++authGeneration.current;
    const session = newBrowserSession('unconfirmed');
    const markerPersisted = writeBrowserSession(session);
    if (markerPersisted) sharedSession.current = session;
    refreshBlocked.current = true;
    setLogoutUnconfirmed(true);
    clearIdentity();

    try {
      const confirmed = await withSessionCookie(async () => {
        // Sans Bearer, le cookie seul désigne la session. Une connexion
        // déjà passée dans un autre onglet peut l'avoir remplacé.
        if (!accessToken && markerPersisted &&
            readBrowserSession()?.generation !== session.generation) return false;
        await apiLogout(accessToken);
        return true;
      });
      if (!confirmed || generation !== authGeneration.current || !checkSharedSession()) return;
      const latest = readBrowserSession();
      if (latest?.generation === session.generation && latest.logout === 'unconfirmed') {
        const revoked: BrowserSession = { ...session, logout: 'confirmed' };
        if (writeBrowserSession(revoked)) sharedSession.current = revoked;
      }
      setLogoutUnconfirmed(false);
    } catch {
      // Le retour de l'API est nécessaire pour confirmer la révocation.
    }
  }, [checkSharedSession, clearIdentity]);

  const value: AuthContextValue = {
    user,
    status,
    logoutUnconfirmed,
    automaticRenewalAvailable: Boolean(navigator.locks),
    login,
    logout,
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth doit etre utilise dans un AuthProvider');
  }
  return ctx;
}
