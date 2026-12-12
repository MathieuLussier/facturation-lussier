import { expect, test } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import type { AuthTokens } from '@facturation/core';
import { ADMIN_EMAIL, login } from './helpers';

test('sans Web Locks, chaque onglet reprend la session par une connexion explicite', async ({
  page,
  context,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  });
  let renewals = 0;
  context.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/refresh') renewals += 1;
  });

  await page.clock.install();
  const firstLogin = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken, expiresInSec } = (await (await firstLogin).json()) as AuthTokens;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const email = `issue48-sans-verrou-${Date.now()}@example.test`;
  const password = 'Fictif-Sans-Verrou-48!';
  const fixture = await page.request.post('/api/users', {
    headers,
    data: { email, password, role: 'MEMBER', name: 'Compte fictif sans Web Locks' },
  });
  expect(fixture.status()).toBe(201);
  const { id } = (await fixture.json()) as { id: string };
  const db = new PrismaClient();

  try {
    const second = await context.newPage();
    await second.goto('/clients');
    await expect(second).toHaveURL(/\/login$/);
    await expect(second.getByText('Le renouvellement automatique est indisponible', { exact: false }))
      .toBeVisible();

    // Déclenche l'échéance du minuteur navigateur sans modifier l'horloge serveur.
    await page.clock.fastForward((Math.max(expiresInSec - 60, 10) + 1) * 1000);
    const directory = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/clients/directory',
    );
    await page.getByRole('link', { name: 'Clients', exact: true }).first().click();
    expect((await directory).status()).toBe(200);
    await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    expect(renewals).toBe(0);

    await second.locator('#email').fill(email);
    await second.locator('#password').fill(password);
    const secondLogin = second.waitForResponse('**/api/auth/login');
    await second.getByRole('button', { name: 'Se connecter' }).click();
    const { accessToken: secondAccess } = (await (await secondLogin).json()) as AuthTokens;
    await expect(second.getByText(email, { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);

    const logout = second.waitForResponse('**/api/auth/logout');
    await second.getByRole('button', { name: 'Déconnexion' }).click();
    expect((await logout).status()).toBe(204);
    await expect(second).toHaveURL(/\/login$/);
    await expect(second.getByRole('status')).toHaveCount(0);
    expect((await second.request.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${secondAccess}` },
    })).status()).toBe(401);
    expect(renewals).toBe(0);
  } finally {
    await db.user.delete({ where: { id } });
    await db.$disconnect();
  }
});
