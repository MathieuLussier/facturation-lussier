import { randomUUID } from 'node:crypto';
import { expect, type APIResponse } from '@playwright/test';
import PDFDocument from 'pdfkit';
import type { Client, Invoice, InvoiceAttachment, Project } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();
test.use({ channel: 'chromium' });

async function read<T>(pending: Promise<APIResponse>): Promise<T> {
  const response = await pending;
  await expect(response).toBeOK();
  return response.json();
}

async function scan(truck: string) {
  const doc = new PDFDocument();
  doc.text(`Chantier fictif — camion ${truck} — bon 0142`);
  doc.end();
  const chunks: Buffer[] = [];
  for await (const chunk of doc) chunks.push(chunk);
  return { name: `bon-${truck}.pdf`, mimeType: 'application/pdf', buffer: Buffer.concat(chunks) };
}

test('rouvre le bon 0142 propre à chaque camion du brouillon', async ({ authenticatedSession }) => {
  const { page, headers } = authenticatedSession;
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));
  const client = await post<Client>('clients', {
    companyName: `Client fictif bons ${randomUUID()}`,
  });
  const createProject = (name: string) => post<Project>('projects', { companyId: client.id, name });
  const project = await createProject('Chantier des deux camions');
  const otherProject = await createProject('Autre chantier');
  const lines = ['A', 'B'].map((truck) => ({
    description: `Transport camion ${truck}`,
    quantity: 8,
    unitPriceCents: 10000,
    workPeriod: { startTime: '07:00', endTime: '15:00', lunchMinutes: 0 },
  }));
  const createDraft = (projectId: string) =>
    post<Invoice>('invoices', { clientId: client.id, projectId, lines: [lines[0]] });
  const draft = await createDraft(project.id);
  const other = await createDraft(otherProject.id);
  const endpoint = `/api/invoices/${draft.id}`;
  const load = () => read<Invoice>(page.request.get(endpoint, { headers }));
  const patch = (data: object) => page.request.patch(endpoint, { headers, data });
  const fileA = await scan('A');
  const fileB = await scan('B');
  const [foreign] = await read<InvoiceAttachment[]>(
    page.request.post(`/api/invoices/${other.id}/attachments`, {
      headers,
      multipart: { file: await scan('autre') },
    }),
  );

  await page.goto(`/invoices/${draft.id}`);
  const upload = async (file: typeof fileA) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Ajouter un fichier', exact: true }).click();
    const done = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `${endpoint}/attachments` && r.request().method() === 'POST',
    );
    await (await chooser).setFiles(file);
    expect((await done).status()).toBe(201);
    await expect(
      page.getByRole('button', { name: `Voir la pièce jointe : ${file.name}`, exact: true }),
    ).toBeVisible();
  };
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const save = async () => {
    const done = page.waitForResponse(
      (r) => new URL(r.url()).pathname === endpoint && r.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    expect((await done).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  const row = (truck: string) =>
    page.getByRole('row').filter({ hasText: `Transport camion ${truck}` });
  const line = (n: number) => page.getByRole('group', { name: `Ligne ${n}`, exact: true });
  const select = (n: number) => line(n).getByLabel('Pièce jointe du bon');
  await upload(fileA);
  await expect(row('A')).toContainText('Pièce manquante');
  await edit();
  await page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true }).click();
  await line(2).locator('#line-desc-1').fill(lines[1].description);
  await line(2).locator('#line-price-1').fill('100');
  await line(2).getByLabel('Début', { exact: true }).fill('07:00');
  await line(2).getByLabel('Fin', { exact: true }).fill('15:00');
  for (const [index, truck] of ['A', 'B'].entries()) {
    const group = line(index + 1);
    await group.getByRole('button', { name: 'Ajouter un bon de travail' }).click();
    await group.getByLabel('Camion ou plaque').fill(truck);
    await group.getByLabel('Date des travaux').fill('2026-12-07');
    await group.getByLabel('Numéro du bon').fill('0142');
  }
  await expect(select(1).getByRole('option', { name: foreign.fileName })).toHaveCount(0);
  await select(1).selectOption({ label: fileA.name });
  await expect(select(2).getByRole('option', { name: fileA.name })).toHaveJSProperty(
    'disabled',
    true,
  );
  await save();
  await expect(row('B')).toContainText('Pièce manquante');
  await expect(row('B')).toContainText('Bon 0142');

  const first = await load();
  const inputs = first.lines.map(({ id, workTicket }, i) => ({ ...lines[i], id, workTicket }));
  const version = { expectedUpdatedAt: first.updatedAt, projectId: project.id };
  for (const attachmentId of [foreign.id, first.attachments![0].id]) {
    const wrong = [
      inputs[0],
      { ...inputs[1], workTicket: { ...inputs[1].workTicket, attachmentId } },
    ];
    expect((await patch({ ...version, lines: wrong })).status()).toBe(400);
  }
  expect((await patch({ ...version, projectId: otherProject.id, lines: inputs })).status()).toBe(
    400,
  );
  expect(await load()).toEqual(first);

  await edit();
  await upload(fileB);
  await select(2).selectOption({ label: fileB.name });
  await save();
  await page.reload();
  const saved = await load();
  for (const [index, file] of [fileA, fileB].entries()) {
    const truck = index === 0 ? 'A' : 'B';
    const attachment = saved.attachments!.find((a) => a.fileName === file.name)!;
    expect(saved.lines[index]).toMatchObject({
      id: first.lines[index].id,
      workTicket: { truck, workDate: '2026-12-07', number: '0142', attachmentId: attachment.id },
    });
    const downloaded = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `${endpoint}/attachments/${attachment.id}/download`,
    );
    await row(truck).getByRole('button', { name: file.name }).click();
    const response = await downloaded;
    expect(response.status()).toBe(200);
    const preview = page.getByRole('dialog', { name: file.name });
    await expect(preview.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
    const verified = await page.request.get(response.url(), { headers });
    expect(verified.status()).toBe(200);
    expect((await verified.body()).equals(file.buffer)).toBe(true);
    await preview.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  }

  await edit();
  await line(2).getByRole('button', { name: 'Dissocier le scan' }).click();
  await save();
  await page.reload();
  await expect(row('B')).toContainText('B · 2026-12-07 · Bon 0142');
  await expect(row('B')).toContainText('Pièce manquante');
  await expect(row('A').getByRole('button', { name: fileA.name })).toBeVisible();
  await edit();
  await expect(line(2).getByLabel('Camion ou plaque')).toHaveValue('B');
  await expect(line(2).getByLabel('Date des travaux')).toHaveValue('2026-12-07');
  await expect(line(2).getByLabel('Numéro du bon')).toHaveValue('0142');
  await expect(select(2)).toHaveValue('');
  await expect(select(2).getByRole('option', { name: fileB.name })).toHaveJSProperty(
    'disabled',
    false,
  );

  await line(2).getByRole('button', { name: 'Supprimer le bon de cette ligne' }).click();
  await save();
  const removed = await load();
  expect(removed.lines[1].id).toBe(saved.lines[1].id);
  expect(removed.lines[1].workTicket).toBeUndefined();
  expect(removed.attachments).toEqual(saved.attachments);
});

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
    const response = await page.request.post(endpoint + '/attachments', {
      headers,
      multipart: { file: { ...(await scan(name)), name } },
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
  const openDraft = async () => {
    await page
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Factures', exact: true })
      .click();
    await page.getByRole('cell', { name: client.companyName, exact: true }).click();
  };
  await openDraft();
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
    await openDraft();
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
