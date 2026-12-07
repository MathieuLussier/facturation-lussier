import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
import type { Client, Invoice, Project } from '@facturation/core';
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

test('explique les refus d’enregistrement et conserve la saisie et le brouillon', async ({
  page,
}) => {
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
      multipart: {
        file: {
          name: attachmentName,
          mimeType: 'image/png',
          buffer: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwSJgAAAHkASHKbNIyAAAAAElFTkSuQmCC',
            'base64',
          ),
        },
      },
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
