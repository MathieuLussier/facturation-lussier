import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, login } from './helpers';

test.use({ channel: 'chromium', timezoneId: 'America/Toronto' });

test('saisir et corriger un achat, puis le retrouver par date du reçu', async ({ page }) => {
  const supplier = `Station fictive ${randomUUID()}`;
  expect((await page.request.get('/api/purchases')).status()).toBe(401);
  await login(page);
  await page.getByRole('link', { name: 'Achats', exact: true }).click();
  await page.getByRole('button', { name: 'Nouvelle dépense' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Date du reçu').fill('2031-10-31');
  await form.getByLabel('Fournisseur').fill(supplier);
  await form.getByLabel('Description').fill('Carburant pour le camion fictif');
  await form.getByLabel('Montant avant taxes').fill('80,00');
  await form.getByLabel('TPS saisie').fill('4,01');
  await form.getByLabel('TVQ saisie').fill('7,98');
  await form.getByLabel('Total du reçu').fill('91,99');
  await form.getByLabel('Référence du reçu').fill('RECU-FICTIF-24');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(form).toHaveCount(0);
  const filterPeriod = async (from: string, to: string) => {
    await page.getByLabel('Du', { exact: true }).fill(from);
    await page.getByLabel('Au', { exact: true }).fill(to);
    const listed = page.waitForResponse((resp) => {
      const url = new URL(resp.url());
      return (
        url.pathname === '/api/purchases' &&
        url.searchParams.get('from') === from &&
        url.searchParams.get('to') === to &&
        resp.status() === 200
      );
    });
    await page.getByRole('button', { name: 'Filtrer' }).click();
    await listed;
  };

  await filterPeriod('2031-10-31', '2031-10-31');
  const card = page.getByRole('article', { name: supplier });
  await expect(card.getByText('Non confirmé', { exact: true })).toHaveCount(2);
  await filterPeriod('2031-11-01', '2031-11-30');
  await expect(card).toHaveCount(0);
  await filterPeriod('2031-10-01', '2031-10-31');
  await card.getByRole('button', { name: 'Modifier' }).click();
  await expect(form.getByLabel('TPS saisie')).toHaveValue('4.01');
  await expect(form.getByLabel('TVQ saisie')).toHaveValue('7.98');
  await expect(form.getByLabel('Crédit de TPS déclaré')).toBeEmpty();
  await form.getByLabel('Date du reçu').fill('2031-11-01');
  await form.getByLabel('Crédit de TPS déclaré').fill('1,02');
  await form.getByLabel('TVQ saisie').fill('7,99');
  await form.getByLabel('Total du reçu').fill('92,00');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(form).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await page.reload();
  await filterPeriod('2031-11-01', '2031-11-30');
  await card.getByRole('button', { name: 'Modifier' }).click();
  await expect(form.getByLabel('Date du reçu')).toHaveValue('2031-11-01');
  await expect(form.getByLabel('Description')).toHaveValue('Carburant pour le camion fictif');
  await expect(form.getByLabel('Montant avant taxes')).toHaveValue('80.00');
  await expect(form.getByLabel('TPS saisie')).toHaveValue('4.01');
  await expect(form.getByLabel('TVQ saisie')).toHaveValue('7.99');
  await expect(form.getByLabel('Total du reçu')).toHaveValue('92.00');
  await expect(form.getByLabel('Crédit de TPS déclaré')).toHaveValue('1.02');
  await expect(form.getByLabel('Crédit de TVQ déclaré')).toBeEmpty();
  await expect(form.getByLabel('Référence du reçu')).toHaveValue('RECU-FICTIF-24');
  await form.getByLabel('Crédit de TPS déclaré').fill('');
  await form.getByLabel('Crédit de TVQ déclaré').fill('0');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(form).toHaveCount(0);
  await card.getByRole('button', { name: 'Modifier' }).click();
  await expect(form.getByLabel('Crédit de TPS déclaré')).toBeEmpty();
  await expect(form.getByLabel('Crédit de TVQ déclaré')).toHaveValue('0.00');
});

test('le registre conserve les champs facultatifs et refuse les corrections invalides', async ({
  request,
}) => {
  const loginResponse = await request.post('/api/auth/login', {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(loginResponse.status()).toBe(200);
  const { accessToken } = await loginResponse.json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const input = {
    date: '2032-02-29',
    supplier: 'Atelier fictif',
    description: 'Réparation fictive',
    subtotalCents: 10304,
    gstCents: 502,
    qstCents: 987,
    totalCents: 11793,
    declaredQstCreditCents: 645,
  };
  const created = await request.post('/api/purchases', { headers, data: input });
  expect(created.status()).toBe(201);
  const purchase = await created.json();
  expect(purchase).toMatchObject({ ...input, declaredGstCreditCents: null, receiptRef: null });
  const path = `/api/purchases/${purchase.id}`;
  for (const invalid of [{ date: '2032-02-30' }, { gstCents: null }, { qstCents: 1.25 }]) {
    expect((await request.patch(path, { headers, data: invalid })).status()).toBe(400);
  }
  const query = await request.get('/api/purchases?from=2032-02-29&to=2032-02-29', { headers });
  expect(query.status()).toBe(200);
  expect((await query.json()).items).toContainEqual(purchase);
  expect(
    (await request.get('/api/purchases?from=2032-03-01&to=2032-02-29', { headers })).status(),
  ).toBe(400);
});
