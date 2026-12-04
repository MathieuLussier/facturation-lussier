import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { quebecCivilDay, type AuthTokens, type Client, type Invoice } from '@facturation/core';
import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, login } from './helpers';

test.use({ channel: 'chromium', timezoneId: 'America/Toronto' });

test('télécharge les CSV des factures et des clients depuis les listes filtrées', async ({
  page,
  request,
}, testInfo) => {
  const authenticated = await request.post('/api/auth/login', {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  await expect(authenticated).toBeOK();
  const { accessToken } = (await authenticated.json()) as AuthTokens;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const marker = randomUUID();
  const name = `Érablière; "Nord" ${marker}`;
  const clientResponse = await request.post('/api/clients', {
    headers,
    data: { companyName: name, addressLine: '1 rue des Pins; "entrée"\r\nBureau 2', city: ' =1+1' },
  });
  await expect(clientResponse).toBeOK();
  const client = (await clientResponse.json()) as Client;
  const invoiceData = {
    issueDate: '2026-01-05',
    dueDate: '2026-02-05',
    clientId: client.id,
    lines: [{ description: 'Service fictif', quantity: 1, unitPriceCents: 10000 }],
  };
  const created = await request.post('/api/invoices', { headers, data: invoiceData });
  await expect(created).toBeOK();
  const invoice = (await created.json()) as Invoice;
  const statusUrl = `/api/invoices/${invoice.id}/status`;
  const sent = await request.patch(statusUrl, { headers, data: { status: 'ENVOYEE' } });
  await expect(sent).toBeOK();
  const { reference } = (await sent.json()) as Invoice;
  const paid = await request.patch(statusUrl, {
    headers,
    data: { status: 'PAYEE', paidAt: '2026-01-20', paymentMethod: 'CHEQUE' },
  });
  await expect(paid).toBeOK();

  await login(page);
  const nav = page.getByRole('navigation').first();
  await nav.getByRole('link', { name: 'Factures' }).click();
  await page.getByRole('button', { name: 'Payée', exact: true }).click();
  const [invoices] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Exporter les factures (CSV)' }).click(),
  ]);
  expect(invoices.suggestedFilename()).toBe('factures.csv');
  const invoicesPath = testInfo.outputPath('factures.csv');
  await invoices.saveAs(invoicesPath);
  const invoiceCsv = await readFile(invoicesPath, 'utf8');
  expect(invoiceCsv).toContain(
    `"${reference}";"${name.replaceAll('"', '""')}";"PAYEE";"2026-01-05";"2026-02-05";100,00;5,00;9,98;114,98;"2026-01-20";"CHEQUE"`,
  );
  expect(invoiceCsv).not.toContain('"ENVOYEE";');

  await nav.getByRole('link', { name: 'Clients' }).click();
  await page.getByRole('searchbox', { name: 'Rechercher' }).fill(marker);
  await page.getByRole('button', { name: 'Rechercher' }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  const [clients] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Exporter les clients (CSV)' }).click(),
  ]);
  expect(clients.suggestedFilename()).toBe('clients.csv');
  const clientsPath = testInfo.outputPath('clients.csv');
  await clients.saveAs(clientsPath);
  const clientCsv = await readFile(clientsPath, 'utf8');
  expect(clientCsv).toBe(
    '\uFEFF"Type";"Nom";"Courriel";"Téléphone";"Adresse";"Ville";"Province";"Code postal";"Pays"\r\n' +
      `"COMPANY";"${name.replaceAll('"', '""')}";;;"1 rue des Pins; ""entrée""\r\nBureau 2";"' =1+1";"QC";;"Canada"\r\n`,
  );
});

test('exporte les mêmes factures en retard que la liste et ouvre le rappel sans envoi', async ({
  page,
  request,
}, testInfo) => {
  const authenticated = await request.post('/api/auth/login', {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  await expect(authenticated).toBeOK();
  const { accessToken } = (await authenticated.json()) as AuthTokens;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const clientResponse = await request.post('/api/clients', {
    headers,
    data: { companyName: 'Client fictif — test des retards', email: 'retards@example.invalid' },
  });
  await expect(clientResponse).toBeOK();
  const client = (await clientResponse.json()) as Client;

  const today = quebecCivilDay(new Date());
  const todayIso = today.toISOString().slice(0, 10);
  const yesterday = new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10);

  async function createSentInvoice(dueDate: string): Promise<Invoice> {
    const created = await request.post('/api/invoices', {
      headers,
      data: {
        issueDate: yesterday,
        dueDate,
        clientId: client.id,
        lines: [{ description: 'Service fictif', quantity: 1, unitPriceCents: 10000 }],
      },
    });
    await expect(created).toBeOK();
    const { id } = (await created.json()) as Invoice;
    const sent = await request.patch(`/api/invoices/${id}/status`, {
      headers,
      data: { status: 'ENVOYEE' },
    });
    await expect(sent).toBeOK();
    return (await sent.json()) as Invoice;
  }

  const overdue = await createSentInvoice(yesterday);
  const dueToday = await createSentInvoice(todayIso);
  const paid = await createSentInvoice(yesterday);
  const paidResponse = await request.patch(`/api/invoices/${paid.id}/status`, {
    headers,
    data: { status: 'PAYEE', paidAt: todayIso, paymentMethod: 'CHEQUE' },
  });
  await expect(paidResponse).toBeOK();
  expect(overdue.reference).toBeTruthy();
  expect(dueToday.reference).toBeTruthy();
  expect(paid.reference).toBeTruthy();

  await login(page);
  await page.getByRole('navigation').first().getByRole('link', { name: 'Factures' }).click();
  const table = page.getByRole('table');
  const overdueRow = table.getByRole('row').filter({ hasText: overdue.reference! });
  const todayRow = table.getByRole('row').filter({ hasText: dueToday.reference! });
  const paidRow = table.getByRole('row').filter({ hasText: paid.reference! });
  await expect(todayRow).toBeVisible();
  await expect(paidRow).toBeVisible();

  await page.getByRole('button', { name: 'En retard', exact: true }).click();
  await expect(overdueRow.getByText('En retard', { exact: true })).toBeVisible();
  await expect(todayRow).toHaveCount(0);
  await expect(paidRow).toHaveCount(0);
  const listedReferences = await table.locator('tbody tr td:first-child').allTextContents();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Exporter les factures (CSV)' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('factures.csv');
  const downloadPath = testInfo.outputPath('factures-en-retard.csv');
  await download.saveAs(downloadPath);
  const csv = await readFile(downloadPath, 'utf8');
  const exportedReferences = csv.trimEnd().split('\r\n').slice(1).map((row) => row.split(';', 1)[0]);
  expect(exportedReferences).toEqual(listedReferences.map((reference) => `"${reference}"`));

  const reminderRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/remind')) {
      reminderRequests.push(request.url());
    }
  });
  await overdueRow.getByRole('button', { name: 'Rappel', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le rappel' });
  await expect(composer.getByLabel('Objet')).toHaveValue(`Rappel — Facture ${overdue.reference}`);
  await composer.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(composer).toBeHidden();
  expect(reminderRequests).toHaveLength(0);
});
