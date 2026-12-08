import { test, expect, type Page } from '@playwright/test';
import { ADMIN_EMAIL, login } from './helpers';

const UNKNOWN_EMAIL = 'compte-inexistant@example.invalid';

// Le démarrage de ces scénarios se fait dans un contexte neuf, sans cookie.
async function stubInitialMissingSession(page: Page) {
  await page.route('**/api/auth/refresh', (route) => route.fulfill({ status: 401 }), { times: 1 });
}

async function fillLogin(page: Page, email = UNKNOWN_EMAIL) {
  await stubInitialMissingSession(page);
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


test('plusieurs onglets partagent la session et reflètent sa déconnexion confirmée', async ({
  page,
  context,
}) => {
  await stubInitialMissingSession(page);
  await login(page);
  const first = await context.newPage();
  const second = await context.newPage();
  await Promise.all([first.goto('/clients'), second.goto('/clients')]);
  await expect(first.getByRole('button', { name: 'Déconnexion' })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Déconnexion' })).toBeVisible();

  const confirmation = first.waitForResponse((response) =>
    response.url().endsWith('/api/auth/logout') && response.request().method() === 'POST',
  );
  await first.getByRole('button', { name: 'Déconnexion' }).click();
  expect((await confirmation).status()).toBe(204);
  await Promise.all([page, first, second].map(async (tab) => {
    await expect(tab).toHaveURL(/\/login/);
    await expect(tab.getByText('La révocation de la session', { exact: false })).toHaveCount(0);
  }));
});

test('une déconnexion hors ligne reste locale après rechargement', async ({ page }) => {
  await stubInitialMissingSession(page);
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
  await stubInitialMissingSession(page);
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
    await stubInitialMissingSession(member);
    await member.goto('/login');
    await member.locator('#email').fill(email);
    await member.locator('#password').fill(password);
    await member.getByRole('button', { name: 'Se connecter' }).click();
    await expect(member.getByRole('button', { name: 'Déconnexion' })).toBeVisible();

    await page.getByRole('link', { name: 'Utilisateurs' }).click();
    await page.getByRole('listitem').filter({ hasText: email })
      .getByRole('button', { name: 'Mot de passe' }).click();
    await page.getByLabel('Nouveau mot de passe').fill('Fictif-Apres-48!');
    await page.getByRole('button', { name: 'Réinitialiser', exact: true }).click();
    await expect(page.getByText('Mot de passe réinitialisé', { exact: true })).toBeVisible();

    await member.reload();
    await expect(member).toHaveURL(/\/login/);
    await expect(page).toHaveURL(/\/users/);
  } finally {
    await memberContext.close();
    await page.request.delete(`/api/users/${id}`, { headers });
  }
});
