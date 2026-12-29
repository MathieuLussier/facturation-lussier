import { randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Page } from '@playwright/test';
import type { Client, Invoice, Project } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();

async function read<T>(response: APIResponse): Promise<T> {
  await expect(response).toBeOK();
  return response.json();
}

async function setup(page: Page, headers: { Authorization: string }) {
  const post = async <T>(path: string, data: object) =>
    read<T>(await page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Fictif ' + randomUUID() });
  const createDraft = async (name: string) => {
    const project = await post<Project>('projects', { companyId: client.id, name });
    return post<Invoice>('invoices', {
      clientId: client.id,
      projectId: project.id,
      lines: [{ description: 'Transport', quantity: 1, unitPriceCents: 100 }],
    });
  };
  const load = async (id: string) =>
    read<Invoice>(await page.request.get('/api/invoices/' + id, { headers }));
  const uploads: string[] = [];
  await page.route('**/api/invoices/*/attachments', async (route) => {
    if (route.request().method() === 'POST') uploads.push(new URL(route.request().url()).pathname);
    await route.continue();
  });

  return { createDraft, load, uploads };
}

test('joint un fichier numérisé au seul brouillon ouvert après annulation et erreur', async ({
  authenticatedSession: { page, headers },
}) => {
  const { createDraft, load, uploads } = await setup(page, headers);
  const draft = await createDraft('Cible');
  const other = await createDraft('Témoin');
  await page.goto('/invoices/' + draft.id);
  const shortcut = page.getByRole('button', { name: 'Joindre un fichier numérisé' });
  const choose = async () => {
    const chooser = page.waitForEvent('filechooser');
    await shortcut.click();
    return chooser;
  };
  await expect(shortcut).toBeEnabled();
  await expect(page.getByRole('button', { name: /Scanner|Numérisation/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ajouter un fichier' })).toBeEnabled();
  await (await choose()).setFiles([]);
  expect((await load(draft.id)).attachments).toEqual([]);
  expect(uploads).toEqual([]);

  const file = { name: 'fictif.jpg', mimeType: 'image/jpeg' };
  await (await choose()).setFiles({ ...file, buffer: Buffer.from('Invalide') });
  await expect(page.getByText(/Fichier invalide ou non pris en charge/)).toBeVisible();
  await expect(shortcut).toBeEnabled();
  expect((await load(draft.id)).attachments).toEqual([]);
  expect(uploads).toHaveLength(1);

  const buffer = await page.locator('h1').first().screenshot({ type: 'jpeg' });
  const endpoint = '/api/invoices/' + draft.id + '/attachments';
  const gate = Promise.withResolvers<void>();
  await page.route(endpoint, async (route) => {
    await gate.promise;
    await route.fallback();
  });
  try {
    await (await choose()).setFiles({ ...file, buffer });
    await expect(page.getByRole('button', { name: 'Ajout…', exact: true })).toBeDisabled();
  } finally {
    gate.resolve();
  }
  const attachment = page.getByText(file.name, { exact: true });
  await expect(attachment).toBeVisible();
  const saved = (await load(draft.id)).attachments;
  expect(saved).toEqual([expect.objectContaining({ invoiceId: draft.id, fileName: file.name })]);
  // Un pont incomplet ne doit pas proposer le dialogue du scanner à la réouverture.
  const partialBridge = await page.addInitScript(() => {
    Object.assign(window, { facturationScan: { scan: async () => undefined } });
  });
  await page.reload();
  await partialBridge.dispose();
  await expect(shortcut).toBeEnabled();
  await expect(attachment).toBeVisible();
  expect((await load(draft.id)).attachments).toEqual(saved);
  expect((await load(other.id)).attachments).toEqual([]);
  expect(uploads).toEqual([endpoint, endpoint]);
});

test('le pont de bureau transmet les options et permet d’annuler après aperçu', async ({
  authenticatedSession: { page, headers },
}) => {
  const { createDraft, load, uploads } = await setup(page, headers);
  const draft = await createDraft('Scanner fictif');
  const bridge = await page.addInitScript(() => {
    Object.assign(window, {
      facturationScan: {
        listDevices: async () => [{ id: 'test', name: 'Scanner fictif' }],
        scan: async (options: unknown) => {
          const base64 = document.createElement('canvas').toDataURL('image/jpeg').split(',')[1];
          Object.assign(window, { scanOptions: options });
          return { base64, mimeType: 'image/jpeg', fileName: 'apercu.jpg' };
        },
      },
    });
  });
  await page.goto('/invoices/' + draft.id);
  await bridge.dispose();
  await page.getByRole('button', { name: 'Scanner', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const attach = dialog.getByRole('button', { name: 'Joindre à la facture' });
  await expect(attach).toBeDisabled();
  await expect(dialog.getByLabel('Scanner', { exact: true })).toHaveValue('test');
  await dialog.getByLabel('Source').selectOption('adf');
  await dialog.getByLabel('Couleur').selectOption('gray');
  await dialog.getByLabel('Résolution').selectOption('200');
  await dialog.getByRole('button', { name: 'Numériser', exact: true }).click();
  await expect(dialog.getByAltText('Aperçu de la numérisation')).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, 'scanOptions'))).toEqual({
    deviceId: 'test',
    source: 'adf',
    colorMode: 'gray',
    dpi: 200,
  });
  await expect(attach).toBeEnabled();
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(dialog).toBeHidden();
  expect((await load(draft.id)).attachments).toEqual([]);
  expect(uploads).toEqual([]);
});
