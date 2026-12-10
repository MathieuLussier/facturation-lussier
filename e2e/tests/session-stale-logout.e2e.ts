import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, login } from './helpers';

const LOGOUT_URL = '**/api/auth/logout';
const WARNING = 'La révocation de la session côté serveur reste à confirmer.';
const isClients = (url: URL) => url.pathname === '/api/clients/directory';

for (const confirmed of [true, false]) {
  test(`la déconnexion de l’ancien onglet préserve la nouvelle session (${confirmed ? 'révocation confirmée' : 'hors ligne'})`, async ({
    page,
    context,
  }) => {
    await page.addInitScript(() => {
      let delayed = false;
      window.addEventListener('auth-test-delay', () => { delayed = true; });
      window.addEventListener('storage', (event) => {
        if (delayed && event.key === 'facturation.auth.logout') event.stopImmediatePropagation();
      }, true);
      document.addEventListener('visibilitychange', (event) => {
        if (delayed) event.stopImmediatePropagation();
      }, true);
    });
    await login(page);
    await page.evaluate(() => window.dispatchEvent(new Event('auth-test-delay')));

    // Une requête ordinaire est mise en attente pour constater le résultat
    // côté API. Le navigateur reste responsable de ses propres identifiants.
    let releaseClients!: () => void;
    const pendingClients = new Promise<void>((resolve) => { releaseClients = resolve; });
    try {
      if (confirmed) {
        await page.route(isClients, async (route) => {
          await pendingClients;
          await route.continue();
        });
        const request = page.waitForRequest((request) => isClients(new URL(request.url())));
        await page.getByRole('link', { name: 'Clients', exact: true }).first().click();
        await request;
      } else {
        await page.route(LOGOUT_URL, (route) => route.abort('internetdisconnected'));
      }

      const newer = await context.newPage();
      await login(newer);
      const readMarkers = () => newer.evaluate(() => ({
        shared: localStorage.getItem('facturation.auth.logout'),
        tab: sessionStorage.getItem('facturation.auth.resume'),
      }));
      const refreshCookie = async () =>
        (await context.cookies()).find((cookie) => cookie.name === 'refresh_token');
      const markers = await readMarkers();
      expect(markers.shared).toMatch(/:active$/);
      const cookie = await refreshCookie();
      expect(cookie).toBeDefined();
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();

      const logoutResponse = confirmed ? page.waitForResponse(LOGOUT_URL) : null;
      const logoutFailure = confirmed ? null : page.waitForEvent('requestfailed', (request) =>
        new URL(request.url()).pathname === '/api/auth/logout',
      );
      await page.getByRole('button', { name: 'Déconnexion' }).click();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);

      if (logoutResponse) {
        const result = await logoutResponse;
        expect(result.status()).toBe(204);
        expect(await result.request().headerValue('cookie')).toBeNull();
        await expect(page.getByRole('status')).toHaveCount(0);
        const oldResponse = page.waitForResponse((response) => isClients(new URL(response.url())));
        releaseClients();
        expect((await oldResponse).status()).toBe(401);
      } else {
        await logoutFailure;
        await expect(page.getByRole('status')).toContainText(WARNING);
        await page.reload();
        await expect(page.getByRole('status')).toContainText(WARNING);
      }

      expect(await readMarkers()).toEqual(markers);
      expect(await refreshCookie()).toEqual(cookie);
      const newResponse = newer.waitForResponse((response) => isClients(new URL(response.url())));
      await newer.getByRole('link', { name: 'Clients', exact: true }).first().click();
      expect((await newResponse).status()).toBe(200);
      await newer.reload();
      await expect(newer.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    } finally {
      releaseClients();
    }
  });
}
