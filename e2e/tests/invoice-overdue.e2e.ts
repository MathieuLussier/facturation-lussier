import { expect, test } from '@playwright/test';
import type { Invoice } from '@facturation/core';

const yesterdayInQuebec = '2026-12-02T00:00:00.000Z';
const todayInQuebec = '2026-12-03T00:00:00.000Z';

function invoice(number: number, overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: `facture-fictive-${number}`,
    number,
    reference: `FAC-2026-000${number}`,
    sequenceYear: 2026,
    sequenceNo: number,
    status: 'ENVOYEE',
    clientId: 'client-fictif',
    projectId: null,
    billingContactId: null,
    issueDate: yesterdayInQuebec,
    dueDate: yesterdayInQuebec,
    notes: null,
    archivedAt: null,
    paidAt: null,
    paymentMethod: null,
    subtotalCents: 10000,
    gstCents: 500,
    qstCents: 997,
    totalCents: 11497,
    lines: [],
    createdAt: yesterdayInQuebec,
    updatedAt: yesterdayInQuebec,
    ...overrides,
  };
}

test.use({ channel: 'chromium', timezoneId: 'Europe/Paris' });

test('ouvre le rappel existant et conserve le filtre et le badge québécois', async ({ page }) => {
  // À cet instant, nous sommes le 4 décembre dans le navigateur et le 3 au Québec.
  await page.clock.setFixedTime(new Date('2026-12-04T04:30:00.000Z'));
  const overdue = invoice(1);
  const dueToday = invoice(2, { dueDate: todayInQuebec });
  const draft = invoice(3, {
    status: 'BROUILLON',
    reference: null,
    sequenceYear: null,
    sequenceNo: null,
  });
  const paid = invoice(4, { status: 'PAYEE' });
  const all = [overdue, dueToday, draft, paid];
  const invoiceQueries: string[] = [];
  const unexpectedRequests: string[] = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/refresh' && request.method() === 'POST') {
      return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600 } });
    }
    if (url.pathname === '/api/auth/me' && request.method() === 'GET') {
      return route.fulfill({
        json: {
          id: 'utilisateur-fictif',
          role: 'ADMIN',
          name: 'Test',
          email: 'test@example.invalid',
        },
      });
    }
    if (url.pathname === '/api/invoices' && request.method() === 'GET') {
      const filter = url.searchParams.get('overdue');
      invoiceQueries.push(filter ?? '');
      const items = filter === 'true' ? [overdue] : all;
      return route.fulfill({ json: { items, total: items.length, page: 1, pageSize: 500 } });
    }
    unexpectedRequests.push(`${request.method()} ${url.pathname}`);
    return route.abort();
  });

  await page.goto('/invoices');
  const table = page.getByRole('table');
  const overdueRow = table.getByRole('row').filter({ hasText: 'FAC-2026-0001' });
  const dueTodayRow = table.getByRole('row').filter({ hasText: 'FAC-2026-0002' });
  const draftRow = table.getByRole('row').filter({ hasText: 'Brouillon' });
  const paidRow = table.getByRole('row').filter({ hasText: 'FAC-2026-0004' });

  await expect(overdueRow.getByText('En retard', { exact: true })).toBeVisible();
  await expect(dueTodayRow.getByText("aujourd'hui", { exact: true })).toBeVisible();
  await expect(table.getByText('En retard', { exact: true })).toHaveCount(1);
  await expect(dueTodayRow.getByRole('button', { name: 'Rappel', exact: true })).toBeVisible();
  await expect(draftRow.getByRole('button', { name: 'Rappel', exact: true })).toBeVisible();
  await expect(paidRow.getByRole('button', { name: 'Rappel', exact: true })).toHaveCount(0);

  const filter = page.getByRole('button', { name: 'En retard', exact: true });
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(dueTodayRow).toHaveCount(0);
  await expect(draftRow).toHaveCount(0);
  await expect(paidRow).toHaveCount(0);
  expect(invoiceQueries).toContain('true');
  await expect(overdueRow.getByText('En retard', { exact: true })).toBeVisible();

  await overdueRow.getByRole('button', { name: 'Rappel', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le rappel' });
  await expect(composer.getByLabel('Objet')).toHaveValue('Rappel — Facture FAC-2026-0001');
  await composer.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(composer).toBeHidden();
  await expect(page).toHaveURL('/invoices');
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(overdueRow.getByText('En retard', { exact: true })).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});
