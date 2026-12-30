import { checkSettings, checkTerms, checkTermLoading, checkOverrides } from './invoice-payment-terms';
import { randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Locator, type Page } from '@playwright/test';
import type { Client, Invoice, Product, Project } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';
import { checkApiaWeek, checkWorkWeek } from './invoice-work-days';

const test = testWithAuthenticatedSession();

test.use({ channel: 'chromium' });

const manualLine = { description: 'Transport à la tonne', quantity: 12.5, unitPriceCents: 780 };
const hourlyDescription = 'Intervention horaire fictive';

async function read<T>(response: Promise<APIResponse>): Promise<T> {
  const result = await response;
  await expect(result).toBeOK();
  return result.json();
}

function invoicesLink(page: Page): Locator {
  return page.getByRole('navigation').first().getByRole('link', { name: 'Factures', exact: true });
}

async function newDraft(page: Page, headers: Record<string, string>): Promise<string> {
  const client = await read<Client>(
    page.request.post('/api/clients', {
      headers,
      data: { companyName: `Client fictif heures ${randomUUID().slice(0, 8)}` },
    }),
  );
  const project = await read<Project>(
    page.request.post('/api/projects', {
      headers,
      data: { name: 'Chantier fictif à 132,75 $/h', companyId: client.id, hourlyRateCents: 13275 },
    }),
  );
  await invoicesLink(page).click();
  await page.getByRole('link', { name: 'Nouvelle facture' }).click();
  await page.getByLabel('Client *', { exact: true }).selectOption(client.id);
  await page.getByLabel('Projet', { exact: true }).selectOption(project.id);
  return client.companyName;
}

function subtotal(page: Page): Locator {
  return page.locator('dl > div').filter({ hasText: 'Sous-total' }).locator('dd');
}

async function addHourlyLine(page: Page, index: number, endTime: string, lunch: string) {
  await page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true }).click();
  await page.locator(`#line-desc-${index}`).fill(hourlyDescription);
  await expect(page.locator(`#line-price-${index}`)).toHaveValue('132.75');
  const line = page.getByRole('group', { name: `Ligne ${index + 1}`, exact: true });
  await line.getByLabel('Début', { exact: true }).fill('07:00');
  await line.getByLabel('Fin', { exact: true }).fill(endTime);
  await line.getByLabel('Lunch (minutes)', { exact: true }).fill(lunch);
  return line;
}

async function save(page: Page, invoiceId?: string): Promise<Invoice> {
  const method = invoiceId ? 'PATCH' : 'POST';
  const path = invoiceId ? `/invoices/${invoiceId}` : '/invoices';
  const pending = page.waitForResponse(
    (response) => response.url().endsWith(`/api${path}`) && response.request().method() === method,
  );
  await page
    .getByRole('button', { name: invoiceId ? 'Enregistrer' : 'Créer la facture', exact: true })
    .click();
  const response = await pending;
  expect(response.status()).toBe(invoiceId ? 200 : 201);
  const invoice: Invoice = await response.json();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.id}$`));
  return invoice;
}

async function reopenDraft(page: Page, id: string, clientName: string): Promise<Invoice> {
  await invoicesLink(page).click();
  const pending = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/invoices/${id}`) && response.request().method() === 'GET',
  );
  await page.getByRole('cell', { name: clientName, exact: true }).click();
  const response = await pending;
  expect(response.status()).toBe(200);
  return response.json();
}

async function checkSingleHourlyDraft(page: Page, headers: Record<string, string>) {
  const clientName = await newDraft(page, headers);
  const line = await addHourlyLine(page, 0, '15:00', '30');
  const duration = line.getByLabel('Durée facturable');
  const lunch = line.getByLabel('Lunch (minutes)', { exact: true });
  const endTime = line.getByLabel('Fin', { exact: true });
  await expect(duration).toHaveValue('7 h 30');
  await expect(duration).toHaveAttribute('readonly', '');
  await lunch.fill('60');
  await expect(duration).toHaveValue('7 h 00');

  const secondLine = await addHourlyLine(page, 1, '09:00', '0');
  await secondLine.getByLabel('Lunch (minutes)').fill('15');
  await expect(secondLine.getByLabel('Durée facturable')).toHaveValue('1 h 45');
  await expect(duration).toHaveValue('7 h 00');
  await secondLine.getByRole('button', { name: 'Retirer la ligne' }).click();

  const create = page.getByRole('button', { name: 'Créer la facture', exact: true });
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/invoices') && request.method() === 'POST') writes++;
  });
  await lunch.fill('481');
  await create.click();
  await expect(line.getByRole('alert')).toHaveText(/le lunch ne peut pas dépasser/i);
  await lunch.fill('1.5');
  await create.click();
  await expect(line.getByRole('alert')).toHaveText(/nombre entier/);
  await lunch.fill('31');
  await endTime.fill('06:59');
  await create.click();
  await expect(line.getByRole('alert')).toHaveText(/avant l’heure de début/);
  await endTime.fill('');
  await create.click();
  await expect(line.getByRole('alert')).toHaveText(/heures de début et de fin valides/);
  expect(writes).toBe(0);

  await endTime.fill('15:00');
  await expect(duration).toHaveValue('7 h 29');
  await expect(line.getByText('993,41 $', { exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('993,41 $');
  const created = await save(page);
  expect(created).toMatchObject({
    subtotalCents: 99341,
    lines: [{ amountCents: 99341, quantity: 449 / 60 }],
  });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(created);
  const row = page.getByRole('row').filter({ hasText: hourlyDescription });
  await expect(row.getByRole('cell', { name: '7 h 29', exact: true })).toBeVisible();
  await expect(row.getByRole('cell', { name: '993,41 $', exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('993,41 $');

  const pdfResponse = page.waitForResponse((response) =>
    response.url().endsWith(`/api/invoices/${created.id}/pdf`),
  );
  await page.getByRole('button', { name: 'Voir le PDF', exact: true }).click();
  const response = await pdfResponse;
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toContain('application/pdf');
  const viewer = page.getByRole('dialog', { name: `facture-${created.number}.pdf` });
  await expect(viewer.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expect(viewer).toBeHidden();

  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(duration).toHaveValue('7 h 29');
  await expect(line.getByLabel('Début')).toHaveValue('07:00');
  await expect(endTime).toHaveValue('15:00');
  await expect(lunch).toHaveValue('31');
  await expect(subtotal(page)).toHaveText('993,41 $');
}

async function checkMixedDraft(page: Page, headers: Record<string, string>) {
  const clientName = await newDraft(page, headers);
  await page.locator('#line-desc-0').fill(manualLine.description);
  await page.locator('#line-qty-0').fill('12,5');
  await page.locator('#line-price-0').fill('7,80');
  const manual = page.getByRole('group', { name: 'Ligne 1', exact: true });
  const hourly = await addHourlyLine(page, 1, '15:40', '30');
  await expect(manual.getByLabel('Début')).toHaveCount(0);
  await expect(manual.getByText('97,50 $', { exact: true })).toBeVisible();
  await expect(hourly.getByLabel('Durée facturable')).toHaveValue('8 h 10');
  await expect(hourly.getByText('1 084,13 $', { exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('1 181,63 $');

  const created = await save(page);
  const expectedManual = { ...manualLine, amountCents: 9750 };
  expect(created).toMatchObject({
    subtotalCents: 118163,
    lines: [expectedManual, { amountCents: 108413, quantity: 490 / 60 }],
  });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(created);
  const hourlyRow = page.getByRole('row').filter({ hasText: hourlyDescription });
  const manualRow = page.getByRole('row').filter({ hasText: manualLine.description });
  await expect(hourlyRow.getByRole('cell', { name: '1 084,13 $', exact: true })).toBeVisible();
  await expect(manualRow.getByRole('cell', { name: '97,50 $', exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('1 181,63 $');

  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const lunch = hourly.getByLabel('Lunch (minutes)');
  await expect(lunch).toHaveValue('30');
  await expect(subtotal(page)).toHaveText('1 181,63 $');
  await lunch.fill('31');
  await expect(hourly.getByLabel('Durée facturable')).toHaveValue('8 h 09');
  await expect(hourly.getByText('1 081,91 $', { exact: true })).toBeVisible();
  await expect(manual.getByText('97,50 $', { exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('1 179,41 $');

  const updated = await save(page, created.id);
  expect(updated).toMatchObject({
    subtotalCents: 117941,
    lines: [
      expectedManual,
      { amountCents: 108191, quantity: 489 / 60, workPeriod: { lunchMinutes: 31 } },
    ],
  });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(updated);
  await expect(hourlyRow.getByRole('cell', { name: '1 081,91 $', exact: true })).toBeVisible();
  await expect(manualRow.getByRole('cell', { name: '97,50 $', exact: true })).toBeVisible();
  await expect(subtotal(page)).toHaveText('1 179,41 $');
}

async function checkCatalogSwitch(page: Page, headers: Record<string, string>) {
  const postProduct = (name: string, unit: string, unitPriceCents: number) =>
    read<Product>(
      page.request.post('/api/products', { headers, data: { name, unit, unitPriceCents } }),
    );
  const nonHourlyProduct = await postProduct('Transport fictif à la tonne', 'tonne', 780);
  const hourlyProduct = await postProduct('Transport fictif horaire', 'heure', 8800);
  const clientName = await newDraft(page, headers);
  await page.locator('#line-desc-0').fill(manualLine.description);
  await page.locator('#line-qty-0').fill('12,5');
  await page.locator('#line-price-0').fill('7,80');
  const historical = page.getByRole('group', { name: 'Ligne 1', exact: true });
  const hourly = await addHourlyLine(page, 1, '15:40', '30');
  const hourlyWithOverride = await addHourlyLine(page, 2, '15:40', '30');
  await page.locator('#line-price-2').fill('150,00');

  const catalog = (line: Locator) =>
    line.getByRole('combobox', { name: 'Choisir un produit du catalogue' });
  const newHourly = { line: hourly, price: '132.75', amount: '1 084,13 $' };
  const hourlyCases = [
    newHourly,
    { line: hourlyWithOverride, price: '150.00', amount: '1 225,00 $' },
  ];
  const expectHourlyPeriod = async ({ line, price, amount }: (typeof hourlyCases)[number]) => {
    await expect(line.getByLabel('Début', { exact: true })).toHaveValue('07:00');
    await expect(line.getByLabel('Fin', { exact: true })).toHaveValue('15:40');
    await expect(line.getByLabel('Lunch (minutes)', { exact: true })).toHaveValue('30');
    await expect(line.getByLabel('Durée facturable', { exact: true })).toHaveValue('8 h 10');
    await expect(line.locator('input[id^="line-price-"]')).toHaveValue(price);
    await expect(line.getByText(amount, { exact: true })).toBeVisible();
  };
  const switchCatalogProducts = async (scenario: (typeof hourlyCases)[number]) => {
    const { line } = scenario;
    await expectHourlyPeriod(scenario);
    await catalog(line).selectOption(nonHourlyProduct.id);
    await expect(line.getByLabel('Début', { exact: true })).toHaveCount(0);
    await expect(line.locator('input[id^="line-qty-"]')).toBeEditable();
    await line.locator('input[id^="line-price-"]').fill('10,00');
    await expect(line.locator('input[id^="line-price-"]')).toHaveValue('10,00');
    await catalog(line).selectOption(hourlyProduct.id);
    await expectHourlyPeriod(scenario);
  };

  await switchCatalogProducts(newHourly);
  const created = await save(page);
  expect(created.lines[0]).not.toHaveProperty('workPeriod');
  const workPeriod = { startTime: '07:00', endTime: '15:40', lunchMinutes: 30 };
  expect(created.lines[1]).toMatchObject({
    workPeriod,
    unitPriceCents: 13275,
    amountCents: 108413,
  });
  expect(created.lines[2]).toMatchObject({
    workPeriod,
    unitPriceCents: 15000,
    amountCents: 122500,
  });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(created);
  await expect(page.getByRole('cell', { name: '1 084,13 $', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  for (const scenario of hourlyCases) await switchCatalogProducts(scenario);

  await catalog(historical).selectOption(hourlyProduct.id);
  await expect(historical.getByLabel('Début', { exact: true })).toHaveCount(0);
  await expect(page.locator('#line-qty-0')).toHaveValue('12.5');
  await expect(historical.getByText('97,50 $', { exact: true })).toBeVisible();

  const restored = await save(page, created.id);
  expect(restored.lines[0]).not.toHaveProperty('workPeriod');
  expect(restored.lines[0]).toMatchObject({ quantity: 12.5, amountCents: 9750 });
  expect(restored.lines[1]).toMatchObject({
    workPeriod,
    amountCents: 108413,
    unitPriceCents: 13275,
  });
  expect(restored.lines[2]).toMatchObject({
    workPeriod,
    unitPriceCents: 15000,
    amountCents: 122500,
  });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(restored);
  await expect(page.getByRole('cell', { name: '1 084,13 $', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '1 225,00 $', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  for (const scenario of hourlyCases) await expectHourlyPeriod(scenario);
  await expect(historical.getByLabel('Début', { exact: true })).toHaveCount(0);

  await catalog(hourlyWithOverride).selectOption(nonHourlyProduct.id);
  await page.locator('#line-qty-2').fill('3');
  await expect(page.locator('#line-price-2')).toHaveValue('7.80');
  await expect(hourlyWithOverride.getByText('23,40 $', { exact: true })).toBeVisible();
  const patch = page.waitForRequest(
    (request) =>
      request.url().endsWith(`/api/invoices/${created.id}`) && request.method() === 'PATCH',
  );
  const converted = await save(page, created.id);
  expect((await patch).postDataJSON().lines[2]).not.toHaveProperty('workPeriod');
  expect(converted.lines[2]).not.toHaveProperty('workPeriod');
  expect(converted.lines[2]).toMatchObject({ quantity: 3, unitPriceCents: 780, amountCents: 2340 });
  expect(await reopenDraft(page, created.id, clientName)).toEqual(converted);
}

test('vérifie les montants horaires à la création, à la modification et à la réouverture', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  await test.step('saisir 449 minutes dans un brouillon vide et vérifier l’aperçu PDF', () =>
    checkSingleHourlyDraft(page, headers));
  await test.step('enregistrer un brouillon mixte et modifier uniquement le lunch', () =>
    checkMixedDraft(page, headers));
  await test.step('retrouver la plage enregistrée après un aller-retour dans le catalogue', () =>
    checkCatalogSwitch(page, headers));
});

test('ajoute la semaine des deux camions au brouillon après relecture', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const emulation = await page.context().newCDPSession(page);
  try {
    for (const [timezoneId, scenario] of [
      ['America/Toronto', checkWorkWeek],
      ['Pacific/Apia', checkApiaWeek],
    ] as const) {
      await test.step(timezoneId, async () => {
        await emulation.send('Emulation.setTimezoneOverride', { timezoneId });
        await page.reload();
        expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(timezoneId);
        await scenario(page, headers);
      });
    }
  } finally {
    await emulation.send('Emulation.setTimezoneOverride', { timezoneId: '' });
    await emulation.detach();
  }
});

test('garde un quart de nuit et son bon après réouverture et correction des notes', async ({
  authenticatedSession,
  browser,
}) => {
  const { page, headers } = authenticatedSession;
  const client = await newDraft(page, headers);
  const line = await addHourlyLine(page, 0, '15:00', '30');
  const draft = await save(page);
  const ticket = await browser.newPage();
  await ticket.setContent('<p>Bon N41 — Camion A — 31 octobre 2026 — Total validé 12 h 31</p>');
  const file = { name: 'bon-N41.pdf', mimeType: 'application/pdf', buffer: await ticket.pdf() };
  await ticket.setContent('<p>Bon N42 — Camion A — 31 octobre 2026 — Total validé 12 h 31</p>');
  const otherFile = { ...file, buffer: await ticket.pdf() };
  await ticket.close();
  const endpoint = `/api/invoices/${draft.id}`;
  const upload = (scan: typeof file) =>
    read<{ id: string }[]>(
      page.request.post(`${endpoint}/attachments`, { headers, multipart: { file: scan } }),
    );
  const [attachment] = await upload(file);
  const [, replacement] = await upload(otherFile);
  expect(replacement.id).not.toBe(attachment.id);
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await reopenDraft(page, draft.id, client);
  await edit();
  await line.getByRole('button', { name: 'Ajouter un bon de travail' }).click();
  await line.getByLabel('Camion ou plaque').fill('A');
  const date = line.getByLabel('Date des travaux');
  await date.fill('2026-12-10');
  const number = line.getByLabel('Numéro du bon');
  const scan = line.getByLabel('Pièce jointe du bon');
  await number.fill('N40');
  await line.getByLabel('Début').fill('19:00');
  await line.getByLabel('Fin', { exact: true }).fill('07:00');
  const duration = line.getByLabel('Durée facturable');
  const nextDay = line.getByLabel('Fin le lendemain');
  await expect(nextDay).not.toBeChecked();
  await expect(duration).toHaveValue('');
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(line.getByText(/avant l’heure de début/)).toBeVisible();
  await nextDay.check();
  await expect(duration).toHaveValue('11 h 30');
  await number.fill('N41');
  await expect(duration).toHaveValue('11 h 30');
  await expect(subtotal(page)).toHaveText('1 526,63 $');
  const ordinary = await save(page, draft.id);
  expect(ordinary.lines).toMatchObject([
    {
      amountCents: 152663,
      workTicket: { truck: 'A', workDate: '2026-12-10', number: 'N41' },
    },
  ]);
  expect(await reopenDraft(page, draft.id, client)).toEqual(ordinary);
  await edit();
  await expect(nextDay).toBeChecked();
  await expect(duration).toHaveValue('11 h 30');

  const manual = line.getByLabel('Total validé sur le bon (minutes)');
  for (const workDate of ['2026-03-07', '2026-10-31']) {
    await date.fill(workDate);
    await expect(line.getByRole('status')).toContainText('Changement d’heure à Montréal');
    await expect(manual).toHaveValue('');
    await expect(duration).toHaveValue('');
    await expect(subtotal(page)).toHaveText('—');
    await manual.fill('751');
    await expect(duration).toHaveValue('12 h 31');
    await expect(subtotal(page)).toHaveText('1 661,59 $');
  }
  await scan.selectOption(attachment.id);
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
  await expect(manual).toHaveValue('751');
  await expect(subtotal(page)).toHaveText('1 661,59 $');
  const saved = await save(page, draft.id);
  expect(saved.lines).toMatchObject([
    {
      id: ordinary.lines[0].id,
      amountCents: 166159,
      unitPriceCents: 13275,
      workPeriod: { endsNextDay: true, validatedMinutes: 751 },
      workTicket: {
        truck: 'A',
        workDate: '2026-10-31',
        number: 'N41',
        attachmentId: attachment.id,
      },
    },
  ]);
  expect(await reopenDraft(page, draft.id, client)).toEqual(saved);
  await edit();
  await expect(manual).toHaveValue('751');
  await expect(duration).toHaveValue('12 h 31');
  await page.locator('#inv-notes').fill('Correction fictive sans incidence');
  const corrected = await save(page, draft.id);
  expect(corrected.lines).toEqual(saved.lines);
  expect(await reopenDraft(page, draft.id, client)).toEqual(corrected);
  const row = page.getByRole('row').filter({ hasText: hourlyDescription });
  await expect(row).toContainText('12 h 31');
  await expect(row).toContainText('1 661,59 $');
  await row.getByRole('button', { name: 'Voir le bon' }).click();
  const preview = page.getByRole('dialog', { name: file.name });
  await expect(preview.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
  await expect(preview.getByRole('region', { name: 'Ligne de facture' }).locator('dd')).toHaveText([
    'A',
    '2026-10-31',
    '19:00',
    '07:00 (lendemain)',
    '30 min',
    '12 h 31',
    '1 661,59 $',
  ]);
  await preview.getByRole('button', { name: 'Fermer l’aperçu' }).click();

  await edit();
  await number.fill(' N41 ');
  await scan.selectOption(attachment.id);
  await expect(manual).toHaveValue('751');
  let writes = 0;
  await page.route('**' + endpoint, async (route) => {
    if (route.request().method() === 'PATCH') writes++;
    await route.continue();
  });
  const requireNewTotal = async () => {
    await expect(manual).toHaveValue('');
    await expect(duration).toHaveValue('');
    await expect(line.getByText('—', { exact: true })).toBeVisible();
    await expect(subtotal(page)).toHaveText('—');
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(line.getByRole('alert')).toContainText('total net validé sur le bon');
    expect(writes).toBe(0);
    await manual.fill('751');
    await expect(duration).toHaveValue('12 h 31');
    await expect(subtotal(page)).toHaveText('1 661,59 $');
  };
  await number.fill('N42');
  await requireNewTotal();
  // Les deux scans portent le même nom de fichier.
  await scan.selectOption(replacement.id);
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
  await requireNewTotal();
  const replaced = await save(page, draft.id);
  expect(writes).toBe(1);
  expect(replaced.lines).toEqual([
    {
      ...saved.lines[0],
      workTicket: { ...saved.lines[0].workTicket, number: 'N42', attachmentId: replacement.id },
    },
  ]);
  expect(await reopenDraft(page, draft.id, client)).toEqual(replaced);
  await edit();
  await expect(manual).toHaveValue('751');
  await expect(number).toHaveValue('N42');
  await expect(scan).toHaveValue(replacement.id);
});

test('ajoute la nuit du samedi dans les journées du camion sans dédoubler la ligne', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  await newDraft(page, headers);
  await addHourlyLine(page, 0, '15:00', '30');
  const draft = await save(page);
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await page.getByRole('button', { name: 'Ajouter des journées' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2026-03-07');
  await dialog.getByLabel(/Quels camions/).fill('N41');
  await next();
  await dialog.getByLabel(/samedi/).check();
  await next();
  await dialog.getByLabel('Début').fill('19:00');
  await dialog.getByLabel('Fin', { exact: true }).fill('07:00');
  await dialog.getByLabel('Lunch (minutes)').fill('30');
  await dialog.getByLabel('Fin le lendemain').check();
  const total = dialog.getByLabel('Total validé sur le bon (minutes)');
  await expect(total).toHaveValue('');
  await next();
  await expect(dialog.getByRole('alert')).toContainText('Montréal');
  await total.fill('751');
  await next();
  await expect(dialog.getByRole('listitem')).toHaveText(
    'samedi 7 mars 2026 — 19:00 à 07:00 (lendemain), pause 30 min — 12 h 31 — 1 661,59 $',
  );
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).click();
  const saved = await save(page, draft.id);
  expect(saved.lines).toMatchObject([
    { description: hourlyDescription, amountCents: draft.lines[0].amountCents },
    {
      workPeriod: { endsNextDay: true, validatedMinutes: 751 },
      workTicket: { truck: 'N41', workDate: '2026-03-07' },
      amountCents: 166159,
    },
  ]);
});

const firstDays = { lundi: '2026-11-30', mardi: '2026-12-01' };

async function addWorkDays(page: Page, days: Record<string, string> = firstDays) {
  const button = page.getByRole('button', { name: 'Ajouter des journées' });
  await expect(button).toBeVisible();
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2026-11-30');
  await dialog.getByLabel(/Quels camions/).fill('A');
  await next();
  for (const label of Object.keys(days)) await dialog.getByLabel(label).check();
  await next();
  for (const day of Object.values(days)) {
    await dialog.locator('#startTime' + day).fill('07:00');
    await dialog.locator('#endTime' + day).fill('15:00');
  }
  await next();
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).click();
}

test('propose le dernier jour travaillé à la création et conserve la date choisie', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const issueDate = page.locator('#inv-issueDate');
  const client = await newDraft(page, headers);
  await addHourlyLine(page, 0, '15:00', '30');
  await expect(issueDate).toHaveValue('');
  await addWorkDays(page);
  await expect(issueDate).toHaveValue('2026-12-01');
  const draft = await save(page);
  const reopened = await reopenDraft(page, draft.id, client);
  expect(reopened.issueDate.slice(0, 10)).toBe('2026-12-01');
  expect(reopened.lines.map((line) => line.workTicket?.workDate)).toEqual([
    undefined,
    '2026-11-30',
    '2026-12-01',
  ]);
  await page.getByRole('button', { name: 'Voir le PDF', exact: true }).click();
  await expect(page.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
  const pdf = await page.request.get('/api/invoices/' + draft.id + '/pdf', { headers });
  await expect(pdf).toBeOK();
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(await pdf.body()) });
  try {
    const first = await (await task.promise).getPage(1);
    const { items } = await first.getTextContent();
    expect(items.map((item) => ('str' in item ? item.str : '')).join('')).toContain(
      "Date d'émission : 2026-12-01",
    );
  } finally {
    await task.destroy();
  }
  await page.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await page.locator('#work-date-2').fill('2026-12-03');
  await expect(issueDate).toHaveValue('2026-12-01');

  const customClient = await newDraft(page, headers);
  await page.locator('#inv-dueTerm').selectOption('custom');
  const customDue = page.locator('#inv-dueDate');
  await customDue.fill('2027-01-15');
  await issueDate.fill('2026-12-10');
  await addWorkDays(page);
  await expect(issueDate).toHaveValue('2026-12-10');
  await expect(customDue).toHaveValue('2027-01-15');
  const custom = await save(page);
  const savedCustom = await reopenDraft(page, custom.id, customClient);
  expect(savedCustom.issueDate.slice(0, 10)).toBe('2026-12-10');
  expect(savedCustom.dueDate?.slice(0, 10)).toBe('2027-01-15');
});

test('recalcule le Net 30 par défaut à chaque ajout et retrait de journée avant sauvegarde', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const issueDate = page.locator('#inv-issueDate');
  const netClient = await newDraft(page, headers);
  await addWorkDays(page);
  const term = page.locator('#inv-dueTerm');
  await expect(term).toHaveValue('30');
  await expect(term.locator('option:checked')).toHaveText('Net 30 jours');
  const due = page.getByText(/^Échéance le /);
  await expect(issueDate).toHaveValue('2026-12-01');
  await expect(due).toHaveText('Échéance le 2026-12-31');
  await addWorkDays(page, { jeudi: '2026-12-03' });
  await expect(issueDate).toHaveValue('2026-12-03');
  await expect(due).toHaveText('Échéance le 2027-01-02');
  await page.getByRole('button', { name: 'Retirer la ligne' }).last().click();
  await expect(issueDate).toHaveValue('2026-12-01');
  await expect(due).toHaveText('Échéance le 2026-12-31');
  await addWorkDays(page, { jeudi: '2026-12-03' });
  const creation = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/api/invoices'),
  );
  const net = await save(page);
  expect((await creation).postDataJSON()).toMatchObject({ paymentTermDays: 30 });
  const savedNet = await reopenDraft(page, net.id, netClient);
  expect(savedNet.issueDate.slice(0, 10)).toBe('2026-12-03');
  expect(savedNet.dueDate?.slice(0, 10)).toBe('2027-01-02');
});

test('configure et retire le délai dans les fiches sans remplacer les autres champs', async ({
  authenticatedSession: { page, headers },
}) => {
  await checkSettings(page, headers);
});

test('propose le délai du chantier puis du client et conserve le brouillon', async ({
  authenticatedSession: { page, headers },
}) => {
  await checkTerms(page, headers);
});

test('attend les relations du délai et traite les lectures incomplètes ou échouées', async ({
  authenticatedSession: { page, headers },
}) => {
  await checkTermLoading(page, headers);
});

test('préserve le délai explicite, la date manuelle et l’absence d’échéance', async ({
  authenticatedSession: { page, headers },
}) => {
  await checkOverrides(page, headers);
});
