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
import type { AuthTokens, AuthUser, LoginRequest } from '@facturation/core';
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
  login: (credentials: LoginRequest) => Promise<void>;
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
const MAX_TIMER_MS = 2_147_483_647;
type LogoutMarker = 'unconfirmed' | 'confirmed';
type TabSessionMarker = LogoutMarker | 'reconnect' | `resume:${string}`;
type BrowserResume = { generation: string; resumeProof: string };
type BrowserSession = { generation: string; logout: LogoutMarker | null; resumeProof: string | null };
type TabIdentity = { user: AuthUser; browserSession: BrowserSession | null | undefined };

// La génération ne change qu'à la connexion ou à la déconnexion. Elle ne
// contient aucune identité et reste disponible si un événement arrive en retard.
function readBrowserSession(): BrowserSession | null | undefined {
  try {
    const stored = window.localStorage.getItem(SESSION_KEY);
    if (stored === 'unconfirmed' || stored === 'confirmed') {
      return { generation: 'legacy', logout: stored, resumeProof: null };
    }
    const [generation, status, proof] = stored?.split(':') ?? [];
    if (generation && (status === 'active' || status === 'unconfirmed' || status === 'confirmed')) {
      return {
        generation,
        logout: status === 'active' ? null : status,
        resumeProof: status === 'active' && proof && /^[A-Za-z0-9_-]{43}$/.test(proof) ? proof : null,
      };
    }
    return null;
  } catch {
    return undefined;
  }
}

function newBrowserSession(logout: LogoutMarker | null, resumeProof: string | null = null): BrowserSession {
  const generation = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
    value.toString(16).padStart(8, '0'),
  ).join('');
  return { generation, logout, resumeProof };
}

function writeBrowserSession(session: BrowserSession): boolean {
  try {
    const status = `${session.generation}:${session.logout ?? 'active'}`;
    const marker = session.resumeProof ? `${status}:${session.resumeProof}` : status;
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

function readHistoryLogout(): boolean {
  const marker: unknown = window.history.state?.[HISTORY_LOGOUT_KEY];
  // Les entrées existantes peuvent encore contenir une génération de navigateur.
  return marker === true || typeof marker === 'string';
}

function writeHistoryLogout(unconfirmed: boolean): void {
  try {
    const state = window.history.state;
    if (state?.[HISTORY_LOGOUT_KEY] === (unconfirmed ? true : undefined)) return;
    const nextState = { ...state };
    if (unconfirmed) nextState[HISTORY_LOGOUT_KEY] = true;
    else delete nextState[HISTORY_LOGOUT_KEY];
    window.history.replaceState(nextState, '');
  } catch {
    // Le navigateur peut aussi refuser la modification de l’historique.
  }
}

function isLogoutMarker(marker: string | null | undefined): marker is LogoutMarker {
  return marker === 'unconfirmed' || marker === 'confirmed';
}

function resumeGenerationFor(session: BrowserSession | null | undefined): string | null {
  return session?.resumeProof && !session.logout ? session.generation : null;
}

// Tant que la page vit, son marqueur exige une reconnexion. Seul un départ
// authentifié laisse une autorisation à usage unique au document suivant.
function consumeStartupPermission(): BrowserResume | null {
  const tabMarker = readTabSession();
  const session = readBrowserSession();
  if (
    tabMarker === undefined || isLogoutMarker(tabMarker) || !writeTabSession('reconnect') ||
    !session?.resumeProof || session.logout
  ) {
    return null;
  }
  const navigation = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  const freshTab = tabMarker === null && navigation?.type === 'navigate';
  return freshTab || tabMarker === `resume:${session.generation}`
    ? { generation: session.generation, resumeProof: session.resumeProof }
    : null;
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
  const [identity, setIdentity] = useState<TabIdentity | null>(null);
  const activeIdentity = useRef<TabIdentity | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const sharedSession = useRef(readBrowserSession());
  const historyLogout = useRef(readHistoryLogout());
  const logoutAttempt = useRef<symbol | null>(null);
  const [sharedLogoutUnconfirmed, setSharedLogoutUnconfirmed] = useState(
    () => sharedSession.current?.logout === 'unconfirmed',
  );
  // La connexion d’un autre onglet ne confirme aucune révocation locale.
  const [tabLogoutUnconfirmed, setTabLogoutUnconfirmed] = useState(
    () => readTabSession() === 'unconfirmed' || historyLogout.current,
  );
  const refreshBlocked = useRef(Boolean(sharedSession.current?.logout) || isLogoutMarker(readTabSession()));
  const startupPermission = useRef<BrowserResume | null | undefined>(undefined);
  const reloadGeneration = useRef<string | null>(null);
  const authGeneration = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const performRefreshRef = useRef<(() => Promise<string | null>) | null>(null);
  const inFlightRefreshRef = useRef<Promise<string | null> | null>(null);

  const setHistoryLogout = useCallback((unconfirmed: boolean) => {
    historyLogout.current = unconfirmed;
    writeHistoryLogout(unconfirmed);
  }, []);

  const clearTabLogoutWarning = useCallback(() => {
    logoutAttempt.current = null;
    setHistoryLogout(false);
    setTabLogoutUnconfirmed(false);
  }, [setHistoryLogout]);

  // La redirection du routeur remplace l’entrée qui a reçu le marqueur.
  useLayoutEffect(() => {
    if (location.pathname === '/login') writeHistoryLogout(historyLogout.current);
  }, [location]);

  const authenticateIdentity = useCallback((user: AuthUser, browserSession: TabIdentity['browserSession']) => {
    const next = { user, browserSession };
    activeIdentity.current = next;
    setIdentity(next);
    setStatus('authenticated');
  }, []);

  const clearIdentity = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    reloadGeneration.current = null;
    activeIdentity.current = null;
    clearAccessSession();
    setIdentity(null);
    setStatus('unauthenticated');
  }, []);

  const checkSharedSession = useCallback((): boolean => {
    const current = readBrowserSession();
    if (current === undefined) return true;

    const previous = sharedSession.current;
    sharedSession.current = current;
    if (previous?.logout !== current?.logout) {
      setSharedLogoutUnconfirmed(current?.logout === 'unconfirmed');
    }
    if (previous?.generation !== current?.generation) {
      authGeneration.current += 1;
      refreshBlocked.current = true;
      clearIdentity();
      return false;
    }
    return true;
  }, [clearIdentity]);

  const scheduleRefresh = useCallback(({ expiresInSec, sessionEndsInMs }: AuthTokens) => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    if (sessionEndsInMs !== undefined) {
      // Aucun successeur ne prolongerait cet accès. Invalider aussi une
      // réponse /me encore en vol lors de la reprise dans un nouvel onglet.
      const expire = (remainingMs: number) => {
        // Un délai de 30 jours dépasse la plage de setTimeout.
        if (remainingMs > MAX_TIMER_MS) {
          refreshTimerRef.current = setTimeout(() => expire(remainingMs - MAX_TIMER_MS), MAX_TIMER_MS);
          return;
        }
        refreshTimerRef.current = setTimeout(() => {
          authGeneration.current += 1;
          refreshBlocked.current = true;
          clearIdentity();
        }, remainingMs);
      };
      expire(sessionEndsInMs);
      return;
    }
    if (!navigator.locks) return;
    refreshTimerRef.current = setTimeout(() => {
      void performRefreshRef.current?.();
    }, refreshDelayMs(expiresInSec));
  }, [clearIdentity]);

  const performRefresh = useCallback(async (resume?: BrowserResume): Promise<string | null> => {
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
      const accessToken = getAccessToken();
      if (resume) {
        const current = readBrowserSession();
        if (current?.generation !== resume.generation || current.resumeProof !== resume.resumeProof) return null;
      }
      const proof = resume ? { resumeProof: resume.resumeProof } : accessToken ? { accessToken } : null;
      if (!proof) return null;
      const tokens = await refreshTokens(proof);
      if (!isCurrent()) return null;
      if (!tokens) {
        clearIdentity();
        return null;
      }
      setAccessToken(tokens.accessToken);
      scheduleRefresh(tokens);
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

    const silentRefresh = async (resume: BrowserResume) => {
      const newToken = await performRefresh(resume);
      if (!isCurrent()) return;
      if (!newToken) {
        clearIdentity();
        return;
      }
      try {
        const userData = await me();
        if (!isCurrent()) return;
        reloadGeneration.current = resumeGenerationFor(sharedSession.current);
        authenticateIdentity(userData, sharedSession.current);
      } catch {
        if (isCurrent()) clearIdentity();
      }
    };

    if (startupPermission.current === undefined) {
      const resume = consumeStartupPermission();
      startupPermission.current = historyLogout.current ? null : resume;
    }
    if (navigator.locks && startupPermission.current) {
      void silentRefresh(startupPermission.current);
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
  }, [authenticateIdentity, checkSharedSession, clearIdentity, performRefresh]);

  const login = useCallback(
    (credentials: LoginRequest): Promise<void> => {
      checkSharedSession();
      const generation = ++authGeneration.current;
      refreshBlocked.current = true;
      clearIdentity();
      const isCurrent = () => generation === authGeneration.current && checkSharedSession();

      return withSessionCookie(async () => {
        if (!isCurrent()) return;
        const tokens = await apiLogin(credentials);
        if (!isCurrent()) return;

        const session = newBrowserSession(null, tokens.resumeProof);
        const markerPersisted = writeBrowserSession(session);
        if (markerPersisted) sharedSession.current = session;
        const tabGuardPersisted = writeTabSession('reconnect');
        clearTabLogoutWarning();
        setSharedLogoutUnconfirmed(false);
        setAccessToken(tokens.accessToken);
        try {
          const userData = await me();
          if (!isCurrent()) return;
          refreshBlocked.current = false;
          if (markerPersisted && tabGuardPersisted) reloadGeneration.current = session.generation;
          authenticateIdentity(userData, markerPersisted ? session : undefined);
          scheduleRefresh(tokens);
        } catch (error) {
          if (isCurrent()) clearIdentity();
          throw error;
        }
      });
    },
    [authenticateIdentity, checkSharedSession, clearIdentity, clearTabLogoutWarning, scheduleRefresh],
  );

  const logout = useCallback(async (): Promise<void> => {
    // Le bouton peut encore afficher une identité déjà invalidée par un autre onglet.
    if (!identity || activeIdentity.current !== identity) return;
    const accessToken = getAccessToken();
    const sameSession = checkSharedSession();
    const identitySession = identity.browserSession;
    const generation = ++authGeneration.current;
    const attempt = Symbol();
    logoutAttempt.current = attempt;
    const tabMarkerPersisted = sameSession && writeTabSession('unconfirmed');
    if (!tabMarkerPersisted) {
      setHistoryLogout(true);
    }
    refreshBlocked.current = true;
    setTabLogoutUnconfirmed(true);
    clearIdentity();

    try {
      await withSessionCookie(async () => {
        const current = readBrowserSession();
        // Le cookie et le marqueur partagé ne concernent cette déconnexion
        // que si la génération concorde sous le verrou inter-onglets.
        const useCookie = Boolean(navigator.locks) && sameSession && generation === authGeneration.current &&
          current !== undefined && identitySession !== undefined && current?.generation === identitySession?.generation;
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
        clearTabLogoutWarning();
        setSharedLogoutUnconfirmed(latest?.generation !== session?.generation && latest?.logout === 'unconfirmed');
      });
    } catch {
      // Le retour de l'API est nécessaire pour confirmer la révocation.
    }
  }, [checkSharedSession, clearIdentity, clearTabLogoutWarning, identity, setHistoryLogout]);

  const value: AuthContextValue = {
    user: identity?.user ?? null,
    status,
    logoutUnconfirmed: tabLogoutUnconfirmed || sharedLogoutUnconfirmed,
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
