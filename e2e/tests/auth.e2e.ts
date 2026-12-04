import { test, expect, type Page } from '@playwright/test';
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
