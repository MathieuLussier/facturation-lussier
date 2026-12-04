import { expect, test, type Page } from '@playwright/test';
import type { Invoice } from '@facturation/core';

const date = '2026-01-15T00:00:00.000Z';
const invoice: Invoice = {
  id: 'facture-fictive',
  number: 8,
  reference: null,
  sequenceYear: null,
  sequenceNo: null,
  status: 'BROUILLON',
  clientId: 'client-fictif',
  projectId: null,
  billingContactId: null,
  issueDate: date,
  dueDate: null,
  notes: null,
  archivedAt: null,
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 10000,
  gstCents: 500,
  qstCents: 997,
  totalCents: 11497,
  lines: [],
  createdAt: date,
  updatedAt: date,
  editable: true,
  attachments: [
    {
      id: 'bon-fictif',
      invoiceId: 'facture-fictive',
      fileName: 'bon-fictif.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 300,
      createdAt: date,
    },
  ],
};

// Le Chromium complet embarque le visualiseur PDF, y compris en mode headless.
test.use({ channel: 'chromium' });

let pdf: Buffer;
test.beforeAll(async ({ browser }) => {
  const fixture = await browser.newPage();
  await fixture.setContent('<h1>Facture fictive 8</h1>');
  pdf = await fixture.pdf();
  await fixture.close();
});

async function openInvoice(page: Page, pdfStatus = 200) {
  const calls: string[] = [];
  const sends: unknown[] = [];
  const endpoint = `/api/invoices/${invoice.id}`;
  await page.context().route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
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
    calls.push(`${req.method()} ${path}`);
    if (req.headers().authorization !== 'Bearer test-token') return route.fulfill({ status: 401 });
    if (path === endpoint && req.method() === 'GET') return route.fulfill({ json: invoice });
    if (path === `${endpoint}/pdf` && req.method() === 'GET') {
      if (pdfStatus !== 200) return route.fulfill({ status: pdfStatus });
      return route.fulfill({ contentType: 'application/pdf', body: pdf });
    }
    if (path === `${endpoint}/send` && req.method() === 'POST') {
      sends.push(req.postDataJSON());
      return route.fulfill({ json: { sent: true } });
    }
    return route.fulfill({ status: 501 });
  });
  await page.goto(`/invoices/${invoice.id}`);
  await expect(page.getByRole('button', { name: 'Voir le PDF', exact: true })).toBeVisible();
  return { reads: [...calls, `GET ${endpoint}/pdf`], calls, sends };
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

test('ouvre le PDF depuis le détail et revient à la même facture', async ({ page }) => {
  const { calls, reads } = await openInvoice(page);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Voir le PDF' }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await viewer.close();
  await expect(page).toHaveURL(`/invoices/${invoice.id}`);
  await expect(page.getByRole('button', { name: 'Envoyer par courriel' })).toBeVisible();
  expect(calls).toEqual(reads);
});

test('conserve les modifications du composeur au retour de l’aperçu', async ({ page }) => {
  const { calls, reads } = await openInvoice(page);
  const composer = await editComposer(page);
  await expect(composer.getByRole('button', { name: 'Imprimer' })).toHaveCount(0);
  const popup = page.waitForEvent('popup');
  await composer.getByRole('button', { name: /Voir le PDF.*facture-8.pdf/ }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await viewer.close();
  await expect(composer.getByLabel('À', { exact: true })).toHaveValue(
    'destinataire@example.invalid',
  );
  await expect(composer.getByLabel('Objet')).toHaveValue('Objet corrigé');
  await expect(composer.locator('textarea')).toHaveValue('Message corrigé');
  await expect(composer.getByRole('checkbox', { name: /bon-fictif.pdf/ })).not.toBeChecked();
  expect(calls).toEqual(reads);
});

test('signale l’indisponibilité du PDF en conservant le brouillon du courriel', async ({
  page,
}) => {
  const { calls, reads } = await openInvoice(page, 503);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir le PDF/ }).click();
  await expect(composer.getByRole('alert')).toContainText('Le PDF de la facture est indisponible');
  await expect(composer.getByLabel('À', { exact: true })).toHaveValue(
    'destinataire@example.invalid',
  );
  await expect(composer.getByLabel('Objet')).toHaveValue('Objet corrigé');
  await expect(composer.locator('textarea')).toHaveValue('Message corrigé');
  await expect(composer.getByRole('checkbox', { name: /bon-fictif.pdf/ })).not.toBeChecked();
  expect(calls).toEqual(reads);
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
  const { calls, reads } = await openInvoice(page);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Imprimer' }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await expect(viewer.locator('iframe')).toHaveAttribute('data-printed-type', 'application/pdf');
  await viewer.close();

  await page.getByRole('button', { name: 'Action' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Brouillon' })).toBeChecked();
  await expect(page.getByText('bon-fictif.pdf')).toBeVisible();
  expect(calls).toEqual(reads);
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
    },
  ]);
});
