import { expect, test, type Locator, type Page } from '@playwright/test';
import { draftInvoice as invoice } from './invoice-fixtures';

// Le Chromium complet embarque le visualiseur PDF, y compris en mode headless.
test.use({ channel: 'chromium' });

let pdf: Buffer;
let workOrderPdf: Buffer;
let workOrderImage: Buffer;
const pdfAttachment = invoice.attachments![0];
const imageAttachment = {
  ...pdfAttachment,
  id: 'bon-image-fictif',
  fileName: 'bon-camion-b.png',
  mimeType: 'image/png',
};
const missingAttachment = {
  ...pdfAttachment,
  id: 'bon-introuvable',
  fileName: 'bon-introuvable.pdf',
};

test.beforeAll(async ({ browser }) => {
  const fixture = await browser.newPage({ viewport: { width: 840, height: 560 } });
  await fixture.setContent('<h1 style="background:#c00">Facture fictive 8</h1>');
  pdf = await fixture.pdf({ printBackground: true });
  await fixture.setContent(`
    <h1 style="background:#060">Bon fictif · Camion A · A-042</h1>
    <p style="position:absolute;bottom:40px;right:40px">Signature fictive : Alice</p>
    <section style="break-before:page;background:#00c">Deuxième page du bon A-042</section>
  `);
  workOrderPdf = await fixture.pdf({ printBackground: true });
  await fixture.setContent(`
    <h1 style="position:absolute;bottom:10px;right:40px">Bon fictif · Camion B · B-071</h1>
    <p style="position:absolute;top:40px;left:40px">Signature fictive : Benoît</p>
  `);
  workOrderImage = await fixture.screenshot();
  await fixture.close();
});

async function openInvoice(page: Page, pdfStatus = 200, includeScans = false) {
  const calls: string[] = [];
  const sends: unknown[] = [];
  const external: string[] = [];
  const endpoint = `/api/invoices/${invoice.id}`;
  const origin = new URL(test.info().project.use.baseURL!).origin;
  await page.context().route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      external.push(url.origin);
      return route.abort();
    }
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/auth/refresh' && req.method() === 'POST') {
      return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600 } });
    }
    if (path === '/api/auth/me' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          id: 'utilisateur-fictif',
          role: 'ADMIN',
          name: 'Test',
          email: 'test@example.invalid',
        },
      });
    }
    if (req.headers().authorization !== 'Bearer test-token') return route.fulfill({ status: 401 });
    if (path === endpoint && req.method() === 'GET') {
      return route.fulfill({
        json: includeScans
          ? { ...invoice, attachments: [pdfAttachment, imageAttachment, missingAttachment] }
          : invoice,
      });
    }
    calls.push(`${req.method()} ${path}`);
    if (path === `${endpoint}/pdf` && req.method() === 'GET') {
      if (pdfStatus !== 200) return route.fulfill({ status: pdfStatus });
      return route.fulfill({ contentType: 'application/pdf', body: pdf });
    }
    if (req.method() === 'GET') {
      if (path === `${endpoint}/attachments/${pdfAttachment.id}/download`) {
        return route.fulfill({ contentType: pdfAttachment.mimeType, body: workOrderPdf });
      }
      if (path === `${endpoint}/attachments/${imageAttachment.id}/download`) {
        return route.fulfill({ contentType: imageAttachment.mimeType, body: workOrderImage });
      }
      if (path === `${endpoint}/attachments/${missingAttachment.id}/download`) {
        return route.fulfill({ status: 404, json: { message: 'Emplacement interne fictif' } });
      }
    }
    if (path === `${endpoint}/send` && req.method() === 'POST') {
      sends.push(req.postDataJSON());
      return route.fulfill({ json: { sent: true } });
    }
    return route.fulfill({ status: 501 });
  });
  await page.goto(`/invoices/${invoice.id}`);
  await expect(page.getByRole('button', { name: 'Voir le PDF', exact: true })).toBeVisible();
  return { calls, sends, external, endpoint };
}

async function editComposer(page: Page) {
  await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
  await composer.getByLabel('À', { exact: true }).fill('destinataire@example.invalid');
  await composer.getByLabel('Objet').fill('Objet corrigé');
  await composer.locator('textarea').fill('Message corrigé');
  await composer.getByRole('checkbox', { name: /bon-fictif.pdf/ }).uncheck();
  return composer;
}

async function expectOriginalPdf(viewer: Page) {
  const frame = viewer.locator('iframe[title="PDF de la facture"]');
  await expect(frame).toBeVisible();
  await expect
    .poll(() => frame.evaluate((el: HTMLIFrameElement) => el.contentDocument?.contentType))
    .toBe('application/pdf');
  const bytes = await frame.evaluate(async (el: HTMLIFrameElement) => {
    const contents = await (await fetch(el.src)).arrayBuffer();
    return Array.from(new Uint8Array(contents));
  });
  expect(Buffer.from(bytes)).toEqual(pdf);
}

async function expectEditedComposer(composer: Locator) {
  await expect(composer.getByLabel('À', { exact: true })).toHaveValue(
    'destinataire@example.invalid',
  );
  await expect(composer.getByLabel('Objet')).toHaveValue('Objet corrigé');
  await expect(composer.locator('textarea')).toHaveValue('Message corrigé');
  await expect(composer.getByRole('checkbox', { name: /bon-fictif.pdf/ })).not.toBeChecked();
}

async function expectCanvasColor(canvas: Locator, channel: number) {
  // Les trois pages fictives ont des repères rouges, verts ou bleus distincts.
  await expect(canvas).toBeVisible();
  await expect
    .poll(() =>
      canvas.evaluate((element: HTMLCanvasElement, color) => {
        const pixels = element.getContext('2d')!.getImageData(0, 0, element.width, element.height);
        for (let index = 0; index < pixels.data.length; index += 4) {
          if (
            pixels.data[index + color] > 80 &&
            pixels.data[index + ((color + 1) % 3)] < 30 &&
            pixels.data[index + ((color + 2) % 3)] < 30
          ) {
            return true;
          }
        }
        return false;
      }, channel),
    )
    .toBe(true);
}

async function expectZoom(viewer: Locator, document: Locator) {
  const width = () => document.evaluate((element) => element.getBoundingClientRect().width);
  const fittedWidth = await width();
  await viewer.getByRole('button', { name: 'Zoom avant' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('125 %');
  await expect.poll(width).toBeGreaterThan(fittedWidth);
  await viewer.getByRole('button', { name: 'Zoom arrière' }).click();
  await viewer.getByRole('button', { name: 'Zoom arrière' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('75 %');
  await expect.poll(width).toBeLessThan(fittedWidth);
  await viewer.getByRole('button', { name: 'Ajuster à la fenêtre' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('100 %');
  await expect.poll(width).toBeCloseTo(fittedWidth);
}

test('ouvre le PDF depuis le détail et revient à la même facture', async ({ page }) => {
  const { calls, endpoint } = await openInvoice(page);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Voir le PDF' }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await viewer.close();
  await expect(page).toHaveURL(`/invoices/${invoice.id}`);
  await expect(page.getByRole('button', { name: 'Envoyer par courriel' })).toBeVisible();
  expect(calls).toEqual([`GET ${endpoint}/pdf`]);
});

test('ouvre et agrandit le PDF de la facture depuis le composeur', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page);
  const composer = await editComposer(page);
  await expect(composer.getByRole('button', { name: 'Imprimer' })).toHaveCount(0);
  const trigger = composer.getByRole('button', { name: /Voir le PDF.*facture-8.pdf/ });
  await trigger.click();
  const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
  const canvas = viewer.getByRole('img', { name: 'Page 1 du PDF' });
  await expectCanvasColor(canvas, 0);
  await expectZoom(viewer, canvas);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(trigger).toBeFocused();
  await expectEditedComposer(composer);
  expect(calls).toEqual([`GET ${endpoint}/pdf`]);
  expect(external).toEqual([]);
});

test('ouvre le bon PDF décoché, affiche ses pages et conserve la sélection', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, 200, true);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir la pièce jointe.*bon-fictif.pdf/ }).click();
  const viewer = page.getByRole('dialog', { name: pdfAttachment.fileName });
  const first = viewer.getByRole('img', { name: 'Page 1 du PDF' });
  await expectCanvasColor(first, 1);
  await expectZoom(viewer, first);
  await viewer.getByRole('button', { name: 'Page suivante' }).click();
  await expect(viewer.getByLabel('Page du PDF')).toHaveText('2 / 2');
  await expectCanvasColor(viewer.getByRole('img', { name: 'Page 2 du PDF' }), 2);
  await viewer.getByRole('button', { name: 'Page précédente' }).click();
  await expectCanvasColor(first, 1);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  await expect(composer.getByRole('checkbox', { name: /bon-camion-b.png/ })).toBeChecked();
  expect(calls).toEqual([`GET ${endpoint}/attachments/${pdfAttachment.id}/download`]);
  expect(external).toEqual([]);
});

test('ouvre et agrandit le bon image à partir du composeur', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, 200, true);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir la pièce jointe.*bon-camion-b.png/ }).click();
  const viewer = page.getByRole('dialog', { name: imageAttachment.fileName });
  const image = viewer.getByRole('img', { name: imageAttachment.fileName });
  await expect(image).toBeVisible();
  const bytes = await image.evaluate(async (element: HTMLImageElement) => {
    return Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer()));
  });
  expect(Buffer.from(bytes)).toEqual(workOrderImage);
  const desktopWidth = await image.evaluate((element) => element.getBoundingClientRect().width);
  await page.setViewportSize({ width: 390, height: 740 });
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeLessThan(desktopWidth);
  await expectZoom(viewer, image);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  await expect(composer.getByRole('checkbox', { name: /bon-camion-b.png/ })).toBeChecked();
  expect(calls).toEqual([`GET ${endpoint}/attachments/${imageAttachment.id}/download`]);
  expect(external).toEqual([]);
});

test('explique un échec de chargement et permet de revenir au brouillon', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, 200, true);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir la pièce jointe.*bon-introuvable.pdf/ }).click();
  const viewer = page.getByRole('dialog', { name: missingAttachment.fileName });
  await expect(viewer.getByRole('alert')).toContainText(
    'Cette pièce jointe ne peut pas être affichée',
  );
  await expect(viewer.getByText('Emplacement interne fictif')).toBeHidden();
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  await expect(composer.getByRole('checkbox', { name: /bon-introuvable.pdf/ })).toBeChecked();
  await composer.getByRole('button', { name: 'Annuler' }).click();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  expect(calls).toEqual([`GET ${endpoint}/attachments/${missingAttachment.id}/download`]);
  expect(external).toEqual([]);
});

test('signale l’indisponibilité du PDF de la facture dans le composeur', async ({ page }) => {
  const { calls, endpoint } = await openInvoice(page, 503);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir le PDF/ }).click();
  const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
  await expect(viewer.getByRole('alert')).toContainText(
    'Cette pièce jointe ne peut pas être affichée',
  );
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  expect(calls).toEqual([`GET ${endpoint}/pdf`]);
});

test('demande l’impression du PDF seul et conserve le statut après fermeture', async ({ page }) => {
  await page.context().addInitScript(() => {
    // Observer le document ciblé au lieu d’ouvrir une boîte native dans le test headless.
    const prototype = HTMLIFrameElement.prototype;
    const { get } = Object.getOwnPropertyDescriptor(prototype, 'contentWindow')!;
    Object.defineProperty(prototype, 'contentWindow', {
      get(this: HTMLIFrameElement) {
        const child = get!.call(this) as Window | null;
        if (child && this.contentDocument?.contentType === 'application/pdf') {
          child.print = () => {
            this.dataset.printedType = this.contentDocument?.contentType;
          };
        }
        return child;
      },
    });
  });
  const { calls, endpoint } = await openInvoice(page);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Imprimer' }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await expect(viewer.locator('iframe')).toHaveAttribute('data-printed-type', 'application/pdf');
  await viewer.close();

  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  await expect(page.getByText('bon-fictif.pdf')).toBeVisible();
  expect(calls).toEqual([`GET ${endpoint}/pdf`]);
});

test('permet l’envoi explicite simulé sans ouvrir d’aperçu', async ({ page }) => {
  const { calls, sends } = await openInvoice(page);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();
  expect(calls).not.toContain(`GET /api/invoices/${invoice.id}/pdf`);
  expect(sends).toEqual([
    {
      to: 'destinataire@example.invalid',
      subject: 'Objet corrigé',
      body: 'Message corrigé',
      attachmentIds: [],
      resend: false,
    },
  ]);
});
