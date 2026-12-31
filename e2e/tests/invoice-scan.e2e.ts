import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Locator, type Page } from '@playwright/test';
import type { Client, Invoice, Project } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';
import { provideScan } from './scan-fixture';

const test = testWithAuthenticatedSession();

async function read<T>(response: APIResponse): Promise<T> {
  await expect(response).toBeOK();
  return response.json();
}

async function setup(page: Page, headers: { Authorization: string }) {
  const post = async <T>(path: string, data: object) =>
    read<T>(await page.request.post('/api/' + path, { headers, data }));
  const createDraft = async (name: string) => {
    const client = await post<Client>('clients', { companyName: 'Fictif ' + randomUUID() });
    const project = await post<Project>('projects', { companyId: client.id, name });
    return post<Invoice>('invoices', {
      clientId: client.id,
      projectId: project.id,
      lines: [
        {
          description: 'Transport',
          quantity: 1,
          unitPriceCents: 100,
          workTicket: { truck: 'A', workDate: '2026-12-14' },
        },
      ],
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

async function checkImage(image: Locator, source: Awaited<ReturnType<typeof provideScan>>) {
  await expect(image).toBeVisible({ timeout: 15_000 });
  const rendered = await image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const canvas = document.createElement('canvas');
    const { naturalWidth: width, naturalHeight: height } = img;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const blob = await (await fetch(img.src)).blob();
    return {
      width,
      height,
      type: blob.type,
      size: blob.size,
      pixels: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))),
    };
  });
  expect(rendered.width).toBe(source.width);
  expect(rendered.height).toBe(source.height);
  expect(rendered.type).toBe(source.original ? 'image/jpeg' : 'image/png');
  // Inclut les glyphes et leurs positions, les couleurs, la ligne et le bas de page.
  if (!source.original) expect(rendered.pixels).toEqual(source.pixels);
  return rendered;
}

for (const sample of ['petit', 'lettre', 'jpeg'] as const) {
  test(`scanner de bureau — ${sample} : confirme et rouvre une seule pièce sur A`, async ({
    authenticatedSession: { page, headers },
  }) => {
    const { createDraft, load, uploads } = await setup(page, headers);
    const draft = await createDraft('Cible');
    const other = await createDraft('Témoin');
    test.setTimeout(60_000);
    const source = await provideScan(page, sample);
    const openDraft = async () => {
      await page
        .getByRole('navigation')
        .first()
        .getByRole('link', { name: 'Factures', exact: true })
        .click();
      await page.getByRole('cell', { name: draft.client!.companyName, exact: true }).click();
      await expect(page).toHaveURL('/invoices/' + draft.id);
    };
    await openDraft();
    const scanner = page.getByRole('button', { name: 'Scanner', exact: true });
    await scanner.click();
    const dialog = page.getByRole('dialog');
    const scan = dialog.getByRole('button', { name: 'Numériser', exact: true });
    const join = dialog.getByRole('button', { name: 'Joindre à la facture' });
    const preview = dialog.getByAltText('Aperçu de la numérisation');
    await expect(dialog.getByLabel('Résolution')).toHaveValue('300');
    await expect(dialog.getByLabel('Couleur')).toHaveValue('color');
    if (sample === 'petit') {
      await scan.click();
      await checkImage(preview, source);
      await dialog.getByRole('button', { name: 'Annuler' }).click();
      expect((await load(draft.id)).attachments).toEqual([]);
      await scanner.click();
      for (const [bad, message] of [
        ['tronqué', 'BMP illisible'],
        ['déguisé', 'BMP illisible'],
        ['dimensions', 'Numérisation trop grande'],
        ['bruit', 'Le PNG dépasse 15 Mio'],
        ['panne', 'Conversion en PNG impossible'],
      ] as const) {
        await provideScan(page, bad);
        await scan.click();
        await expect(dialog.getByRole('alert')).toContainText(message, { timeout: 25_000 });
        if (bad === 'bruit') {
          const size = await page.evaluate(() => Reflect.get(window, 'encodedSize'));
          expect(size).toBeGreaterThan(15 * 1024 * 1024);
          console.log('PNG bruit', size);
        }
        await expect(join).toBeDisabled();
        await expect(scan).toBeEnabled();
        await expect(dialog.getByRole('button', { name: 'Annuler' })).toBeEnabled();
        expect(uploads).toEqual([]);
        expect((await load(draft.id)).attachments).toEqual([]);
      }
      await provideScan(page, sample);
    }
    await scan.click();
    const before = await checkImage(preview, source);
    const endpoint = '/api/invoices/' + draft.id + '/attachments';
    expect(uploads).toEqual([]);
    const response = page.waitForResponse(
      (r) => r.url().endsWith(endpoint) && r.request().method() === 'POST',
    );
    await join.click();
    expect((await response).status()).toBe(201);
    await expect(dialog).toBeHidden();

    await openDraft();
    const name = sample === 'jpeg' ? 'bon.jpg' : 'bon.png';
    const saved = await load(draft.id);
    expect(saved.attachments).toEqual([
      expect.objectContaining({
        invoiceId: draft.id,
        fileName: name,
        mimeType: before.type,
        sizeBytes: before.size,
      }),
    ]);
    expect(saved.lines).toEqual(draft.lines);
    const witness = await load(other.id);
    expect(witness.attachments).toEqual([]);
    expect(witness.lines).toEqual(other.lines);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Télécharger', exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(name);
    const bytes = await readFile(await file.path());
    console.log('Pièce', sample, before.width, before.height, bytes.length);
    expect(bytes.length).toBe(before.size);
    expect(bytes.length).toBeLessThanOrEqual(15 * 1024 * 1024);
    if (source.original) {
      expect(bytes.subarray(0, 3).toString('hex')).toBe('ffd8ff');
      expect(bytes.toString('base64')).toBe(source.original);
    } else {
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    }
    await page.getByRole('button', { name: 'Voir la pièce jointe : ' + name }).click();
    expect(await checkImage(dialog.getByAltText(name), source)).toEqual(before);
    await dialog.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    expect(uploads).toEqual([endpoint]);
  });
}
