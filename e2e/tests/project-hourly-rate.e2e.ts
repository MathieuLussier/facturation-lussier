import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse, type Page } from '@playwright/test';
import type { Client, Contact, Invoice, Product, Project } from '@facturation/core';
import { login } from './helpers';

test.use({ channel: 'chromium' });

async function read<T>(response: Promise<APIResponse>): Promise<T> {
  const result = await response;
  await expect(result).toBeOK();
  return result.json();
}

async function enterHours(page: Page, index: number, endTime = '08:00'): Promise<void> {
  await page.locator(`#line-start-${index}`).fill('07:00');
  await page.locator(`#line-end-${index}`).fill(endTime);
}

test('le taux du chantier préremplit les nouvelles lignes et préserve le brouillon', async ({
  page,
}) => {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));
  const get = <T>(path: string) => read<T>(page.request.get(`/api/${path}`, { headers }));

  const client = await post<Client>('clients', {
    companyName: `Client fictif taux ${randomUUID().slice(0, 8)}`,
  });
  const contact = await post<Contact>('contacts', {
    companyId: client.id,
    name: 'Contact fictif',
    isBillingContact: true,
  });
  const chantierA = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif A',
    billingContactIds: [contact.id],
  });
  const chantierB = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif B',
    hourlyRateCents: 13275,
  });
  const chantierSansTaux = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif sans taux',
  });
  const autreClient = await post<Client>('clients', {
    companyName: `Autre client fictif ${randomUUID().slice(0, 8)}`,
  });
  const autreChantier = await post<Project>('projects', {
    companyId: autreClient.id,
    name: 'Chantier fictif d’un autre client',
    hourlyRateCents: 19999,
  });
  const service = await post<Product>('products', {
    name: 'Service fictif à l’heure',
    unit: 'heure',
    unitPriceCents: 7800,
  });
  const forfait = await post<Product>('products', {
    name: 'Forfait fictif',
    unit: 'forfait',
    unitPriceCents: 5500,
  });

  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: chantierA.id,
    billingContactId: contact.id,
    issueDate: '2026-06-01T00:00:00.000Z',
    lines: [{ description: 'Ligne enregistrée', quantity: 2.5, unitPriceCents: 10525 }],
  });
  const invoicePath = `invoices/${draft.id}`;
  const attachmentName = 'bon-de-travail-fictif.png';
  const nav = page.getByRole('navigation').first();
  await nav.getByRole('link', { name: 'Factures', exact: true }).click();
  await page.getByRole('cell', { name: client.companyName, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${invoicePath}$`));
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Ajouter un fichier', exact: true }).click();
  await (await fileChooser).setFiles({
    name: attachmentName,
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwSJgAAAHkASHKbNIyAAAAAElFTkSuQmCC',
      'base64',
    ),
  });
  await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
  const before = await get<Invoice>(invoicePath);
  expect(before.attachments).toHaveLength(1);

  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const warning = page.getByText('Aucun taux horaire n’est configuré pour ce chantier.');
  await expect(warning).toBeVisible();
  const clientSelect = page.getByLabel('Client *', { exact: true });
  const project = page.getByLabel('Projet', { exact: true });
  const billingContact = page.getByLabel('Contact de facturation', { exact: true });
  const notes = page.getByLabel('Notes', { exact: true });
  const price = (index: number) => page.locator(`#line-price-${index}`);
  const description = (index: number) => page.locator(`#line-desc-${index}`);
  const addLine = page.getByRole('button', { name: '+ Ajouter une ligne', exact: true });
  const addHourlyLine = page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true });
  const catalog = page.getByRole('combobox', { name: 'Choisir un produit du catalogue' });

  await notes.fill('Notes fictives en cours');
  await addLine.click();
  await description(1).fill('Ligne manuelle en cours');
  await price(1).fill('98,50');
  await addLine.click();
  await catalog.nth(2).selectOption(service.id);
  await addHourlyLine.click();
  await description(3).fill('Camion fictif ajouté avant le taux');
  const quantity = page.locator('#line-qty-3');
  await enterHours(page, 3, '09:30');
  await addLine.click();
  await catalog.nth(4).selectOption(forfait.id);
  await addHourlyLine.click();
  await price(5).fill('0');
  await catalog.nth(5).selectOption(service.id);
  await expect(price(2)).toHaveValue('78.00');
  await expect(price(3)).toHaveValue('');
  const openRate = page.getByRole('button', { name: 'Ajouter un taux horaire', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Ajouter un taux horaire' });
  const rate = dialog.getByLabel('Taux horaire ($/h)', { exact: true });
  const expectDraftInputs = async () => {
    await expect(project).toHaveValue(chantierA.id);
    await expect(billingContact).toHaveValue(contact.id);
    await expect(notes).toHaveValue('Notes fictives en cours');
    await expect(description(0)).toHaveValue('Ligne enregistrée');
    await expect(price(0)).toHaveValue('105.25');
    await expect(description(1)).toHaveValue('Ligne manuelle en cours');
    await expect(price(1)).toHaveValue('98,50');
    await expect(description(3)).toHaveValue('Camion fictif ajouté avant le taux');
    await expect(quantity).toHaveValue('2 h 30');
    await expect(price(4)).toHaveValue('55.00');
    await expect(price(5)).toHaveValue('0');
  };

  await openRate.click();
  await rate.fill('199,99');
  await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(warning).toBeVisible();
  await expectDraftInputs();
  await expect(price(2)).toHaveValue('78.00');
  await expect(price(3)).toHaveValue('');
  expect((await get<Project>(`projects/${chantierA.id}`)).hourlyRateCents).toBeNull();

  await openRate.click();
  await expect(rate).toHaveValue('');
  await rate.fill('145,251');
  await rate.press('Enter');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await rate.fill('145,25');
  await rate.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(warning).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/${invoicePath}$`));
  await expect(price(2)).toHaveValue('145.25');
  await expect(price(3)).toHaveValue('145.25');
  await expect(clientSelect).toHaveValue(client.id);
  await expectDraftInputs();
  expect((await get<Invoice>(invoicePath)).lines).toEqual(before.lines);
  expect((await get<Invoice>(invoicePath)).attachments).toEqual(before.attachments);
  expect((await get<Project>(`projects/${chantierA.id}`)).hourlyRateCents).toBe(14525);
  expect((await get<Project>(`projects/${chantierB.id}`)).hourlyRateCents).toBe(13275);

  await addHourlyLine.click();
  await expect(price(6)).toHaveValue('145.25');
  await description(6).fill('Camion fictif A');
  await price(6).fill('150');
  await addHourlyLine.click();
  await expect(price(7)).toHaveValue('145.25');
  await description(7).fill('Camion fictif B');
  for (const index of [2, 5, 6, 7]) await enterHours(page, index);
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/${invoicePath}$`));
  await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
  const saved = await get<Invoice>(invoicePath);
  const savedPrices = [10525, 9850, 14525, 14525, 5500, 0, 15000, 14525];
  expect(saved.status).toBe('BROUILLON');
  expect(saved.lines.map((line) => line.unitPriceCents)).toEqual(savedPrices);
  expect(saved.lines[3]?.quantity).toBe(2.5);
  expect(saved.notes).toBe('Notes fictives en cours');
  expect(saved.attachments).toEqual(before.attachments);
  expect((await get<Project>(`projects/${chantierA.id}`)).hourlyRateCents).toBe(14525);

  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(price(2)).toHaveValue('145.25');
  await expect(price(3)).toHaveValue('145.25');
  await expect(price(5)).toHaveValue('0.00');

  await nav.getByRole('link', { name: 'Clients', exact: true }).click();
  await page.getByLabel('Rechercher', { exact: true }).fill(client.companyName);
  await page.getByRole('button', { name: 'Rechercher', exact: true }).click();
  await page.getByRole('button', { name: `${client.companyName} Société`, exact: true }).click();
  await page.getByRole('button', { name: 'Projets', exact: true }).click();
  await page
    .getByRole('listitem')
    .filter({ hasText: chantierA.name })
    .getByRole('button', { name: 'Modifier', exact: true })
    .click();
  const settings = page.getByRole('dialog', { name: 'Modifier le projet' });
  await expect(settings.getByLabel('Taux horaire ($/h)')).toHaveValue('145.25');
  await settings.getByLabel('Taux horaire ($/h)').fill('156.50');
  await settings.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(settings).toBeHidden();
  expect((await get<Invoice>(invoicePath)).lines).toEqual(saved.lines);

  await nav.getByRole('link', { name: 'Factures', exact: true }).click();
  await page.getByRole('link', { name: 'Nouvelle facture' }).click();
  await expect(clientSelect).toBeEnabled();
  await expect(project).toBeDisabled();
  await expect(addLine).toBeDisabled();
  await expect(addHourlyLine).toBeDisabled();
  await expect(description(0)).toBeDisabled();
  await expect(price(0)).toBeDisabled();
  await expect(catalog.first()).toBeDisabled();
  await clientSelect.selectOption(autreClient.id);
  await expect(project).toBeEnabled();
  await expect(project.locator('option')).toHaveCount(2);
  await project.selectOption(autreChantier.id);
  await expect(addLine).toBeEnabled();
  await clientSelect.selectOption(client.id);
  await expect(project).toHaveValue('');
  await expect(project.getByRole('option', { name: autreChantier.name })).toHaveCount(0);
  await expect(addLine).toBeDisabled();
  await project.selectOption(chantierA.id);
  await expect(addLine).toBeEnabled();
  await addHourlyLine.click();
  await expect(price(0)).toHaveValue('156.50');
  await description(0).fill('Première ligne fictive');
  await addLine.click();
  await expect(price(1)).toHaveValue('');
  await catalog.nth(1).selectOption(forfait.id);
  await expect(price(1)).toHaveValue('55.00');
  await catalog.nth(1).selectOption(service.id);
  await expect(price(1)).toHaveValue('156.50');

  await addLine.click();
  await catalog.nth(2).selectOption(forfait.id);
  await addLine.click();
  await catalog.nth(3).selectOption(forfait.id);
  await price(3).fill('98,50');
  await catalog.nth(3).selectOption(service.id);
  await expect(price(3)).toHaveValue('98,50');
  await addHourlyLine.click();
  await price(4).fill('0');
  await catalog.nth(4).selectOption(service.id);
  for (const index of [0, 1, 3, 4]) await enterHours(page, index);

  await project.selectOption(chantierB.id);
  await expect(price(0)).toHaveValue('132.75');
  await expect(price(1)).toHaveValue('132.75');
  await expect(price(2)).toHaveValue('55.00');
  await expect(price(3)).toHaveValue('98,50');
  await expect(price(4)).toHaveValue('0');

  const create = page.getByRole('button', { name: 'Créer la facture', exact: true });
  const missingPrice = page
    .getByRole('alert')
    .filter({ hasText: 'Chaque ligne doit avoir un prix unitaire.' });
  await price(1).fill('');
  await create.click();
  await expect(missingPrice).toBeVisible();
  await expect(price(1)).toHaveValue('');
  await catalog.nth(1).selectOption(service.id);
  await expect(price(1)).toHaveValue('132.75');

  await project.selectOption(chantierSansTaux.id);
  await expect(warning).toBeVisible();
  await expect(price(0)).toHaveValue('');
  await expect(price(1)).toHaveValue('');
  await expect(price(2)).toHaveValue('55.00');
  await expect(price(3)).toHaveValue('98,50');
  await expect(price(4)).toHaveValue('0');
  await create.click();
  await expect(missingPrice).toBeVisible();
  await catalog.nth(1).selectOption(service.id);
  await expect(price(1)).toHaveValue('78.00');
  await addHourlyLine.click();
  await description(5).fill('Ligne horaire ajoutée sans taux');
  await enterHours(page, 5, '09:00');
  await expect(price(5)).toHaveValue('');

  await project.selectOption(chantierB.id);
  await expect(warning).toBeHidden();
  await expect(price(0)).toHaveValue('132.75');
  await expect(price(1)).toHaveValue('132.75');
  await expect(price(5)).toHaveValue('132.75');

  await project.selectOption(chantierSansTaux.id);
  await expect(warning).toBeVisible();
  await expect(price(1)).toHaveValue('');
  await expect(price(5)).toHaveValue('');
  await expect(price(2)).toHaveValue('55.00');
  await expect(price(3)).toHaveValue('98,50');
  await expect(price(4)).toHaveValue('0');

  await project.selectOption(chantierB.id);
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/invoices') && response.request().method() === 'POST',
  );
  await create.click();
  const response = await createdResponse;
  expect(response.status()).toBe(201);
  const created: Invoice = await response.json();
  expect(created.totalCents).toBe(78701);
  await expect(page).toHaveURL(new RegExp(`/invoices/${created.id}$`));
  const reloaded = await get<Invoice>(`invoices/${created.id}`);
  expect(reloaded.projectId).toBe(chantierB.id);
  expect(reloaded.status).toBe('BROUILLON');
  expect(reloaded.lines.map((line) => line.unitPriceCents)).toEqual([13275, 13275, 5500, 9850, 0, 13275]);
  expect(reloaded.subtotalCents).toBe(68450);
  expect(reloaded.totalCents).toBe(78701);

  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(price(0)).toHaveValue('132.75');
  await expect(price(4)).toHaveValue('0.00');
  await catalog.nth(4).selectOption(service.id);
  await expect(price(4)).toHaveValue('0.00');

  await test.step('une ligne historique remplacée par un prix horaire automatique suit le chantier', async () => {
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    const historicalInvoiceRow = page.getByRole('row').filter({
      has: page.getByRole('cell', { name: draft.issueDate.slice(0, 10), exact: true }),
    });
    await historicalInvoiceRow.getByRole('cell', { name: client.companyName, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${invoicePath}$`));
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await expect(project).toHaveValue(chantierA.id);
    await expect(price(0)).toHaveValue('105.25');

    await catalog.nth(0).selectOption(forfait.id);
    await expect(price(0)).toHaveValue('55.00');
    await catalog.nth(0).selectOption(service.id);
    await expect(price(0)).toHaveValue('156.50');
    await catalog.nth(1).selectOption(service.id);
    await catalog.nth(4).selectOption(forfait.id);
    await price(5).fill('0');
    await catalog.nth(5).selectOption(service.id);

    await project.selectOption(chantierB.id);
    await expect(price(0)).toHaveValue('132.75');
    await expect(price(2)).toHaveValue('145.25');
    await expect(price(1)).toHaveValue('98.50');
    await expect(price(3)).toHaveValue('145.25');
    await expect(price(4)).toHaveValue('55.00');
    await expect(price(5)).toHaveValue('0');

    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/${invoicePath}$`));
    await expect(page.getByText(attachmentName, { exact: true })).toBeVisible();
    const historical = await get<Invoice>(invoicePath);
    const expectedPrices = [...savedPrices];
    expectedPrices[0] = 13275;
    expect(historical.projectId).toBe(chantierB.id);
    expect(historical.lines.map((line) => line.unitPriceCents)).toEqual(expectedPrices);
    expect(historical.lines[0]).not.toHaveProperty('workPeriod');
    expect(historical.attachments).toEqual(before.attachments);

    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await expect(project).toHaveValue(chantierB.id);
    await expect(price(0)).toHaveValue('132.75');
    await expect(price(1)).toHaveValue('98.50');
    await expect(price(4)).toHaveValue('55.00');
    await expect(price(5)).toHaveValue('0.00');
  });

  for (const hourlyRateCents of [-1, 10.5, '100', 2147483648]) {
    const response = await page.request.patch(`/api/projects/${chantierB.id}`, {
      headers,
      data: { hourlyRateCents },
    });
    expect(response.status()).toBe(400);
  }
  expect((await get<Project>(`projects/${chantierB.id}`)).hourlyRateCents).toBe(13275);
});

for (const hourlyRateCents of [13275, null]) {
  const rateScenario = hourlyRateCents === null ? 'sans taux' : 'avec un taux contractuel';
  const delayedList = hourlyRateCents === null ? '**/api/clients?pageSize=100' : '**/api/projects';

  test(`en édition, verrouille les lignes du chantier ${rateScenario} pendant le chargement`, async ({
    page,
  }) => {
    const loginResponse = page.waitForResponse('**/api/auth/login');
    await login(page);
    const { accessToken } = await (await loginResponse).json();
    const headers = { Authorization: `Bearer ${accessToken}` };
    const post = <T>(path: string, data: object) =>
      read<T>(page.request.post(`/api/${path}`, { headers, data }));

    const client = await post<Client>('clients', {
      companyName: `Client fictif liste retardée ${randomUUID().slice(0, 8)}`,
    });
    await post<Project>('projects', {
      companyId: client.id,
      name: 'Autre chantier fictif du même client',
      hourlyRateCents: 15650,
    });
    const project = await post<Project>('projects', {
      companyId: client.id,
      name: 'Chantier fictif sélectionné',
      hourlyRateCents,
    });
    const service = await post<Product>('products', {
      name: 'Service horaire fictif (liste retardée)',
      unit: 'heure',
      unitPriceCents: 7800,
    });
    const forfait = await post<Product>('products', {
      name: 'Forfait fictif (liste retardée)',
      unit: 'forfait',
      unitPriceCents: 5500,
    });
    const draft = await post<Invoice>('invoices', {
      clientId: client.id,
      projectId: project.id,
      lines: [{ description: 'Ligne historique fictive', quantity: 2, unitPriceCents: 10525 }],
    });
    const invoicePath = `/invoices/${draft.id}`;
    const nav = page.getByRole('navigation').first();
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('cell', { name: client.companyName, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${invoicePath}$`));

    let releaseList!: () => void;
    const listPending = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    await page.route(delayedList, async (route) => {
      await listPending;
      await route.continue();
    });

    const catalog = page.getByRole('combobox', { name: 'Choisir un produit du catalogue' });
    const addLine = page.getByRole('button', { name: '+ Ajouter une ligne', exact: true });
    const addHourlyLine = page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true });
    const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
    const price = (index: number) => page.locator(`#line-price-${index}`);
    const projectSelect = page.getByLabel('Projet', { exact: true });
    const clientSelect = page.getByLabel('Client *', { exact: true });
    const warning = page.getByText('Aucun taux horaire n’est configuré pour ce chantier.');
    const notes = page.getByLabel('Notes', { exact: true });

    try {
      const listRequest = page.waitForRequest(delayedList);
      await page.getByRole('button', { name: 'Modifier', exact: true }).click();
      await listRequest;
      await expect(price(0)).toHaveValue('105.25');
      await notes.fill('Brouillon fictif saisi pendant le chargement');
      if (hourlyRateCents === null) await expect(clientSelect).toBeDisabled();
      else await expect(clientSelect).toHaveValue(client.id);
      await expect(projectSelect).toBeDisabled();
      await expect(price(0)).toBeDisabled();
      await expect(page.locator('#line-desc-0')).toBeDisabled();
      await expect(page.locator('#line-qty-0')).toBeDisabled();
      await expect(catalog.first()).toBeDisabled();
      await expect(addLine).toBeDisabled();
      await expect(addHourlyLine).toBeDisabled();
      await expect(warning).toBeHidden();
      await expect(save).toBeDisabled();
    } finally {
      releaseList();
    }

    const expectedPrice = hourlyRateCents === null ? '78.00' : '132.75';
    await expect(clientSelect).toHaveValue(client.id);
    await expect(projectSelect).toHaveValue(project.id);
    await expect(addLine).toBeEnabled();
    await page.unroute(delayedList);
    await expect(price(0)).toHaveValue('105.25');
    await addLine.click();
    await catalog.nth(1).selectOption(service.id);
    await expect(price(1)).toHaveValue(expectedPrice);
    await addLine.click();
    await catalog.nth(2).selectOption(service.id);
    await price(2).fill('0');
    await expect(price(2)).toHaveValue('0');
    await addLine.click();
    await catalog.nth(3).selectOption(forfait.id);
    await expect(price(3)).toHaveValue('55.00');
    for (const index of [1, 2]) await enterHours(page, index);
    await expect(notes).toHaveValue('Brouillon fictif saisi pendant le chargement');
    if (hourlyRateCents === null) await expect(warning).toBeVisible();
    else await expect(warning).toBeHidden();

    const savedResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api${invoicePath}`) && response.request().method() === 'PATCH',
    );
    await save.click();
    const response = await savedResponse;
    const expectedPrices = [10525, hourlyRateCents ?? 7800, 0, 5500];
    expect(response.request().postDataJSON()).toMatchObject({
      projectId: project.id,
      lines: expectedPrices.map((unitPriceCents) => ({ unitPriceCents })),
    });
    expect(response.status()).toBe(200);
    const saved: Invoice = await response.json();
    expect(saved.projectId).toBe(project.id);
    expect(saved.status).toBe('BROUILLON');
    expect(saved.lines.map((line) => line.unitPriceCents)).toEqual(expectedPrices);
    await expect(page).toHaveURL(new RegExp(`${invoicePath}$`));

    const reloaded = await read<Invoice>(page.request.get(`/api${invoicePath}`, { headers }));
    expect(reloaded.projectId).toBe(project.id);
    expect(reloaded.lines.map((line) => line.unitPriceCents)).toEqual(expectedPrices);
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await expect(price(1)).toHaveValue(expectedPrice);
    await expect(price(2)).toHaveValue('0.00');
    await expect(notes).toHaveValue('Brouillon fictif saisi pendant le chargement');
  });
}
