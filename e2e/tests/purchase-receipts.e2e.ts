import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import type { Purchase, PurchaseReceipt } from '@facturation/core';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { login } from './helpers';

test.use({ ...devices['Pixel 7'], channel: 'chromium' });

type ReceiptFile = { name: string; mimeType: string; buffer: Buffer };

async function createPurchase(page: Page, supplier: string): Promise<Purchase> {
  await page.getByRole('button', { name: 'Nouvelle dépense' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Date du reçu').fill('2033-01-12');
  await form.getByLabel('Fournisseur').fill(supplier);
  await form.getByLabel('Description').fill('Carburant fictif');
  await form.getByLabel('Montant avant taxes').fill('50,00');
  await form.getByLabel('TPS saisie').fill('2,50');
  await form.getByLabel('TVQ saisie').fill('4,99');
  await form.getByLabel('Total du reçu').fill('57,49');
  const created = page.waitForResponse(
    (response) => response.url().endsWith('/api/purchases') && response.status() === 201,
  );
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(form).toBeHidden();
  return (await created).json();
}

async function pickFile(page: Page, button: Locator, file: ReceiptFile, capture: string | null) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
  expect(await chooser.element().getAttribute('capture')).toBe(capture);
  await chooser.setFiles(file);
}

async function expectDownload(page: Page, dialog: Locator, file: ReceiptFile) {
  await expect(dialog.getByText(file.name, { exact: true })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('link', { name: 'Télécharger le reçu' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(file.name);
  expect(await readFile(await download.path())).toEqual(file.buffer);
}

async function fakePdf(): Promise<Buffer> {
  const document = new PDFDocument();
  const chunks: Buffer[] = [];
  document.text('Reçu fictif #25');
  document.end();
  for await (const chunk of document) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

test('joint, consulte, remplace et retire un reçu depuis le registre mobile', async ({ page }) => {
  test.setTimeout(60_000);
  const image = sharp({ create: { width: 32, height: 24, channels: 3, background: '#f4d35e' } });
  const photo = {
    name: 'photo-fictive.jpg',
    mimeType: 'image/jpeg',
    buffer: await image.clone().jpeg().toBuffer(),
  };
  const screenshot = {
    name: 'capture-fictive.png',
    mimeType: 'image/png',
    buffer: await image.png().toBuffer(),
  };
  const pdf = { name: 'reçu-fictif.pdf', mimeType: 'application/pdf', buffer: await fakePdf() };

  const supplier = `Station fictive ${randomUUID()}`;
  const otherSupplier = `Autre station fictive ${randomUUID()}`;
  await login(page);
  await page.getByRole('link', { name: 'Achats', exact: true }).click();
  const purchase = await createPurchase(page, supplier);
  const other = await createPurchase(page, otherSupplier);
  const card = page.getByRole('article', { name: supplier, exact: true });
  const otherCard = page.getByRole('article', { name: otherSupplier, exact: true });
  const receiptDialog = page.getByRole('dialog', { name: 'Reçu de la dépense' });
  const fileButton = receiptDialog.getByRole('button', { name: 'Choisir une image ou un PDF' });
  const uploadPath = `/api/purchases/${purchase.id}/receipt`;
  const reopen = async () => {
    await receiptDialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await page.reload();
    await card.getByRole('button', { name: 'Voir le reçu' }).click();
  };

  await card.getByRole('button', { name: 'Joindre un reçu' }).click();
  const firstUpload = page.waitForResponse(
    (response) => response.url().endsWith(uploadPath) && response.request().method() === 'PUT',
  );
  await pickFile(
    page,
    receiptDialog.getByRole('button', { name: 'Prendre une photo' }),
    photo,
    'environment',
  );
  const uploaded = await firstUpload;
  expect(uploaded.status()).toBe(200);
  const attached: PurchaseReceipt = await uploaded.json();
  const firstFilePath = `${uploadPath}/${attached.id}`;
  const authorization = await uploaded.request().headerValue('authorization');
  const headers = { Authorization: authorization! };
  await expect(receiptDialog.getByText('Reçu joint.')).toBeVisible();
  await reopen();
  await expect(receiptDialog.getByRole('img', { name: 'Reçu joint' })).toBeVisible();
  await expectDownload(page, receiptDialog, photo);

  expect((await page.request.get(firstFilePath)).status()).toBe(401);
  const otherFilePath = `/api/purchases/${other.id}/receipt/${attached.id}`;
  expect((await page.request.get(otherFilePath, { headers })).status()).toBe(404);
  expect((await page.request.delete(otherFilePath, { headers })).status()).toBe(404);
  const original = await page.request.get(firstFilePath, { headers });
  expect(original.headers()['cache-control']).toContain('no-store');
  expect(original.headers()['content-type']).toBe('image/jpeg');

  await pickFile(page, fileButton, screenshot, null);
  await expect(receiptDialog.getByText('Reçu remplacé.')).toBeVisible();
  await reopen();
  await expect(receiptDialog.getByRole('img', { name: 'Reçu joint' })).toBeVisible();
  await expectDownload(page, receiptDialog, screenshot);
  expect((await page.request.get(firstFilePath, { headers })).status()).toBe(404);

  await pickFile(page, fileButton, pdf, null);
  await expect(receiptDialog.getByText('Reçu remplacé.')).toBeVisible();
  await reopen();
  const [pdfTab] = await Promise.all([
    page.waitForEvent('popup'),
    receiptDialog.getByRole('link', { name: 'Ouvrir le PDF' }).click(),
  ]);
  await expect(pdfTab).toHaveURL(/^blob:/);
  await pdfTab.close();
  await expectDownload(page, receiptDialog, pdf);

  const invalid = {
    name: 'note-fictive.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Note fictive'),
  };
  await pickFile(page, fileButton, invalid, null);
  await expect(receiptDialog.getByRole('alert')).toContainText('JPEG, PNG ou PDF');
  await pickFile(
    page,
    fileButton,
    { ...screenshot, buffer: Buffer.alloc(15 * 1024 * 1024 + 1) },
    null,
  );
  await expect(receiptDialog.getByRole('alert')).toContainText('dépasse 15 Mio');
  await reopen();
  await expectDownload(page, receiptDialog, pdf);
  await expect(otherCard.getByRole('button', { name: 'Joindre un reçu' })).toBeVisible();

  await receiptDialog.getByRole('button', { name: 'Retirer le reçu' }).click();
  await receiptDialog.getByRole('button', { name: 'Confirmer le retrait' }).click();
  await expect(receiptDialog.getByText('Reçu retiré.')).toBeVisible();
  await receiptDialog.getByRole('button', { name: 'Fermer', exact: true }).click();
  await page.reload();
  await expect(card.getByRole('button', { name: 'Joindre un reçu' })).toBeVisible();
  await expect(card.getByText('Carburant fictif')).toBeVisible();
});
