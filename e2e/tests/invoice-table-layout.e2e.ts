import { expect, test, type Locator } from '@playwright/test';
import type { Client, Invoice, Product } from '@facturation/core';
import { draftInvoice } from './invoice-fixtures';
import { mockBrowserResume, MOCK_RESUME_PROOF } from './helpers';

const client: Client = {
  id: draftInvoice.clientId,
  type: 'COMPANY',
  companyName: 'Les Entreprises du Saint-Laurent inc.',
  email: 'client-fictif@example.test',
  phone: null,
  addressLine: null,
  city: null,
  province: null,
  postalCode: null,
  country: null,
  neq: null,
  contactName: null,
  notes: null,
  archivedAt: null,
  createdAt: draftInvoice.createdAt,
  updatedAt: draftInvoice.updatedAt,
};
const overdue: Invoice = {
  ...draftInvoice,
  reference: 'FAC-2026-0008',
  status: 'ENVOYEE',
  dueDate: '2026-02-15T00:00:00.000Z',
  client,
  lines: [
    {
      id: 'ligne-fictive',
      description: 'ENTRETIENMACHINERIEINDUSTRIELLE12345678',
      quantity: 2,
      unitPriceCents: 5000,
      amountCents: 10000,
    },
  ],
};
const paid: Invoice = {
  ...overdue,
  id: 'facture-fictive-payee',
  reference: 'FAC-2026-0009',
  status: 'PAYEE',
  paidAt: '2026-02-16T00:00:00.000Z',
};
const product: Product = {
  id: 'produit-fictif',
  name: 'Entretien de machinerie',
  description: 'Inspection et entretien de l’équipement industriel',
  unit: 'heure',
  unitPriceCents: 5000,
  isActive: true,
  archivedAt: null,
  createdAt: draftInvoice.createdAt,
  updatedAt: draftInvoice.updatedAt,
};

function paginated<T>(items: T[]) {
  return { items, total: items.length, page: 1, pageSize: 20 };
}

async function measureTable(table: Locator) {
  await expect(table).toBeVisible();
  return table.evaluate((element) => {
    const scroller = element.parentElement!;
    const main = element.closest('main')!;
    const { paddingLeft, paddingRight } = getComputedStyle(main);
    return {
      width: element.getBoundingClientRect().width,
      available: main.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight),
      localOverflow: scroller.scrollWidth - scroller.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

test('affiche les tableaux sur toute la largeur et garde les actions accessibles en fenêtre étroite', async ({
  page,
  baseURL,
}) => {
  await mockBrowserResume(page.context(), baseURL!);
  const origin = new URL(baseURL!).origin;
  const unexpectedRequests: string[] = [];
  await page.clock.setFixedTime(new Date('2026-03-02T15:00:00Z'));
  await page.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const endpoint = `${request.method()} ${url.pathname}`;
    switch (endpoint) {
      case 'GET /api/issuer':
        return route.fulfill({ status: 204 });
      case 'GET /api/invoices/notifications':
        return route.fulfill({ json: [] });
      case 'POST /api/auth/refresh':
        return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
      case 'GET /api/auth/me':
        return route.fulfill({
          json: {
            id: 'admin-fictif',
            role: 'ADMIN',
            name: 'Admin fictif',
            email: 'admin@example.test',
          },
        });
      case 'GET /api/invoices':
        return route.fulfill({ json: paginated([overdue, paid]) });
      case `GET /api/invoices/${overdue.id}`:
        return route.fulfill({ json: overdue });
      case 'GET /api/products':
        return route.fulfill({ json: paginated([product]) });
      case 'GET /api/invoices/stats':
        return route.fulfill({ json: { countByStatus: {}, recent: [] } });
      case 'GET /api/clients':
        return route.fulfill({ json: paginated([client]) });
      case 'GET /api/projects':
      case 'GET /api/products/active':
        return route.fulfill({ json: [] });
      default:
        unexpectedRequests.push(endpoint);
        return route.abort();
    }
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 390, height: 844 },
  ]) {
    await test.step(`${viewport.width} × ${viewport.height}`, async () => {
      await page.setViewportSize(viewport);
      const narrow = viewport.width === 390;
      for (const path of ['/produits', `/invoices/${overdue.id}`, '/invoices']) {
        await page.goto(path);
        const table = page.getByRole('table');
        const metrics = await measureTable(table);
        expect(metrics.pageOverflow, path).toBe(0);

        if (!narrow) {
          expect(metrics.width, path).toBeGreaterThanOrEqual(metrics.available - 2);
          expect(metrics.localOverflow, path).toBe(0);
        } else {
          expect(metrics.localOverflow, path).toBeGreaterThan(0);
        }
      }

      const table = page.getByRole('table');
      const billedRow = table.getByRole('row').filter({ hasText: overdue.reference! });
      const paidRow = table.getByRole('row').filter({ hasText: paid.reference! });
      const archive = billedRow.getByRole('button', { name: 'Archiver', exact: true });
      const reminder = billedRow.getByRole('button', { name: 'Rappel', exact: true });
      await expect(paidRow.getByRole('button', { name: 'Rappel', exact: true })).toHaveCount(0);
      const columns = table.getByRole('columnheader');
      await expect(columns).toHaveCount(8);

      if (!narrow) {
        for (const column of await columns.all()) {
          await expect(column).toBeInViewport({ ratio: 1 });
        }
        await expect(archive).toBeInViewport({ ratio: 1 });
        await expect(reminder).toBeInViewport({ ratio: 1 });
        const name = billedRow.getByRole('cell', { name: client.companyName });
        await expect(name).toBeInViewport({ ratio: 1 });
        const nameLines = await name.evaluate((cell) => {
          const text = document.createRange();
          text.selectNodeContents(cell);
          return text.getClientRects().length;
        });
        expect(nameLines).toBe(1);
      } else {
        await reminder.scrollIntoViewIfNeeded();
        await expect(reminder).toBeInViewport({ ratio: 1 });
        await expect(archive).toBeInViewport({ ratio: 1 });
        const scrollLeft = await table.evaluate((element) => element.parentElement!.scrollLeft);
        expect(scrollLeft).toBeGreaterThan(0);
        await reminder.click();
        const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
        await expect(dialog).toBeHidden();
        expect((await measureTable(table)).pageOverflow).toBe(0);
      }
    });
  }

  await page.setViewportSize({ width: 1920, height: 1080 });
  for (const [path, heading] of [
    ['/', 'Bonjour, Admin fictif'],
    ['/invoices/new', 'Nouvelle facture'],
  ]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    const maxWidth = await page.locator('main > div').evaluate((element) => element.clientWidth);
    expect(maxWidth, path).toBe(896);
  }
  expect(unexpectedRequests).toEqual([]);
});
