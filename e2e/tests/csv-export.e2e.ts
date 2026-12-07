import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { quebecCivilDay, type AuthTokens, type Client, type Invoice } from '@facturation/core';
import { expect, test, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { login } from './helpers';

test.use({ channel: 'chromium', timezoneId: 'America/Toronto' });

async function loginForCsv(page: Page): Promise<{ Authorization: string }> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/auth/login',
    ),
    login(page),
  ]);
  const { accessToken } = (await response.json()) as AuthTokens;
  return { Authorization: `Bearer ${accessToken}` };
}

/** Prépare une facture déjà émise sur la base de test, sans utiliser le transport. */
async function issuedFixture(invoice: Invoice): Promise<Invoice> {
  const db = new PrismaClient();
  try {
    const reference = `FAC-TEST-${invoice.number}`;
    await db.invoice.update({
      where: { id: invoice.id },
      data: { status: 'ENVOYEE', reference },
    });
    return { ...invoice, status: 'ENVOYEE', reference };
  } finally {
    await db.$disconnect();
  }
}

test('télécharge les CSV des factures et des clients depuis les listes filtrées', async ({
  page,
  request,
}, testInfo) => {
  const headers = await loginForCsv(page);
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
  const { reference } = await issuedFixture(invoice);

  const nav = page.getByRole('navigation').first();
  await nav.getByRole('link', { name: 'Factures' }).click();
  const invoiceRow = page.getByRole('row').filter({ hasText: reference! });
  await expect(invoiceRow.getByText('Envoyée', { exact: true })).toBeVisible();
  await invoiceRow.getByRole('button', { name: 'Enregistrer un paiement' }).click();
  const payment = page.getByRole('dialog', { name: 'Enregistrer un paiement' });
  await expect(payment.getByText('Montant à régler en totalité', { exact: false })).toBeVisible();
  await payment.getByLabel('Date du paiement').fill('2026-01-20');
  await payment.getByLabel('Mode de paiement').selectOption('CHEQUE');
  await payment.getByRole('button', { name: 'Confirmer le paiement intégral' }).click();
  await expect(invoiceRow.getByText('Payée', { exact: true })).toBeVisible();
  await expect(invoiceRow.getByRole('button', { name: 'Annuler la facture' })).toHaveCount(0);
  await invoiceRow.click();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Payée');
  await expect(page.getByText('2026-01-20 — Chèque')).toBeVisible();
  await page.getByRole('link', { name: 'Factures', exact: true }).last().click();

  const paidFilter = page
    .getByRole('button', { name: 'Payée', exact: true })
    .and(page.locator('[aria-pressed]'));
  await paidFilter.click();
  await expect(paidFilter).toHaveAttribute('aria-pressed', 'true');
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
    page.getByRole('button', { name: 'Exporter les fiches clients (CSV)' }).click(),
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

test('exporte les fiches clients de toutes les pages et explique les résultats de contacts seuls', async ({
  page,
  request,
}, testInfo) => {
  const headers = await loginForCsv(page);
  const marker = randomUUID();
  const names = Array.from({ length: 24 }, (_, index) =>
    `${marker} Client ${String(index + 1).padStart(2, '0')}`,
  );
  const contactName = `${marker} Z Contact exclusif`;
  const archivedName = `${marker} Client archivé`;
  const individualEmail = 'particulier-csv@example.invalid';

  async function createClient(companyName: string, type: Client['type'] = 'COMPANY') {
    const response = await request.post('/api/clients', {
      headers,
      data: { companyName, type, email: type === 'INDIVIDUAL' ? individualEmail : undefined },
    });
    await expect(response).toBeOK();
    return (await response.json()) as Client;
  }

  const company = await createClient(names[0]!);
  await createClient(names[1]!, 'INDIVIDUAL');
  for (const name of names.slice(2)) await createClient(name);
  const archived = await createClient(archivedName);
  await expect(await request.patch(`/api/clients/${archived.id}/archive`, { headers })).toBeOK();
  await expect(
    await request.post('/api/contacts', {
      headers,
      data: { name: contactName, companyId: company.id, email: 'contact-csv@example.invalid' },
    }),
  ).toBeOK();

  await page.getByRole('navigation').first().getByRole('link', { name: 'Clients' }).click();
  const search = page.getByRole('searchbox', { name: 'Rechercher' });
  const submit = page.getByRole('button', { name: 'Rechercher' });
  const exportButton = page.getByRole('button', { name: 'Exporter les fiches clients (CSV)' });
  await expect(exportButton).toHaveAccessibleDescription(/fiches d’entreprises et de particuliers/);

  await search.fill(contactName);
  await submit.click();
  await expect(page.getByText(contactName, { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText(
    'Seuls des contacts correspondent aux filtres. Aucune fiche client à télécharger.',
  );
  await expect(exportButton).toBeDisabled();

  await search.fill(marker);
  await submit.click();
  await expect(page.getByText('25 entrées — page 1/2')).toBeVisible();
  const companyCard = page.getByRole('button', { name: `${company.companyName} Société`, exact: true });
  await expect(companyCard).toBeVisible();
  await page.getByRole('button', { name: 'Suivant' }).click();
  await expect(page.getByText('25 entrées — page 2/2')).toBeVisible();
  await expect(
    page.getByRole('button', { name: `${contactName} ${company.companyName}`, exact: true }),
  ).toBeVisible();
  await expect(companyCard).toHaveCount(0);
  await expect(exportButton).toBeEnabled();

  async function downloadClientRows(fileName: string): Promise<string[]> {
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    expect(download.suggestedFilename()).toBe('clients.csv');
    const path = testInfo.outputPath(fileName);
    await download.saveAs(path);
    const csv = await readFile(path, 'utf8');
    const [header, ...rows] = csv.trimEnd().split('\r\n');
    expect(header).toBe(
      '\uFEFF"Type";"Nom";"Courriel";"Téléphone";"Adresse";"Ville";"Province";"Code postal";"Pays"',
    );
    return rows;
  }

  const rows = await downloadClientRows('clients-actifs.csv');
  expect(rows).toEqual(
    names.map((name, index) => {
      const type = index === 1 ? 'INDIVIDUAL' : 'COMPANY';
      const email = index === 1 ? `"${individualEmail}"` : '';
      return `"${type}";"${name}";${email};;;;"QC";;"Canada"`;
    }),
  );

  await page.getByRole('checkbox', { name: 'Archivés seulement' }).check();
  await search.fill(marker);
  await submit.click();
  await expect(page.getByText(archivedName, { exact: true })).toBeVisible();
  await expect(page.getByText('1 entrée — page 1/1')).toBeVisible();
  expect(await downloadClientRows('clients-archives.csv')).toEqual([
    `"COMPANY";"${archivedName}";;;;;"QC";;"Canada"`,
  ]);
});

test('exporte les mêmes factures en retard que la liste et ouvre le rappel sans envoi', async ({
  page,
  request,
}, testInfo) => {
  const headers = await loginForCsv(page);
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
    return issuedFixture((await created.json()) as Invoice);
  }

  const overdue = await createSentInvoice(yesterday);
  const dueToday = await createSentInvoice(todayIso);
  const paid = await createSentInvoice(yesterday);
  const paidResponse = await request.patch(`/api/invoices/${paid.id}/payment`, {
    headers,
    data: { paidAt: todayIso, paymentMethod: 'CHEQUE', amountCents: paid.totalCents },
  });
  await expect(paidResponse).toBeOK();
  expect(overdue.reference).toBeTruthy();
  expect(dueToday.reference).toBeTruthy();
  expect(paid.reference).toBeTruthy();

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
