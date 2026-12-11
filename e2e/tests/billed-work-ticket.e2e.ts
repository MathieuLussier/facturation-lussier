import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { PrismaClient, type InvoiceStatus } from '@prisma/client';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();
test.use({ channel: 'chromium' });

test('avertit à la saisie et conserve deux carnets sur le même chantier', async ({
  authenticatedSession,
}) => {
  const { page, headers } = authenticatedSession;
  const db = new PrismaClient();
  const client = await db.client.create({
    data: { companyName: 'Entreprise fictive ' + randomUUID() },
  });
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
    await db.invoiceLine.update({ where: { id: line.id }, data: { workTicketNumber: null } });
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
    await page.goto('/invoices/' + draft.id + '/edit');
    const number = page.getByLabel('Numéro du bon');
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
    await number.fill('449');
    const oldResponse = page.waitForResponse(
      (r) => new URL(r.url()).searchParams.get('number') === '00449',
    );
    release();
    await oldResponse;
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
    expect(
      (await db.invoiceLine.findUniqueOrThrow({ where: { id: line.id } })).workTicketNumber,
    ).toBeNull();
    await number.fill('');
    await expect(warning).toHaveCount(0);
    await number.fill('00449');
    await expect(warning).toBeVisible();
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page).toHaveURL('/invoices/' + draft.id);
    expect(
      (await db.invoiceLine.findUniqueOrThrow({ where: { id: line.id } })).workTicketNumber,
    ).toBe('00449');
  } finally {
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.project.deleteMany({ where: { companyId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
});
