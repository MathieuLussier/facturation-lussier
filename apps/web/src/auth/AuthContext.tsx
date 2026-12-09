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
  getAccessToken,
  login as apiLogin,
  logout as apiLogout,
  me,
  refreshDelayMs,
  refreshTokens,
  registerRefreshFn,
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

const LOGOUT_KEY = 'facturation.auth.logout';
type LogoutMarker = 'unconfirmed' | 'confirmed';

function readLogoutMarker(): LogoutMarker | null | undefined {
  try {
    const marker = window.localStorage.getItem(LOGOUT_KEY);
    return marker === 'unconfirmed' || marker === 'confirmed' ? marker : null;
  } catch {
    return undefined;
  }
}

function writeLogoutMarker(marker: LogoutMarker | null): boolean {
  try {
    if (marker) {
      window.localStorage.setItem(LOGOUT_KEY, marker);
    } else {
      window.localStorage.removeItem(LOGOUT_KEY);
    }
    return true;
  } catch {
    // Le provider garde aussi la déconnexion en mémoire pour cet onglet.
    return false;
  }
}

// Les onglets partagent le cookie. Sur les navigateurs qui offrent Web Locks,
// le suivant attend que la réponse ait renouvelé le cookie avant son appel.
let sessionCookieQueue: Promise<void> = Promise.resolve();

async function withSessionCookie<T>(run: () => Promise<T>): Promise<T> {
  if (navigator.locks) return await navigator.locks.request('facturation.auth.cookie', run);
  const queued = sessionCookieQueue.then(run);
  sessionCookieQueue = queued.then(() => undefined, () => undefined);
  return queued;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(
    () => readLogoutMarker() === 'unconfirmed',
  );
  const logoutMarker = useRef(readLogoutMarker());
  const authGeneration = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const performRefreshRef = useRef<(() => Promise<string | null>) | null>(null);
  const inFlightRefreshRef = useRef<Promise<string | null> | null>(null);

  const clearIdentity = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    setAccessToken(null);
    setUser(null);
    setStatus('unauthenticated');
  }, []);

  const scheduleRefresh = useCallback((expiresInSec: number) => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      void performRefreshRef.current?.();
    }, refreshDelayMs(expiresInSec));
  }, []);

  const performRefresh = useCallback(async (): Promise<string | null> => {
    if (logoutMarker.current || readLogoutMarker()) {
      return null;
    }
    if (inFlightRefreshRef.current) {
      return inFlightRefreshRef.current;
    }

    const generation = authGeneration.current;
    const isCurrent = () =>
      generation === authGeneration.current && !logoutMarker.current && !readLogoutMarker();

    const run = withSessionCookie(async () => {
      if (!isCurrent()) return null;
      const tokens = await refreshTokens();
      if (!isCurrent()) return null;
      if (!tokens) {
        clearIdentity();
        return null;
      }
      setAccessToken(tokens.accessToken);
      scheduleRefresh(tokens.expiresInSec);
      return tokens.accessToken;
    });
    inFlightRefreshRef.current = run;
    try {
      return await run;
    } finally {
      inFlightRefreshRef.current = null;
    }
  }, [clearIdentity, scheduleRefresh]);

  performRefreshRef.current = performRefresh;

  useEffect(() => {
    registerRefreshFn(performRefresh);
    let mounted = true;
    const generation = authGeneration.current;
    const isCurrent = () => mounted && generation === authGeneration.current;

    const syncLogout = (event: StorageEvent) => {
      if (event.key !== LOGOUT_KEY) return;
      const marker = readLogoutMarker();
      if (!marker) return;
      if (!logoutMarker.current) {
        authGeneration.current += 1;
        clearIdentity();
      }
      logoutMarker.current = marker;
      setLogoutUnconfirmed(marker === 'unconfirmed');
    };
    window.addEventListener('storage', syncLogout);

    const silentRefresh = async () => {
      const newToken = await performRefresh();
      if (!isCurrent()) return;
      if (!newToken) {
        clearIdentity();
        return;
      }
      try {
        const userData = await me();
        if (!isCurrent() || readLogoutMarker()) return;
        setUser(userData);
        setStatus('authenticated');
      } catch {
        if (isCurrent()) clearIdentity();
      }
    };

    void silentRefresh();

    return () => {
      mounted = false;
      window.removeEventListener('storage', syncLogout);
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, [clearIdentity, performRefresh]);

  const login = useCallback(
    (email: string, password: string): Promise<void> => {
      const generation = ++authGeneration.current;
      return withSessionCookie(async () => {
        const tokens = await apiLogin({ email, password });
        if (generation !== authGeneration.current) return;
        setAccessToken(tokens.accessToken);
        try {
          const userData = await me();
          if (generation !== authGeneration.current) return;
          logoutMarker.current = null;
          writeLogoutMarker(null);
          setLogoutUnconfirmed(false);
          setUser(userData);
          setStatus('authenticated');
          scheduleRefresh(tokens.expiresInSec);
        } catch (error) {
          if (generation === authGeneration.current) clearIdentity();
          throw error;
        }
      });
    },
    [clearIdentity, scheduleRefresh],
  );

  const logout = useCallback(async (): Promise<void> => {
    const accessToken = getAccessToken();
    const generation = ++authGeneration.current;
    logoutMarker.current = 'unconfirmed';
    const markerPersisted = writeLogoutMarker('unconfirmed');
    setLogoutUnconfirmed(true);
    clearIdentity();

    try {
      const confirmed = await withSessionCookie(async () => {
        // Une reconnexion dans un autre onglet a pu remplacer le cookie
        // pendant l'attente. Sans Bearer, le cookie seul désigne la session.
        if (!accessToken && markerPersisted && readLogoutMarker() === null) return false;
        await apiLogout(accessToken);
        return true;
      });
      if (!confirmed || generation !== authGeneration.current) return;
      logoutMarker.current = 'confirmed';
      if (readLogoutMarker() === 'unconfirmed') writeLogoutMarker('confirmed');
      setLogoutUnconfirmed(false);
    } catch {
      // Le retour de l'API est nécessaire pour confirmer la révocation.
    }
  }, [clearIdentity]);

  const value: AuthContextValue = { user, status, logoutUnconfirmed, login, logout };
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
