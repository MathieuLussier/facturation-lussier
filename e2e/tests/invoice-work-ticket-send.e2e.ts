import { randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { expect } from '@playwright/test';
import type { Client, Invoice, InvoiceAttachment, Project } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();
test.use({ channel: 'chromium' });

test('vérifie les bons de la sélection avant le premier envoi', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const post = async <T>(resource: string, data: object): Promise<T> => {
    const response = await page.request.post('/api/' + resource, { headers, data });
    await expect(response).toBeOK();
    return response.json();
  };
  const client = await post<Client>('clients', {
    companyName: 'Essai ' + randomUUID(),
    email: 'essai@example.test',
  });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif',
  });
  const lines = ['A', 'B'].map((truck) => ({
    description: 'Travaux ' + truck,
    quantity: 1,
    unitPriceCents: 100,
  }));
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines,
  });
  const endpoint = '/api/invoices/' + draft.id;
  const ids: string[] = [];
  for (const name of ['A.pdf', 'B.pdf', 'autre.pdf']) {
    const pdf = new PDFDocument();
    pdf.text('Pièce fictive ' + name);
    pdf.end();
    const chunks: Buffer[] = [];
    for await (const chunk of pdf) chunks.push(chunk);
    const response = await page.request.post(endpoint + '/attachments', {
      headers,
      multipart: {
        file: {
          name,
          mimeType: 'application/pdf',
          buffer: Buffer.concat(chunks),
        },
      },
    });
    await expect(response).toBeOK();
    const attachments: InvoiceAttachment[] = await response.json();
    const attachment = attachments.find((item) => item.fileName === name)!;
    ids.push(attachment.id);
  }

  const sends: string[][] = [];
  await page.route('**' + endpoint + '/send', async (route) => {
    sends.push(route.request().postDataJSON().attachmentIds);
    await route.fulfill({ status: 201, json: { sent: true, newStatus: 'ENVOYEE' } });
  });
  await page.goto('/invoices/' + draft.id);
  const open = () => page.getByRole('button', { name: 'Envoyer par courriel' }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
  const warning = composer.getByRole('status');
  const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
  await open();
  await expect(warning).toContainText('ne permettent pas de vérifier');
  await composer.getByRole('button', { name: 'Annuler' }).click();

  const attach = async (both: boolean) => {
    const latest: Invoice = await (await page.request.get(endpoint, { headers })).json();
    const response = await page.request.patch(endpoint, {
      headers,
      data: {
        expectedUpdatedAt: latest.updatedAt,
        projectId: project.id,
        lines: lines.map((line, i) => ({
          ...line,
          id: latest.lines[i].id,
          workTicket: {
            truck: i ? 'B' : 'A',
            workDate: '2026-12-07',
            number: both || i ? '0142' : undefined,
            attachmentId: both || !i ? ids[i] : undefined,
          },
        })),
      },
    });
    await expect(response).toBeOK();
    await page.reload();
    await open();
  };
  await attach(false);
  await expect(warning).toContainText('Il manque 1 bon de travail.');
  await expect(warning).toContainText('Camion B — 2026-12-07');
  const scanA = composer.getByLabel('Joindre A.pdf');
  await scanA.uncheck();
  await expect(warning).toContainText('Il manque 2 bons de travail.');
  await scanA.check();
  await expect(warning).not.toContainText('Camion A');
  await composer.getByRole('button', { name: 'Revenir au brouillon' }).click();

  await attach(true);
  await expect(warning).toBeHidden();
  await composer.getByLabel('Joindre B.pdf').uncheck();
  await expect(warning).toContainText('Camion B');
  page.once('dialog', (dialog) => dialog.dismiss());
  await send.click();
  await expect(composer).toBeVisible();
  expect(sends).toEqual([]);
  await scanA.uncheck();
  let prompt = '';
  page.once('dialog', async (dialog) => {
    prompt = dialog.message();
    await dialog.accept();
  });
  await send.click();
  await expect(composer).toBeHidden();
  expect(prompt).toContain('Camion A');
  expect(prompt).toContain('Camion B');
  expect(sends).toEqual([[ids[2]]]);
});
