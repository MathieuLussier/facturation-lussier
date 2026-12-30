import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
import type {
  BillingContactOptionsPage,
  Client,
  Contact,
  Invoice,
  Project,
} from '@facturation/core';
import { login } from './helpers';

async function read<T>(pending: Promise<APIResponse>): Promise<T> {
  const response = await pending;
  await expect(response).toBeOK();
  return response.json();
}

test('sélectionne les contacts du chantier et conserve le contact du client à la réouverture de la facture', async ({
  page,
}) => {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const get = <T>(path: string) => read<T>(page.request.get(`/api/${path}`, { headers }));
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));
  const patch = (path: string, data: object) =>
    page.request.patch(`/api/${path}`, { headers, data });

  const suffix = randomUUID().slice(0, 8);
  const client = await post<Client>('clients', { companyName: `Client fictif contacts ${suffix}` });
  const otherClient = await post<Client>('clients', {
    companyName: `Autre client fictif ${suffix}`,
  });
  const addContact = (companyId: string, name: string, title?: string) =>
    post<Contact>('contacts', { companyId, name, title, isBillingContact: true });
  const contacts: Contact[] = [];
  for (const [index, name] of [
    '01 Camille',
    '02 Bravo',
    '03 Charlie',
    '04 Delta',
    '05 Écho',
    '05 Écho',
    '07 Golf',
    '08 Sophie',
  ].entries()) {
    contacts.push(await addContact(client.id, name, `Équipe ${index + 1}`));
  }
  const clientContact = contacts[0]!;
  const selectedContact = contacts[7]!;
  const otherContact = await addContact(otherClient.id, '00 Sophie externe');
  const archived = await addContact(client.id, '00 Contact archivé');
  await read<Contact>(patch(`contacts/${archived.id}/archive`, {}));
  const historicalContact = await addContact(client.id, '00 Contact historique');
  const projectA = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif A',
    billingContactIds: [historicalContact.id],
  });
  const projectB = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif B',
  });
  const lines = [{ description: 'Travail fictif', quantity: 1, unitPriceCents: 15000 }];
  const existingInvoice = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: projectA.id,
    billingContactId: historicalContact.id,
    lines,
  });
  await read<Contact>(patch(`contacts/${historicalContact.id}`, { isBillingContact: false }));

  const optionsPath = `contacts/billing-options?companyId=${client.id}`;
  const first = await get<BillingContactOptionsPage>(optionsPath);
  expect(first.items).toHaveLength(5);
  expect(first.nextCursor).toBeTruthy();
  const second = await get<BillingContactOptionsPage>(`${optionsPath}&cursor=${first.nextCursor}`);
  expect(second.nextCursor).toBeNull();
  const foundIds = [...first.items, ...second.items].map(({ id }) => id);
  expect(foundIds).toHaveLength(contacts.length);
  expect(new Set(foundIds)).toEqual(new Set(contacts.map(({ id }) => id)));
  expect(
    (await get<BillingContactOptionsPage>(`${optionsPath}&search=sophie`)).items.map(
      ({ id }) => id,
    ),
  ).toEqual([selectedContact.id]);

  expect(
    (await patch(`projects/${projectB.id}`, { billingContactIds: [otherContact.id] })).status(),
  ).toBe(400);
  expect(
    (await patch(`projects/${projectB.id}`, { billingContactIds: [archived.id] })).status(),
  ).toBe(400);
  const rejectedInvoice = await page.request.post('/api/invoices', {
    headers,
    data: {
      clientId: client.id,
      projectId: projectA.id,
      billingContactId: otherContact.id,
      lines,
    },
  });
  expect(rejectedInvoice.status()).toBe(400);
  expect((await get<Project>(`projects/${projectB.id}`)).billingContacts).toEqual([]);

  const nav = page.getByRole('navigation').first();
  const openClientProjects = async () => {
    await nav.getByRole('link', { name: 'Clients', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Rechercher', exact: true }).fill(client.companyName);
    await page.getByRole('button', { name: 'Rechercher', exact: true }).click();
    await page.getByRole('button', { name: `${client.companyName} Société`, exact: true }).click();
    await page.getByRole('button', { name: 'Projets', exact: true }).click();
  };
  const dialog = page.getByRole('dialog', { name: 'Modifier le projet' });
  const openProject = (project: Project) =>
    page
      .getByRole('listitem')
      .filter({ hasText: project.name })
      .getByRole('button', { name: 'Modifier', exact: true })
      .click();
  const openContacts = () => dialog.getByRole('button', { name: 'Choisir les contacts' }).click();
  const results = dialog.getByRole('list', { name: 'Résultats de recherche' });
  const search = dialog.getByRole('searchbox', { name: 'Rechercher un contact' });
  const selected = dialog.getByRole('list', { name: 'Contacts sélectionnés' });
  const saveProject = async () => {
    await dialog.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(dialog).toBeHidden();
  };

  await openClientProjects();
  await openProject(projectA);
  await expect(selected.getByText(historicalContact.name)).toBeVisible();
  const firstOptions = `**/api/${optionsPath}`;
  let releaseFirstPage!: () => void;
  const firstPageGate = new Promise<void>((resolve) => {
    releaseFirstPage = resolve;
  });
  await page.route(firstOptions, async (route) => {
    await firstPageGate;
    await route.continue();
  });
  try {
    await openContacts();
    await expect(dialog.getByRole('status')).toHaveText('Chargement des contacts…');
  } finally {
    releaseFirstPage();
  }
  await expect(results.getByRole('checkbox')).toHaveCount(5);
  await page.unroute(firstOptions);
  await expect(results.getByRole('checkbox', { name: /08 Sophie/ })).toHaveCount(0);
  await page.route(
    `**/api/${optionsPath}&cursor=${first.nextCursor}`,
    async (route) => {
      const response = await route.fetch();
      const nextPage: BillingContactOptionsPage = await response.json();
      await route.fulfill({
        response,
        json: { ...nextPage, items: [first.items[0], ...nextPage.items] },
      });
    },
    { times: 1 },
  );
  await results.hover();
  await page.mouse.wheel(0, 250);
  await expect(results.getByRole('checkbox')).toHaveCount(8);
  await expect(results.getByRole('checkbox', { name: /01 Camille/ })).toHaveCount(1);
  await expect(results.getByRole('checkbox', { name: /05 Écho/ })).toHaveCount(2);
  await results.getByRole('checkbox', { name: /08 Sophie/ }).check();

  await search.fill('introuvable');
  await expect(dialog.getByRole('status')).toHaveText('Aucun contact de facturation trouvé.');
  await expect(selected.getByText(selectedContact.name)).toBeVisible();
  const failingSearch = `**/api/${optionsPath}&search=sophie`;
  await page.route(failingSearch, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await search.fill('sophie');
  await expect(dialog.getByRole('alert')).toHaveText('Impossible de charger les contacts.');
  await dialog.getByRole('button', { name: 'Réessayer' }).click();
  await expect(results.getByRole('checkbox')).toHaveCount(1);
  await expect(results.getByRole('checkbox', { name: /08 Sophie/ })).toBeChecked();

  const obsoleteSearch = `**/api/${optionsPath}&search=camille`;
  const releaseObsolete = Promise.withResolvers<void>();
  await page.route(
    obsoleteSearch,
    async (route) => {
      await releaseObsolete.promise;
      await route.fulfill({ json: { items: [clientContact], nextCursor: null } });
    },
    { times: 1 },
  );
  try {
    const obsoleteRequestStarted = page.waitForRequest(obsoleteSearch);
    await search.fill('camille');
    const obsoleteRequest = await obsoleteRequestStarted;
    const canceled = page.waitForEvent('requestfailed', {
      predicate: (request) => request === obsoleteRequest,
      timeout: 5000,
    });
    await search.fill('sophie');
    await canceled;
    await expect(results.getByRole('checkbox', { name: /08 Sophie/ })).toBeChecked();
  } finally {
    releaseObsolete.resolve();
  }
  await expect(results.getByRole('checkbox')).toHaveCount(1);
  await expect(results.getByRole('checkbox', { name: /01 Camille/ })).toHaveCount(0);
  await saveProject();
  expect(
    new Set((await get<Project>(`projects/${projectA.id}`)).billingContacts.map(({ id }) => id)),
  ).toEqual(new Set([historicalContact.id, selectedContact.id]));

  await openClientProjects();
  await openProject(projectA);
  await expect(selected.getByText(selectedContact.name)).toBeVisible();
  await openContacts();
  await expect(results.getByRole('checkbox')).toHaveCount(5);
  await expect(results.getByRole('checkbox', { name: /08 Sophie/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
  await openProject(projectB);
  await openContacts();
  await search.fill('sophie');
  await expect(results.getByRole('checkbox')).toHaveCount(1);
  await results.getByRole('checkbox', { name: /08 Sophie/ }).check();
  await saveProject();
  expect(
    (await get<Project>(`projects/${projectB.id}`)).billingContacts.map(({ id }) => id),
  ).toEqual([selectedContact.id]);

  const invoiceBefore = await get<Invoice>(`invoices/${existingInvoice.id}`);
  expect(invoiceBefore).toMatchObject({
    billingContactId: existingInvoice.billingContactId,
    updatedAt: existingInvoice.updatedAt,
    status: existingInvoice.status,
    lines: existingInvoice.lines,
  });

  const openNewInvoice = async () => {
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('link', { name: 'Nouvelle facture', exact: true }).click();
  };
  await openNewInvoice();
  const projectSelect = page.getByLabel('Projet', { exact: true });
  const contactSelect = page.getByLabel('Contact de facturation', { exact: true });
  const create = page.getByRole('button', { name: 'Créer la facture', exact: true });
  await page.getByLabel('Client *', { exact: true }).selectOption(client.id);
  await expect(projectSelect).toHaveValue('');
  await expect(contactSelect.locator(`option[value="${clientContact.id}"]`)).toHaveCount(1);
  await expect(create).toBeDisabled();
  await contactSelect.selectOption(clientContact.id);
  await projectSelect.selectOption(projectA.id);
  await expect(contactSelect).toHaveValue(clientContact.id);
  await expect(contactSelect.locator(`optgroup[label="Contacts du chantier"] option`)).toHaveCount(
    2,
  );
  await expect(contactSelect.locator(`option[value="${selectedContact.id}"]`)).toHaveCount(1);
  await expect(contactSelect.locator(`option[value="${otherContact.id}"]`)).toHaveCount(0);
  await projectSelect.selectOption(projectB.id);
  await expect(contactSelect).toHaveValue(clientContact.id);
  await expect(
    contactSelect.locator(`optgroup[label="Contacts du chantier"] > option`),
  ).toHaveAttribute('value', selectedContact.id);
  await page.locator('#line-desc-0').fill('Travail fictif');
  await page.locator('#line-price-0').fill('150');
  const creationResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/invoices') && response.request().method() === 'POST',
  );
  await create.click();
  const response = await creationResponse;
  expect(response.status()).toBe(201);
  const created: Invoice = await response.json();
  expect(created).toMatchObject({ projectId: projectB.id, billingContactId: clientContact.id });
  await expect(page).toHaveURL(new RegExp(`/invoices/${created.id}$`));
  expect(await get<Invoice>(`invoices/${created.id}`)).toMatchObject({
    projectId: projectB.id,
    billingContactId: clientContact.id,
  });

  await expect(page.getByText(clientContact.name, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(contactSelect).toHaveValue(clientContact.id);
  await expect(contactSelect.locator('option:checked')).toContainText(clientContact.name);
  await expect(contactSelect.locator(`option[value="${clientContact.id}"]`)).toHaveCount(1);
  await expect(contactSelect.locator(`option[value="${selectedContact.id}"]`)).toHaveCount(1);
  await expect(contactSelect.locator(`option[value="${contacts[1]!.id}"]`)).toHaveCount(0);

  const notes = 'Notes fictives modifiées en conservant Camille';
  await page.getByLabel('Notes', { exact: true }).fill(notes);
  const updateResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/invoices/${created.id}`) &&
      response.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  expect((await updateResponse).status()).toBe(200);
  await expect(contactSelect).toBeHidden();
  await expect(page.getByText(clientContact.name, { exact: true })).toBeVisible();
  expect(await get<Invoice>(`invoices/${created.id}`)).toMatchObject({
    projectId: projectB.id,
    billingContactId: clientContact.id,
    notes,
  });
  expect(
    (await get<Project>(`projects/${projectB.id}`)).billingContacts.map(({ id }) => id),
  ).toEqual([selectedContact.id]);

  const sends: string[] = [];
  await page.route('**/api/invoices/*/{send,remind}', (route) => {
    sends.push(route.request().url());
    return route.abort();
  });
  const notice = page.getByText(/Aucune adresse courriel valide à proposer/);

  // La fiche vient d’être enregistrée. Un nouveau page.goto consommerait
  // un renouvellement de session supplémentaire dans ce lot Chromium.
  await test.step('signale l’absence d’adresse puis relit le contact sans quitter la fiche', async () => {
    await expect(page).toHaveURL(`/invoices/${created.id}`);
    await expect(notice).toBeVisible();
    await page.getByRole('button', { name: 'Voir le PDF', exact: true }).click();
    await expect(page.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
    await page.getByRole('button', { name: 'Fermer l’aperçu' }).click();

    const open = page.getByRole('button', { name: 'Envoyer par courriel' });
    const dialog = page.getByRole('dialog', { name: 'Composer le courriel' });
    const to = dialog.getByLabel('À', { exact: true });
    await open.click();
    await expect(to).toHaveValue('');
    await to.fill('ponctuel@example.test');
    await expect(dialog.getByRole('region', { name: 'Récapitulatif avant envoi' })).toContainText(
      'ponctuel@example.test',
    );
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(notice).toBeVisible();

    await read(patch(`contacts/${clientContact.id}`, { email: 'choix@example.test' }));
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await page.getByRole('button', { name: 'Annuler les modifications' }).click();
    await expect(open).toBeVisible();
    await expect(notice).toHaveCount(0);
    await open.click();
    await expect(to).toHaveValue('choix@example.test');
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    expect(sends).toEqual([]);
  });

  const withoutProject = await post<Invoice>('invoices', {
    clientId: client.id,
    billingContactId: clientContact.id,
    lines,
  });
  expect(await get<Invoice>(`invoices/${withoutProject.id}`)).toMatchObject({
    projectId: null,
    billingContactId: clientContact.id,
  });

  await test.step('soumet uniquement le contact visible après une erreur de chargement', async () => {
    const projectC = await post<Project>('projects', {
      companyId: client.id,
      name: 'Chantier fictif C',
      billingContactIds: [clientContact.id],
    });
    await openNewInvoice();
    const contactsUrl = `**/api/contacts?companyId=${client.id}`;
    await page.route(contactsUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
    const contactsResponse = page.waitForResponse(contactsUrl);
    await page.getByLabel('Client *', { exact: true }).selectOption(client.id);
    expect((await contactsResponse).status()).toBe(503);

    await projectSelect.selectOption(projectA.id);
    await contactSelect.selectOption(selectedContact.id);
    await projectSelect.selectOption(projectB.id);
    await expect(contactSelect).toHaveValue(selectedContact.id);

    await projectSelect.selectOption(projectC.id);
    await expect(contactSelect.locator('option:checked')).toHaveText('— Aucun —');
    await expect(contactSelect.locator(`option[value="${selectedContact.id}"]`)).toHaveCount(0);
    await expect(contactSelect.locator(`option[value="${clientContact.id}"]`)).toHaveCount(1);
    await page.locator('#line-desc-0').fill('Travail fictif après changement de chantier');
    await page.locator('#line-price-0').fill('150');
    const submitted = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/invoices') && response.request().method() === 'POST',
    );
    await create.click();
    const response = await submitted;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).not.toHaveProperty('billingContactId');
    const saved: Invoice = await response.json();
    expect(await get<Invoice>(`invoices/${saved.id}`)).toMatchObject({
      projectId: projectC.id,
      billingContactId: null,
    });
  });

  await test.step('propose le destinataire du détail authentifié sans envoyer', async () => {
    const open = page.getByRole('button', { name: 'Envoyer par courriel' });
    const dialog = page.getByRole('dialog', { name: 'Composer le courriel' });
    const to = dialog.getByLabel('À', { exact: true });
    const checkRecipient = async (id: string, email: string) => {
      const detail = page.waitForResponse(`**/api/invoices/${id}`);
      await page.goto(`/invoices/${id}`);
      expect(await (await detail).json()).toMatchObject({
        clientId: client.id,
        client: { id: client.id, email: 'initial@example.test' },
        projectId: projectB.id,
        project: { id: projectB.id, companyId: client.id },
      });
      await expect(open).toBeVisible();
      await expect(notice).toHaveCount(0);
      await open.click();
      await expect(to).toHaveValue(email);
      await expect(dialog.getByRole('radio')).toHaveCount(0);
      await expect(dialog.getByRole('region', { name: 'Récapitulatif avant envoi' })).toContainText(
        email,
      );
      await dialog.getByRole('button', { name: 'Annuler' }).click();
    };

    await read(patch(`clients/${client.id}`, { email: 'initial@example.test' }));
    const inherited = await post<Invoice>('invoices', {
      clientId: client.id,
      projectId: projectB.id,
      lines,
    });
    expect(inherited.billingContactId).toBeNull();
    await checkRecipient(inherited.id, 'initial@example.test');
    await read(patch(`contacts/${selectedContact.id}`, { email: 'chantier@example.test' }));
    const duplicate = contacts[1]!;
    const second = contacts[2]!;
    await read(patch(`contacts/${duplicate.id}`, { email: 'chantier@example.test' }));
    await read(
      patch(`projects/${projectB.id}`, {
        billingContactIds: [selectedContact.id, duplicate.id, second.id],
      }),
    );
    await checkRecipient(inherited.id, 'chantier@example.test');

    await read(patch(`contacts/${second.id}`, { email: 'second@example.test' }));
    // Relire le chantier depuis la fiche, puis rouvrir le composeur du même brouillon.
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await page.getByRole('button', { name: 'Annuler les modifications' }).click();
    await expect(notice).toHaveCount(0);
    const selected = dialog.getByRole('radio', { checked: true });
    await open.click();
    await expect(to).toHaveValue('');
    await expect(selected).toHaveCount(0);
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await dialog.getByRole('radio', { name: 'second@example.test' }).check();
    await expect(to).toHaveValue('second@example.test');
    await expect(dialog.getByRole('region', { name: 'Récapitulatif avant envoi' })).toContainText(
      'second@example.test',
    );
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await open.click();
    await expect(to).toHaveValue('');
    await expect(selected).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    // Une réponse tronquée à l'ouverture ne doit pas faire disparaître les deux choix.
    await page.route(
      `**/api/invoices/${inherited.id}`,
      async (route) => {
        const response = await route.fetch();
        const detail = await response.json();
        delete detail.project.billingContacts;
        await route.fulfill({ response, json: detail });
      },
      { times: 1 },
    );
    const edit = page.getByRole('button', { name: 'Modifier', exact: true });
    await edit.click();
    await expect(page.getByRole('button', { name: 'Actualiser la facture' })).toBeVisible();
    await expect(open).toBeDisabled();
    await expect(dialog).toBeHidden();
    await edit.click();
    await page.getByRole('button', { name: 'Annuler les modifications' }).click();
    await open.click();
    await expect(to).toHaveValue('');
    await expect(selected).toHaveCount(0);
    await expect(dialog.getByRole('radio', { name: 'chantier@example.test' })).toBeVisible();
    await expect(dialog.getByRole('radio', { name: 'second@example.test' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Annuler' }).click();

    expect((await get<Invoice>(`invoices/${inherited.id}`)).billingContactId).toBeNull();
    await checkRecipient(created.id, 'choix@example.test');
    expect(sends).toEqual([]);
  });
});
