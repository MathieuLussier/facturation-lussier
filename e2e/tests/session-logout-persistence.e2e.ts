import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, login } from './helpers';

test.use({ channel: 'chromium' });

const LOGOUT_URL = '**/api/auth/logout';
const HOME_STATS_URL = '**/api/invoices/stats';
const WARNING = 'La révocation de la session côté serveur reste à confirmer.';
const HISTORY_MARKER = 'facturation.auth.logoutUnconfirmed';
const SHARED_MARKER = 'facturation.auth.logout';

test('exige une connexion explicite après une déconnexion dont le marqueur local échoue', async ({
  page,
  context,
}) => {
  await context.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    let failPrimary = false;
    let failTab = false;
    document.addEventListener('auth-test-storage-failure', (event) => {
      failPrimary = true;
      failTab = (event as CustomEvent<boolean>).detail;
    });
    Storage.prototype.setItem = function (key, value) {
      if ((failPrimary && this === window.localStorage && key === 'facturation.auth.logout') ||
          (failTab && this === window.sessionStorage && key === 'facturation.auth.resume')) {
        throw new DOMException('Écriture de test refusée', 'QuotaExceededError');
      }
      return setItem.call(this, key, value);
    };
  });

  // Le cookie de la session n'est jamais modifié par le réseau durant la déconnexion.
  await page.route(LOGOUT_URL, (route) => route.abort('internetdisconnected'));
  let renewals = 0;
  context.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/refresh') renewals += 1;
  });

  // La première déconnexion est simulée hors ligne. Les reconnexions et la
  // révocation confirmée utilisent ensuite l’API de la suite.
  await page.route('**/api/auth/login', (route) => route.fulfill({
    headers: { 'Set-Cookie': 'refresh_token=session-fictive; Path=/; HttpOnly; SameSite=Lax' },
    json: { accessToken: 'acces-fictif-persistence', expiresInSec: 3600 },
  }), { times: 1 });
  await page.route('**/api/auth/me', (route) => route.fulfill({
    json: { id: 'compte-fictif-persistence', email: ADMIN_EMAIL, name: 'Compte fictif', role: 'ADMIN' },
  }), { times: 1 });
  await page.route(HOME_STATS_URL, (route) => route.fulfill({ json: { countByStatus: {}, recent: [] } }));
  await login(page);
  const otherTab = await context.newPage();
  await otherTab.route('**/login', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Onglet de fixture</title>',
  }));
  await otherTab.goto('/login');

  for (const failTab of [false, true]) {
    await test.step(failTab ? 'les deux écritures échouent' : 'le marqueur de secours reste disponible', async () => {
      const refreshCookie = async () =>
        (await context.cookies()).find((cookie) => cookie.name === 'refresh_token');
      const cookie = await refreshCookie();
      expect(cookie).toBeDefined();
      const originalRenewals = renewals;
      const index = await page.evaluate(() => history.state.idx);

      await page.evaluate((detail) =>
        document.dispatchEvent(new CustomEvent('auth-test-storage-failure', { detail })), failTab);
      await page.getByRole('button', { name: 'Déconnexion' }).click();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByRole('status')).toContainText(WARNING);
      expect(await page.evaluate(() => history.state.idx)).toBe(index);
      expect(await refreshCookie()).toEqual(cookie);

      // Les écritures redeviennent possibles dès le rechargement.
      await page.reload();
      await expect(page.getByRole('status')).toContainText(WARNING);

      // Un autre onglet publie une génération fictive et Chromium transmet
      // la notification de stockage sans aucune nouvelle authentification.
      const externalSession = `connexion-externe-fictive-${failTab}:active`;
      await page.evaluate((key) => {
        window.addEventListener('storage', (event) => {
          if (event.key === key) document.documentElement.dataset.externalSession = event.newValue ?? '';
        });
      }, SHARED_MARKER);
      await otherTab.evaluate(({ key, marker }) => localStorage.setItem(key, marker), {
        key: SHARED_MARKER, marker: externalSession,
      });
      await expect(page.locator('html')).toHaveAttribute('data-external-session', externalSession);
      await expect(page.getByRole('status')).toContainText(WARNING);
      if (!failTab) await page.goto('/clients');
      else await page.reload();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByRole('status')).toContainText(WARNING);
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
      expect(renewals).toBe(originalRenewals);
      expect(await refreshCookie()).toEqual(cookie);

      if (!failTab) await page.unroute(HOME_STATS_URL);
      await page.locator('#email').fill(ADMIN_EMAIL);
      await page.locator('#password').fill(ADMIN_PASSWORD);
      await page.getByRole('button', { name: 'Se connecter' }).click();
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
      await expect(page.getByRole('status')).toHaveCount(0);
      expect(await page.evaluate((key) => history.state[key], HISTORY_MARKER)).toBeUndefined();
    });
  }

  await test.step('la réponse de révocation efface le marqueur de secours', async () => {
    await page.unroute(LOGOUT_URL);
    let releaseLogout!: () => void;
    const pendingLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
    await page.route(LOGOUT_URL, async (route) => {
      await pendingLogout;
      await route.continue();
    });

    const originalRenewals = renewals;
    await page.evaluate(() =>
      document.dispatchEvent(new CustomEvent('auth-test-storage-failure', { detail: true })),
    );
    try {
      await page.getByRole('button', { name: 'Déconnexion' }).click();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByRole('status')).toContainText(WARNING);
      expect(await page.evaluate((key) => history.state[key], HISTORY_MARKER)).toBeDefined();

      const response = page.waitForResponse(LOGOUT_URL);
      releaseLogout();
      expect((await response).status()).toBe(204);
      await expect(page.getByRole('status')).toHaveCount(0);
      expect(await page.evaluate((key) => history.state[key], HISTORY_MARKER)).toBeUndefined();

      await page.reload();
      await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
      await expect(page.getByRole('status')).toHaveCount(0);
      expect(renewals).toBe(originalRenewals);
    } finally {
      releaseLogout();
    }
  });
});
