import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Page } from '@playwright/test';
import { PrismaClient, type InvoiceStatus } from '@prisma/client';
import PDFDocument from 'pdfkit';
import {
  formatCents,
  type Client,
  type Invoice,
  type InvoiceAttachment,
  type Project,
} from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();
test.use({ channel: 'chromium' });

async function read<T>(pending: Promise<APIResponse>): Promise<T> {
  const response = await pending;
  await expect(response).toBeOK();
  return response.json();
}

// Seuls les chantiers archivés avant la règle #197 peuvent avoir ce brouillon.
async function restoreHistoricalArchive(projectId: string) {
  const db = new PrismaClient();
  try {
    await db.project.update({ where: { id: projectId }, data: { archivedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}

async function scan(
  truck: string,
  name = `bon-${truck}.pdf`,
  { number, duration } = { number: '0142', duration: '7 h 30' },
) {
  const doc = new PDFDocument();
  doc.text(`Chantier fictif — camion ${truck} — bon ${number}`);
  doc.text(`Durée inscrite : ${duration}`);
  doc.end();
  const chunks: Buffer[] = [];
  for await (const chunk of doc) chunks.push(chunk);
  return {
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.concat(chunks),
  };
}

test('rouvre le bon 0142 propre à chaque camion du brouillon', async ({
  authenticatedSession,
  browser,
}) => {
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
    unitPriceCents: 12000,
    workPeriod: { startTime: '07:00', endTime: '15:00', lunchMinutes: truck === 'A' ? 0 : 30 },
  }));
  const createDraft = (projectId: string) =>
    post<Invoice>('invoices', { clientId: client.id, projectId, lines: [lines[0]] });
  const draft = await createDraft(project.id);
  const other = await createDraft(otherProject.id);
  const endpoint = `/api/invoices/${draft.id}`;
  const load = () => read<Invoice>(page.request.get(endpoint, { headers }));
  const patch = (data: object) => page.request.patch(endpoint, { headers, data });
  const commonName = 'bon-0142.pdf';
  const fileA = await scan('A', commonName);
  const photo = await browser.newPage();
  await photo.setContent(
    '<article style="background:#f0ead6;padding:24px">Bon 0142 · Camion B · 7 h 30</article>',
  );
  const fileB = await scan('B', commonName);
  const photoB = {
    name: 'bon-0142.png',
    mimeType: 'image/png',
    buffer: await photo.locator('article').screenshot(),
  };
  await photo.close();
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
    const response = await done;
    expect(response.status()).toBe(201);
    await expect(
      page.getByRole('button', { name: `Voir la pièce jointe : ${file.name}`, exact: true }).last(),
    ).toBeVisible();
    return ((await response.json()) as InvoiceAttachment[]).at(-1)!;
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
  const attachedA = await upload(fileA);
  await expect(row('A')).toContainText('Pièce manquante');
  await edit();
  await page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true }).click();
  await line(2).locator('#line-desc-1').fill(lines[1].description);
  await line(2).locator('#line-price-1').fill('120');
  await line(2).getByLabel('Début', { exact: true }).fill('07:00');
  await line(2).getByLabel('Fin', { exact: true }).fill('15:00');
  await line(2).getByLabel('Lunch (minutes)').fill('30');
  for (const [index, truck] of ['A', 'B'].entries()) {
    const group = line(index + 1);
    await group.getByRole('button', { name: 'Ajouter un bon de travail' }).click();
    await group.getByLabel('Camion ou plaque').fill(truck);
    await group.getByLabel('Date des travaux').fill('2026-12-07');
    await group.getByLabel('Numéro du bon').fill('0142');
  }
  await expect(select(1).getByRole('option', { name: foreign.fileName })).toHaveCount(0);
  // Retenir les instructions de dessin de PDF.js après le chargement du document.
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.action !== 'GetOperatorList') return send.call(this, message, ...args);
      Worker.prototype.postMessage = send;
      window.addEventListener('draw-page', () => send.call(this, message, ...args), { once: true });
    };
  });
  await select(1).selectOption(attachedA.id);
  const pdfDialog = page.getByRole('dialog', { name: commonName });
  const confirm = pdfDialog.getByRole('button', { name: 'Choisir cette pièce' });
  await expect(pdfDialog.locator('canvas')).toHaveAttribute('width', /[1-9]/);
  await expect(pdfDialog.getByRole('status').filter({ hasText: 'Chargement' })).toBeVisible();
  await expect(confirm).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event('draw-page')));
  await expect(pdfDialog.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
  await confirm.click();
  await expect(select(2).getByRole('option', { name: fileA.name })).toHaveJSProperty(
    'disabled',
    true,
  );
  await save();
  await expect(row('B')).toContainText('Pièce manquante');
  await expect(row('B')).toContainText('Bon 0142');

  const first = await load();
  const archive = await page.request.patch(`/api/projects/${project.id}/archive`, { headers });
  expect(archive.status()).toBe(409);
  expect(await load()).toEqual(first);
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
  const attachedB = await upload(fileB);
  await select(2).selectOption(attachedB.id);
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
  await save();

  const beforeReorder = await load();
  const reorder = (invoice: Invoice) =>
    patch({
      expectedUpdatedAt: invoice.updatedAt,
      projectId: project.id,
      lines: invoice.lines
        .toReversed()
        .map(({ id, description, quantity, unitPriceCents, workPeriod, workTicket }) => ({
          id,
          description,
          quantity,
          unitPriceCents,
          workPeriod,
          workTicket,
        })),
    });
  await expect(await reorder(beforeReorder)).toBeOK();
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: 'Transport camion' }).first()).toContainText(
    'Transport camion B',
  );
  const saved = await load();
  for (const [index, file] of [fileA, fileB].entries()) {
    const truck = index === 0 ? 'A' : 'B';
    const attachment = index === 0 ? attachedA : attachedB;
    await page.setViewportSize({ width: index === 0 ? 1280 : 375, height: 800 });
    expect(saved.lines[1 - index]).toMatchObject({
      id: first.lines[index].id,
      amountCents: index === 0 ? 96000 : 90000,
      workTicket: { truck, workDate: '2026-12-07', number: '0142', attachmentId: attachment.id },
    });
    const downloaded = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `${endpoint}/attachments/${attachment.id}/download`,
    );
    await row(truck).getByRole('button', { name: 'Voir le bon' }).click();
    const response = await downloaded;
    expect(response.status()).toBe(200);
    const preview = page.getByRole('dialog', { name: commonName });
    await expect(preview.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
    const details = preview.getByRole('region', { name: 'Ligne de facture' });
    await expect(details.locator('dd')).toHaveText([
      truck,
      '2026-12-07',
      '07:00',
      '15:00',
      index === 0 ? '0 min' : '30 min',
      index === 0 ? '8 h 00' : '7 h 30',
    ]);
    const docBox = (await preview.getByRole('region', { name: 'Document' }).boundingBox())!;
    const detailBox = (await details.boundingBox())!;
    if (index === 0) expect(detailBox.x).toBeGreaterThanOrEqual(docBox.x + docBox.width);
    else expect(detailBox.y).toBeGreaterThanOrEqual(docBox.y + docBox.height);
    await preview.getByRole('button', { name: 'Zoom avant' }).click();
    await expect(preview.getByLabel('Niveau de zoom')).toHaveText('125 %');
    const verified = await page.request.get(response.url(), { headers });
    expect(verified.status()).toBe(200);
    expect((await verified.body()).equals(file.buffer)).toBe(true);
    await preview.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  }

  expect(await load()).toEqual(saved);
  await expect(await reorder(saved)).toBeOK();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await edit();
  const photoAttachment = await upload(photoB);
  await select(2).selectOption(photoAttachment.id);
  await expect(page.getByRole('dialog').getByRole('img', { name: photoB.name })).toBeVisible();
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
  await save();
  await row('B').getByRole('button', { name: 'Voir le bon' }).click();
  const photoPreview = page.getByRole('dialog', { name: photoB.name });
  await expect(photoPreview.getByRole('img', { name: photoB.name })).toBeVisible();
  await expect(photoPreview.getByRole('region', { name: 'Ligne de facture' })).toContainText(
    '7 h 30',
  );
  await photoPreview.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  const withPhoto = await load();
  await edit();
  await line(2).getByRole('button', { name: 'Dissocier le scan' }).click();
  await save();
  await expect(row('B')).toContainText('B · 2026-12-07 · Bon 0142');
  await expect(row('B')).toContainText('Pièce manquante');
  await expect(row('B').getByRole('button', { name: 'Voir le bon' })).toHaveCount(0);
  await expect(row('A').getByRole('button', { name: 'Voir le bon' })).toBeVisible();
  await edit();
  await expect(line(2).getByLabel('Camion ou plaque')).toHaveValue('B');
  await expect(line(2).getByLabel('Date des travaux')).toHaveValue('2026-12-07');
  await expect(line(2).getByLabel('Numéro du bon')).toHaveValue('0142');
  await expect(select(2)).toHaveValue('');
  await expect(select(2).locator(`option[value="${attachedB.id}"]`)).toHaveJSProperty(
    'disabled',
    false,
  );

  await line(2).getByRole('button', { name: 'Supprimer le bon de cette ligne' }).click();
  await save();
  const removed = await load();
  expect(removed.lines[1].id).toBe(first.lines[1].id);
  expect(removed.lines[1].workTicket).toBeUndefined();
  expect(removed.attachments).toEqual(withPhoto.attachments);
});

test('avertit à la saisie et conserve deux carnets sur le même chantier', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const db = new PrismaClient();
  const client = await db.client.create({
    data: { companyName: 'Entreprise fictive ' + randomUUID() },
  });
  let attachmentPath: string | undefined;
  try {
    const project = (name: string) => db.project.create({ data: { name, companyId: client.id } });
    const site = await project('Chantier fictif');
    const other = await project('Autre chantier fictif');
    const create = (
      status: InvoiceStatus,
      projectId = site.id,
      truck: string | null = 'Camion A',
    ) =>
      db.invoice.create({
        data: {
          status,
          projectId,
          clientId: client.id,
          issueDate: new Date('2032-01-10'),
          reference: status === 'BROUILLON' ? null : 'TEST-' + randomUUID(),
          lines: {
            create: {
              quantity: 1,
              description: 'Transport fictif',
              unitPriceCents: 100,
              amountCents: 100,
              workDate: new Date('2032-01-08'),
              workTruck: truck,
              workTicketNumber: '00449',
            },
          },
        },
        include: { lines: true },
      });
    const sent = await create('ENVOYEE');
    const paid = await create('PAYEE', site.id, 'Camion B');
    await create('ANNULEE');
    await create('ENVOYEE', other.id);
    await create('ENVOYEE', site.id, null);
    const draft = await create('BROUILLON', site.id, 'Camion C');
    const line = draft.lines[0];
    await db.invoiceLine.update({
      where: { id: line.id },
      data: { startTime: '08:00', endTime: '16:00', lunchMinutes: 0, workTicketNumber: null },
    });
    const [attachment] = await read<InvoiceAttachment[]>(
      page.request.post(`/api/invoices/${draft.id}/attachments`, {
        headers,
        multipart: { file: await scan('C') },
      }),
    );
    attachmentPath = `/api/invoices/${draft.id}/attachments/${attachment.id}`;
    const endpoint = '/api/invoices/work-tickets/billed';
    const params = { projectId: site.id, number: '00449' };
    expect((await page.request.get(endpoint, { params })).status()).toBe(401);
    const lookup = async (overrides: Record<string, string> = {}) => {
      const result = await page.request.get(endpoint, {
        headers,
        params: { ...params, ...overrides },
      });
      await expect(result).toBeOK();
      return result.json();
    };
    expect(await lookup({ lineId: paid.lines[0].id })).toEqual([
      {
        id: sent.lines[0].id,
        invoiceId: sent.id,
        reference: sent.reference,
        workDate: '2032-01-08',
        truck: 'Camion A',
      },
    ]);
    expect(await lookup({ number: '449' })).toEqual([]);
    await page
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Factures', exact: true })
      .click();
    const draftRow = page
      .getByRole('row')
      .filter({ hasText: client.companyName })
      .filter({ hasText: 'Brouillon' });
    await draftRow.click();
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    const start = page.getByLabel('Début', { exact: true });
    const end = page.getByLabel('Fin', { exact: true });
    const lunch = page.getByLabel('Lunch (minutes)');
    const piece = page.getByLabel('Pièce jointe du bon');
    const number = page.getByLabel('Numéro du bon');
    const writes: string[] = [];
    const invoices = /\/api\/invoices(?:[/?]|$)/;
    const context = page.context();
    await context.route(invoices, (route) => {
      const request = route.request();
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.fallback();
      writes.push(request.method() + ' ' + new URL(request.url()).pathname);
      return route.abort();
    });
    await start.fill('07:00');
    await end.fill('15:00');
    await lunch.fill('31');
    await piece.selectOption(attachment.id);
    await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
    const warning = page.getByRole('status').filter({ hasText: 'déjà été facturé' });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pattern = '**/work-tickets/billed?**';
    await page.route(
      pattern,
      async (route) => {
        const response = await route.fetch();
        await hold;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const started = page.waitForRequest((r) => r.url().includes(endpoint));
    await number.fill('00449');
    await started;
    const currentResponse = page.waitForResponse((r) => {
      const url = new URL(r.url());
      return url.pathname === endpoint && url.searchParams.get('number') === '449';
    });
    await number.fill('449');
    expect(await (await currentResponse).json()).toEqual([]);
    const oldResponse = page.waitForResponse(
      (r) => new URL(r.url()).searchParams.get('number') === '00449',
    );
    release();
    expect(await (await oldResponse).json()).toHaveLength(2);
    await page.evaluate(() => new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    ));
    await expect(number).toHaveValue('449');
    await expect(warning).toHaveCount(0);
    await number.fill('00449');
    await expect(warning.getByRole('link')).toHaveCount(2);
    await expect(warning).toContainText('Camion A');
    await expect(warning).toContainText('Camion B');
    await expect(warning).toContainText('2032-01-08');
    const popup = page.waitForEvent('popup');
    await warning.getByRole('link', { name: sent.reference! }).click();
    const original = await popup;
    await expect(original.getByRole('heading', { name: sent.reference! })).toBeVisible();
    await original.close();
    await expect(start).toHaveValue('07:00');
    await expect(end).toHaveValue('15:00');
    await expect(lunch).toHaveValue('31');
    await expect(number).toHaveValue('00449');
    await expect(piece).toHaveValue(attachment.id);
    expect(writes).toEqual([]);
    expect(await db.invoiceLine.findUniqueOrThrow({ where: { id: line.id } })).toMatchObject({
      startTime: '08:00', endTime: '16:00', lunchMinutes: 0,
      workTicketNumber: null, workAttachmentId: null,
    });
    await context.unroute(invoices);
    await number.fill('');
    await expect(warning).toHaveCount(0);
    await number.fill('00449');
    await expect(warning).toBeVisible();
    const saved = page.waitForResponse((r) =>
      new URL(r.url()).pathname === '/api/invoices/' + draft.id && r.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    expect((await saved).status()).toBe(200);
    expect(
      (await db.invoiceLine.findUniqueOrThrow({ where: { id: line.id } })).workTicketNumber,
    ).toBe('00449');
  } finally {
    if (attachmentPath) await page.request.delete(attachmentPath, { headers });
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.project.deleteMany({ where: { companyId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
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

test('ajoute les voyages en double aux deux camions du chantier admissible', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post(`/api/${path}`, { headers, data }));
  const client = await post<Client>('clients', { companyName: `Client double ${randomUUID()}` });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier double fictif',
    hourlyRateCents: 12500,
  });
  const other = await post<Project>('projects', { companyId: client.id, name: 'Autre chantier' });
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: ['A', 'B'].map((truck) => ({
      description: `Transport ${truck}`,
      quantity: 9,
      unitPriceCents: 12500,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
    })),
  });
  const path = `/api/invoices/${draft.id}`;
  await read(
    page.request.patch(path, {
      headers,
      data: {
        expectedUpdatedAt: draft.updatedAt,
        projectId: project.id,
        lines: draft.lines.map(({ id, description, quantity, unitPriceCents, workPeriod }, i) => ({
          id,
          description,
          quantity,
          unitPriceCents,
          workPeriod,
          workTicket: { truck: i ? 'B' : 'A', workDate: '2026-12-14' },
        })),
      },
    }),
  );
  const nav = page.getByRole('navigation').first();
  const edit = async () => {
    // Garder la session partagée du fichier pendant les trois réouvertures.
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('cell', { name: client.companyName, exact: true }).click();
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    await expect(page.locator('#line-price-0')).toBeEnabled();
  };
  await edit();
  const add = page.getByRole('button', { name: '+ Ajouter un voyage en double' });
  await expect(add).toHaveCount(0);

  await nav.getByRole('link', { name: 'Clients', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Rechercher' }).fill(client.companyName);
  await page.getByRole('button', { name: 'Rechercher', exact: true }).click();
  await page.getByRole('button', { name: `${client.companyName} Société`, exact: true }).click();
  await page.getByRole('button', { name: 'Projets', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Modifier le projet' });
  const modify = page
    .getByRole('listitem')
    .filter({ hasText: project.name })
    .getByRole('button', { name: 'Modifier', exact: true });
  await modify.click();
  await dialog.getByLabel('Le chantier paie les voyages en double').check();
  const percentage = dialog.getByLabel('Majoration pour voyage en double (%)');
  await expect(percentage).toHaveValue('');
  const saveProject = dialog.getByRole('button', { name: 'Enregistrer', exact: true });
  await percentage.fill('100,01');
  await saveProject.click();
  await expect(dialog.getByRole('alert')).toContainText('entre 0 et 100');
  await percentage.fill('100,00');
  await saveProject.click();
  await expect(dialog).toBeHidden();
  expect(
    await read<Project>(page.request.get(`/api/projects/${project.id}`, { headers })),
  ).toMatchObject({ doubleTripEnabled: true, doubleTripRateBps: 10000 });
  await modify.click();
  await expect(percentage).toHaveValue('100');
  await percentage.fill('20');
  await saveProject.click();
  await expect(dialog.getByRole('alert')).toContainText('date d’effet');
  await dialog.getByLabel(/Date d’effet du nouveau taux/).fill('2026-12-14');
  await saveProject.click();
  await expect(dialog).toBeHidden();
  await modify.click();
  await expect(percentage).toHaveValue('20');
  await expect(dialog).toContainText('20 % dès le 2026-12-14');
  const projectPath = '/api/projects/' + project.id;
  const latest = await read<Project>(page.request.get(projectPath, { headers }));
  await percentage.fill('30');
  await dialog.getByLabel(/Date d’effet du nouveau taux/).fill('2026-12-17');
  await read<Project>(
    page.request.patch(projectPath, {
      headers,
      data: {
        doubleTripRateBps: 2500,
        doubleTripEffectiveFrom: '2026-12-17',
        expectedUpdatedAt: latest.updatedAt,
      },
    }),
  );
  const rejected = page.waitForResponse(
    (r) => r.url().endsWith(projectPath) && r.request().method() === 'PATCH',
  );
  await saveProject.click();
  expect((await rejected).status()).toBe(409);
  await expect(dialog).toContainText('25 % dès le 2026-12-17');
  await expect(percentage).toHaveValue('30');
  await expect(saveProject).toBeDisabled();
  await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(
    await read<Project>(page.request.get(`/api/projects/${other.id}`, { headers })),
  ).toMatchObject({ doubleTripEnabled: false, doubleTripRateBps: null });

  await edit();
  await expect(add).toHaveCount(2);
  await page.locator('#line-price-0').fill('132,73');
  await add.first().click();
  await page.locator('#double-trip-0').fill('16');
  await expect(page.getByText(/durée positive par tranches/)).toBeVisible();
  await page.locator('#double-trip-0').fill('180');
  await add.click();
  await page.locator('#double-trip-1').fill('120');
  await expect(page.getByText('79,64 $', { exact: true })).toBeVisible();
  await expect(page.getByText('50,00 $', { exact: true })).toBeVisible();
  await expect(page.getByText('2 449,21 $', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  const rows = page.getByRole('row').filter({ hasText: 'Voyage en double' });
  await expect(rows).toHaveCount(2);
  await expect(rows.first().getByRole('cell')).toHaveText([
    'Voyage en double · A · 2026-12-14',
    '3 h 00',
    '20 %',
    '79,64 $',
  ]);
  await expect(rows.last().getByRole('cell')).toHaveText([
    'Voyage en double · B · 2026-12-14',
    '2 h 00',
    '20 %',
    '50,00 $',
  ]);
  await edit();
  await expect(page.locator('#double-trip-0')).toHaveValue('180');
  await expect(page.locator('#double-trip-1')).toHaveValue('120');
  await expect(add).toHaveCount(0);
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByText('2 815,98 $', { exact: true })).toBeVisible();
});

test('associe un bon signé depuis la ligne envoyée et le retrouve après relecture', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const db = new PrismaClient();
  const client = await db.client.create({ data: { companyName: 'Client fictif ' + randomUUID() } });
  const paths: string[] = [];
  try {
    const invoice = await db.invoice.create({
      data: {
        client: { connect: { id: client.id } },
        project: { create: { companyId: client.id, name: 'Chantier fictif' } },
        status: 'ENVOYEE',
        issueDate: new Date('2020-12-01'),
        dueDate: new Date('2021-01-01'),
        reference: 'TEST-' + randomUUID(),
        subtotalCents: 10000,
        gstCents: 500,
        qstCents: 998,
        totalCents: 11498,
        lines: {
          create: ['A', 'B'].map((truck, position) => ({
            position,
            description: 'Transport ' + truck,
            quantity: 1,
            unitPriceCents: 5000,
            amountCents: 5000,
            workTruck: truck,
            workDate: new Date('2026-12-11'),
          })),
        },
      },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    const endpoint = '/api/invoices/' + invoice.id;
    const upload = async (truck: string) => {
      const files = await read<InvoiceAttachment[]>(
        page.request.post(endpoint + '/attachments', {
          headers,
          multipart: { file: await scan(truck, 'bon.pdf') },
        }),
      );
      const last = files.at(-1)!;
      paths.push(`${endpoint}/attachments/${last.id}`);
      return last.id;
    };
    const first = await upload('A');
    await db.invoiceLine.update({
      where: { id: invoice.lines[0].id },
      data: { workAttachmentId: first },
    });
    const second = await upload('B');
    const writes: string[] = [];
    await page.route('**' + endpoint + '**', async (route) => {
      if (route.request().method() !== 'GET') writes.push(new URL(route.request().url()).pathname);
      await route.continue();
    });
    // Le routeur évite de renouveler la session avant le vrai rechargement de contrôle.
    const invoicesLink = page
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Factures', exact: true });
    const invoiceRow = page.getByRole('row').filter({ hasText: invoice.reference! });
    await invoicesLink.click();
    await invoiceRow.click();
    await expect(page).toHaveURL('/invoices/' + invoice.id);
    const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
    const openReminder = async () => {
      await page.getByRole('button', { name: 'Action', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Envoyer un rappel' }).click();
    };
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    const cancel = dialog.getByRole('button', { name: 'Annuler' });
    await openReminder();
    await expect(dialog.getByText('Camion B — 2026-12-11')).toBeVisible();
    await expect(send).toBeDisabled();
    await cancel.click();

    const openFromList = async () => {
      await invoicesLink.click();
      const filter = page.getByRole('button', { name: 'En retard', exact: true });
      await filter.click();
      await invoiceRow.getByRole('button', { name: 'Rappel', exact: true }).click();
      await expect(dialog.getByRole('checkbox')).toHaveCount(2);
      for (const id of [first, second]) {
        await expect(dialog.locator(`#send-attachment-${id}`)).toBeChecked();
      }
      await expect(filter).toHaveAttribute('aria-pressed', 'true');
      await expect(page).toHaveURL('/invoices');
    };
    await openFromList();
    await expect(dialog.getByText('Camion B — 2026-12-11')).toBeVisible();
    await expect(send).toBeDisabled();
    await cancel.click();
    await invoiceRow.click();
    await expect(page).toHaveURL('/invoices/' + invoice.id);

    const row = page.getByRole('row').filter({ hasText: 'Transport B' });
    const select = row.getByRole('combobox', { name: 'Bon signé pour B le 2026-12-11' });
    await expect(page.getByRole('combobox')).toHaveCount(1);
    await expect(select.locator('option')).toHaveCount(2);
    await select.selectOption(second);
    await row.getByRole('button', { name: 'Vérifier le bon' }).click();
    const preview = page.getByRole('dialog', { name: 'bon.pdf' });
    await expect(preview.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
    await expect(preview.getByRole('region', { name: 'Ligne de facture' })).toContainText('Transport B');
    await preview.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    expect(writes).toEqual([]);
    await row.getByRole('button', { name: 'Confirmer l’association' }).click();
    await expect(row.getByRole('button', { name: 'bon.pdf' })).toBeVisible();
    await page.reload();
    await expect(row.getByRole('button', { name: 'bon.pdf' })).toBeVisible();
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await openReminder();
    await expect(send).toBeEnabled();
    const checkbox = dialog.locator(`#send-attachment-${first}`);
    await checkbox.uncheck();
    await expect(dialog.getByText('Camion A — 2026-12-11')).toBeVisible();
    await expect(send).toBeDisabled();
    await checkbox.check();
    await expect(send).toBeEnabled();
    await cancel.click();
    await openFromList();
    await expect(send).toBeEnabled();
    const download = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `${endpoint}/attachments/${second}/download`,
    );
    await dialog.getByRole('button', { name: 'Voir la pièce jointe : bon.pdf' }).last().click();
    expect((await download).status()).toBe(200);
    await expect(preview.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
    await preview.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    await checkbox.uncheck();
    await expect(dialog.getByText('Camion A — 2026-12-11')).toBeVisible();
    await expect(send).toBeDisabled();
    await cancel.click();
    expect(writes).toEqual([`${endpoint}/lines/${invoice.lines[1].id}/work-ticket`]);
    const saved = await read<Invoice>(page.request.get(endpoint, { headers }));
    expect(saved.lines.map((line) => line.workTicket?.attachmentId)).toEqual([first, second]);
  } finally {
    for (const path of paths) await page.request.delete(path, { headers });
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
});

async function pdfRows(file: string) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: new Uint8Array(await readFile(file)),
    standardFontDataUrl: dirname(require.resolve('pdfjs-dist/package.json')) + '/standard_fonts/',
  });
  try {
    const pdf = await task.promise;
    const rows: string[][] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const { items } = await (await pdf.getPage(i)).getTextContent();
      // PDFKit dessine les nombres avant la description. Lire les cellules par position.
      const lines = new Map<number, { x: number; text: string }[]>();
      for (const item of items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [, , , , x, y] = item.transform;
        const cells = lines.get(y) ?? [];
        cells.push({ x, text: item.str });
        lines.set(y, cells);
      }
      for (const [, cells] of [...lines].sort(([a], [b]) => b - a)) {
        rows.push(cells.sort((a, b) => a.x - b.x).map((cell) => cell.text));
      }
    }
    return rows;
  } finally {
    await task.destroy();
  }
}

test('associe les voyages en double au camion et à la journée dans le PDF du brouillon rouvert', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Transport fictif ' + randomUUID() });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif',
    hourlyRateCents: 12500,
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
  });
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: [
      {
        description: 'Transport',
        quantity: 9,
        unitPriceCents: 12500,
        workPeriod: { startTime: '07:00', endTime: '16:00', lunchMinutes: 0 },
      },
    ],
  });
  const open = async () => {
    await page
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Factures', exact: true })
      .click();
    await page.getByRole('cell', { name: client.companyName, exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  await open();
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const trips = [
    ['B', '2026-12-15', 120],
    ['A', '2026-12-14', 180],
    ['A', '2026-12-15', 0],
    ['B', '2026-12-14', 0],
  ] as const;
  for (const [i, [truck, date, minutes]] of trips.entries()) {
    if (i)
      await page.getByRole('button', { name: '+ Ajouter une ligne horaire', exact: true }).click();
    const line = page.getByRole('group', { name: 'Ligne ' + (i + 1), exact: true });
    await line.locator('#line-desc-' + i).fill('Transport ' + truck + ' ' + date);
    await line.locator('#line-price-' + i).fill(truck === 'A' ? '132,73' : '125');
    await line.getByLabel('Début', { exact: true }).fill('07:00');
    await line.getByLabel('Fin', { exact: true }).fill('16:00');
    await line.getByLabel('Lunch (minutes)').fill('0');
    await line.getByRole('button', { name: 'Ajouter un bon de travail' }).click();
    await line.getByLabel('Camion ou plaque').fill(truck);
    await line.getByLabel('Date des travaux').fill(date);
    if (minutes) {
      await line.getByRole('button', { name: '+ Ajouter un voyage en double' }).click();
      await line.getByLabel('Durée en double (minutes)').fill(String(minutes));
    }
  }
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  await open();
  const path = '/api/invoices/' + draft.id;
  const saved = await read<Invoice>(page.request.get(path, { headers }));
  expect(saved.status).toBe('BROUILLON');
  expect(saved.lines).toHaveLength(4);
  for (const [i, [truck, workDate, minutes]] of trips.entries()) {
    const line = saved.lines[i]!;
    expect(line).toMatchObject({
      workTicket: { truck, workDate },
      quantity: 9,
      unitPriceCents: truck === 'A' ? 13273 : 12500,
      amountCents: truck === 'A' ? 119457 : 112500,
    });
    expect(line.doubleTrip).toEqual(
      minutes ? { minutes, rateBps: 2000, amountCents: truck === 'A' ? 7964 : 5000 } : undefined,
    );
  }
  expect(saved.subtotalCents).toBe(476878);

  await page.getByRole('button', { name: 'Voir le PDF', exact: true }).click();
  await expect(page.getByRole('img', { name: 'Page 1 du PDF' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
  const rows = await pdfRows(await (await download).path());
  expect(rows.filter(([label]) => /^(Transport [AB] |Voyage en double)/.test(label!))).toEqual([
    ['Transport B 2026-12-15', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · B · 2026-12-15', '2 h 00', '20 %', '50,00 $'],
    ['Transport A 2026-12-14', '9 h 00', '132,73 $', '1 194,57 $'],
    ['Voyage en double · A · 2026-12-14', '3 h 00', '20 %', '79,64 $'],
    ['Transport A 2026-12-15', '9 h 00', '132,73 $', '1 194,57 $'],
    ['Transport B 2026-12-14', '9 h 00', '125,00 $', '1 125,00 $'],
  ]);
  const money = (cents: number) => formatCents(cents).replaceAll('\u00a0', ' ');
  expect(rows).toContainEqual(['Sous-total', money(saved.subtotalCents)]);
  expect(rows).toContainEqual(['TPS (5 %)', money(saved.gstCents)]);
  expect(rows).toContainEqual(['TVQ (9,975 %)', money(saved.qstCents)]);
  expect(rows).toContainEqual(['Total', money(saved.totalCents)]);
});

test('relit le modèle global depuis la fiche et En retard sans partager les modifications', async ({
  authenticatedSession: { page, headers },
}) => {
  const db = new PrismaClient();
  const initial = await db.issuerProfile.findFirst();
  const client = await db.client.create({
    data: { companyName: 'Client fictif ' + randomUUID(), email: 'client@example.invalid' },
  });
  const paths: string[] = [];
  const create = async (code: string, due: string, totalCents: number) => {
    const invoice = await db.invoice.create({
      data: {
        client: { connect: { id: client.id } },
        project: { create: { companyId: client.id, name: 'Chantier ' + code } },
        reference: code + '-' + randomUUID().slice(0, 8),
        status: 'ENVOYEE',
        issueDate: new Date('2020-01-01'),
        dueDate: new Date(due),
        subtotalCents: totalCents,
        totalCents,
      },
    });
    const endpoint = '/api/invoices/' + invoice.id + '/attachments';
    const [ticket] = await read<InvoiceAttachment[]>(
      page.request.post(endpoint, {
        headers,
        multipart: { file: await scan(code) },
      }),
    );
    paths.push(endpoint + '/' + ticket.id);
    await db.invoiceLine.create({
      data: {
        invoiceId: invoice.id,
        description: 'Transport ' + code,
        quantity: 1,
        unitPriceCents: totalCents,
        amountCents: totalCents,
        workTruck: code,
        workDate: invoice.issueDate,
        workAttachmentId: ticket.id,
      },
    });
    return { ...invoice, ticket };
  };
  const attempts: unknown[] = [];
  await page.route('**/api/invoices/*/remind', async (route) => {
    attempts.push({
      path: new URL(route.request().url()).pathname,
      ...route.request().postDataJSON(),
    });
    await route.fulfill({ status: 201, json: { sent: true } });
  });
  try {
    const a = await create('A', '2020-01-12', 12345);
    const b = await create('B', '2020-02-20', 67890);
    const nav = page.getByRole('navigation').first();
    await nav.getByRole('link', { name: 'Entreprise' }).click();
    const subject = page.getByLabel('Objet du rappel');
    const body = page.getByLabel('Message du rappel');
    const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
    if (!initial) {
      await expect(subject).toHaveValue('Rappel — Facture {{numero_facture}}');
      await expect(body).toHaveValue(/Nous vous rappelons/);
      await page.locator('#issuer-legalName').fill('Émetteur fictif');
    }
    const template = 'Bonjour {{nom_client}}, échéance {{date_echeance}}, solde {{solde_restant}}.';
    await subject.fill('Objet {{inconnue}}');
    await expect(page.getByRole('alert')).toContainText('Variable inconnue');
    await expect(save).toBeDisabled();
    await subject.fill('À régler {{numero_facture}}');
    await body.fill(template);
    await save.click();
    await expect(page.getByText('Profil enregistré')).toBeVisible();
    await page.reload();
    await expect(body).toHaveValue(template);
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    const row = (invoice: typeof a) =>
      page.getByRole('row').filter({ hasText: invoice.reference! });
    await row(a).click();
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Envoyer un rappel' }).click();
    const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
    const object = dialog.getByLabel('Objet');
    const message = dialog.locator('#send-body');
    const close = dialog.getByRole('button', { name: 'Annuler' });
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    const check = async (invoice: typeof a) => {
      await expect(object).toHaveValue('À régler ' + invoice.reference);
      await expect(dialog.getByRole('checkbox')).toHaveCount(1);
      await expect(dialog.locator('#send-attachment-' + invoice.ticket.id)).toBeChecked();
      await expect(
        dialog.getByRole('button', { name: 'Voir le PDF : facture-' + invoice.reference + '.pdf' }),
      ).toBeVisible();
      await expect(message).toHaveValue(
        `Bonjour ${client.companyName}, échéance ${invoice.dueDate!.toISOString().slice(0, 10)}, solde ${formatCents(invoice.totalCents)}.`,
      );
    };
    await check(a);
    await message.fill('Modification ponctuelle A');
    await close.click();
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('button', { name: 'En retard', exact: true }).click();
    for (const invoice of [b, a]) {
      await row(invoice).getByRole('button', { name: 'Rappel', exact: true }).click();
      await check(invoice);
      if (invoice === b) await close.click();
    }
    const ticket = dialog.locator('#send-attachment-' + a.ticket.id);
    await ticket.uncheck();
    await expect(send).toBeDisabled();
    await ticket.check();
    await message.fill('Encore {{nom_client}}');
    await expect(send).toBeDisabled();
    await expect(dialog.getByRole('alert')).toContainText('valeur manquante');
    expect(attempts).toEqual([]);
    await object.fill('Objet relu');
    await message.fill('Message relu');
    await send.click();
    await expect(dialog).toBeHidden();
    expect(attempts).toEqual([
      {
        path: '/api/invoices/' + a.id + '/remind',
        subject: 'Objet relu',
        body: 'Message relu',
        expectedReminderTotalCents: a.totalCents,
        to: client.email,
        attachmentIds: [a.ticket.id],
      },
    ]);
    expect((await db.issuerProfile.findFirst())?.reminderBody).toBe(template);
  } finally {
    for (const path of paths) await page.request.delete(path, { headers });
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    if (initial) await db.issuerProfile.update({ where: { id: initial.id }, data: initial });
    else await db.issuerProfile.deleteMany({ where: { legalName: 'Émetteur fictif' } });
    await db.$disconnect();
  }
});

async function openRateDraft(page: Page, client: Client) {
  await page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true })
    .click();
  await page.getByRole('cell', { name: client.companyName, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
}

test('renseigne le taux initial sans perdre le bon enregistré ni celui en cours', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Taux initial ' + randomUUID() });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Deux camions fictifs',
    doubleTripEnabled: true,
    hourlyRateCents: 12500,
    notes: 'À conserver',
  });
  const other = await post<Project>('projects', {
    companyId: client.id,
    name: 'Autre chantier',
    doubleTripEnabled: true,
  });
  const getProject = (id: string) =>
    read<Project>(page.request.get('/api/projects/' + id, { headers }));
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: [
      {
        description: 'Transport A',
        quantity: 9,
        unitPriceCents: 12500,
        workPeriod: { startTime: '07:00', endTime: '16:00', lunchMinutes: 0 },
        workTicket: { truck: 'A', workDate: '2026-12-14' },
      },
    ],
  });
  const path = '/api/invoices/' + draft.id;
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const files = [await scan('A', 'bon.pdf'), await scan('B', 'bon.pdf')];
  const ids: string[] = [];
  for (const file of files) {
    const attachments = await read<InvoiceAttachment[]>(
      page.request.post(path + '/attachments', { headers, multipart: { file } }),
    );
    ids.push(attachments.at(-1)!.id);
  }
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const save = async () => {
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  const ticket = (i: number) => page.getByLabel('Pièce jointe du bon').nth(i);
  await openRateDraft(page, client);
  await edit();
  await ticket(0).selectOption(ids[0]!);
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
  await page.locator('#work-number-0').fill('0142');
  await save();
  const before = await load();
  await edit();
  await page.locator('#line-price-0').fill('132,73');
  await page.getByLabel('Notes', { exact: true }).fill('Note en cours');
  await page.getByRole('button', { name: '+ Ajouter une ligne horaire' }).click();
  const b = page.getByRole('group', { name: 'Ligne 2', exact: true });
  await b.locator('#line-desc-1').fill('Transport B');
  await b.getByLabel('Début', { exact: true }).fill('07:00');
  await b.getByLabel('Fin', { exact: true }).fill('09:00');
  await b.getByLabel('Lunch (minutes)').fill('0');
  await b.getByRole('button', { name: 'Ajouter un bon de travail' }).click();
  await b.getByLabel('Camion ou plaque').fill('B');
  await b.getByLabel('Date des travaux').fill('2026-12-14');
  await b.getByLabel('Numéro du bon').fill('0142');
  await ticket(1).selectOption(ids[1]!);
  await page.getByRole('button', { name: 'Choisir cette pièce' }).click();

  const add = page.getByRole('button', { name: '+ Ajouter un voyage en double' });
  const configure = page.getByRole('button', { name: 'Ajouter un taux de voyage en double' });
  const dialog = page.getByRole('dialog', { name: 'Ajouter un taux de voyage en double' });
  const input = dialog.getByLabel('Majoration des voyages en double (%)');
  const confirm = dialog.getByRole('button', { name: 'Enregistrer le taux' });
  await expect(add).toHaveCount(0);
  await expect(page.getByText(/Aucun taux de voyage en double/)).toBeVisible();
  await configure.click();
  await expect(dialog).toContainText(project.name);
  await input.fill('20');
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await configure.click();
  await expect(input).toHaveValue('');
  for (const value of ['', '20,001', '100,01']) {
    await input.fill(value);
    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('entre 0 et 100');
  }
  expect((await getProject(project.id)).doubleTripRateBps).toBeNull();

  const endpoint = '**/api/projects/' + project.id + '/initial-double-trip-rate';
  await input.fill('20,00');
  // Refus réel par la validation de l’API, puis coupure avant la requête.
  await page.route(
    endpoint,
    (route) => route.continue({ postData: JSON.stringify({ doubleTripRateBps: 10001 }) }),
    { times: 1 },
  );
  const rejected = page.waitForResponse(endpoint);
  await confirm.click();
  expect((await rejected).status()).toBe(400);
  await expect(dialog.getByRole('alert')).toContainText('Impossible de confirmer');
  await page.route(endpoint, (route) => route.abort(), { times: 1 });
  await confirm.click();
  await expect(confirm).toBeEnabled();
  await expect(dialog.getByRole('alert')).toContainText('Impossible de confirmer');
  await expect(input).toHaveValue('20,00');
  expect((await getProject(project.id)).doubleTripRateBps).toBeNull();
  const getPath = '**/api/projects/' + project.id;
  await page.route(getPath, (route) => route.abort(), { times: 1 });
  const written = page.waitForResponse(endpoint);
  await confirm.click();
  expect((await written).status()).toBe(204);
  await expect(dialog.getByRole('alert')).toContainText('Impossible de confirmer');
  await expect(page.locator('#double-trip-0')).toHaveCount(0);
  const reread = page.waitForResponse(getPath);
  await dialog.getByRole('button', { name: 'Relire le taux' }).click();
  expect((await reread).status()).toBe(200);
  await expect(dialog).toBeHidden();
  await expect(configure).toHaveCount(0);
  await expect(add).toHaveCount(2);
  await expect(ticket(0)).toHaveValue(ids[0]!);
  await expect(ticket(1)).toHaveValue(ids[1]!);
  const unchanged = await load();
  expect(unchanged.lines).toEqual(before.lines);
  expect(unchanged.attachments).toEqual(before.attachments);
  expect(unchanged.updatedAt).toBe(before.updatedAt);
  expect(await getProject(project.id)).toMatchObject({
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
    notes: project.notes,
    hourlyRateCents: 12500,
  });
  expect(await getProject(other.id)).toMatchObject(other);

  await add.first().click();
  await page.locator('#double-trip-0').fill('180');
  await add.click();
  await page.locator('#double-trip-1').fill('120');
  await expect(page.getByText('1 809,95 $', { exact: true })).toBeVisible();
  await save();
  await openRateDraft(page, client);
  const saved = await load();
  expect(saved).toMatchObject({
    status: 'BROUILLON',
    notes: 'Note en cours',
    subtotalCents: 157421,
    gstCents: 7871,
    qstCents: 15703,
    totalCents: 180995,
    lines: [
      {
        id: before.lines[0]!.id,
        quantity: 9,
        unitPriceCents: 13273,
        amountCents: 119457,
        doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
      },
      {
        quantity: 2,
        unitPriceCents: 12500,
        amountCents: 25000,
        doubleTrip: { minutes: 120, rateBps: 2000, amountCents: 5000 },
      },
    ],
  });
  expect(saved.attachments).toEqual(before.attachments);
  for (const [i, truck] of ['A', 'B'].entries()) {
    expect(saved.lines[i]!.workTicket).toMatchObject({
      truck,
      workDate: '2026-12-14',
      number: '0142',
      attachmentId: ids[i],
    });
    const download = await page.request.get(path + '/attachments/' + ids[i] + '/download', {
      headers,
    });
    expect((await download.body()).equals(files[i]!.buffer)).toBe(true);
  }
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
  const rows = await pdfRows(await (await download).path());
  expect(rows.filter(([label]) => /^(Transport [AB]|Voyage en double)/.test(label!))).toEqual([
    ['Transport A', '9 h 00', '132,73 $', '1 194,57 $'],
    ['Voyage en double · A · 2026-12-14', '3 h 00', '20 %', '79,64 $'],
    ['Transport B', '2 h 00', '125,00 $', '250,00 $'],
    ['Voyage en double · B · 2026-12-14', '2 h 00', '20 %', '50,00 $'],
  ]);
  expect(rows).toContainEqual(['Sous-total', '1 574,21 $']);
  expect(rows).toContainEqual(['Total', '1 809,95 $']);
  await edit();
  await expect(configure).toHaveCount(0);
  for (const [i, minutes] of ['180', '120'].entries()) {
    await expect(page.locator('#double-trip-' + i)).toHaveValue(minutes);
    await expect(ticket(i)).toHaveValue(ids[i]!);
  }
});

test('distingue zéro, plafond, conflit et désactivation du chantier pendant la saisie', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  for (const scenario of ['0', '100,00', 'conflit', 'terminé', 'archivé', 'désactivation']) {
    const client = await post<Client>('clients', { companyName: 'Bornes ' + randomUUID() });
    const project = await post<Project>('projects', {
      companyId: client.id,
      name: 'Chantier ' + scenario,
      doubleTripEnabled: true,
      hourlyRateCents: 12500,
    });
    const path = '/api/projects/' + project.id;
    const draft = await post<Invoice>('invoices', {
      clientId: client.id,
      projectId: project.id,
      lines: [
        {
          description: 'Transport',
          quantity: 1,
          unitPriceCents: 12500,
          workPeriod: { startTime: '07:00', endTime: '08:00', lunchMinutes: 0 },
          workTicket: { truck: 'A', workDate: '2026-12-14' },
        },
      ],
    });
    await openRateDraft(page, client);
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    const configure = page.getByRole('button', { name: 'Ajouter un taux de voyage en double' });
    const add = page.getByRole('button', { name: '+ Ajouter un voyage en double' });
    await configure.click();
    const terminated = scenario === 'terminé';
    const archived = scenario === 'archivé';
    const conflict = scenario === 'conflit' || terminated || archived;
    const disabled = scenario === 'désactivation';
    await page
      .getByLabel('Majoration des voyages en double (%)')
      .fill(conflict || disabled ? '20' : scenario);
    let concurrent: Project | undefined;
    if (conflict || disabled) {
      concurrent = await read<Project>(
        page.request.patch(path, {
          headers,
          data: disabled
            ? { doubleTripEnabled: false }
            : { doubleTripRateBps: 1234, ...(terminated && { status: 'TERMINE' }) },
        }),
      );
      if (archived) {
        await restoreHistoricalArchive(project.id);
        concurrent = await read<Project>(page.request.get(path, { headers }));
      }
    }
    const response = page.waitForResponse('**' + path + '/initial-double-trip-rate');
    await page.getByRole('button', { name: 'Enregistrer le taux' }).click();
    expect((await response).status()).toBe(conflict || disabled ? 409 : 204);
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(configure).toHaveCount(0);
    const saved = await read<Project>(page.request.get(path, { headers }));
    if (concurrent) expect(saved).toEqual(concurrent);
    if (disabled) {
      expect(saved).toMatchObject({ doubleTripEnabled: false, doubleTripRateBps: null });
      await expect(page.getByText(/ne sont plus disponibles/)).toBeVisible();
      await expect(add).toHaveCount(0);
      continue;
    }
    if (conflict) {
      if (terminated) expect(saved.status).toBe('TERMINE');
      if (archived) expect(saved.archivedAt).not.toBeNull();
      await expect(page.getByText(/taux du chantier a changé.*12,34 %/)).toBeVisible();
      await expect(page.getByText(/ne sont plus disponibles/)).toHaveCount(0);
      await expect(add).toBeEnabled();
    }
    const bps = conflict ? 1234 : scenario === '0' ? 0 : 10000;
    expect(saved.doubleTripRateBps).toBe(bps);
    await add.click();
    await page.locator('#double-trip-0').fill('15');
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
    const invoice = await read<Invoice>(page.request.get('/api/invoices/' + draft.id, { headers }));
    expect(invoice.lines[0]!.doubleTrip).toEqual({
      minutes: 15,
      rateBps: bps,
      amountCents: Math.round((3125 * bps) / 10000),
    });
  }
});

test('ignore la relecture tardive de A quand le formulaire passe à B', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Changement ' + randomUUID() });
  const project = (name: string) =>
    post<Project>('projects', {
      companyId: client.id,
      name,
      doubleTripEnabled: true,
      hourlyRateCents: 12500,
    });
  const a = await project('A');
  const b = await project('B');
  await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: a.id,
    lines: [{ description: 'Transport', quantity: 1, unitPriceCents: 12500 }],
  });
  await openRateDraft(page, client);
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const open = page.getByRole('button', { name: 'Ajouter un taux de voyage en double' });
  await open.click();
  const path = '**/api/projects/' + a.id;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    path,
    async (route) => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const pending = page.waitForRequest(path);
  await page.getByLabel('Majoration des voyages en double (%)').fill('20');
  await page.getByRole('button', { name: 'Enregistrer le taux' }).click();
  await pending;
  const received = page.waitForResponse(path);
  try {
    // Le dialogue rend le formulaire inerte. Simuler une sélection externe pendant le GET.
    await page.locator('#inv-project').selectOption(b.id, { force: true });
    await open.click();
    await page.getByLabel('Majoration des voyages en double (%)').fill('45');
  } finally {
    release();
  }
  await (await received).finished();
  await expect(page.getByRole('dialog')).toContainText('B');
  await expect(page.getByLabel('Majoration des voyages en double (%)')).toHaveValue('45');
  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(page.locator('#inv-project')).toHaveValue(b.id);
  await expect(open).toBeVisible();
  expect(
    (await read<Project>(page.request.get('/api/projects/' + b.id, { headers }))).doubleTripRateBps,
  ).toBeNull();
});

test('ajoute les journées en double sans multiplier les interventions ni les bons', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', {
    companyName: 'Journées fictives ' + randomUUID(),
  });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Deux camions fictifs',
    hourlyRateCents: 13273,
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
  });
  await page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true })
    .click();
  await page.getByRole('link', { name: 'Nouvelle facture' }).click();
  await page.locator('#inv-client').selectOption(client.id);
  await page.locator('#inv-project').selectOption(project.id);
  const open = () => page.getByRole('button', { name: 'Ajouter des journées' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  const back = () => dialog.getByRole('button', { name: 'Retour' }).click();
  const add = dialog.getByRole('button', { name: 'Ajouter à la facture' });
  const minutes = dialog.getByLabel('Durée en double (minutes)');
  const hours = async (index = 0) => {
    await dialog.getByLabel('Début', { exact: true }).nth(index).fill('07:00');
    await dialog.getByLabel('Fin', { exact: true }).nth(index).fill('16:30');
    await dialog.getByLabel('Lunch (minutes)').nth(index).fill('30');
  };
  await open();
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2026-12-14');
  await dialog.getByLabel(/Quels camions/).fill('A\nB\nC');
  await next();
  for (const truck of ['A', 'B', 'C']) {
    await expect(dialog.getByText('Journées du camion ' + truck)).toBeVisible();
    await dialog.getByLabel(/lundi/).check();
    await next();
  }
  await hours();
  for (const value of ['0', '16', '-15', '1e2', '555']) {
    await minutes.fill(value);
    await next();
    await expect(dialog.getByRole('group', { name: /lundi/ }).getByRole('alert')).toBeVisible();
  }
  await minutes.fill('180');
  await dialog.getByLabel('Fin', { exact: true }).fill('10:00');
  await next();
  await expect(dialog.getByRole('alert')).toContainText('durée facturable');
  await dialog.getByLabel('Lunch (minutes)').fill('0');
  await next();
  await back();
  await expect(minutes).toHaveValue('180');
  await hours();
  await next();
  await hours();
  await minutes.fill('120');
  await next();
  await hours();
  await minutes.fill('60');
  for (let i = 0; i < 6; i++) await back();
  await dialog.getByLabel(/Quels camions/).fill('A\nB');
  for (let i = 0; i < 5; i++) await next();
  await expect(dialog.getByRole('listitem')).toHaveText([
    /9 h 00.*3 h 00.*20 %.*79,64/,
    /9 h 00.*2 h 00.*20 %.*53,09/,
  ]);
  await expect(dialog.getByText(/18 h 00.*2\s521,87/)).toBeVisible();
  await add.evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(page.locator('[id^=line-desc-]')).toHaveCount(2);
  await expect(page.getByText('2 521,87 $', { exact: true })).toBeVisible();
  const pending = page.waitForResponse(
    (r) => r.url().endsWith('/api/invoices') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Créer la facture' }).click();
  const response = await pending;
  expect(response.status()).toBe(201);
  const draft: Invoice = await response.json();
  expect(draft).toMatchObject({
    subtotalCents: 252187,
    lines: [
      { quantity: 9, doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 } },
      { quantity: 9, doubleTrip: { minutes: 120, rateBps: 2000, amountCents: 5309 } },
    ],
  });
  const path = '/api/invoices/' + draft.id;
  const number = '0171';
  const files = [
    await scan('A', 'bon.pdf', { number, duration: '9 h dont 3 h en double' }),
    await scan('B', 'bon.pdf', { number, duration: '9 h dont 2 h en double' }),
  ];
  const ids: string[] = [];
  for (const file of files) {
    const attachments = await read<InvoiceAttachment[]>(
      page.request.post(path + '/attachments', { headers, multipart: { file } }),
    );
    ids.push(attachments.at(-1)!.id);
  }
  await openRateDraft(page, client);
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await edit();
  const ticket = (i: number) => page.getByLabel('Pièce jointe du bon').nth(i);
  for (const [i, id] of ids.entries()) {
    await ticket(i).selectOption(id);
    await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
    await page.locator('#work-number-' + i).fill(number);
  }
  await page.locator('#line-price-1').fill('125');
  await expect(page.getByText('2 449,21 $', { exact: true })).toBeVisible();
  const save = async () => {
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  await save();
  await openRateDraft(page, client);
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const saved = await load();
  expect(saved).toMatchObject({
    status: 'BROUILLON',
    subtotalCents: 244921,
    project: { hourlyRateCents: 13273, doubleTripRateBps: 2000 },
    lines: [
      {
        id: draft.lines[0]!.id,
        quantity: 9,
        unitPriceCents: 13273,
        doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
      },
      {
        id: draft.lines[1]!.id,
        quantity: 9,
        unitPriceCents: 12500,
        doubleTrip: { minutes: 120, rateBps: 2000, amountCents: 5000 },
      },
    ],
  });
  for (const [i, truck] of ['A', 'B'].entries()) {
    const work = saved.lines[i]!.workTicket!;
    expect(work).toEqual({ truck, workDate: '2026-12-14', number, attachmentId: ids[i] });
    const file = await page.request.get(path + '/attachments/' + work.attachmentId + '/download', {
      headers,
    });
    expect((await file.body()).equals(files[i]!.buffer)).toBe(true);
  }
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
  const rows = await pdfRows(await (await download).path());
  expect(rows.filter(([label]) => /^(Intervention|Voyage en double)/.test(label!))).toEqual([
    ['Intervention — A', '9 h 00', '132,73 $', '1 194,57 $'],
    ['Voyage en double · A · 2026-12-14', '3 h 00', '20 %', '79,64 $'],
    ['Intervention — B', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · B · 2026-12-14', '2 h 00', '20 %', '50,00 $'],
  ]);
  expect(rows).toContainEqual(['Sous-total', '2 449,21 $']);
  await edit();
  for (const [i, value] of ['180', '120'].entries()) {
    await expect(page.locator('#double-trip-' + i)).toHaveValue(value);
    await expect(ticket(i)).toHaveValue(ids[i]!);
  }
  // Une journée ordinaire et une majorée s’ajoutent aux deux bons existants.
  await open();
  await dialog.getByLabel(/Quels camions/).fill('A');
  await next();
  await dialog.getByLabel(/mardi/).check();
  await dialog.getByLabel(/mercredi/).check();
  await next();
  await hours(0);
  await hours(1);
  await minutes.nth(1).fill('15');
  await next();
  await add.click();
  await save();
  const extended = await load();
  expect(extended.lines.slice(0, 2)).toEqual(saved.lines);
  expect(extended.lines).toHaveLength(4);
  expect(extended.lines[2]).not.toHaveProperty('doubleTrip');
  expect(extended.lines[3]).toMatchObject({
    workTicket: { truck: 'A', workDate: '2026-12-16' },
    doubleTrip: { minutes: 15, rateBps: 2000, amountCents: 664 },
  });
});

async function openDaysWithMissingRate(
  page: Page,
  headers: Record<string, string>,
  twoTrucks = false,
) {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Journées ' + randomUUID() });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif',
    doubleTripEnabled: true,
    hourlyRateCents: 13273,
  });
  // Une intervention offerte permet de contrôler le sous-total exact et la conservation du bon.
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    issueDate: '2026-12-14T00:00:00.000Z',
    lines: [
      {
        description: 'Visite offerte',
        quantity: 1,
        unitPriceCents: 0,
        workPeriod: { startTime: '07:00', endTime: '08:00', lunchMinutes: 0 },
        workTicket: { truck: 'C', workDate: '2026-12-11' },
      },
    ],
  });
  const path = '/api/projects/' + project.id;
  const load = () => read<Invoice>(page.request.get('/api/invoices/' + draft.id, { headers }));
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const save = async () => {
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  const files = twoTrucks
    ? [
        await scan('C', 'visite.pdf', { number: '0173', duration: '1 h' }),
        await scan('A', 'bon.pdf', { number: '0173', duration: '9 h dont 3 h en double' }),
        await scan('B', 'bon.pdf', { number: '0173', duration: '9 h dont 2 h en double' }),
      ]
    : [];
  const ids: string[] = [];
  for (const file of files) {
    const attachments = await read<InvoiceAttachment[]>(
      page.request.post('/api/invoices/' + draft.id + '/attachments', {
        headers,
        multipart: { file },
      }),
    );
    ids.push(attachments.at(-1)!.id);
  }
  const linkTicket = async (index: number) => {
    await page.getByLabel('Pièce jointe du bon').nth(index).selectOption(ids[index]!);
    await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
    await page.locator('#work-number-' + index).fill('0173');
  };
  await openRateDraft(page, client);
  await edit();
  if (twoTrucks) {
    await linkTicket(0);
    await save();
    await edit();
  }
  const before = await load();
  await page.getByRole('button', { name: 'Ajouter des journées' }).click();
  const days = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => days.getByRole('button', { name: 'Suivant' }).click();
  const back = () => days.getByRole('button', { name: 'Retour' }).click();
  const hours = async (end: string, lunch: string) => {
    await days.getByLabel('Début', { exact: true }).fill('07:00');
    await days.getByLabel('Fin', { exact: true }).fill(end);
    await days.getByLabel('Lunch (minutes)').fill(lunch);
  };
  await days.getByLabel(/Quels camions/).fill(twoTrucks ? 'A\nB' : 'A');
  await next();
  await days.getByLabel(/lundi 14 décembre/).check();
  await next();
  if (twoTrucks) {
    await days.getByLabel(/mardi 15 décembre/).check();
    await next();
  }
  await hours('16:30', '30');
  if (twoTrucks) {
    await next();
    await hours('17:00', '60');
  }
  const name = 'Ajouter un taux de voyage en double';
  const configure = days.getByRole('button', { name });
  const rate = page.getByRole('dialog', { name });
  const input = rate.getByLabel('Majoration des voyages en double (%)');
  const confirm = rate.getByRole('button', { name: 'Enregistrer le taux' });
  const minutes = days.getByLabel('Durée en double (minutes)');
  const add = days.getByRole('button', { name: 'Ajouter à la facture' });
  return {
    client,
    draft: before,
    files,
    ids,
    linkTicket,
    path,
    load,
    edit,
    days,
    next,
    back,
    hours,
    configure,
    rate,
    input,
    confirm,
    minutes,
    add,
    save,
  };
}

for (const cancel of [true, false]) {
  test(
    cancel
      ? 'annule les journées après la sauvegarde du taux initial'
      : 'confirme les journées après la sauvegarde du taux initial et vérifie le PDF',
    async ({ authenticatedSession: { page, headers } }) => {
      const {
        client,
        draft,
        files,
        ids,
        linkTicket,
        path,
        load,
        edit,
        days,
        next,
        back,
        configure,
        rate,
        input,
        confirm,
        minutes,
        add,
        save,
      } = await openDaysWithMissingRate(page, headers, true);
      const writes: string[] = [];
      await page.route('**/api/**', (route) => {
        const request = route.request();
        if (request.method() === 'PATCH') writes.push(new URL(request.url()).pathname);
        return route.fallback();
      });
      const checkHours = async (truck: string, date: string, end: string, lunch: string) => {
        await expect(days.getByText('Heures du camion ' + truck)).toBeVisible();
        await expect(days.locator('#startTime' + date)).toHaveValue('07:00');
        await expect(days.locator('#endTime' + date)).toHaveValue(end);
        await expect(days.locator('#lunchMinutes' + date)).toHaveValue(lunch);
      };
      if (cancel) {
        for (const escape of [true, false]) {
          await configure.click();
          await expect(page.getByRole('dialog')).toHaveCount(1);
          await expect(input).toBeFocused();
          await expect(input).toHaveValue('');
          await input.fill('35');
          if (escape) await page.keyboard.press('Escape');
          else await rate.getByRole('button', { name: 'Annuler' }).click();
          await expect(configure).toBeFocused();
          await expect(page.getByRole('dialog')).toHaveCount(1);
          await checkHours('B', '2026-12-15', '17:00', '60');
          await back();
          await checkHours('A', '2026-12-14', '16:30', '30');
          await next();
        }
        expect(writes).toEqual([]);
        expect((await load()).lines).toEqual(draft.lines);
      }
      await configure.click();
      await expect(input).toHaveValue('');
      await input.fill('20');
      if (cancel) await page.route('**' + path, (route) => route.abort(), { times: 1 });
      const written = page.waitForResponse('**' + path + '/initial-double-trip-rate');
      const reread = page.waitForResponse('**' + path);
      await confirm.click();
      expect((await written).status()).toBe(204);
      if (cancel) {
        await expect(rate.getByRole('alert')).toContainText('Impossible de confirmer');
        await page.keyboard.press('Escape');
        await expect(minutes).toHaveCount(0);
        await configure.click();
        await rate.getByRole('button', { name: 'Relire le taux' }).click();
      }
      expect((await reread).status()).toBe(200);
      await expect(minutes).toBeFocused();
      await checkHours('B', '2026-12-15', '17:00', '60');
      await minutes.fill('120');
      await back();
      await checkHours('A', '2026-12-14', '16:30', '30');
      await minutes.fill('180');
      await next();
      await next();
      await expect(days.getByRole('listitem')).toHaveText([
        /lundi 14 décembre.*9 h 00.*3 h 00.*20 %.*79,64/,
        /mardi 15 décembre.*9 h 00.*2 h 00.*20 %.*53,09/,
      ]);
      await expect(days.getByText(/18 h 00.*2\s521,87.*HT/)).toBeVisible();
      expect(writes).toEqual([path + '/initial-double-trip-rate']);
      if (cancel) {
        await days.getByRole('button', { name: 'Annuler' }).click();
        await expect(page.locator('[id^=line-desc-]')).toHaveCount(1);
        expect(await load()).toMatchObject({
          lines: draft.lines,
          updatedAt: draft.updatedAt,
          project: { doubleTripRateBps: 2000 },
        });
        expect(writes).toHaveLength(1);
        return;
      }
      await add.click();
      await expect(page.locator('[id^=line-desc-]')).toHaveCount(3);
      expect((await load()).lines).toEqual(draft.lines);
      await linkTicket(1);
      await linkTicket(2);
      await save();
      expect(writes).toEqual([path + '/initial-double-trip-rate', '/api/invoices/' + draft.id]);
      await openRateDraft(page, client);
      const saved = await load();
      expect(saved.lines[0]).toEqual(draft.lines[0]);
      expect(saved.attachments).toEqual(draft.attachments);
      for (const [index, file] of files.entries()) {
        const ticket = saved.lines[index]!.workTicket!;
        expect(ticket).toMatchObject({ number: '0173', attachmentId: ids[index] });
        const response = await page.request.get(
          '/api/invoices/' + draft.id + '/attachments/' + ticket.attachmentId + '/download',
          { headers },
        );
        await expect(response).toBeOK();
        expect((await response.body()).equals(file.buffer)).toBe(true);
      }
      expect(saved.subtotalCents).toBe(252187);
      expect(saved.lines.slice(1)).toMatchObject([
        {
          quantity: 9,
          unitPriceCents: 13273,
          amountCents: 119457,
          workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
          workTicket: { truck: 'A', workDate: '2026-12-14' },
          doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
        },
        {
          quantity: 9,
          unitPriceCents: 13273,
          amountCents: 119457,
          workPeriod: { startTime: '07:00', endTime: '17:00', lunchMinutes: 60 },
          workTicket: { truck: 'B', workDate: '2026-12-15' },
          doubleTrip: { minutes: 120, rateBps: 2000, amountCents: 5309 },
        },
      ]);
      await page.getByRole('button', { name: 'Action', exact: true }).click();
      const download = page.waitForEvent('download');
      await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
      const rows = await pdfRows(await (await download).path());
      expect(rows.filter(([label]) => /^(Intervention|Voyage en double)/.test(label!))).toEqual([
        ['Intervention — A', '9 h 00', '132,73 $', '1 194,57 $'],
        ['Voyage en double · A · 2026-12-14', '3 h 00', '20 %', '79,64 $'],
        ['Intervention — B', '9 h 00', '132,73 $', '1 194,57 $'],
        ['Voyage en double · B · 2026-12-15', '2 h 00', '20 %', '53,09 $'],
      ]);
      expect(rows).toContainEqual(['Sous-total', '2 521,87 $']);
      await edit();
      await expect(page.locator('#double-trip-1')).toHaveValue('180');
      await expect(page.locator('#double-trip-2')).toHaveValue('120');
    },
  );
}

test('relit zéro, un conflit ou un chantier devenu indisponible dans les journées', async ({
  authenticatedSession: { page, headers },
}) => {
  for (const scenario of ['zéro', 'conflit', 'désactivé', 'archivé']) {
    const { draft, path, load, days, next, configure, rate, input, confirm, minutes, add, save } =
      await openDaysWithMissingRate(page, headers);
    await configure.click();
    await input.fill(scenario === 'zéro' ? '0' : '20');
    let concurrent: Project | undefined;
    if (scenario === 'archivé') {
      await restoreHistoricalArchive(draft.projectId!);
      concurrent = await read<Project>(page.request.get(path, { headers }));
    } else if (scenario !== 'zéro') {
      const data =
        scenario === 'désactivé' ? { doubleTripEnabled: false } : { doubleTripRateBps: 1234 };
      concurrent = await read<Project>(page.request.patch(path, { headers, data }));
    }
    let attempts = 0;
    const endpoint = '**' + path + '/initial-double-trip-rate';
    await page.route(endpoint, (route) => {
      attempts++;
      return route.continue();
    });
    if (scenario === 'conflit')
      await page.route('**' + path, (route) => route.abort(), { times: 1 });
    const response = page.waitForResponse(endpoint);
    await confirm.click();
    expect((await response).status()).toBe(concurrent ? 409 : 204);
    if (scenario === 'conflit') {
      await rate.getByRole('button', { name: 'Relire le taux' }).click();
      await expect(days.getByText(/taux du chantier a changé.*12,34 %/)).toBeVisible();
    }
    await expect(days).toBeVisible();
    expect(attempts).toBe(1);
    await expect(configure).toHaveCount(0);
    if (concurrent)
      expect(await read<Project>(page.request.get(path, { headers }))).toEqual(concurrent);
    if (scenario === 'désactivé' || scenario === 'archivé') {
      await expect(days.getByText(/ne sont plus disponibles/)).toBeVisible();
      await expect(minutes).toHaveCount(0);
      await next();
      await expect(days.getByText(/Supplément de/)).toHaveCount(0);
      await days.getByRole('button', { name: 'Annuler' }).click();
      continue;
    }
    await minutes.fill('60');
    await next();
    await add.click();
    await save();
    expect((await load()).lines[1]!.doubleTrip).toEqual({
      minutes: 60,
      rateBps: concurrent ? 1234 : 0,
      amountCents: concurrent ? 1638 : 0,
    });
  }
});

test('conserve les minutes en double de chaque lundi après la saisie du taux', async ({
  authenticatedSession: { page, headers },
}) => {
  const { load, draft, days, next, back, hours, configure, input, confirm, minutes, add, save } =
    await openDaysWithMissingRate(page, headers);
  await configure.click();
  await input.fill('20');
  await confirm.click();
  await minutes.fill('15');
  const week = days.getByLabel('Une date de la semaine travaillée');
  await back();
  await back();
  await week.fill('2026-12-21');
  await next();
  await days.getByLabel(/lundi 21 décembre/).check();
  await next();
  await expect(minutes).toHaveValue('');
  await hours('16:30', '30');
  await minutes.fill('30');
  await next();
  await expect(days.getByText(/Supplément de 13,27/)).toBeVisible();
  await back();
  await back();
  await back();
  await week.fill('2026-12-14');
  await next();
  await next();
  await expect(minutes).toHaveValue('15');
  await next();
  await expect(days.getByRole('alert')).toContainText('autres semaines');
  await expect(days.getByRole('listitem')).toHaveText([/lundi 14 décembre.*Supplément de 6,64/]);
  await add.click();
  await save();
  const saved = await load();
  expect(saved.lines).toHaveLength(2);
  expect(saved.lines[0]).toEqual(draft.lines[0]);
  expect(saved.lines[1]).toMatchObject({
    workTicket: { truck: 'A', workDate: '2026-12-14' },
    doubleTrip: { minutes: 15, rateBps: 2000, amountCents: 664 },
  });
  expect(saved.subtotalCents).toBe(119457 + 664);
});

test('confirme seulement le taux du jeudi sans perdre les deux bons ni revaloriser le mercredi', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Taux datés ' + randomUUID() });
  const project = await post<Project>('projects', {
    name: 'Chantier fictif 176',
    companyId: client.id,
    hourlyRateCents: 12500,
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
  });
  const days = [
    { truck: 'A', workDate: '2026-12-16' },
    { truck: 'B', workDate: '2026-12-17' },
  ];
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: days.map((workTicket) => ({
      description: 'Intervention ' + workTicket.truck,
      workTicket,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
      quantity: 9,
      unitPriceCents: 12500,
      doubleTrip: { minutes: 150, expectedRateBps: 2000 },
    })),
  });
  const path = '/api/invoices/' + draft.id;
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const scans = [];
  for (const { truck } of days) {
    const number = '0176-' + truck;
    const file = await scan(truck, 'bon.pdf', { number, duration: '9 h dont 2 h 30 en double' });
    const files = await read<InvoiceAttachment[]>(
      page.request.post(path + '/attachments', { headers, multipart: { file } }),
    );
    scans.push({ number, file, attachmentId: files.at(-1)!.id });
  }
  const before = await load();
  await openRateDraft(page, client);
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await edit();
  const tickets = page.getByLabel('Pièce jointe du bon');
  for (const [i, scan] of scans.entries()) {
    await tickets.nth(i).selectOption(scan.attachmentId);
    await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
    await page.locator('#work-number-' + i).fill(scan.number);
  }
  await read<Project>(
    page.request.patch('/api/projects/' + project.id, {
      headers,
      data: {
        expectedUpdatedAt: project.updatedAt,
        doubleTripRateBps: 2500,
        doubleTripEffectiveFrom: '2026-12-17',
      },
    }),
  );
  const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
  const refused = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'PATCH',
  );
  await save.click();
  expect((await refused).status()).toBe(400);
  const accept = page.getByRole('button', { name: /Accepter le taux/ });
  await expect(accept).toHaveCount(1);
  await expect(accept).toContainText('25 %');
  await expect(page.getByRole('group', { name: 'Ligne 2', exact: true })).toContainText(
    '2026-12-17',
  );
  expect(await load()).toMatchObject({
    lines: before.lines,
    attachments: before.attachments,
    updatedAt: before.updatedAt,
  });
  for (const [i, scan] of scans.entries()) {
    await expect(tickets.nth(i)).toHaveValue(scan.attachmentId);
    await expect(page.locator('#work-number-' + i)).toHaveValue(scan.number);
    await expect(page.locator('#double-trip-' + i)).toHaveValue('150');
  }
  await accept.click();
  await expect(page.getByText('2 390,63 $', { exact: true })).toBeVisible();
  await save.click();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  await openRateDraft(page, client);
  const saved = await load();
  expect(saved.subtotalCents).toBe(239063);
  expect(saved.lines).toHaveLength(2);
  for (const [i, { number, attachmentId, file }] of scans.entries()) {
    expect(saved.lines[i]).toMatchObject({
      id: before.lines[i]!.id,
      quantity: 9,
      unitPriceCents: 12500,
      amountCents: 112500,
      workTicket: { ...days[i], number, attachmentId },
      doubleTrip: { minutes: 150, rateBps: i ? 2500 : 2000, amountCents: i ? 7813 : 6250 },
    });
    const download = await page.request.get(path + '/attachments/' + attachmentId + '/download', {
      headers,
    });
    expect((await download.body()).equals(file.buffer)).toBe(true);
  }
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
  const rows = await pdfRows(await (await download).path());
  expect(rows.filter(([label]) => /^(Intervention|Voyage en double)/.test(label!))).toEqual([
    ['Intervention A', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · A · 2026-12-16', '2 h 30', '20 %', '62,50 $'],
    ['Intervention B', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · B · 2026-12-17', '2 h 30', '25 %', '78,13 $'],
  ]);
  expect(rows).toContainEqual(['Sous-total', '2 390,63 $']);
  await edit();
  await expect(accept).toHaveCount(0);
  await page.locator('#work-date-1').fill('2026-12-16');
  await expect(accept).toContainText('20 %');
  await page.locator('#work-date-1').fill('2026-12-17');
  await expect(accept).toHaveCount(0);

  // Vérifier aussi la saisie de part et d’autre de la date d’effet pour le même camion.
  await page.getByRole('button', { name: 'Ajouter des journées' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2026-12-16');
  await dialog.getByLabel(/Quels camions/).fill('C');
  await next();
  await dialog.getByLabel(/mercredi/).check();
  await dialog.getByLabel(/jeudi/).check();
  await next();
  for (const i of [0, 1]) {
    await dialog.getByLabel('Début', { exact: true }).nth(i).fill('07:00');
    await dialog.getByLabel('Fin', { exact: true }).nth(i).fill('16:00');
    await dialog.getByLabel('Lunch (minutes)').nth(i).fill('0');
    await dialog.getByLabel('Durée en double (minutes)').nth(i).fill('150');
  }
  await next();
  await expect(dialog.getByRole('listitem')).toHaveText([
    /mercredi.*20 %.*62,50/,
    /jeudi.*25 %.*78,13/,
  ]);
  await expect(dialog.getByText(/18 h 00.*2\s390,63/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  expect(await load()).toEqual(saved);
});

function fuelControls(page: Page) {
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const save = async () => {
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  };
  const pdf = async () => {
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Télécharger le PDF' }).click();
    return pdfRows(await (await download).path());
  };
  const dialog = page.getByRole('dialog', { name: 'Surcharge carburant' });
  const input = dialog.getByLabel('Pourcentage (%)');
  const confirm = dialog.getByRole('button', { name: 'Confirmer' });
  const menu = async () => {
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajouter une surcharge carburant' }).click();
  };
  const weekly = dialog.getByLabel('Tous les camions, toute la semaine');
  const date = dialog.getByRole('combobox', { name: 'Date des travaux' });
  return { edit, save, pdf, dialog, input, confirm, menu, weekly, date };
}

test('partage le carburant du brouillon, de la confirmation au PDF, puis le retire', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Carburant ' + randomUUID() });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier carburant fictif',
    hourlyRateCents: 12500,
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
  });
  const workDate = '2026-12-16';
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    lines: ['A', 'B'].map((truck, i) => ({
      description: 'Transport ' + truck,
      quantity: 9,
      unitPriceCents: i ? 12500 : 13273,
      workPeriod: { startTime: '07:00', endTime: '16:00', lunchMinutes: 0 },
      workTicket: { truck, workDate },
      doubleTrip: { minutes: i ? 120 : 180, expectedRateBps: 2000 },
    })),
  });
  const path = '/api/invoices/' + draft.id;
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const { edit, save, pdf, dialog, input, confirm } = fuelControls(page);
  const add = page
    .getByRole('group', { name: /^Ligne [0-9]+$/ })
    .getByRole('button', { name: 'Ajouter une surcharge carburant' });
  const change = page.getByRole('button', { name: 'Modifier la surcharge carburant' });
  await openRateDraft(page, client);
  await edit();
  await add.first().click();
  await expect(input).toHaveValue('');
  await expect(confirm).toBeDisabled();
  await input.fill('-1');
  await expect(confirm).toBeDisabled();
  await input.fill('18');
  await expect(dialog).toContainText('215,02 $');
  await expect(dialog).toContainText('202,50 $');
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(add).toHaveCount(2);
  await add.first().click();
  await expect(input).toHaveValue('');
  await input.fill('18');
  await confirm.click();
  await expect(page.getByText('2 866,73 $', { exact: true })).toBeVisible();
  await save();
  expect((await load()).subtotalCents).toBe(286673);
  await openRateDraft(page, client);
  await expect(page.getByRole('row').filter({ hasText: 'Surcharge carburant' })).toHaveCount(2);
  const before = await pdf();
  expect(before.filter(([label]) => label?.startsWith('Surcharge carburant'))).toEqual([
    ['Surcharge carburant · A · 2026-12-16', '18 %', '215,02 $'],
    ['Surcharge carburant · B · 2026-12-16', '18 %', '202,50 $'],
  ]);
  expect(before).toContainEqual(['Sous-total', '2 866,73 $']);
  await edit();
  await change.nth(1).click();
  await expect(input).toHaveValue('18');
  await input.fill('20');
  await confirm.click();
  await expect(page.getByText('2 913,12 $', { exact: true })).toBeVisible();
  await save();
  const updated = await load();
  expect(updated.lines.map((l) => l.fuelAmountCents)).toEqual([23891, 22500]);
  expect(updated.lines.map((l) => l.doubleTrip)).toEqual(draft.lines.map((l) => l.doubleTrip));
  await edit();
  await change.first().click();
  await input.fill('0');
  await confirm.click();
  await save();
  expect((await load()).subtotalCents).toBe(draft.subtotalCents);
  expect((await pdf()).flat().join(' ')).not.toContain('Surcharge carburant');
});

test('applique le carburant hebdomadaire au seul brouillon courant, y compris de nuit', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const { edit, save, pdf, dialog, input, confirm, menu, weekly, date } = fuelControls(page);
  const load = (id: string) => read<Invoice>(page.request.get('/api/invoices/' + id, { headers }));

  await test.step('Remplacement, annulation, réouverture, modification par jour et retrait', async () => {
    const client = await post<Client>('clients', { companyName: 'Semaine ' + randomUUID() });
    const project = await post<Project>('projects', { companyId: client.id, name: 'Chantier A' });
    const otherSite = await post<Project>('projects', { companyId: client.id, name: 'Chantier B' });
    const tuesday = '2026-12-01';
    const wednesday = '2026-12-02';
    const thursday = '2026-12-03';
    const service = (truck: string, workDate: string, unitPriceCents: number) => ({
      description: 'Transport ' + truck,
      quantity: 1,
      unitPriceCents,
      workTicket: { truck, workDate },
      workPeriod: {
        startTime: '07:00',
        endTime: workDate === tuesday ? '07:15' : '08:00',
        lunchMinutes: 0,
      },
    });
    const create = (lines: object[], workDate: string, rateBps: number, projectId = project.id) =>
      post<Invoice>('invoices', {
        clientId: client.id,
        projectId,
        lines,
        fuelRates: [{ workDate, rateBps }],
      });
    const other = await create([service('B', thursday, 10000)], thursday, 700);
    const separate = await create([service('A', tuesday, 16000)], tuesday, 500, otherSite.id);
    const draft = await create(
      [
        service('A', tuesday, 16000),
        service('A', wednesday, 12000),
        service('B', wednesday, 14000),
      ],
      tuesday,
      1,
    );
    const before = await load(draft.id);
    const untouched = await load(other.id);
    const separateBefore = await load(separate.id);
    expect(untouched.lines[0]?.fuelAmountCents).toBe(700);
    expect(before.fuelRates).toEqual([{ workDate: tuesday, rateBps: 1 }]);
    expect(before.lines[0]).toMatchObject({ amountCents: 4000, fuelAmountCents: 0 });
    await page.goto('/invoices/' + draft.id);
    await menu();
    await expect(input).toHaveValue('');
    await expect(date).toHaveValue('');
    await expect(date.getByRole('option')).toHaveCount(3);
    await input.fill('18');
    await expect(confirm).toBeDisabled();
    await weekly.check();
    await expect(dialog).toContainText('2 jours · 3 services');
    await expect(dialog.getByRole('alert')).toContainText('2026-12-01 (0,01 %)');
    await expect(dialog).toContainText('54,00 $');
    await expect(confirm).toBeDisabled();
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    expect(await load(draft.id)).toEqual(before);
    expect(await load(other.id)).toEqual(untouched);

    await edit();
    await page
      .getByRole('group', { name: 'Ligne 2', exact: true })
      .getByRole('button', { name: 'Ajouter une surcharge carburant' })
      .click();
    await expect(date).toHaveValue(wednesday);
    await expect(input).toHaveValue('');
    await weekly.check();
    await input.fill('18');
    await dialog.getByLabel('Je confirme le remplacement des taux').check();
    await confirm.click();
    await save();
    await page.reload();
    const saved = await load(draft.id);
    expect(saved.fuelRates).toEqual(
      [tuesday, wednesday].map((workDate) => ({ workDate, rateBps: 1800 })),
    );
    expect(saved.lines.map((l) => l.fuelAmountCents)).toEqual([720, 2160, 2520]);
    expect(saved.subtotalCents).toBe(35400);
    expect(await load(other.id)).toEqual(untouched);
    expect(await load(separate.id)).toEqual(separateBefore);
    expect(saved.lines.map((l) => l.workTicket)).toEqual(before.lines.map((l) => l.workTicket));
    const rows = await pdf();
    expect(rows.filter(([label]) => label?.startsWith('Surcharge carburant'))).toEqual([
      ['Surcharge carburant · A · 2026-12-01', '18 %', '7,20 $'],
      ['Surcharge carburant · A · 2026-12-02', '18 %', '21,60 $'],
      ['Surcharge carburant · B · 2026-12-02', '18 %', '25,20 $'],
    ]);
    expect(rows).toContainEqual(['Sous-total', '354,00 $']);

    await menu();
    await weekly.check();
    await input.fill('18');
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await confirm.click();
    await save();
    expect((await load(draft.id)).lines).toEqual(saved.lines);

    await menu();
    await date.selectOption(wednesday);
    await input.fill('20');
    await confirm.click();
    await page.locator('#line-price-1').fill('125');
    await page.locator('#work-number-1').fill('0182');
    await save();
    const adjusted = await load(draft.id);
    expect(adjusted.lines.map((l) => l.fuelAmountCents)).toEqual([720, 2500, 2800]);
    expect(adjusted.lines[1]?.workTicket?.number).toBe('0182');
    await menu();
    await weekly.check();
    await input.fill('0');
    await dialog.getByLabel('Je confirme le retrait des taux').check();
    await confirm.click();
    await save();
    const removed = await load(draft.id);
    expect(removed.fuelRates).toBeUndefined();
    expect(removed.lines.every((l) => l.fuelAmountCents == null)).toBe(true);
    expect(await load(other.id)).toEqual(untouched);
  });

  await test.step('Quart du dimanche avec bon et voyage en double, lundi intact', async () => {
    const client = await post<Client>('clients', { companyName: 'Nuit ' + randomUUID() });
    const project = await post<Project>('projects', {
      companyId: client.id,
      name: 'Transport de nuit',
      hourlyRateCents: 12000,
      doubleTripEnabled: true,
      doubleTripRateBps: 2000,
    });
    const sunday = '2026-12-06';
    const monday = '2026-12-07';
    await read<Project>(
      page.request.patch('/api/projects/' + project.id, {
        headers,
        data: {
          expectedUpdatedAt: project.updatedAt,
          doubleTripRateBps: 2500,
          doubleTripEffectiveFrom: monday,
        },
      }),
    );
    const create = (workDate: string, expectedRateBps: number) =>
      post<Invoice>('invoices', {
        clientId: client.id,
        projectId: project.id,
        lines: [
          {
            description: 'Transport A',
            workPeriod: {
              startTime: '19:00',
              endTime: '07:00',
              endsNextDay: true,
              lunchMinutes: 30,
            },
            workTicket: { truck: 'A', workDate },
            unitPriceCents: 12000,
            quantity: 11.5,
            doubleTrip: { minutes: 150, expectedRateBps },
          },
        ],
      });
    const draft = await create(sunday, 2000);
    const other = await create(monday, 2500);
    const untouched = await load(other.id);
    expect(untouched.lines[0]?.doubleTrip?.amountCents).toBe(7500);
    const path = '/api/invoices/' + draft.id;
    const file = await scan('A', 'dimanche.pdf', { number: 'N182', duration: '11 h 30' });
    const [attachment] = await read<InvoiceAttachment[]>(
      page.request.post(path + '/attachments', { headers, multipart: { file } }),
    );
    await page.goto('/invoices/' + draft.id);
    await menu();
    await weekly.check();
    await expect(dialog).toContainText('1 jour · 1 service');
    await input.fill('18');
    await expect(dialog).toContainText('248,40 $');
    await confirm.click();
    await page.locator('#work-number-0').fill('N182');
    await page.getByLabel('Pièce jointe du bon').selectOption(attachment!.id);
    await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
    await save();
    await page.reload();
    const saved = await load(draft.id);
    expect(saved.attachments).toHaveLength(1);
    expect(saved).toMatchObject({
      fuelRates: [{ workDate: sunday, rateBps: 1800 }],
      subtotalCents: 168840,
      lines: [
        {
          id: draft.lines[0]!.id,
          quantity: 11.5,
          amountCents: 138000,
          fuelAmountCents: 24840,
          workTicket: {
            truck: 'A',
            workDate: sunday,
            number: 'N182',
            attachmentId: attachment!.id,
          },
          doubleTrip: { minutes: 150, rateBps: 2000, amountCents: 6000 },
        },
      ],
    });
    await expect(page.getByRole('row').filter({ hasText: 'Transport A' })).toContainText('11 h 30');
    await expect(
      page.getByRole('row').filter({ hasText: 'Voyage en double · A · 2026-12-06' }),
    ).toContainText('60,00 $');
    await expect(
      page.getByRole('row').filter({ hasText: 'Surcharge carburant · A · 2026-12-06' }),
    ).toContainText('248,40 $');
    const rows = await pdf();
    expect(
      rows.filter(([label]) => /^(Transport A|Voyage en double|Surcharge carburant)/.test(label!)),
    ).toEqual([
      ['Transport A', '11 h 30', '120,00 $', '1 380,00 $'],
      ['Voyage en double · A · 2026-12-06', '2 h 30', '20 %', '60,00 $'],
      ['Surcharge carburant · A · 2026-12-06', '18 %', '248,40 $'],
    ]);
    expect(rows).toContainEqual(['Sous-total', '1 688,40 $']);
    expect(await load(other.id)).toEqual(untouched);
  });
});

test('corrige le carburant du jeudi sur la facture envoyée et préserve les deux bons', async ({
  authenticatedSession: { page, headers },
}) => {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Correction ' + randomUUID() });
  const project = await post<Project>('projects', {
    companyId: client.id,
    name: 'Chantier fictif 188',
    hourlyRateCents: 12500,
    doubleTripEnabled: true,
    doubleTripRateBps: 2000,
  });
  const thursday = '2026-12-17';
  const changeRate = (version: Project, date: string, rate: number) =>
    read<Project>(
      page.request.patch('/api/projects/' + project.id, {
        headers,
        data: {
          expectedUpdatedAt: version.updatedAt,
          doubleTripRateBps: rate,
          doubleTripEffectiveFrom: date,
        },
      }),
    );
  const dated = await changeRate(project, thursday, 2500);
  const lines = ['A', 'B'].map((truck, i) => ({
    description: 'Intervention ' + truck,
    workTicket: { truck, workDate: i ? thursday : '2026-12-16' },
    workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
    quantity: 9,
    unitPriceCents: 12500,
    doubleTrip: { minutes: 150, expectedRateBps: i ? 2500 : 2000 },
  }));
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    dueDate: '2027-01-15',
    paymentTermDays: 30,
    lines,
  });
  const path = '/api/invoices/' + draft.id;
  const load = () => read<Invoice>(page.request.get(path, { headers }));
  const tickets = [];
  for (const { workTicket } of lines) {
    const number = '0188-' + workTicket.truck;
    const file = await scan(workTicket.truck, number + '.pdf', { number, duration: '9 h' });
    const files = await read<InvoiceAttachment[]>(
      page.request.post(path + '/attachments', { headers, multipart: { file } }),
    );
    tickets.push({ ...workTicket, number, attachmentId: files.at(-1)!.id });
  }
  const ready = await read<Invoice>(
    page.request.patch(path, {
      headers,
      data: {
        expectedUpdatedAt: (await load()).updatedAt,
        projectId: project.id,
        dueDate: draft.dueDate,
        paymentTermDays: 30,
        lines: lines.map((line, i) => ({
          ...line,
          id: draft.lines[i]!.id,
          workTicket: tickets[i],
        })),
      },
    }),
  );
  expect(ready.subtotalCents).toBe(239063);
  // SMTP désactivé dans Playwright. Le test d’envoi API couvre les acceptations et le refus.
  const db = new PrismaClient();
  try {
    await db.invoice.update({
      where: { id: draft.id },
      data: { status: 'ENVOYEE', reference: 'TEST-' + randomUUID() },
    });
  } finally {
    await db.$disconnect();
  }
  const sent = await load();
  await changeRate(dated, '2026-12-18', 4000);
  await page.goto('/invoices/' + draft.id);
  const open = async () => {
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Corriger la surcharge carburant' }).click();
  };
  await open();
  const dialog = page.getByRole('dialog', { name: 'Corriger la surcharge carburant' });
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await dialog.getByLabel('Date des travaux').selectOption(thursday);
  await dialog.getByLabel('Pourcentage (%)').fill('18');
  await expect(dialog).toContainText('202,50 $');
  await expect(dialog).toContainText('2 390,63 $ → 2 593,13 $');
  const save = dialog.getByRole('button', { name: 'Enregistrer la correction' });
  await save.click();
  const row = page.getByRole('row').filter({ hasText: 'Surcharge carburant' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('202,50 $');
  const saved = await load();
  expect(saved).toMatchObject({
    subtotalCents: 259313,
    fuelRates: [{ workDate: thursday, rateBps: 1800 }],
    emailTrace: sent.emailTrace,
    dueDate: sent.dueDate,
    reference: sent.reference,
    projectId: project.id,
    attachments: sent.attachments,
  });
  expect(saved.lines).toEqual([sent.lines[0], { ...sent.lines[1], fuelAmountCents: 20250 }]);
  await page.reload();
  await expect(row).toContainText('202,50 $');
  const rows = await fuelControls(page).pdf();
  expect(
    rows.filter(([label]) => /^(Intervention|Voyage en double|Surcharge carburant)/.test(label!)),
  ).toEqual([
    ['Intervention A', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · A · 2026-12-16', '2 h 30', '20 %', '62,50 $'],
    ['Intervention B', '9 h 00', '125,00 $', '1 125,00 $'],
    ['Voyage en double · B · 2026-12-17', '2 h 30', '25 %', '78,13 $'],
    ['Surcharge carburant · B · 2026-12-17', '18 %', '202,50 $'],
  ]);
  expect(rows).toContainEqual(['Sous-total', '2 593,13 $']);
  await open();
  await dialog.getByLabel('Date des travaux').selectOption(thursday);
  await expect(dialog.getByLabel('Pourcentage (%)')).toHaveValue('18');
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Pourcentage (%)').fill('19');
  await read(page.request.patch(path + '/cancel', { headers }));
  await save.click();
  await expect(page.getByRole('button', { name: 'Actualiser la facture' })).toBeVisible();
  await page.getByRole('button', { name: 'Actualiser la facture' }).click();
  await expect(page.getByText('ANNULÉ', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Corriger la surcharge carburant' })).toHaveCount(
    0,
  );
  expect((await load()).lines).toEqual(saved.lines);
});

test('compare deux JPEG homonymes avant de choisir les bons du brouillon', async ({
  authenticatedSession,
  browser,
}) => {
  const { page, headers } = authenticatedSession;
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const client = await post<Client>('clients', { companyName: 'Transport fictif ' + randomUUID() });
  const project = await post<Project>('projects', { companyId: client.id, name: 'Deux scans' });
  const workDate = '2027-01-04';
  const trucks = [
    { truck: 'CAM-A', number: '0142', startTime: '07:00', endTime: '15:00' },
    { truck: 'CAM-B', number: '0143', startTime: '09:00', endTime: '16:00' },
  ];
  const create = () =>
    post<Invoice>('invoices', {
      clientId: client.id,
      projectId: project.id,
      lines: trucks.map(({ truck, startTime, endTime }, i) => ({
        description: 'Transport ' + truck,
        workTicket: { truck, workDate },
        workPeriod: { startTime, endTime, lunchMinutes: 0 },
        quantity: 8 - i,
        unitPriceCents: 12000 + i * 100,
      })),
    });
  const draft = await create();
  const other = await create();
  const endpoint = '/api/invoices/' + draft.id;
  const load = (id = draft.id) =>
    read<Invoice>(page.request.get('/api/invoices/' + id, { headers }));
  const name = 'Numerisation-2027-01-04-0915.jpg';
  const sha = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
  const photo = await browser.newPage();
  const scans = [];
  for (const { truck, number, startTime, endTime } of trucks) {
    await photo.setContent(`<article style="width:520px;padding:30px;font:32px sans-serif">
      Bon ${number} · ${truck}<br>${workDate} · ${startTime} – ${endTime}</article>`);
    const buffer = await photo.locator('article').screenshot({ type: 'jpeg' });
    scans.push({ file: { name, mimeType: 'image/jpeg', buffer }, hash: sha(buffer) });
  }
  await photo.close();
  const [a, b] = scans;
  expect(a.hash).not.toBe(b.hash);
  const upload = async (id: string, file: typeof a.file) =>
    read<InvoiceAttachment[]>(
      page.request.post('/api/invoices/' + id + '/attachments', {
        headers,
        multipart: { file },
      }),
    );
  const [foreign] = await upload(other.id, a.file);
  const [wrong] = await upload(draft.id, b.file);
  const files = await upload(draft.id, a.file);
  const right = files.find((file) => file.id !== wrong.id)!;
  const before = await load();
  const untouched = await load(other.id);
  await page.goto('/invoices/' + draft.id);
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await page.locator('#inv-notes').fill('Saisie locale');
  for (const [i, truck] of trucks.entries())
    await page.locator('#work-number-' + i).fill(truck.number);
  const select = page.getByLabel('Pièce jointe du bon');
  const first = select.first();
  await expect(first.locator('option').filter({ hasText: name })).toHaveCount(2);
  await expect(first.locator(`option[value="${foreign.id}"]`)).toHaveCount(0);
  const writes: string[] = [];
  await page.route('**/api/invoices/**', (route) => {
    const request = route.request();
    if (request.method() !== 'GET')
      writes.push(request.method() + ' ' + new URL(request.url()).pathname);
    return route.continue();
  });
  const dialog = page.getByRole('dialog', { name });
  const preview = async (hash: string, index: number) => {
    const img = dialog.getByRole('img', { name });
    await expect(img).toBeVisible();
    expect(
      await img.evaluate(async (node: HTMLImageElement) => {
        const bytes = await (await fetch(node.src)).arrayBuffer();
        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
      }),
    ).toBe(hash);
    const details = dialog.getByRole('region', { name: 'Ligne de facture' });
    for (const value of [workDate, ...Object.values(trucks[index])]) {
      await expect(details).toContainText(value);
    }
    const imageBox = (await img.boundingBox())!;
    const lineBox = (await details.boundingBox())!;
    if (index === 0) expect(lineBox.x).toBeGreaterThanOrEqual(imageBox.x + imageBox.width - 1);
    else expect(lineBox.y).toBeGreaterThanOrEqual(imageBox.y + imageBox.height - 1);
  };
  const choose = dialog.getByRole('button', { name: 'Choisir cette pièce' });
  const candidate = dialog.getByLabel('Pièce à vérifier');
  const blocked = async () => {
    await expect(choose).toBeDisabled();
    await choose.click({ force: true });
    await candidate.focus();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Annuler' })).toBeFocused();
    await expect(first).toHaveValue('');
  };
  const hold = async (id: string) => {
    const url = '**/attachments/' + id + '/download';
    const gate = Promise.withResolvers<void>();
    const requested = page.waitForRequest(url);
    await page.route(url, async (route) => {
      await gate.promise;
      await route.continue();
    }, { times: 1 });
    return {
      requested,
      release: async () => {
        const response = page.waitForResponse(url);
        gate.resolve();
        await (await response).finished();
      },
    };
  };
  const lateA = await hold(right.id);
  await first.selectOption(right.id);
  await lateA.requested;
  await blocked();
  const pendingB = await hold(wrong.id);
  await candidate.selectOption(wrong.id);
  await pendingB.requested;
  await lateA.release();
  await expect(candidate).toHaveValue(wrong.id);
  await blocked();
  await pendingB.release();
  await preview(b.hash, 0);
  await expect(choose).toBeEnabled();
  const newA = await hold(right.id);
  await candidate.selectOption(right.id);
  await newA.requested;
  await blocked();
  await newA.release();
  await preview(a.hash, 0);
  await expect(choose).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
  await expect(first).toHaveValue('');
  expect(await load()).toEqual(before);
  expect(writes).toEqual([]);
  await page.route(
    '**/attachments/' + wrong.id + '/download',
    (route) => route.fulfill({ status: 404 }),
    { times: 1 },
  );
  await first.selectOption(wrong.id);
  await expect(dialog.getByRole('alert')).toContainText('ne peut pas être affichée');
  await blocked();
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(first).toHaveValue('');
  await first.selectOption(wrong.id);
  await preview(b.hash, 0);
  await dialog.getByLabel('Pièce à vérifier').selectOption(right.id);
  await preview(a.hash, 0);
  await choose.focus();
  await page.keyboard.press('Enter');
  await expect(first).toHaveValue(right.id);
  await page.route(
    '**/attachments/' + wrong.id + '/download',
    (route) => route.fulfill({ contentType: 'image/jpeg', body: 'JPEG invalide' }),
    { times: 1 },
  );
  await first.selectOption(wrong.id);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(choose).toBeDisabled();
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(first).toHaveValue(right.id);
  await page.setViewportSize({ width: 375, height: 800 });
  await select.nth(1).selectOption(wrong.id);
  await preview(b.hash, 1);
  await choose.click();
  await expect(page.locator('#inv-notes')).toHaveValue('Saisie locale');
  expect(await load()).toEqual(before);
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  expect(writes).toEqual(['PATCH ' + endpoint]);
  await page.reload();
  const saved = await load();
  expect(saved.attachments).toEqual(before.attachments);
  expect(saved.notes).toBe('Saisie locale');
  expect(saved.lines).toEqual(
    before.lines.map((line, i) => ({
      ...line,
      workTicket: {
        ...line.workTicket,
        number: trucks[i].number,
        attachmentId: [right.id, wrong.id][i],
      },
    })),
  );
  for (const [i, line] of saved.lines.entries()) {
    const response = await page.request.get(
      endpoint + '/attachments/' + line.workTicket!.attachmentId + '/download',
      { headers },
    );
    expect(sha(await response.body())).toBe(scans[i].hash);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Renommer', exact: true }).first().click();
  await page.locator('[id^="att-name-"]').fill('Bon signé.jpg');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Voir la pièce jointe : Bon signé.jpg' }),
  ).toBeVisible();
  expect((await load()).lines).toEqual(saved.lines);
  expect(await load(other.id)).toEqual(untouched);
});
