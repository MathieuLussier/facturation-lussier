import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { hash } from 'bcrypt';
import { ADMIN_EMAIL, login } from './helpers';

const LOGOUT_URL = '**/api/auth/logout';
const SHARED_MARKER = 'facturation.auth.logout';
const WARNING = 'La révocation de la session côté serveur reste à confirmer.';
const isClients = (url: URL) => url.pathname === '/api/clients/directory';

test('la déconnexion d’un ancien onglet préserve la nouvelle session', async ({ page, context }) => {
  await context.addInitScript(() => {
    let delayed = false;
    window.addEventListener('auth-test-delay', () => { delayed = true; });
    window.addEventListener('auth-test-resume', () => { delayed = false; });
    window.addEventListener('storage', (event) => {
      if (delayed && event.key === 'facturation.auth.logout') event.stopImmediatePropagation();
    }, true);
    document.addEventListener('visibilitychange', (event) => {
      if (delayed) event.stopImmediatePropagation();
    }, true);
  });

  await login(page);
  const offline = await context.newPage();
  await offline.goto('/');
  await expect(offline.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
  const invalidated = await context.newPage();
  await invalidated.goto('/');
  await expect(invalidated.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
  for (const olderTab of [page, offline, invalidated]) {
    await olderTab.evaluate(() => window.dispatchEvent(new Event('auth-test-delay')));
  }

  // Le navigateur émet une requête Clients ordinaire avant la déconnexion.
  let releaseClients!: () => void;
  const pendingClients = new Promise<void>((resolve) => { releaseClients = resolve; });
  try {
    await page.route(isClients, async (route) => {
      await pendingClients;
      await route.continue();
    });
    const request = page.waitForRequest((request) => isClients(new URL(request.url())));
    await page.getByRole('link', { name: 'Clients', exact: true }).first().click();
    await request;

    const newer = await context.newPage();
    await login(newer);
    const readMarkers = () => newer.evaluate(() => ({
      shared: localStorage.getItem('facturation.auth.logout'),
      tab: sessionStorage.getItem('facturation.auth.resume'),
    }));
    const refreshCookie = async () =>
      (await context.cookies()).find((cookie) => cookie.name === 'refresh_token');
    const markers = await readMarkers();
    expect(markers.shared).toMatch(/:active:[A-Za-z0-9_-]{43}$/);
    const cookie = await refreshCookie();
    expect(cookie).toBeDefined();

    let unexpectedLogoutRequests = 0;
    await test.step('clic sur le bouton encore affiché après invalidation de son identité', async () => {
      await invalidated.route(/\/api\/auth\/logout(?:\/session)?$/, (route) => {
        unexpectedLogoutRequests += 1;
        return route.abort();
      });
      const clickDelivered = await invalidated.getByRole('button', { name: 'Déconnexion' }).evaluate((button, key) => {
        let clicked = false;
        button.addEventListener('click', () => { clicked = true; }, { once: true });
        window.dispatchEvent(new Event('auth-test-resume'));
        window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
        // Le clic suit la notification dans le même tour, avant le retrait du bouton.
        if (button.isConnected) (button as HTMLButtonElement).click();
        return clicked;
      }, SHARED_MARKER);
      expect(clickDelivered).toBe(true);
      await expect(invalidated).toHaveURL(/\/login$/);
      await expect(invalidated.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
      expect(await readMarkers()).toEqual(markers);
      expect(await refreshCookie()).toEqual(cookie);
    });

    await test.step('échec réseau dans le premier ancien onglet', async () => {
      await expect(offline.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
      await offline.route(LOGOUT_URL, (route) => route.abort('internetdisconnected'));
      const failure = offline.waitForEvent('requestfailed', (request) =>
        new URL(request.url()).pathname === '/api/auth/logout',
      );
      await offline.getByRole('button', { name: 'Déconnexion' }).click();
      await failure;
      await expect(offline).toHaveURL(/\/login$/);
      await expect(offline.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
      await expect(offline.getByRole('status')).toContainText(WARNING);
      await offline.reload();
      await expect(offline.getByRole('status')).toContainText(WARNING);
      expect(await readMarkers()).toEqual(markers);
      expect(await refreshCookie()).toEqual(cookie);
    });

    await test.step('révocation confirmée depuis l’autre ancien onglet', async () => {
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
      const logoutResponse = page.waitForResponse(LOGOUT_URL);
      await page.getByRole('button', { name: 'Déconnexion' }).click();
      const result = await logoutResponse;
      expect(result.status()).toBe(204);
      expect(await result.request().headerValue('cookie')).toBeNull();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
      await expect(page.getByRole('status')).toHaveCount(0);

      const oldResponse = page.waitForResponse((response) => isClients(new URL(response.url())));
      releaseClients();
      expect((await oldResponse).status()).toBe(401);
      expect(await readMarkers()).toEqual(markers);
      expect(await refreshCookie()).toEqual(cookie);
    });

    const newResponse = newer.waitForResponse((response) => isClients(new URL(response.url())));
    await newer.getByRole('link', { name: 'Clients', exact: true }).first().click();
    expect((await newResponse).status()).toBe(200);
    await newer.reload();
    await expect(newer.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    expect(unexpectedLogoutRequests).toBe(0);

    await test.step('un stockage d’onglet indisponible exige de se connecter', async () => {
      const unavailable = await context.newPage();
      let renewals = 0;
      await unavailable.route('**/api/auth/refresh', (route) => { renewals += 1; return route.abort(); });
      await unavailable.addInitScript(() => {
        Object.defineProperty(window, 'sessionStorage', {
          get: () => { throw new DOMException('Stockage fictif indisponible', 'SecurityError'); },
        });
      });
      await unavailable.goto('/clients');
      await expect(unavailable).toHaveURL(/\/login$/);
      await expect(unavailable.getByRole('button', { name: 'Se connecter' })).toBeVisible();
      expect(renewals).toBe(0);
      await unavailable.close();
    });

    await test.step('une connexion dont le marqueur reste ancien ne peut pas changer l’identité d’un autre onglet', async () => {
      const db = new PrismaClient();
      const id = randomUUID();
      const email = `${id}@example.test`;
      const password = 'Connexion-fictive-48!';
      try {
        await db.user.create({ data: { id, email, name: 'Compte fictif indépendant', passwordHash: await hash(password, 4) } });
        const replacement = await context.newPage();
        await replacement.addInitScript((key) => {
          sessionStorage.setItem('facturation.auth.resume', 'reconnect');
          const setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (name, value) {
            if (this === localStorage && name === key) {
              document.documentElement.dataset.sharedWriteDenied = 'true';
              throw new DOMException('Écriture fictive refusée', 'QuotaExceededError');
            }
            return setItem.call(this, name, value);
          };
        }, SHARED_MARKER);
        await replacement.goto('/login');
        await replacement.locator('#email').fill(email);
        await replacement.locator('#password').fill(password);
        await replacement.getByRole('button', { name: 'Se connecter' }).click();
        await expect(replacement.getByText(email, { exact: true })).toBeVisible();
        await expect(replacement.locator('html')).toHaveAttribute('data-shared-write-denied', 'true');
        expect((await readMarkers()).shared).toEqual(markers.shared);

        const resumed = newer.waitForResponse('**/api/auth/refresh');
        await newer.reload();
        expect((await resumed).status()).toBe(401);
        await expect(newer).toHaveURL(/\/login$/);
        await expect(newer.getByText(email, { exact: true })).toHaveCount(0);
        await expect(newer.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);

        const stillAuthorized = replacement.waitForResponse((response) => isClients(new URL(response.url())));
        await replacement.getByRole('link', { name: 'Clients', exact: true }).first().click();
        expect((await stillAuthorized).status()).toBe(200);
      } finally {
        await db.user.deleteMany({ where: { id } });
        await db.$disconnect();
      }
    });
  } finally {
    releaseClients();
  }
});
