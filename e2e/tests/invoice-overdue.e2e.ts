import { expect, test } from '@playwright/test';
import type { Invoice } from '@facturation/core';
import { mockBrowserResume, MOCK_RESUME_PROOF } from './helpers';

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

test('vérifie les actions de statut et de rappel dans la liste et le détail', async ({ page }) => {
  await mockBrowserResume(page.context(), test.info().project.use.baseURL!);
  // À cet instant, nous sommes le 4 décembre dans le navigateur et le 3 au Québec.
  await page.clock.setFixedTime(new Date('2026-12-04T04:30:00.000Z'));
  const overdue = invoice(1);
  const dueToday = invoice(2, { dueDate: todayInQuebec });
  const draft = invoice(3, {
    status: 'BROUILLON',
    lines: [
      { id: 'transport', description: 'Transport', quantity: 1, unitPriceCents: 10000, amountCents: 10000 },
    ],
    deletable: true,
    reference: null,
    sequenceYear: null,
    sequenceNo: null,
  });
  const paid = invoice(4, {
    status: 'PAYEE',
    paidAt: todayInQuebec,
    paymentMethod: 'CHEQUE',
  });
  const all = [overdue, dueToday, draft, paid];
  const invoiceQueries: string[] = [];
  const unexpectedRequests: string[] = [];
  let cancellations = 0;

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/refresh' && request.method() === 'POST') {
      return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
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
    if (url.pathname === '/api/issuer' && request.method() === 'GET') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/invoices/notifications' && request.method() === 'GET') {
      return route.fulfill({ json: [] });
    }
    if (url.pathname === '/api/invoices' && request.method() === 'GET') {
      const filter = url.searchParams.get('overdue');
      invoiceQueries.push(filter ?? '');
      const items =
        filter === 'true'
          ? all.filter((invoice) => invoice === overdue && invoice.status === 'ENVOYEE')
          : all;
      return route.fulfill({ json: { items, total: items.length, page: 1, pageSize: 500 } });
    }
    if (request.method() === 'GET') {
      const detail = all.find(({ id }) => url.pathname === `/api/invoices/${id}`);
      if (detail) {
        return route.fulfill({
          json: {
            ...detail,
            editable: detail.status === 'ENVOYEE' || detail.status === 'BROUILLON',
            client: { id: detail.clientId, companyName: 'Client fictif', email: null },
            attachments: [],
          },
        });
      }
    }
    if (request.method() === 'PATCH' && url.pathname === `/api/invoices/${overdue.id}/cancel`) {
      cancellations += 1;
      if (cancellations === 1) {
        return route.fulfill({ status: 409, json: { message: 'Annulation refusée pour le test' } });
      }
      overdue.status = 'ANNULEE';
      return route.fulfill({ json: overdue });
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
  await expect(draftRow.getByRole('button', { name: 'Rappel', exact: true })).toHaveCount(0);
  await expect(paidRow.getByRole('button', { name: 'Rappel', exact: true })).toHaveCount(0);

  for (const [row, status] of [
    [draftRow, 'Brouillon'],
    [paidRow, 'Payée'],
    [overdueRow, 'Envoyée'],
  ] as const) {
    await expect(row.getByText(status, { exact: true }).last()).toBeVisible();
    await expect(row.getByRole('button', { name: status, exact: true })).toHaveCount(0);
  }
  await expect(table.getByRole('listbox')).toHaveCount(0);
  await expect(paidRow.getByRole('button', { name: 'Annuler la facture' })).toHaveCount(0);
  await expect(draftRow.getByRole('button', { name: 'Enregistrer un paiement' })).toHaveCount(0);
  await expect(overdueRow.getByRole('button', { name: 'Enregistrer un paiement' })).toBeEnabled();
  await expect(overdueRow.getByRole('button', { name: 'Annuler la facture' })).toBeEnabled();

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
  const openActions = async (id: string) => {
    await page.goto(`/invoices/${id}`);
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    return menu;
  };

  const paidMenu = await openActions(paid.id);
  await expect(page.locator('[aria-current="step"]')).toHaveText('Payée');
  await expect(paidMenu.getByRole('menuitem', { name: 'Annuler la facture' })).toHaveCount(0);
  await expect(paidMenu.getByRole('menuitem', { name: 'Enregistrer un paiement' })).toHaveCount(0);
  await expect(paidMenu.getByRole('menuitemradio')).toHaveCount(0);

  const draftMenu = await openActions(draft.id);
  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  await expect(draftMenu.getByRole('menuitem', { name: 'Envoyer par courriel' })).toBeEnabled();
  await expect(draftMenu.getByRole('menuitem', { name: 'Envoyer un rappel' })).toHaveCount(0);
  await expect(draftMenu.getByRole('menuitem', { name: 'Enregistrer un paiement' })).toHaveCount(0);
  await expect(draftMenu.getByRole('menuitem', { name: 'Annuler la facture' })).toHaveCount(0);
  await expect(draftMenu.getByRole('menuitem', { name: 'Supprimer', exact: true })).toBeEnabled();

  const sentMenu = await openActions(overdue.id);
  await expect(page.locator('[aria-current="step"]')).toHaveText('Envoyée');
  await expect(sentMenu.getByRole('menuitemradio')).toHaveCount(0);
  await expect(sentMenu.getByRole('menuitem', { name: 'Envoyer un rappel' })).toBeEnabled();
  await sentMenu.getByRole('menuitem', { name: 'Enregistrer un paiement' }).click();
  const payment = page.getByRole('dialog', { name: 'Enregistrer un paiement' });
  await expect(payment.getByLabel('Date du paiement')).toBeVisible();
  await expect(payment.getByLabel('Mode de paiement')).toBeVisible();
  await payment.getByRole('button', { name: 'Annuler', exact: true }).click();

  const confirm = page.getByRole('dialog', { name: 'Annuler la facture' });
  const requestCancellation = async () => {
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await sentMenu.getByRole('menuitem', { name: 'Annuler la facture' }).click();
    await expect(confirm).toBeVisible();
  };
  await requestCancellation();
  await confirm.getByRole('button', { name: 'Annuler', exact: true }).click();
  expect(cancellations).toBe(0);
  await requestCancellation();
  await confirm.getByRole('button', { name: 'Confirmer l’annulation' }).click();
  await expect(page.getByText('Annulation refusée pour le test')).toBeVisible();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Envoyée');
  await requestCancellation();
  await confirm.getByRole('button', { name: 'Confirmer l’annulation' }).click();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Annulée');
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  await expect(sentMenu.getByRole('menuitem', { name: 'Annuler la facture' })).toHaveCount(0);
  await expect(sentMenu.getByRole('menuitem', { name: 'Enregistrer un paiement' })).toHaveCount(0);
  await page.goto('/invoices');
  await expect(overdueRow.getByText('Annulée', { exact: true })).toBeVisible();
  await expect(overdueRow.getByRole('button', { name: 'Annuler la facture' })).toHaveCount(0);
  expect(cancellations).toBe(2);
  expect(unexpectedRequests).toEqual([]);
});

test('rafraîchit la liste et les trois indications du détail après minuit à Montréal', async ({
  page,
  context,
}) => {
  await mockBrowserResume(context, test.info().project.use.baseURL!);
  const due = '2026-12-05';
  const sent = invoice(1, { dueDate: due + 'T00:00:00.000Z' });
  const ineligible = invoice(2, { dueDate: sent.dueDate, totalCents: 0 });
  let overdueCount = 0;
  await context.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/refresh')
      return route.fulfill({ json: { accessToken: 'test', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
    if (path === '/api/auth/me')
      return route.fulfill({ json: { id: 'test', role: 'ADMIN', name: 'Test' } });
    if (path === '/api/invoices/stats')
      return route.fulfill({
        json: {
          overdueCount,
          overdueCents: overdueCount * sent.totalCents,
          countByStatus: {},
          recent: [],
        },
      });
    if (path === '/api/invoices')
      return route.fulfill({
        json: { items: [sent, ineligible], total: 2, page: 1, pageSize: 500 },
      });
    if (path === '/api/invoices/' + sent.id) return route.fulfill({ json: sent });
    return route.abort();
  });
  const detail = await context.newPage();
  await page.clock.setFixedTime(new Date('2026-12-06T04:59Z'));
  const dashboard = await context.newPage();
  await dashboard.goto('/');
  await expect(dashboard.getByText('0 facture(s)')).toBeVisible();
  await page.goto('/invoices');
  await detail.goto('/invoices/' + sent.id);
  const row = page.getByRole('row').filter({ hasText: sent.reference! });
  const dueCell = detail.locator('dd').filter({ hasText: due });
  const ribbon = detail.getByText('EN RETARD', { exact: true });
  const badge = detail.getByText('En retard', { exact: true });
  await expect(row.getByText("aujourd'hui")).toBeVisible();
  await expect(dueCell).toBeVisible();
  await expect(dueCell).not.toHaveClass(/text-danger/);
  await expect(ribbon).toHaveCount(0);
  await expect(badge).toHaveCount(0);
  await page.clock.setFixedTime(new Date('2026-12-06T05:00Z'));
  overdueCount = 1;
  await expect(dashboard.getByText('0 facture(s)')).toBeVisible();
  await expect(row.getByText("aujourd'hui")).toBeVisible();
  await expect(ribbon).toHaveCount(0);
  await dashboard.reload();
  await expect(dashboard.getByText('1 facture(s)')).toBeVisible();
  await page.reload();
  await detail.reload();
  await expect(row.getByText('En retard', { exact: true })).toBeVisible();
  await expect(page.getByRole('table').getByText('En retard', { exact: true })).toHaveCount(1);
  await expect(dueCell).toHaveClass(/text-danger/);
  await expect(ribbon).toBeVisible();
  await expect(badge).toBeVisible();
});
