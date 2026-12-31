import type {
  AuthTokens,
  AuthUser,
  CreateUserRequest,
  LoginRequest,
  MeResponse,
  ResetPasswordRequest,
  UpdateUserRequest,
} from '@facturation/core';

// ---------------------------------------------------------------------------
// Fonctions PURES testables (construction d'URL, parsing)
// ---------------------------------------------------------------------------

/** Base de l'API côté client — toujours via le proxy Vite. */
export const API_BASE = '/api';

/** Construit un chemin d'API à partir du préfixe client. Pure, testable. */
export function buildApiPath(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${cleanPath}`;
}

/** Construit l'URL du endpoint de santé à partir d'une base. Pure, testable. */
export function healthUrl(baseUrl: string = API_BASE): string {
  return `${baseUrl.replace(/\/$/, '')}/health`;
}

/**
 * Calcule le délai de re-refresh en ms : (expiresInSec - 60) secondes,
 * minimum 10 secondes. Pure, testable.
 */
export function refreshDelayMs(expiresInSec: number): number {
  const delaySec = Math.max(expiresInSec - 60, 10);
  return delaySec * 1000;
}

/**
 * Interprète un code HTTP en message d'erreur lisible. Pure, testable.
 */
export function httpErrorMessage(status: number): string {
  switch (status) {
    case 401:
      return 'Non autorisé';
    case 403:
      return 'Accès interdit';
    case 404:
      return 'Ressource introuvable';
    case 409:
      return 'Email déjà utilisé';
    case 429:
      return 'Trop de tentatives, réessayez plus tard';
    default:
      return `Erreur HTTP ${status}`;
  }
}

// ---------------------------------------------------------------------------
// Gestion de l'access token en mémoire (jamais en localStorage)
// ---------------------------------------------------------------------------

let _accessToken: string | null = null;
let sessionVersion = 0;
let sessionIsCurrent = () => true;

export function getAccessToken(): string | null {
  return _accessToken;
}

export function setAccessToken(token: string | null): void {
  _accessToken = token;
}

export function clearAccessSession(): void {
  sessionVersion += 1;
  _accessToken = null;
}

export function registerSessionCheck(check: () => boolean): void {
  sessionIsCurrent = check;
}

// ---------------------------------------------------------------------------
// apiFetch : fetch authentifié avec auto-refresh sur 401
// ---------------------------------------------------------------------------

/** Erreur métier avec code HTTP. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly existingDraftId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Échec de transport signalé par fetch avant toute réponse HTTP. */
export class ApiNetworkError extends TypeError {}

type RefreshFn = () => Promise<string | null>;
let _refreshFn: RefreshFn | null = null;

/** Enregistre la fonction de refresh (appelée depuis AuthProvider). */
export function registerRefreshFn(fn: RefreshFn): void {
  _refreshFn = fn;
}

async function requestInSession<T>(
  send: (token: string | null) => Promise<Response>,
  read: (response: Response) => Promise<T>,
  canRefresh: boolean,
): Promise<T> {
  const version = sessionVersion;
  const check = () => {
    if (version !== sessionVersion || !sessionIsCurrent()) {
      throw new ApiError(401, 'La session a changé');
    }
  };
  const attempt = async () => {
    check();
    try {
      return await send(getAccessToken());
    } finally {
      check();
    }
  };

  const initialToken = getAccessToken();
  let response = await attempt();
  if (response.status === 401 && canRefresh && initialToken && _refreshFn) {
    const token = getAccessToken();
    const renewed = token === initialToken ? await _refreshFn() : token;
    check();
    if (!renewed || !getAccessToken()) throw new ApiError(401, httpErrorMessage(401));
    response = await attempt();
  }

  try {
    return await read(response);
  } finally {
    check();
  }
}

async function requestJson(
  path: string,
  options: RequestInit,
  token: string | null,
): Promise<Response> {
  const headers = new Headers(options.headers);
  // Ne pas forcer le Content-Type pour FormData : le navigateur fixe la frontière multipart.
  if (!(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  return fetch(buildApiPath(path), {
    ...options,
    headers,
    credentials: 'include',
  }).catch((error: unknown) => {
    if (error instanceof TypeError) {
      throw new ApiNetworkError(error.message, { cause: error });
    }
    throw error;
  });
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    // Privilégie le message renvoyé par le serveur (NestJS) si présent.
    let message = httpErrorMessage(response.status);
    let code: string | undefined;
    let existingDraftId: string | undefined;
    try {
      const body = (await response.json()) as {
        message?: string | string[];
        code?: unknown;
        existingDraftId?: unknown;
      };
      if (typeof body.existingDraftId === 'string' && /^[a-zA-Z0-9_-]+$/.test(body.existingDraftId)) {
        existingDraftId = body.existingDraftId;
      }
      if (typeof body.code === 'string') code = body.code;
      if (Array.isArray(body.message)) {
        message = body.message.join(', ');
      } else if (typeof body.message === 'string' && body.message.trim()) {
        message = body.message;
      }
    } catch {
      /* pas de corps JSON exploitable */
    }
    throw new ApiError(response.status, message, code, existingDraftId);
  }

  // 204 No Content
  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

/** Requête JSON avec au plus un renouvellement dans la session d’origine. */
export function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  retried = false,
): Promise<T> {
  return requestInSession((token) => requestJson(path, options, token), readJson<T>, !retried);
}

/** Téléchargement avec les mêmes garanties de session que les requêtes JSON. */
export async function apiFetchBlob(path: string, retried = false): Promise<Blob> {
  return (await apiFetchBlobWithHeaders(path, retried)).blob;
}

export function apiFetchBlobWithHeaders(path: string, retried = false) {
  return requestInSession(
    (token) => fetch(buildApiPath(path), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
    }),
    async (response) => {
      if (!response.ok) throw new ApiError(response.status, httpErrorMessage(response.status));
      return { blob: await response.blob(), headers: response.headers };
    },
    !retried,
  );
}

// ---------------------------------------------------------------------------
// Endpoints Auth
// ---------------------------------------------------------------------------

/** POST /api/auth/login */
export async function login(credentials: LoginRequest): Promise<AuthTokens> {
  const response = await requestJson(
    '/auth/login',
    { method: 'POST', body: JSON.stringify(credentials) },
    null,
  );
  return readJson<AuthTokens>(response);
}

/**
 * Le Bearer déjà connu lie le renouvellement à la session de l’onglet.
 * Retourne les tokens si succès, null si 401.
 */
export async function refreshTokens(proof: { accessToken: string } | { resumeProof: string }): Promise<AuthTokens | null> {
  const url = buildApiPath('/auth/refresh');
  try {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...('accessToken' in proof ? { Authorization: `Bearer ${proof.accessToken}` } : { 'X-Session-Resume': proof.resumeProof }),
      },
    });
    if (response.status === 200) {
      return await (response.json() as Promise<AuthTokens>);
    }
    return null;
  } catch {
    return null;
  }
}

/** Révocation serveur sans renouvellement automatique. */
export async function logout(accessToken: string | null, { useCookie = true } = {}): Promise<void> {
  const options: RequestInit = {
    method: 'POST',
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    credentials: useCookie ? 'include' : 'omit',
    redirect: 'error',
  };
  if (accessToken) {
    const response = await fetch(buildApiPath('/auth/logout'), options);
    if (response.status === 204) return;
    if (!useCookie || response.status !== 401) {
      throw new ApiError(response.status, httpErrorMessage(response.status));
    }
  }

  if (!useCookie) throw new ApiError(401, httpErrorMessage(401));
  const response = await fetch(buildApiPath('/auth/logout/session'), options);
  if (response.status !== 204) {
    throw new ApiError(response.status, httpErrorMessage(response.status));
  }
}

/** GET /api/auth/me — retourne l'utilisateur courant. */
export async function me(): Promise<MeResponse> {
  return apiFetch<MeResponse>('/auth/me', {}, true);
}

// ---------------------------------------------------------------------------
// Endpoints Users (ADMIN uniquement)
// ---------------------------------------------------------------------------

/** GET /api/users */
export async function listUsers(): Promise<AuthUser[]> {
  return apiFetch<AuthUser[]>('/users');
}

/** POST /api/users */
export async function createUser(data: CreateUserRequest): Promise<AuthUser> {
  return apiFetch<AuthUser>('/users', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

/** GET /api/users/:id */
export async function getUser(id: string): Promise<AuthUser> {
  return apiFetch<AuthUser>(`/users/${id}`);
}

/** PATCH /api/users/:id */
export async function updateUser(id: string, data: UpdateUserRequest): Promise<AuthUser> {
  return apiFetch<AuthUser>(`/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

/** DELETE /api/users/:id */
export async function deleteUser(id: string): Promise<void> {
  return apiFetch<void>(`/users/${id}`, { method: 'DELETE' });
}

/** PATCH /api/users/:id/password */
export async function resetUserPassword(
  id: string,
  password: ResetPasswordRequest['password'],
): Promise<void> {
  return apiFetch<void>(`/users/${id}/password`, {
    method: 'PATCH',
    body: JSON.stringify({ password } satisfies ResetPasswordRequest),
  });
}
