import { randomUUID } from 'node:crypto';
import { chromium, expect, test, type Page } from '@playwright/test';
import type { Invoice, InvoiceAttachment } from '@facturation/core';
import { login } from './helpers';

async function connect(page: Page) {
  const response = page.waitForResponse('**/api/auth/login');
  await login(page);
  const { accessToken } = await (await response).json();
  const headers = { Authorization: 'Bearer ' + accessToken };
  const read = async (id: string): Promise<Invoice> => {
    const result = await page.request.get('/api/invoices/' + id, { headers });
    await expect(result).toBeOK();
    return result.json();
  };
  return { page, headers, read };
}

async function addDays(page: Page) {
  await page.getByRole('button', { name: 'Ajouter des journées' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  await dialog.getByLabel(/Quels camions/).fill('A\nB');
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2026-12-07');
  await next();
  for (const day of [/lundi/, /mardi/]) {
    await dialog.getByLabel(day).check();
    await next();
  }
  for (const date of ['2026-12-07', '2026-12-08']) {
    await dialog.locator('#startTime' + date).fill('07:00');
    await dialog.locator('#endTime' + date).fill('15:00');
    await dialog.locator('#lunchMinutes' + date).fill('30');
    await next();
  }
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).click();
}

test('deux préparations indépendantes, successives puis concurrentes, préservent la saisie refusée', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const other = await chromium.launch();
  try {
    const a = await connect(page);
    const b = await connect(await other.newPage({ baseURL }));
    const post = async (path: string, data: object) => {
      const response = await page.request.post('/api/' + path, { headers: a.headers, data });
      await expect(response).toBeOK();
      return (await response.json()).id as string;
    };
    const companyId = await post('clients', { companyName: '227 fictif ' + randomUUID() });
    const scans = await page.evaluate(() =>
      ['A', 'B'].map((truck, i) => {
        const canvas = document.createElement('canvas');
        canvas.getContext('2d')!.fillText('Camion ' + truck + ' • bon ' + (22501 + i), 20, 40);
        return canvas.toDataURL().split(',')[1]!;
      }),
    );

    for (const concurrent of [false, true]) {
      const projectId = await post('projects', {
        companyId,
        name: 'Chantier fictif ' + randomUUID(),
        hourlyRateCents: 12000,
      });
      const prepare = async (session: typeof a, suffix: string) => {
        const { page, read, headers } = session;
        await page
          .getByRole('navigation')
          .first()
          .getByRole('link', { name: 'Factures', exact: true })
          .click();
        await page.getByRole('link', { name: 'Nouvelle facture' }).click();
        await page.locator('#inv-client').selectOption(companyId);
        await page.locator('#inv-project').selectOption(projectId);
        if (!concurrent) await addDays(page);
        const created = page.waitForResponse(
          (r) => r.url().endsWith('/api/invoices') && r.request().method() === 'POST',
        );
        await page
          .getByRole('button', {
            name: concurrent ? /Créer un brouillon pour numériser/ : 'Créer la facture',
          })
          .click();
        const result = await created;
        expect(result.status()).toBe(201);
        const draft: Invoice = await result.json();
        expect(draft.lines).toHaveLength(concurrent ? 0 : 2);
        const endpoint = '/api/invoices/' + draft.id;
        const send = page.getByRole('button', { name: 'Envoyer par courriel' });
        if (concurrent) {
          await expect(send).toBeDisabled();
          await expect(page.getByText(/Ajoutez au moins une ligne à la facture/)).toBeVisible();
        }
        const files: InvoiceAttachment[] = [];
        for (const [i, content] of scans.entries()) {
          const chooser = page.waitForEvent('filechooser');
          await page.getByRole('button', { name: 'Ajouter un fichier', exact: true }).click();
          const uploaded = page.waitForResponse(
            (r) => r.url().endsWith(endpoint + '/attachments') && r.request().method() === 'POST',
          );
          const name = suffix + '-' + i + '.png';
          const buffer = Buffer.from(content, 'base64');
          await (await chooser).setFiles({ name, mimeType: 'image/png', buffer });
          const response = await uploaded;
          expect(response.status()).toBe(201);
          const file: InvoiceAttachment = (await response.json()).find(
            (f: InvoiceAttachment) => f.fileName === name,
          );
          files.push(file);
          const copy = await page.request.get(endpoint + '/attachments/' + file.id + '/download', {
            headers,
          });
          expect(await copy.body()).toEqual(buffer);
        }
        if (concurrent) {
          await expect(send).toBeDisabled();
          const menu = page.getByRole('button', { name: 'Action', exact: true });
          await menu.click();
          await expect(page.getByRole('menuitem', { name: 'Envoyer par courriel' })).toBeDisabled();
          await menu.click();
        }
        const before = await read(draft.id);
        await page.getByRole('button', { name: 'Modifier', exact: true }).click();
        if (concurrent) await addDays(page);
        for (const [i, file] of files.entries()) {
          const line = page.getByRole('group', { name: 'Ligne ' + (i + 1), exact: true });
          await line.getByLabel('Numéro du bon').fill(String(22501 + i));
          await line.getByLabel('Pièce jointe du bon').selectOption(file.id);
          await page.getByRole('button', { name: 'Choisir cette pièce' }).click();
        }
        await page.locator('#inv-notes').fill(suffix);
        const save = async () => {
          const saved = page.waitForResponse(
            (r) => r.url().endsWith(endpoint) && r.request().method() === 'PATCH',
          );
          await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
          return saved;
        };
        return { page, before, files, suffix, save, reload: () => read(draft.id) };
      };
      const first = prepare(a, 'original');
      const second = concurrent ? prepare(b, 'copie') : null;
      const left = await first;
      const result = concurrent ? null : await left.save();
      const right = await (second ?? prepare(b, 'copie'));
      expect(right.before.id).not.toBe(left.before.id);
      expect(new Set([...left.files, ...right.files].map((file) => file.id)).size).toBe(4);
      const [x, y] = await Promise.all([result ?? left.save(), right.save()]);
      expect([x.status(), y.status()].sort()).toEqual([200, 409]);
      if (!concurrent) expect(x.status()).toBe(200);
      const [winner, loser, accepted, refused] = x.ok()
        ? ([left, right, x, y] as const)
        : ([right, left, y, x] as const);
      const saved: Invoice = await accepted.json();
      await expect(winner.page.getByRole('button', { name: 'Envoyer par courriel' })).toBeEnabled();
      expect(saved).toMatchObject({
        id: winner.before.id,
        subtotalCents: 180000,
        totalCents: 206955,
      });
      expect(saved.lines.map((line) => line.quantity)).toEqual([7.5, 7.5]);
      expect(saved.lines.map((line) => line.workTicket?.attachmentId)).toEqual(
        winner.files.map((f) => f.id),
      );
      expect(await refused.json()).toMatchObject({
        code: 'DUPLICATE_DRAFT',
        existingDraftId: saved.id,
      });
      expect(await loser.reload()).toEqual(loser.before);
      expect(await winner.reload()).toEqual(saved);
      const alert = loser.page.getByRole('alert').filter({ hasText: 'Enregistrement refusé' });
      await expect(alert).toBeVisible();
      const opened = loser.page.context().waitForEvent('page');
      await alert.getByRole('link', { name: /Ouvrir le brouillon existant/ }).click();
      const tab = await opened;
      await expect(tab).toHaveURL('/invoices/' + saved.id);
      await expect(tab.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
      await tab.close();
      await expect(loser.page.locator('#inv-notes')).toHaveValue(loser.suffix);
      await expect(loser.page.getByLabel('Pièce jointe du bon').first()).toHaveValue(
        loser.files[0]!.id,
      );
      await expect(loser.page.getByLabel('Numéro du bon').last()).toHaveValue('22502');
      await loser.page.getByRole('button', { name: 'Annuler les modifications' }).click();
    }
  } finally {
    await other.close();
  }
});
