import type { AuthTokens } from '@facturation/core';
import { expect, test as base, type BrowserContext, type Page, type Route } from '@playwright/test';

export const ADMIN_EMAIL = process.env.E2E_EMAIL ?? 'admin@facturation.local';
export const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? 'Admin1234!';
export const MOCK_RESUME_PROOF = 'a'.repeat(43);

/** État d’entrée pour les scénarios dont les routes d’authentification sont simulées. */
export async function mockBrowserResume(context: BrowserContext, baseURL: string): Promise<void> {
  await context.addInitScript(({ origin, proof }) => {
    if (location.origin === origin) {
      const key = 'facturation.auth.logout';
      const marker = `fixture:active:${proof}`;
      if (localStorage.getItem(key) === null) localStorage.setItem(key, marker);
      const tabKey = 'facturation.auth.resume';
      if (localStorage.getItem(key) === marker && sessionStorage.getItem(tabKey) === null) {
        sessionStorage.setItem(tabKey, 'resume:fixture');
      }
    }
  }, { origin: new URL(baseURL).origin, proof: MOCK_RESUME_PROOF });
}

/** Se connecte via le formulaire et attend d'être authentifié (hors /login). */
export async function login(page: Page): Promise<void> {
  await page.goto('/login');
  await page.locator('#email').fill(ADMIN_EMAIL);
  await page.locator('#password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: /Se connecter/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole('navigation').first()).toBeVisible();
}

type AuthenticatedSession = {
  page: Page;
  headers: { Authorization: string };
};

/** Réserve une session réelle aux scénarios métier d'un même fichier. */
export function testWithAuthenticatedSession() {
  let session: AuthenticatedSession;
  let sessionPage: Page | undefined;
  const test = base.extend<{ authenticatedSession: AuthenticatedSession }>({
    authenticatedSession: async ({}, use) => {
      const { page } = session;
      // Remonte les écrans métier via le routeur sans recharger l'application.
      await page.getByRole('navigation').first().getByRole('link', { name: 'Accueil' }).click();
      await expect(page).toHaveURL('/');
      try {
        await use(session);
      } finally {
        await page.unrouteAll({ behavior: 'wait' });
      }
    },
  });

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    sessionPage = page;
    const refreshUrl = '**/api/auth/refresh';
    // L'amorçage du formulaire n'a encore aucun cookie à renouveler.
    // Une fois la session ouverte, le navigateur renouvelle normalement.
    const skipAnonymousRefresh = async (route: Route) => {
      if (await route.request().headerValue('cookie')) return route.fallback();
      await route.abort();
    };
    await page.route(refreshUrl, skipAnonymousRefresh, { times: 1 });
    try {
      const [response] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname === '/api/auth/login',
        ),
        login(page),
      ]);
      expect(response.status()).toBe(200);
      const { accessToken } = (await response.json()) as AuthTokens;
      session = { page, headers: { Authorization: `Bearer ${accessToken}` } };
    } finally {
      await page.unroute(refreshUrl, skipAnonymousRefresh);
    }
  });

  test.afterAll(async () => {
    await sessionPage?.close();
  });

  return test;
}
