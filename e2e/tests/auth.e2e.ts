import { test, expect, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { ADMIN_EMAIL, login } from './helpers';

const UNKNOWN_EMAIL = 'compte-inexistant@example.invalid';

async function fillLogin(page: Page, email = UNKNOWN_EMAIL) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill('mauvais-mot-de-passe');
}

for (const [description, email] of [
  ['un mauvais mot de passe', ADMIN_EMAIL],
  ['une adresse inconnue', UNKNOWN_EMAIL],
] as const) {
  test(`affiche le même refus de connexion pour ${description}`, async ({ page }) => {
    await fillLogin(page, email);
    await page.getByRole('button', { name: 'Se connecter' }).click();
    await expect(page.getByRole('alert')).toHaveText(
      'Identifiants incorrects. Vérifiez votre adresse e-mail et votre mot de passe.',
    );
    await expect(page).toHaveURL(/\/login/);
  });
}

test('invite à vérifier sa connexion Internet puis à réessayer hors ligne', async ({
  page,
  context,
}) => {
  await fillLogin(page);
  await context.setOffline(true);

  const submit = page.getByRole('button', { name: 'Se connecter' });
  await submit.click();
  await expect(page.getByRole('alert')).toHaveText(
    'Connexion réseau indisponible. Vérifiez votre connexion Internet et réessayez.',
  );
  await expect(submit).toBeEnabled();
  await expect(page).toHaveURL(/\/login/);
});

test('invite à réessayer plus tard en cas d’erreur serveur', async ({ page }) => {
  await page.route('**/api/auth/login', (route) =>
    route.fulfill({ status: 500, json: { message: 'Détail interne fictif' } }),
  );
  await fillLogin(page);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page.getByRole('alert')).toHaveText(
    'Le serveur rencontre un problème. Réessayez dans quelques instants.',
  );
  await expect(page).toHaveURL(/\/login/);
});

test('connexion réussie mène au tableau de bord', async ({ page }) => {
  await login(page);
  await expect(page).not.toHaveURL(/\/login/);
});

test('une route protégée redirige vers /login sans session', async ({ page }) => {
  await page.goto('/clients');
  await expect(page).toHaveURL(/\/login/);
});


test('les onglets écartent l’ancienne identité et les requêtes après reconnexion', async ({
  page,
  context,
}) => {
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

  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const email = `issue48-generation-${Date.now()}@example.test`;
  const password = 'Fictif-Generation-48!';
  const fixture = await page.request.post('/api/users', {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: { email, password, role: 'MEMBER', name: 'Compte fictif de reconnexion' },
  });
  expect(fixture.status()).toBe(201);
  const { id } = await fixture.json();
  const db = new PrismaClient();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const notificationsOnly = await context.newPage();
    const signingOut = await context.newPage();
    await Promise.all([notificationsOnly.goto('/'), signingOut.goto('/')]);
    await expect(notificationsOnly.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    await expect(signingOut.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    for (const tab of [page, notificationsOnly]) {
      await tab.evaluate(() => window.dispatchEvent(new Event('auth-test-delay')));
    }

    let clientsRequests = 0;
    let renewals = 0;
    const isClients = (url: URL) => url.pathname === '/api/clients/directory';
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/auth/refresh') renewals += 1;
    });
    await page.route(isClients, async (route) => {
      clientsRequests += 1;
      await held;
      await route.continue();
    });
    const pendingRequest = page.waitForRequest((request) => isClients(new URL(request.url())));
    await page.getByRole('link', { name: 'Clients', exact: true }).first().click();
    await pendingRequest;

    const logoutResponse = signingOut.waitForResponse('**/api/auth/logout');
    await signingOut.getByRole('button', { name: 'Déconnexion' }).click();
    expect((await logoutResponse).status()).toBe(204);
    await expect(signingOut).toHaveURL(/\/login/);
    const logoutNotification = await signingOut.evaluate(() =>
      localStorage.getItem('facturation.auth.logout'),
    );
    expect(logoutNotification).toMatch(/:(confirmed|unconfirmed)$/);
    await signingOut.locator('#email').fill(email);
    await signingOut.locator('#password').fill(password);
    await signingOut.getByRole('button', { name: 'Se connecter' }).click();
    await expect(signingOut.getByText(email, { exact: true })).toBeVisible();

    await expect(notificationsOnly.getByText(ADMIN_EMAIL, { exact: true })).toBeVisible();
    await notificationsOnly.evaluate((newValue) => {
      window.dispatchEvent(new Event('auth-test-resume'));
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'facturation.auth.logout',
        newValue,
        storageArea: window.localStorage,
      }));
    }, logoutNotification);
    await expect(notificationsOnly).toHaveURL(/\/login/);
    await expect(notificationsOnly.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);

    const originalRequests = clientsRequests;
    expect(originalRequests).toBeGreaterThan(0);
    const delayedResponse = page.waitForResponse((response) => isClients(new URL(response.url())));
    release();
    expect((await delayedResponse).status()).toBe(401);
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText(ADMIN_EMAIL, { exact: true })).toHaveCount(0);
    expect(clientsRequests).toBe(originalRequests);
    expect(renewals).toBe(0);
    await expect(signingOut.getByText(email, { exact: true })).toBeVisible();
  } finally {
    release();
    await db.user.delete({ where: { id } });
    await db.$disconnect();
  }
});

test('une déconnexion hors ligne reste locale après rechargement', async ({ page }) => {
  await login(page);
  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'));

  await page.getByRole('button', { name: 'Déconnexion' }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('status')).toContainText('La révocation de la session côté serveur reste à confirmer.');

  await page.goto('/clients');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('status')).toContainText('La révocation de la session côté serveur reste à confirmer.');
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});

test('la réinitialisation depuis Utilisateurs coupe une session ouverte dans un autre navigateur', async ({
  page,
  browser,
  baseURL,
}) => {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const email = `issue48-web-${Date.now()}@example.test`;
  const password = 'Fictif-Avant-48!';
  const fixture = await page.request.post('/api/users', {
    headers,
    data: { email, password, role: 'MEMBER', name: 'Compte fictif #48' },
  });
  expect(fixture.status()).toBe(201);
  const { id } = await fixture.json();
  const memberContext = await browser.newContext({ baseURL });
  try {
    const member = await memberContext.newPage();
    await member.goto('/login');
    await member.locator('#email').fill(email);
    await member.locator('#password').fill(password);
    await member.getByRole('checkbox', { name: /Rester connecté/ }).check();
    await member.getByRole('button', { name: 'Se connecter' }).click();
    await expect(member.getByRole('button', { name: 'Déconnexion' })).toBeVisible();

    await page.getByRole('link', { name: 'Utilisateurs' }).click();
    await page.getByRole('listitem').filter({ hasText: email })
      .getByRole('button', { name: 'Mot de passe' }).click();
    await page.getByLabel('Nouveau mot de passe').fill('Fictif-Apres-48!');
    const resetResponse = page.waitForResponse((response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname.endsWith('/password'),
    );
    await page.getByRole('button', { name: 'Réinitialiser', exact: true }).click();
    expect((await resetResponse).status()).toBe(204);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const renewal = member.waitForResponse('**/api/auth/refresh');
    await member.reload();
    expect((await renewal).status()).toBe(401);
    await expect(member).toHaveURL(/\/login/);
    await expect(page).toHaveURL(/\/users/);
  } finally {
    await memberContext.close();
    await page.request.delete(`/api/users/${id}`, { headers });
  }
});

for (const [format, valid] of [['ASCII', 'a'.repeat(72)], ['Unicode', 'é'.repeat(36)]]) {
  test(`réinitialisation : limite UTF-8 du formulaire en ${format}`, async ({ page }) => {
    let submissions = 0;
    await page.route('**/api/auth/password-reset/confirm', async (route) => {
      submissions++;
      expect(route.request().postDataJSON().password).toBe(valid);
      await route.fulfill({ status: 204 });
    });
    await page.goto('/reinitialisation#lien-fictif');
    const password = page.getByLabel(/Nouveau mot de passe/);
    const submit = page.getByRole('button', { name: 'Confirmer le changement' });
    await password.fill(valid + 'a');
    await submit.click();
    await expect(page.getByRole('alert')).toHaveText('Le nouveau mot de passe doit contenir au maximum 72 octets UTF-8.');
    expect(submissions).toBe(0);
    await password.fill(valid);
    await submit.click();
    await expect(page.getByText('Mot de passe modifié. Connectez-vous de nouveau.')).toBeVisible();
    expect(submissions).toBe(1);
  });
}

test('réinitialisation : un second lien dans le même onglet rétablit le formulaire', async ({ page }) => {
  const received: string[] = [];
  await page.route('**/api/auth/password-reset/confirm', async (route) => {
    received.push(route.request().postDataJSON().token);
    await route.fulfill({ status: 204 });
  });
  const first = 'premier-lien-fictif';
  const second = 'second-lien-fictif';
  await page.goto('/reinitialisation#' + first);
  const password = page.getByLabel(/Nouveau mot de passe/);
  const submit = page.getByRole('button', { name: 'Confirmer le changement' });
  const success = page.getByText('Mot de passe modifié. Connectez-vous de nouveau.');
  await expect(page).toHaveURL(/\/reinitialisation$/);
  await password.fill('Premier-fictif');
  await submit.click();
  await expect(success).toBeVisible();

  const documentBefore = await page.evaluateHandle(() => document);
  await page.goto('/reinitialisation#' + second);
  expect(await documentBefore.evaluate((before) => before === document)).toBe(true);
  await expect(page).toHaveURL(/\/reinitialisation$/);
  await expect(success).toBeHidden();
  await expect(password).toHaveValue('');
  expect(received).toEqual([first]);
  await password.fill('Second-fictif');
  await submit.click();
  await expect(success).toBeVisible();
  expect(received).toEqual([first, second]);
});
