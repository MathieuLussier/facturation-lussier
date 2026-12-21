import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD } from './helpers';

test('Rester connecté reprend la session après fermeture du même profil Chromium', async ({
  page, baseURL, launchOptions,
}) => {
  const profile = await mkdtemp(join(tmpdir(), 'session-83-'));
  // Conserver le lot des tests de connexion. Seul le profil persistant
  // nécessite le navigateur complet pour retrouver ses données sur disque.
  const open = () => chromium.launchPersistentContext(profile, {
    ...launchOptions, baseURL, channel: 'chromium',
  });
  let context = await open();
  const cookie = async () => (await context.cookies()).find((c) => c.name === 'refresh_token')!;
  try {
    const tab = await context.newPage();
    await tab.goto('/login');
    const remember = tab.getByRole('checkbox', { name: /Rester connecté/ });
    await expect(remember).not.toBeChecked();
    await tab.locator('#email').fill(ADMIN_EMAIL);
    await tab.locator('#password').fill(ADMIN_PASSWORD);
    await remember.check();
    await tab.getByRole('button', { name: 'Se connecter' }).click();
    await expect(tab.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    const original = await cookie();
    expect(original.httpOnly).toBe(true);
    expect(original.expires - Date.now() / 1000).toBeCloseTo(30 * 86400, -1);
    await context.close();

    context = await open();
    const resumed = await context.newPage();
    const renewal = resumed.waitForResponse('**/api/auth/refresh');
    await resumed.goto('/clients');
    expect((await renewal).status()).toBe(200);
    await expect(resumed.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    const rotated = await cookie();
    expect(rotated.value === original.value).toBe(false);
    // Chromium ajuste Expires selon l’écart avec la date de la réponse HTTP.
    expect(Math.abs(rotated.expires - original.expires)).toBeLessThan(2);

    await page.goto('/clients');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('checkbox', { name: /Rester connecté/ })).not.toBeChecked();

    const done = resumed.waitForResponse('**/api/auth/logout');
    await resumed.getByRole('button', { name: 'Déconnexion' }).click();
    expect((await done).status()).toBe(204);
    await resumed.goto('/clients');
    await expect(resumed).toHaveURL(/\/login$/);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('le choix reste modifiable à la demande du second facteur', async ({ page }) => {
  const choices: boolean[] = [];
  await page.route('**/api/auth/login', (route) => {
    const { rememberMe, code } = route.request().postDataJSON();
    choices.push(rememberMe === true);
    return route.fulfill({ status: 401, json: { code: code ? 'TOTP_INVALID' : 'TOTP_REQUIRED' } });
  });
  await page.goto('/login');
  await page.locator('#email').fill('fictif-83@example.invalid');
  await page.locator('#password').fill('Fictif-83');
  const remember = page.getByRole('checkbox', { name: /Rester connecté/ });
  await remember.check();
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.locator('#code').fill('123456');
  await expect(remember).toBeChecked();
  await remember.uncheck();
  await page.getByRole('button', { name: 'Vérifier' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(choices).toEqual([true, false]);
});
