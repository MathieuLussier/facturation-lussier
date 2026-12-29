import { randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Page, type Request } from '@playwright/test';
import type { Client, Invoice, Paginated, Project } from '@facturation/core';
import { login, testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();

const internalDetail = 'Détail interne fictif de la facture';
const cases = [
  {
    status: 400,
    message: 'Vérifiez les renseignements et les lignes de la facture, puis réessayez.',
  },
  {
    status: null,
    message: 'Connexion réseau indisponible. Vérifiez votre connexion Internet et réessayez.',
  },
  {
    status: 503,
    message: 'Le serveur rencontre un problème. Réessayez dans quelques instants.',
  },
];

async function read<T>(pending: Promise<APIResponse>): Promise<T> {
  const response = await pending;
  await expect(response).toBeOK();
  return response.json();
}

async function setupProject(page: Page, headers: { Authorization: string }) {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));

  const client = await post<Client>('clients', {
    companyName: `Client fictif erreurs ${randomUUID().slice(0, 8)}`,
  });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Projet fictif',
  });
  return { post, client, project };
}

function invoicesLink(page: Page) {
  return page.getByRole('navigation').first().getByRole('link', { name: 'Factures', exact: true });
}

async function openInvoice(page: Page, companyName: string): Promise<void> {
  await invoicesLink(page).click();
  await page.getByRole('cell', { name: companyName, exact: true }).click();
}

function pngFile(name: string) {
  return {
    name,
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwSJgAAAHkASHKbNIyAAAAAElFTkSuQmCC',
      'base64',
    ),
  };
}

test('édite sur la fiche et conserve la saisie et le bon joint jusqu’à la reprise', async ({
  authenticatedSession: { page, headers },
}) => {
  const { post, client, project } = await setupProject(page, headers);
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    notes: 'Notes enregistrées',
    lines: [{ description: 'Ligne enregistrée', quantity: 1, unitPriceCents: 4500 }],
  });
  const invoicePath = `/invoices/${draft.id}`;
  const attachmentName = 'bon-travail-fictif.png';
  const stored = await read<Invoice['attachments']>(
    page.request.post(`/api${invoicePath}/attachments`, {
      headers,
      multipart: { file: pngFile(attachmentName) },
    }),
  );
  expect(stored).toHaveLength(1);

  await openInvoice(page, client.companyName);
  await expect(page).toHaveURL(invoicePath);
  const readHeading = page.getByRole('heading', { name: 'Brouillon', exact: true });
  const editHeading = page.getByRole('heading', { name: /Facture en cours de modification/ });
  const attachment = page.getByText(attachmentName, { exact: true });
  await expect(readHeading).toBeVisible();
  await expect(attachment).toBeVisible();
  const documentRequests: string[] = [];
  const recordDocument = (request: Request) => {
    if (request.resourceType() === 'document') documentRequests.push(request.url());
  };
  page.on('request', recordDocument);

  const notes = page.getByLabel('Notes', { exact: true });
  const description = page.locator('#line-desc-0');
  const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(page).toHaveURL(invoicePath);
  await expect(editHeading).toBeFocused();
  await expect(readHeading).toBeHidden();
  await notes.fill('Saisie à annuler');
  await page.getByRole('button', { name: 'Annuler les modifications', exact: true }).click();
  await expect(readHeading).toBeVisible();
  await expect(page.getByText('Notes enregistrées', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Action', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Modifier', exact: true }).click();
  await expect(editHeading).toBeVisible();
  await expect(page).toHaveURL(invoicePath);
  await expect(notes).toHaveValue('Notes enregistrées');
  await notes.fill('Notes fictives à conserver');
  await description.fill('Ligne fictive à conserver');

  const attachmentResponse = page.waitForResponse((response) =>
    response.url().endsWith(`/api${invoicePath}/attachments/${stored?.[0]?.id}/download`),
  );
  await page.getByRole('button', { name: `Voir la pièce jointe : ${attachmentName}` }).click();
  const response = await attachmentResponse;
  expect(response.status()).toBe(200);
  expect(response.request().headers().authorization).toMatch(/^Bearer /);
  const viewer = page.getByRole('dialog', { name: attachmentName });
  await expect(viewer.getByRole('img', { name: attachmentName })).toBeVisible();
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expect(viewer).toBeHidden();
  await expect(notes).toHaveValue('Notes fictives à conserver');
  await expect(description).toHaveValue('Ligne fictive à conserver');
  await expect(editHeading).toBeVisible();
  await expect(page.getByRole('button', { name: 'Envoyer par courriel', exact: true })).toBeDisabled();

  for (const { status, message } of cases) {
    await page.route(
      `**/api${invoicePath}`,
      (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        return status === null
          ? route.abort('internetdisconnected')
          : route.fulfill({ status, json: { message: [internalDetail] } });
      },
      { times: 1 },
    );
    await save.click();
    await expect(page.getByRole('alert')).toHaveText(message);
    await expect(page.getByText(internalDetail)).toBeHidden();
    await expect(notes).toHaveValue('Notes fictives à conserver');
    await expect(description).toHaveValue('Ligne fictive à conserver');
    await expect(page.getByLabel('Projet', { exact: true })).toHaveValue(project.id);
    await expect(editHeading).toBeVisible();
    await expect(attachment).toBeVisible();
    await expect(page).toHaveURL(invoicePath);
  }

  const persisted = await read<Invoice>(page.request.get(`/api${invoicePath}`, { headers }));
  expect(persisted.status).toBe('BROUILLON');
  expect(persisted.notes).toBe(draft.notes);
  expect(persisted.lines).toEqual(draft.lines);
  expect(persisted.attachments).toEqual(stored);

  await save.click();
  await expect(readHeading).toBeVisible();
  await expect(editHeading).toBeHidden();
  await expect(page.getByRole('cell', { name: 'Ligne fictive à conserver', exact: true })).toBeVisible();
  await expect(page.getByText('Notes fictives à conserver', { exact: true })).toBeVisible();
  await expect(attachment).toBeVisible();
  await expect(page).toHaveURL(invoicePath);
  page.off('request', recordDocument);
  expect(documentRequests).toEqual([]);
  const saved = await read<Invoice>(page.request.get(`/api${invoicePath}`, { headers }));
  expect(saved.notes).toBe('Notes fictives à conserver');
  expect(saved.lines[0]?.description).toBe('Ligne fictive à conserver');
  expect(saved.attachments).toEqual(stored);

  // Le lien direct recharge le document et doit retrouver la session réelle.
  const legacyEditPath = `${invoicePath}/edit`;
  const [refresh, me] = await Promise.all([
    page.waitForResponse('**/api/auth/refresh'),
    page.waitForResponse('**/api/auth/me'),
    page.goto(legacyEditPath),
  ]);
  expect(refresh.status()).toBe(200);
  expect(me.status()).toBe(200);
  await expect(page).toHaveURL(legacyEditPath);
  await expect(page.getByRole('heading', { name: 'Modifier la facture', exact: true })).toBeVisible();
  await expect(notes).toHaveValue(saved.notes ?? '');
});

test('crée un brouillon puis vérifie les actions d’une facture non modifiable', async ({
  authenticatedSession: { page, headers },
}) => {
  const { client, project } = await setupProject(page, headers);
  await invoicesLink(page).click();
  await page.getByRole('link', { name: 'Nouvelle facture', exact: true }).click();
  await page.getByLabel('Client *', { exact: true }).selectOption(client.id);
  await page.getByLabel('Projet', { exact: true }).selectOption(project.id);
  await page.getByLabel('Description', { exact: true }).fill('Prestation fictive');
  await page.locator('#line-price-0').fill('45.00');
  const created = page.waitForResponse(
    (response) => response.url().endsWith('/api/invoices') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Créer la facture', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const draft: Invoice = await response.json();
  const invoicePath = `/invoices/${draft.id}`;
  await expect(page).toHaveURL(invoicePath);
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Prestation fictive', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toBeVisible();

  await page.route(`**/api${invoicePath}`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      json: {
        ...draft,
        reference: 'FAC-FICTIVE-59',
        status: 'PAYEE',
        paidAt: draft.issueDate,
        paymentMethod: 'CHEQUE',
        editable: false,
        deletable: false,
      },
    });
  });

  await openInvoice(page, client.companyName);
  await expect(page.getByRole('heading', { name: 'FAC-FICTIVE-59', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Modifier', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Facture en cours de modification/ })).toHaveCount(0);
  await expect(page).toHaveURL(invoicePath);
});

test('invite à vérifier le brouillon et ses pièces après la perte d’une réponse réussie', async ({
  authenticatedSession: { page, headers },
}) => {
  const { client, project } = await setupProject(page, headers);
  const invoices = invoicesLink(page);
  await invoices.click();
  await page.getByRole('link', { name: 'Nouvelle facture' }).click();
  await page.getByLabel('Client *', { exact: true }).selectOption(client.id);
  await page.getByLabel('Projet', { exact: true }).selectOption(project.id);
  const notes = page.getByLabel('Notes', { exact: true });
  const description = page.locator('#line-desc-0');
  await notes.fill('Notes du brouillon fictif');
  await description.fill('Ligne du brouillon fictif');
  await page.locator('#line-price-0').fill('45.00');

  const create = page.getByRole('button', { name: 'Créer la facture', exact: true });
  await page.route(
    '**/api/invoices',
    (route) => route.fulfill({ status: 503, json: { message: internalDetail } }),
    { times: 1 },
  );
  await create.click();
  await expect(page.getByRole('alert')).toHaveText(
    'Le serveur ne confirme pas la création du brouillon. Vérifiez la liste des factures avant de réessayer.',
  );
  await expect(page.getByText(internalDetail)).toBeHidden();
  const { items } = await read<Paginated<Invoice>>(
    page.request.get('/api/invoices?pageSize=500', { headers }),
  );
  expect(items.some((invoice) => invoice.clientId === client.id)).toBe(false);

  await page.route(
    '**/api/invoices',
    async (route) => {
      // L’API écrit le brouillon, puis le navigateur perd la réponse HTTP.
      await expect(await route.fetch()).toBeOK();
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await create.click();
  await expect(page.getByRole('alert')).toHaveText(
    'Connexion réseau interrompue. Vérifiez la liste des factures avant de réessayer.',
  );
  await expect(page).toHaveURL('/invoices/new');
  await expect(notes).toHaveValue('Notes du brouillon fictif');
  await expect(description).toHaveValue('Ligne du brouillon fictif');
  await expect(page.getByLabel('Projet', { exact: true })).toHaveValue(project.id);

  await page.getByRole('link', { name: '← Factures', exact: true }).click();
  const persistedDraft = page.getByRole('cell', { name: client.companyName, exact: true });
  await expect(persistedDraft).toHaveCount(1);
  await persistedDraft.click();
  const draftHeading = page.getByRole('heading', { name: 'Brouillon', exact: true });
  await expect(draftHeading).toBeVisible();
  await expect(page.getByText('Notes du brouillon fictif', { exact: true })).toBeVisible();

  const invoicePath = new URL(page.url()).pathname;
  const existingName = 'piece-existante.png';
  const newName = 'piece-non-confirmee.png';
  const existing = page.getByText(existingName, { exact: true });
  const newAttachment = page.getByText(newName, { exact: true });
  const attachmentPath = `/api${invoicePath}/attachments`;
  const chooseAttachment = async (name: string) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Ajouter un fichier', exact: true }).click();
    await (await chooser).setFiles(pngFile(name));
  };
  await chooseAttachment(existingName);
  await expect(existing).toBeVisible();

  await page.route(
    `**${attachmentPath}`,
    async (route) => {
      await expect(await route.fetch()).toBeOK();
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await chooseAttachment(newName);
  await expect(
    page
      .getByRole('status')
      .and(
        page.getByText(
          'Connexion réseau interrompue. Rechargez la facture et vérifiez ses pièces jointes avant de réessayer.',
          { exact: true },
        ),
      ),
  ).toBeVisible();
  await expect(existing).toBeVisible();
  await expect(newAttachment).toBeHidden();
  await expect(draftHeading).toBeVisible();

  await invoices.click();
  await persistedDraft.click();
  await expect(draftHeading).toBeVisible();
  await expect(existing).toHaveCount(1);
  await expect(newAttachment).toHaveCount(1);
});

test('refuse un projet archivé après sélection sans perdre la nouvelle facture', async ({
  authenticatedSession: { page, headers },
}) => {
  const { post, client, project } = await setupProject(page, headers);
  const active = await post<Project>('projects', { companyId: client.id, name: 'Projet actif' });
  await page.goto('/invoices/new');
  await page.locator('#inv-client').selectOption(client.id);
  const projects = page.locator('#inv-project');
  await projects.selectOption(project.id);
  const notes = page.locator('#inv-notes');
  const description = page.locator('#line-desc-0');
  const price = page.locator('#line-price-0');
  await notes.fill('Notes conservées');
  await description.fill('Transport fictif');
  await price.fill('45.00');

  const archive = await page.request.patch(`/api/projects/${project.id}/archive`, { headers });
  await expect(archive).toBeOK();
  const save = async () => {
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/invoices' && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Créer la facture' }).click();
    return response;
  };
  expect((await save()).status()).toBe(409);
  await expect(page.getByRole('alert')).toContainText('archivé');
  await expect(notes).toHaveValue('Notes conservées');
  await expect(description).toHaveValue('Transport fictif');
  await expect(price).toHaveValue('45.00');
  const { items } = await read<Paginated<Invoice>>(
    page.request.get('/api/invoices?pageSize=500', { headers }),
  );
  expect(items.some((invoice) => invoice.clientId === client.id)).toBe(false);

  await projects.selectOption(active.id);
  const saved = await save();
  expect(saved.status()).toBe(201);
  expect(await saved.json()).toMatchObject({
    projectId: active.id,
    notes: 'Notes conservées',
    lines: [{ description: 'Transport fictif', unitPriceCents: 4500 }],
  });
});

// Passer par le répertoire sans renouveler la session à chaque ouverture de fiche.
async function openClientProjects(page: Page, companyName: string) {
  const nav = page.getByRole('navigation').first();
  await nav.getByRole('link', { name: 'Clients', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Rechercher', exact: true }).fill(companyName);
  await page.getByRole('button', { name: 'Rechercher', exact: true }).click();
  await page.getByRole('button', { name: `${companyName} Société`, exact: true }).click();
  await page.getByRole('button', { name: 'Projets', exact: true }).click();
}

test('refuse le changement vers un chantier archivé puis accepte la réactivation explicite', async ({
  browser,
  authenticatedSession: { page, headers },
}) => {
  const { post, client, project } = await setupProject(page, headers);
  const target = await post<Project>('projects', { companyId: client.id, name: 'Chantier B' });
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: [{ description: 'Service ordinaire', quantity: 1, unitPriceCents: 12500 }],
  });
  const path = '/api/invoices/' + draft.id;
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const before = await load();
  await openInvoice(page, client.companyName);
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const projects = page.locator('#inv-project');
  await projects.selectOption(target.id);
  await page.locator('#inv-notes').fill('Notes à conserver');
  await page.locator('#line-desc-0').fill('Transport fictif');
  await page.locator('#line-price-0').fill('145.00');

  const save = async () => {
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path && r.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    return response;
  };
  const tab = await browser.newPage();
  try {
    await login(tab);
    await openClientProjects(tab, client.companyName);
    const row = tab.getByRole('listitem').filter({ hasText: target.name });
    await row.getByRole('button', { name: 'Archiver', exact: true }).click();
    await expect(row).toHaveCount(0);

    expect((await save()).status()).toBe(409);
    await expect(page.getByRole('alert')).toContainText('Ce chantier a été archivé');
    await expect(projects).toHaveValue(target.id);
    await expect(page.locator('#inv-notes')).toHaveValue('Notes à conserver');
    await expect(page.locator('#line-desc-0')).toHaveValue('Transport fictif');
    await expect(page.locator('#line-price-0')).toHaveValue('145.00');
    expect(await load()).toEqual(before);

    await tab.getByLabel('Afficher les archivés').check();
    await row.getByRole('button', { name: 'Désarchiver' }).click();
    await expect(row.getByRole('button', { name: 'Archiver', exact: true })).toBeVisible();
    expect(await load()).toEqual(before);
    await invoicesLink(tab).click();
    await tab.getByRole('link', { name: 'Nouvelle facture' }).click();
    await tab.locator('#inv-client').selectOption(client.id);
    await tab.locator('#inv-project').selectOption(target.id);
    await expect(tab.locator('#inv-project')).toHaveValue(target.id);

    expect((await save()).status()).toBe(200);
    expect(await load()).toMatchObject({
      projectId: target.id,
      notes: 'Notes à conserver',
      lines: [{ description: 'Transport fictif', unitPriceCents: 14500 }],
    });
  } finally {
    await tab.close();
  }
});

test('un brouillon même archivé empêche d’archiver son chantier', async ({
  authenticatedSession: { page, headers },
}) => {
  const { post, client, project } = await setupProject(page, headers);
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: [{ description: 'Transport fictif', quantity: 1, unitPriceCents: 12500 }],
  });
  const path = '/api/projects/' + project.id;
  const load = () => read<Invoice>(page.request.get('/api/invoices/' + draft.id, { headers }));
  const getProject = () => read<Project>(page.request.get(path, { headers }));
  const active = await getProject();
  const refusal = page.getByText(/Impossible d’archiver ce chantier.*brouillon.*Archivées seulement/);
  for (const archived of [false, true]) {
    if (archived) {
      await invoicesLink(page).click();
      const row = page.getByRole('row').filter({ hasText: client.companyName });
      await row.getByRole('button', { name: 'Archiver', exact: true }).click();
      await expect(row).toHaveCount(0);
      await page.getByLabel('Archivées seulement').check();
      await expect(row).toContainText('Brouillon');
      await expect(row.getByRole('button', { name: 'Désarchiver' })).toBeVisible();
    }
    const before = await load();
    expect(before.status).toBe('BROUILLON');
    expect(Boolean(before.archivedAt)).toBe(archived);
    await openClientProjects(page, client.companyName);
    const archive = page
      .getByRole('listitem')
      .filter({ hasText: project.name })
      .getByRole('button', { name: 'Archiver', exact: true });
    // Le refus précédent peut encore être visible après la navigation dans l’application.
    await expect(refusal).toHaveCount(0);
    const response = page.waitForResponse('**' + path + '/archive');
    await archive.click();
    expect((await response).status()).toBe(409);
    await expect(refusal).toBeVisible();
    await expect(archive).toBeVisible();
    expect((await page.request.patch(path + '/archive', { headers })).status()).toBe(409);
    expect(await load()).toEqual(before);
    expect(await getProject()).toEqual(active);
  }
});
