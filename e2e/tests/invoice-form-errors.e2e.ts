import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse, type Page } from '@playwright/test';
import type { Client, Invoice, Paginated, Project } from '@facturation/core';
import { login } from './helpers';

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

async function setupProject(page: Page) {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await loginResponse).json();
  const headers = { Authorization: `Bearer ${accessToken}` };
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));

  const client = await post<Client>('clients', {
    companyName: `Client fictif erreurs ${randomUUID().slice(0, 8)}`,
  });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Projet fictif',
  });
  return { headers, post, client, project };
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

test('explique les refus d’enregistrement et conserve la saisie et le brouillon', async ({
  page,
}) => {
  const { headers, post, client, project } = await setupProject(page);
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    notes: 'Notes enregistrées',
    lines: [{ description: 'Ligne enregistrée', quantity: 1, unitPriceCents: 4500 }],
  });
  const invoicePath = `/invoices/${draft.id}`;
  const attachmentName = 'piece-fictive.png';
  const stored = await read<Invoice['attachments']>(
    page.request.post(`/api${invoicePath}/attachments`, {
      headers,
      multipart: { file: pngFile(attachmentName) },
    }),
  );
  expect(stored).toHaveLength(1);

  const editPath = `${invoicePath}/edit`;
  await page.goto(editPath);
  const notes = page.getByLabel('Notes', { exact: true });
  const description = page.locator('#line-desc-0');
  const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
  await expect(notes).toHaveValue('Notes enregistrées');
  await notes.fill('Notes fictives à conserver');
  await description.fill('Ligne fictive à conserver');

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
    await expect(page).toHaveURL(editPath);
  }

  const persisted = await read<Invoice>(page.request.get(`/api${invoicePath}`, { headers }));
  expect(persisted.status).toBe('BROUILLON');
  expect(persisted.notes).toBe(draft.notes);
  expect(persisted.lines).toEqual(draft.lines);
  expect(persisted.attachments).toEqual(stored);
});

test('invite à vérifier le brouillon et ses pièces après la perte d’une réponse réussie', async ({
  page,
}) => {
  const { headers, client, project } = await setupProject(page);
  const invoicesLink = page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true });
  await invoicesLink.click();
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

  await invoicesLink.click();
  await persistedDraft.click();
  await expect(draftHeading).toBeVisible();
  await expect(existing).toHaveCount(1);
  await expect(newAttachment).toHaveCount(1);
});
