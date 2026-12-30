import { randomUUID } from 'node:crypto';
import { expect, type APIResponse, type Page } from '@playwright/test';
import type { Client, Invoice, Project } from '@facturation/core';

async function read<T>(request: Promise<APIResponse>): Promise<T> {
  const response = await request;
  await expect(response).toBeOK();
  return response.json();
}

function context(page: Page, headers: Record<string, string>) {
  const post = <T>(path: string, data: object) =>
    read<T>(page.request.post('/api/' + path, { headers, data }));
  const get = <T>(path: string) => read<T>(page.request.get('/api/' + path, { headers }));
  const nav = page.getByRole('navigation').first();
  const client = page.locator('#inv-client');
  const project = page.locator('#inv-project');
  const term = page.locator('#inv-dueTerm');
  const create = page.getByRole('button', { name: 'Créer la facture', exact: true });
  async function open() {
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('link', { name: 'Nouvelle facture' }).click();
    await expect(term).toHaveValue('pending');
  }
  async function select(c: Client, p: Project) {
    await client.selectOption(c.id);
    await project.selectOption(p.id);
  }
  async function save(days: number | null, date: string | null) {
    await page.locator('#inv-issueDate').fill('2026-12-01');
    await page.locator('#line-desc-0').fill('Transport fictif');
    await page.locator('#line-price-0').fill('100');
    const pending = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/invoices'),
    );
    await create.click();
    const response = await pending;
    expect(response.request().postDataJSON()).toMatchObject({ paymentTermDays: days });
    expect(response.status()).toBe(201);
    const draft: Invoice = await response.json();
    expect(draft.dueDate?.slice(0, 10) ?? null).toBe(date);
    await expect(page).toHaveURL(new RegExp('/invoices/' + draft.id + '$'));
    return draft;
  }

  return { post, get, nav, client, project, term, create, open, select, save };
}

export async function checkSettings(page: Page, headers: Record<string, string>) {
  const { post, get, nav, term, open, select } = context(page, headers);
  const id = randomUUID().slice(0, 8);
  const a = await post<Client>('clients', { companyName: 'A délai ' + id, phone: '5145550123' });
  const a1 = await post<Project>('projects', {
    name: 'A1',
    companyId: a.id,
    hourlyRateCents: 12900,
    notes: '  Note  ',
  });
  const a2 = await post<Project>('projects', { name: 'A2', companyId: a.id });
  const b = await post<Client>('clients', { companyName: 'B délai ' + id });
  const b1 = await post<Project>('projects', { name: 'B1', companyId: b.id });

  async function settings(isProject: boolean, from: string, to: string) {
    if (!isProject || from !== '') {
      await nav.getByRole('link', { name: 'Clients', exact: true }).click();
      await page.getByLabel('Rechercher', { exact: true }).fill(a.companyName);
      await page.getByRole('button', { name: 'Rechercher', exact: true }).click();
      await page.getByRole('button', { name: a.companyName + ' Société', exact: true }).click();
    }
    if (isProject) await page.getByRole('button', { name: 'Projets', exact: true }).click();
    const scope = isProject ? page.getByRole('listitem').filter({ hasText: a1.name }) : page;
    await scope.getByRole('button', { name: 'Modifier', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const field = dialog.getByLabel('Délai des nouvelles factures');
    await expect(field).toHaveValue(from);
    await field.selectOption(to);
    const path = isProject ? 'projects/' + a1.id : 'clients/' + a.id;
    const patch = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/api/' + path),
    );
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    const response = await patch;
    expect(response.request().postDataJSON()).toEqual({ paymentTermDays: to ? Number(to) : null });
    expect(response.status()).toBe(200);
    await expect(dialog).toHaveCount(0);
    expect(await get(path)).toMatchObject({
      paymentTermDays: to ? Number(to) : null,
      ...(isProject ? { hourlyRateCents: 12900, notes: '  Note  ' } : { phone: a.phone }),
    });
  }

  await settings(false, '', '45');
  await settings(true, '', '60');
  for (const [path, days] of [
    ['clients/' + a.id, 45],
    ['projects/' + a1.id, 60],
  ] as const) {
    const patch = (data: object) => page.request.patch('/api/' + path, { headers, data });
    expect((await patch({ paymentTermDays: 31 })).status()).toBe(400);
    expect(await read(patch({ notes: '  Note  ' }))).toMatchObject({ paymentTermDays: days });
  }

  await settings(true, '60', '');
  await open();
  await select(a, a1);
  await expect(term).toHaveValue('45');
  await page.getByRole('button', { name: 'Fixer pour cette facture' }).click();
  await select(b, b1);
  await expect(term).toHaveValue('45');
  await settings(false, '45', '');
  await open();
  await select(a, a1);
  await expect(term).toHaveValue('30');
  expect(await get('projects/' + a2.id)).toMatchObject({ paymentTermDays: null });
  expect(await get('projects/' + b1.id)).toMatchObject({ paymentTermDays: null });
  expect(await get('clients/' + b.id)).toMatchObject({ paymentTermDays: null });
}

export async function checkTerms(page: Page, headers: Record<string, string>) {
  const { post, get, nav, project, open, select, save } = context(page, headers);
  const a = await post<Client>('clients', {
    companyName: 'A facture ' + randomUUID().slice(0, 8),
    paymentTermDays: 45,
  });
  const a1 = await post<Project>('projects', { name: 'A1', companyId: a.id, paymentTermDays: 60 });
  const a2 = await post<Project>('projects', { name: 'A2', companyId: a.id });
  const b = await post<Client>('clients', { companyName: 'B facture' });
  const b1 = await post<Project>('projects', { name: 'B1', companyId: b.id });

  await open();
  await select(a, a1);
  await expect(page.getByText('Délai du chantier · Net 60 jours')).toBeVisible();
  await save(60, '2027-01-30');
  await open();
  await select(a, a1);
  await project.selectOption(a2.id);
  await expect(page.getByText('Délai du client · Net 45 jours')).toBeVisible();
  const draft = await save(45, '2027-01-15');
  await open();
  await select(b, b1);
  await expect(page.getByText('Délai par défaut · Net 30 jours')).toBeVisible();
  await save(30, '2026-12-31');

  await read(
    page.request.patch('/api/clients/' + a.id, { headers, data: { paymentTermDays: null } }),
  );
  await read(
    page.request.patch('/api/projects/' + a2.id, { headers, data: { paymentTermDays: 90 } }),
  );
  await nav.getByRole('link', { name: 'Factures', exact: true }).click();
  await page
    .getByRole('row')
    .filter({ hasText: a.companyName })
    .filter({ has: page.getByTitle('2027-01-15') })
    .getByRole('cell', { name: a.companyName, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp('/invoices/' + draft.id + '$'));
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(page.locator('#inv-dueDate')).toHaveValue('2027-01-15');
  await expect(page.getByText(/Délai du client|Délai du chantier|Délai par défaut/)).toHaveCount(0);
  expect(await get('invoices/' + draft.id)).toMatchObject({
    dueDate: draft.dueDate,
    firstSendDueDate: draft.firstSendDueDate,
    updatedAt: draft.updatedAt,
  });
}

export async function checkTermLoading(page: Page, headers: Record<string, string>) {
  const { post, client, project, term, create, open } = context(page, headers);
  const a = await post<Client>('clients', { companyName: 'A attente', paymentTermDays: 45 });
  const b = await post<Client>('clients', { companyName: 'B attente' });
  const a1 = await post<Project>('projects', { companyId: a.id, name: 'A1', paymentTermDays: 60 });
  const b1 = await post<Project>('projects', { companyId: b.id, name: 'B1' });
  expect(a1.paymentTermDays).toBe(60);
  expect(a.paymentTermDays).toBe(45);
  const path = '**/api/projects';
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(path, async (route) => {
    await waiting;
    await route.continue();
  });
  try {
    await open();
    await client.selectOption(a.id);
    await client.selectOption(b.id);
    await expect(term).toHaveValue('pending');
    await expect(project).toBeDisabled();
    await expect(create).toBeDisabled();
  } finally {
    release();
  }
  await project.selectOption(b1.id);
  await expect(project.locator('option[value="' + a1.id + '"]')).toHaveCount(0);
  await expect(term).toHaveValue('30');
  await page.unroute(path);
  await page.route(path, (route) => route.fulfill({ status: 503, json: {} }));
  await open();
  await client.selectOption(a.id);
  await expect(page.getByRole('alert')).toContainText('Rechargez la page');
  await expect(term).toHaveValue('pending');
  await expect(create).toBeDisabled();
  await page.unroute(path);
  await page.route(path, (route) =>
    route.fulfill({ json: [{ ...a1, paymentTermDays: undefined }] }),
  );
  await open();
  await client.selectOption(a.id);
  await project.selectOption(a1.id);
  await expect(term).toHaveValue('pending');
  await expect(create).toBeDisabled();
}

export async function checkOverrides(page: Page, headers: Record<string, string>) {
  const { post, get, term, open, select, save } = context(page, headers);
  const a = await post<Client>('clients', { companyName: 'A choix', paymentTermDays: 45 });
  const b = await post<Client>('clients', { companyName: 'B choix' });
  const a1 = await post<Project>('projects', { companyId: a.id, name: 'A1', paymentTermDays: 60 });
  const a2 = await post<Project>('projects', { companyId: a.id, name: 'A2' });
  const b1 = await post<Project>('projects', { companyId: b.id, name: 'B1' });

  for (const choice of ['90', '', 'custom']) {
    await open();
    await select(a, a1);
    await term.selectOption(choice);
    if (choice === 'custom') await page.locator('#inv-dueDate').fill('2027-01-15');
    await select(b, b1);
    await expect(term).toHaveValue(choice);
    await select(a, a2);
    await expect(term).toHaveValue(choice);
    await save(
      choice === '90' ? 90 : null,
      choice === '90' ? '2027-03-01' : choice ? '2027-01-15' : null,
    );
  }

  expect(await get('clients/' + a.id)).toMatchObject({ paymentTermDays: 45 });
  expect(await get('projects/' + a1.id)).toMatchObject({ paymentTermDays: 60 });
  expect(await get('projects/' + a2.id)).toMatchObject({ paymentTermDays: null });
}
