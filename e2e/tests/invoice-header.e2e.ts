import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
import type { Client, Contact, Invoice, Product, Project } from '@facturation/core';
import { login } from './helpers';

test('modifie seulement l’en-tête d’une facture existante sans chantier', async ({ page }) => {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const read = async <T>(response: APIResponse): Promise<T> => {
    await expect(response).toBeOK();
    return response.json();
  };
  const post = async <T>(path: string, data: object) =>
    read<T>(await page.request.post(`/api/${path}`, { headers, data }));

  const client = await post<Client>('clients', {
    companyName: `Client fictif sans chantier ${randomUUID().slice(0, 8)}`,
  });
  const contact = await post<Contact>('contacts', {
    companyId: client.id,
    name: 'Contact de facturation fictif',
    isBillingContact: true,
  });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif proposé',
    hourlyRateCents: 13275,
  });
  await post<Product>('products', {
    name: 'Service horaire fictif pour en-tête',
    unit: 'heure',
    unitPriceCents: 7800,
  });
  const before = await post<Invoice>('invoices', {
    clientId: client.id,
    issueDate: '2026-06-01T14:30:00.000Z',
    dueDate: '2026-07-01T14:30:00.000Z',
    notes: 'Note fictive originale',
    lines: [
      { description: 'Service historique fictif', quantity: 2.5, unitPriceCents: 10525 },
      { description: 'Dérogation historique fictive', quantity: 1, unitPriceCents: 0 },
    ],
  });
  expect(before.projectId).toBeNull();

  const invoices = page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true });
  await invoices.click();
  const invoicePath = `/invoices/${before.id}`;
  await page.getByRole('cell', { name: client.companyName, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${invoicePath}$`));
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();

  const projectSelect = page.getByLabel('Projet', { exact: true });
  const contactSelect = page.getByLabel('Contact de facturation', { exact: true });
  const clientSelect = page.getByLabel('Client *', { exact: true });
  const notes = page.getByLabel('Notes', { exact: true });
  const description = page.locator('#line-desc-0');
  const quantity = page.locator('#line-qty-0');
  const price = page.locator('#line-price-0');
  const add = page.getByRole('button', { name: '+ Ajouter une ligne', exact: true });
  const hourly = page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true });
  const remove = page.getByRole('button', { name: 'Retirer la ligne' });
  const catalog = page.getByRole('combobox', { name: 'Choisir un produit du catalogue' });
  const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
  const expectReadOnlyLines = async () => {
    await expect(projectSelect).toHaveValue('');
    await expect(description).toHaveValue('Service historique fictif');
    await expect(quantity).toHaveValue('2.5');
    await expect(price).toHaveValue('105.25');
    await expect(page.locator('#line-price-1')).toHaveValue('0.00');
    await expect(remove).toHaveCount(2);
    for (const control of [
      description,
      quantity,
      price,
      add,
      hourly,
      remove.first(),
      catalog.first(),
    ]) {
      await expect(control).toBeDisabled();
    }
  };

  await expect(clientSelect).toHaveValue(client.id);
  await expectReadOnlyLines();
  await expect(save).toBeEnabled();

  // Les changements de lignes faits avec un projet ne passent pas dans l'en-tête seul.
  await projectSelect.selectOption(project.id);
  await remove.nth(1).click();
  await description.fill('Modification fictive de ligne');
  await hourly.click();
  await expect(page.locator('#line-price-1')).toHaveValue('132.75');
  await projectSelect.selectOption('');
  await expectReadOnlyLines();

  await notes.fill('Note fictive mise à jour');
  await contactSelect.selectOption(contact.id);
  const savedResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api${invoicePath}`) && response.request().method() === 'PATCH',
  );
  await save.click();
  const response = await savedResponse;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({
    expectedUpdatedAt: before.updatedAt,
    notes: 'Note fictive mise à jour',
    billingContactId: contact.id,
  });
  await expect(page).toHaveURL(new RegExp(`${invoicePath}$`));

  const after = await read<Invoice>(await page.request.get(`/api${invoicePath}`, { headers }));
  expect(after).toMatchObject({
    projectId: null,
    clientId: client.id,
    billingContactId: contact.id,
    notes: 'Note fictive mise à jour',
    issueDate: before.issueDate,
    dueDate: before.dueDate,
    subtotalCents: before.subtotalCents,
    gstCents: before.gstCents,
    qstCents: before.qstCents,
    totalCents: before.totalCents,
    lines: before.lines,
  });
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(notes).toHaveValue('Note fictive mise à jour');
  await expect(contactSelect).toHaveValue(contact.id);
  await expectReadOnlyLines();

  await invoices.click();
  await page.getByRole('link', { name: 'Nouvelle facture' }).click();
  await clientSelect.selectOption(client.id);
  await expect(projectSelect).toBeEnabled();
  await expect(projectSelect).toHaveValue('');
  await expect(add).toBeDisabled();
  await expect(hourly).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Créer la facture', exact: true })).toBeDisabled();
});
