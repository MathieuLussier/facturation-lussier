import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthUser } from '@facturation/core';
import { useLocation } from 'react-router-dom';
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
const TAB_SESSION_KEY = 'facturation.auth.resume';
const HISTORY_LOGOUT_KEY = 'facturation.auth.logoutUnconfirmed';
const SESSION_COOKIE_LOCK = 'facturation.auth.cookie';
type LogoutMarker = 'unconfirmed' | 'confirmed';
type TabSessionMarker = LogoutMarker | 'reconnect' | `resume:${string}`;
type BrowserSession = { generation: string; logout: LogoutMarker | null };
// true signale que la génération du stockage partagé était illisible.
type HistoryLogoutMarker = string | true;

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
    const marker = `${session.generation}:${session.logout ?? 'active'}`;
    window.localStorage.setItem(SESSION_KEY, marker);
    return window.localStorage.getItem(SESSION_KEY) === marker;
  } catch {
    return false;
  }
}

function readTabSession(): string | null | undefined {
  try {
    return window.sessionStorage.getItem(TAB_SESSION_KEY);
  } catch {
    return undefined;
  }
}

function writeTabSession(marker: TabSessionMarker): boolean {
  try {
    window.sessionStorage.setItem(TAB_SESSION_KEY, marker);
    return readTabSession() === marker;
  } catch {
    return false;
  }
}

function readHistoryLogout(session: BrowserSession | null | undefined): HistoryLogoutMarker | null {
  const marker: unknown = window.history.state?.[HISTORY_LOGOUT_KEY];
  if (marker === true) return marker;
  if (typeof marker === 'string' && (session === undefined || marker === (session?.generation ?? ''))) {
    return marker;
  }
  return null;
}

function historyLogoutMarkerFor(session: BrowserSession | null | undefined): HistoryLogoutMarker {
  return session === undefined ? true : session?.generation ?? '';
}

function writeHistoryLogout(marker: HistoryLogoutMarker | null): void {
  try {
    const state = window.history.state;
    if ((state?.[HISTORY_LOGOUT_KEY] ?? null) === marker) return;
    const nextState = { ...state };
    if (marker === null) delete nextState[HISTORY_LOGOUT_KEY];
    else nextState[HISTORY_LOGOUT_KEY] = marker;
    window.history.replaceState(nextState, '');
  } catch {
    // Le navigateur peut aussi refuser la modification de l’historique.
  }
}

function isLogoutMarker(marker: string | null | undefined): marker is LogoutMarker {
  return marker === 'unconfirmed' || marker === 'confirmed';
}

function resumeGenerationFor(session: BrowserSession | null | undefined): string | null {
  if (session === undefined || session?.logout) return null;
  return session?.generation ?? 'legacy-active';
}

// Tant que la page vit, son marqueur exige une reconnexion. Seul un départ
// authentifié laisse une autorisation à usage unique au document suivant.
function consumeStartupPermission(): boolean {
  const tabMarker = readTabSession();
  const session = readBrowserSession();
  if (
    tabMarker === undefined || isLogoutMarker(tabMarker) || !writeTabSession('reconnect') ||
    session === undefined
  ) {
    return false;
  }
  const navigation = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  const freshTab = tabMarker === null &&
    (navigation?.type === 'navigate' || (!navigation && session === null));
  const generation = resumeGenerationFor(session);
  return freshTab || (generation !== null && tabMarker === `resume:${generation}`);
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
  const location = useLocation();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const sharedSession = useRef(readBrowserSession());
  const historyLogout = useRef(readHistoryLogout(sharedSession.current));
  const logoutAttempt = useRef<symbol | null>(null);
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(
    () => sharedSession.current?.logout === 'unconfirmed' || readTabSession() === 'unconfirmed' ||
      historyLogout.current !== null,
  );
  const refreshBlocked = useRef(Boolean(sharedSession.current?.logout) || isLogoutMarker(readTabSession()));
  const startupPermission = useRef<boolean | null>(null);
  const reloadGeneration = useRef<string | null>(null);
  const authGeneration = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const performRefreshRef = useRef<(() => Promise<string | null>) | null>(null);
  const inFlightRefreshRef = useRef<Promise<string | null> | null>(null);

  const setHistoryLogout = useCallback((marker: HistoryLogoutMarker | null) => {
    historyLogout.current = marker;
    writeHistoryLogout(marker);
  }, []);

  // La redirection du routeur remplace l’entrée qui a reçu le marqueur.
  useLayoutEffect(() => {
    if (location.pathname === '/login') writeHistoryLogout(historyLogout.current);
  }, [location]);

  const clearIdentity = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    reloadGeneration.current = null;
    clearAccessSession();
    setUser(null);
    setStatus('unauthenticated');
  }, []);

  const checkSharedSession = useCallback((): boolean => {
    const current = readBrowserSession();
    if (current === undefined) return true;

    const previous = sharedSession.current;
    sharedSession.current = current;
    const ownLogoutUnconfirmed = logoutAttempt.current !== null;
    if (previous?.generation !== current?.generation) {
      authGeneration.current += 1;
      refreshBlocked.current = true;
      clearIdentity();
      setHistoryLogout(ownLogoutUnconfirmed ? historyLogoutMarkerFor(current) : null);
      setLogoutUnconfirmed(ownLogoutUnconfirmed || current?.logout === 'unconfirmed');
      return false;
    }
    if (previous?.logout !== current?.logout) {
      setLogoutUnconfirmed(ownLogoutUnconfirmed || current?.logout === 'unconfirmed');
    }
    return true;
  }, [clearIdentity, setHistoryLogout]);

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
    const prepareReload = (event: PageTransitionEvent) => {
      const generation = reloadGeneration.current;
      const current = resumeGenerationFor(readBrowserSession());
      if (!event.persisted && generation && current === generation) {
        writeTabSession(`resume:${generation}`);
      }
    };
    window.addEventListener('storage', syncSession);
    window.addEventListener('pagehide', prepareReload);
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
        reloadGeneration.current = resumeGenerationFor(sharedSession.current);
        setUser(userData);
        setStatus('authenticated');
      } catch {
        if (isCurrent()) clearIdentity();
      }
    };

    startupPermission.current ??= consumeStartupPermission() && historyLogout.current === null;
    if (navigator.locks && startupPermission.current) {
      void silentRefresh();
    } else {
      refreshBlocked.current = true;
      clearIdentity();
    }

    return () => {
      mounted = false;
      window.removeEventListener('storage', syncSession);
      window.removeEventListener('pagehide', prepareReload);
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
        const markerPersisted = writeBrowserSession(session);
        if (markerPersisted) sharedSession.current = session;
        const tabGuardPersisted = writeTabSession('reconnect');
        logoutAttempt.current = null;
        setHistoryLogout(null);
        setLogoutUnconfirmed(false);
        setAccessToken(tokens.accessToken);
        try {
          const userData = await me();
          if (!isCurrent()) return;
          refreshBlocked.current = false;
          if (markerPersisted && tabGuardPersisted) reloadGeneration.current = session.generation;
          setUser(userData);
          setStatus('authenticated');
          scheduleRefresh(tokens.expiresInSec);
        } catch (error) {
          if (isCurrent()) clearIdentity();
          throw error;
        }
      });
    },
    [checkSharedSession, clearIdentity, scheduleRefresh, setHistoryLogout],
  );

  const logout = useCallback(async (): Promise<void> => {
    const accessToken = getAccessToken();
    const sameSession = checkSharedSession();
    const observedSession = sharedSession.current;
    const generation = ++authGeneration.current;
    const attempt = Symbol();
    logoutAttempt.current = attempt;
    const tabMarkerPersisted = sameSession && writeTabSession('unconfirmed');
    if (!tabMarkerPersisted) {
      setHistoryLogout(historyLogoutMarkerFor(observedSession));
    }
    refreshBlocked.current = true;
    setLogoutUnconfirmed(true);
    clearIdentity();

    try {
      await withSessionCookie(async () => {
        const current = readBrowserSession();
        // Le cookie et le marqueur partagé ne concernent cette déconnexion
        // que si la génération concorde sous le verrou inter-onglets.
        const useCookie = Boolean(navigator.locks) && sameSession && generation === authGeneration.current &&
          current !== undefined && observedSession !== undefined && current?.generation === observedSession?.generation;
        if (!accessToken && !useCookie) return;

        const session = useCookie ? newBrowserSession('unconfirmed') : null;
        if (session && writeBrowserSession(session)) sharedSession.current = session;
        await apiLogout(accessToken, { useCookie });
        if (logoutAttempt.current !== attempt) return;

        const latest = readBrowserSession();
        if (session && latest?.generation === session.generation && latest.logout === 'unconfirmed') {
          const revoked: BrowserSession = { ...session, logout: 'confirmed' };
          if (writeBrowserSession(revoked)) sharedSession.current = revoked;
        }
        if (tabMarkerPersisted && readTabSession() === 'unconfirmed') writeTabSession('confirmed');
        logoutAttempt.current = null;
        setHistoryLogout(null);
        setLogoutUnconfirmed(latest?.generation !== session?.generation && latest?.logout === 'unconfirmed');
      });
    } catch {
      // Le retour de l'API est nécessaire pour confirmer la révocation.
    }
  }, [checkSharedSession, clearIdentity, setHistoryLogout]);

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
