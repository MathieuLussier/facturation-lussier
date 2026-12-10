import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, login } from './helpers';

test.use({ channel: 'chromium' });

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
  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'));
  let renewals = 0;
  context.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/refresh') renewals += 1;
  });

  await login(page);
  for (const failTab of [false, true]) {
    await test.step(failTab ? 'les deux écritures échouent' : 'le marqueur de secours reste disponible', async () => {
      const refreshCookie = async () =>
        (await context.cookies()).find((cookie) => cookie.name === 'refresh_token');
      const cookie = await refreshCookie();
      expect(cookie).toBeDefined();
      const originalRenewals = renewals;

      await page.evaluate((detail) =>
        document.dispatchEvent(new CustomEvent('auth-test-storage-failure', { detail })), failTab);
      await page.getByRole('button', { name: 'Déconnexion' }).click();
      await expect(page).toHaveURL(/\/login$/);
      const warning = 'La révocation de la session côté serveur reste à confirmer.';
      await expect(page.getByRole('status')).toContainText(warning);
      expect(await refreshCookie()).toEqual(cookie);

      // Les écritures redeviennent possibles dès le rechargement.
      await page.reload();
      if (!failTab) await expect(page.getByRole('status')).toContainText(warning);
      await page.goto('/clients');
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
      expect(renewals).toBe(originalRenewals);
      expect(await refreshCookie()).toEqual(cookie);

      await login(page);
      await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
      await expect(page.getByRole('status')).toHaveCount(0);
    });
  }
});
