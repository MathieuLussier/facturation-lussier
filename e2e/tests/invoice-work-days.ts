import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import type { Client, Invoice, Project } from '@facturation/core';

async function openWorkWeekDraft(page: Page, headers: Record<string, string>) {
  const post = async <T>(path: string, data: object): Promise<T> => {
    const response = await page.request.post('/api/' + path, { headers, data });
    await expect(response).toBeOK();
    return response.json();
  };
  const client = await post<Client>('clients', { companyName: 'Essai fictif ' + randomUUID() });
  const project = await post<Project>('projects', {
    name: 'Chantier fictif',
    companyId: client.id,
    hourlyRateCents: 12000,
  });
  const draft = await post<Invoice>('invoices', {
    clientId: client.id,
    projectId: project.id,
    issueDate: '2027-01-04T00:00:00.000Z',
    lines: [{ description: 'Ligne préexistante', quantity: 1, unitPriceCents: 2500 }],
  });
  await page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true })
    .click();
  await page.getByRole('cell', { name: client.companyName }).click();
  const edit = () => page.getByRole('button', { name: 'Modifier', exact: true }).click();
  await edit();
  const open = () =>
    page.getByRole('button', { name: 'Ajouter des journées', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter des journées' });
  const next = () => dialog.getByRole('button', { name: 'Suivant' }).click();
  return { draft, project, edit, open, dialog, next };
}

export async function checkWorkWeek(page: Page, headers: Record<string, string>) {
  const { draft, project, edit, open, dialog, next } = await openWorkWeekDraft(page, headers);
  await open();
  await dialog.getByLabel(/Quels camions/).fill('A\nB');
  await next();
  await dialog.getByLabel(/lundi/).check();
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(page.locator('[id^="line-desc-"]')).toHaveCount(1);

  await open();
  await dialog.getByLabel(/Quels camions/).fill('A\nB');
  const week = dialog.getByLabel('Une date de la semaine travaillée');
  await expect(week).toHaveValue('2027-01-04');
  await week.fill('2027-01-03');
  await next();
  for (const day of [/lundi/, /mardi/, /mercredi/, /jeudi/]) await dialog.getByLabel(day).check();
  await next();
  await dialog.getByLabel(/mardi/).check();
  await dialog.getByLabel(/dimanche/).check();
  await next();

  const expected = [
    ['A', '2026-12-28', '07:00', '15:00', 0, 480, 96000],
    ['A', '2026-12-29', '07:00', '15:00', 30, 450, 90000],
    ['A', '2026-12-30', '07:00', '15:00', 30, 450, 90000],
    ['A', '2026-12-31', '07:00', '15:00', 30, 450, 90000],
    ['B', '2026-12-29', '06:45', '15:15', 45, 465, 93000],
    ['B', '2027-01-03', '07:15', '15:00', 30, 435, 87000],
  ] as const;
  for (const plate of ['A', 'B']) {
    for (const [, date, start, end, lunch] of expected.filter(([truck]) => truck === plate)) {
      await dialog.locator('#startTime' + date).fill(start);
      await dialog.locator('#endTime' + date).fill(end);
      await dialog.locator('#lunchMinutes' + date).fill(String(lunch));
    }
    await next();
  }
  const warning = dialog.getByRole('alert').filter({ hasText: /autres semaines/ });
  await expect(dialog.getByText('Récapitulatif par camion')).toBeVisible();
  await expect(warning).toHaveCount(0);
  const back = () => dialog.getByRole('button', { name: 'Retour' }).click();
  for (let step = 0; step < 5; step++) await back();
  await week.fill('2027-01-04');
  await next();
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await dialog.getByLabel(/lundi/).check();
  await next();
  await dialog.getByLabel(/mardi/).check();
  await next();
  await dialog.locator('#startTime2027-01-04').fill('09:10');
  await dialog.locator('#endTime2027-01-04').fill('12:20');
  await next();
  await dialog.locator('#startTime2027-01-05').fill('10:15');
  await dialog.locator('#endTime2027-01-05').fill('14:25');
  await next();
  await expect(dialog.getByText('Récapitulatif par camion')).toBeVisible();
  await expect(warning).toBeVisible();
  for (let step = 0; step < 5; step++) await back();
  await week.fill('2026-12-28');
  await next();
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(4);
  await next();
  await next();
  await expect(dialog.locator('#startTime2026-12-28')).toHaveValue('07:00');
  await next();
  await next();
  await expect(warning).toBeVisible();
  await expect(dialog.getByText(/7 h 45.*930/)).toBeVisible();
  await expect(dialog.getByText(/7 h 15.*870/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Retour' }).click();
  await expect(dialog.locator('#startTime2026-12-29')).toHaveValue('06:45');
  await next();
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(page.locator('[id^="line-desc-"]')).toHaveCount(7);
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toBeVisible();
  await page.reload();
  await edit();
  await expect(page.locator('[id^="line-desc-"]')).toHaveCount(7);
  const response = await page.request.get('/api/invoices/' + draft.id, { headers });
  await expect(response).toBeOK();
  const saved: Invoice = await response.json();
  expect(saved.lines).toHaveLength(7);
  expect(saved.lines.some((line) => line.workTicket?.workDate === '2027-01-04')).toBe(false);
  expect(saved.projectId).toBe(project.id);
  expect(saved.issueDate).toBe(draft.issueDate);
  expect(saved.lines[0]).toEqual(draft.lines[0]);
  expect(saved.subtotalCents - 2500).toBe(546000);
  let minutes = 0;
  for (const [
    i,
    [truck, workDate, startTime, endTime, lunchMinutes, duration, amountCents],
  ] of expected.entries()) {
    const line = saved.lines[i + 1];
    expect(line).toMatchObject({
      workTicket: { truck, workDate },
      workPeriod: { startTime, endTime, lunchMinutes },
      unitPriceCents: 12000,
      quantity: duration / 60,
      amountCents,
    });
    await expect(page.locator('#work-truck-' + (i + 1))).toHaveValue(truck);
    await expect(page.locator('#work-date-' + (i + 1))).toHaveValue(workDate);
    minutes += line.quantity * 60;
  }
  expect(minutes).toBe(2730);

  await open();
  await dialog.getByLabel(/Quels camions/).fill('C');
  for (const date of ['0099-06-15', '9999-12-31']) {
    await week.fill(date);
    await next();
    await expect(week).toHaveValue(date);
    await expect(dialog.getByRole('alert')).toHaveText(/0100 à 9999/);
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Ajouter à la facture' })).toHaveCount(0);
    await expect(page.locator('[id^="line-desc-"]')).toHaveCount(7);
  }
  await week.fill('0100-06-15');
  await next();
  await expect(dialog.getByRole('checkbox', { name: /0100$/ })).toHaveCount(7);
  await dialog.getByLabel(/15 juin/).check();
  await next();
  await dialog.locator('#startTime0100-06-15').fill('08:00');
  await dialog.locator('#endTime0100-06-15').fill('09:00');
  await next();
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).click();
  await expect(page.locator('#work-date-7')).toHaveValue('0100-06-15');
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toBeVisible();
  const reread = await page.request.get('/api/invoices/' + draft.id, { headers });
  await expect(reread).toBeOK();
  const withEarlyDate: Invoice = await reread.json();
  expect(withEarlyDate.lines[7]?.workTicket?.workDate).toBe('0100-06-15');
  expect(withEarlyDate.issueDate).toBe(draft.issueDate);
}

export async function checkApiaWeek(page: Page, headers: Record<string, string>) {
  const { draft, edit, open, dialog, next } = await openWorkWeekDraft(page, headers);
  await open();
  await dialog.getByLabel('Une date de la semaine travaillée').fill('2011-12-30');
  await dialog.getByLabel(/Quels camions/).fill('Apia fictif');
  await next();
  const labels = [
    'lundi 26 décembre 2011',
    'mardi 27 décembre 2011',
    'mercredi 28 décembre 2011',
    'jeudi 29 décembre 2011',
    'vendredi 30 décembre 2011',
    'samedi 31 décembre 2011',
    'dimanche 1 janvier 2012',
  ];
  await expect(dialog.getByRole('checkbox')).toHaveCount(7);
  for (const [index, name] of labels.entries()) {
    await expect(dialog.getByRole('checkbox').nth(index)).toHaveAccessibleName(name);
  }
  await dialog.getByRole('checkbox', { name: labels[4], exact: true }).check();
  await next();
  await dialog.locator('#startTime2011-12-30').fill('08:00');
  await dialog.locator('#endTime2011-12-30').fill('09:00');
  await next();
  await expect(dialog.getByRole('listitem')).toHaveText([/vendredi 30 décembre 2011/]);
  await dialog.getByRole('button', { name: 'Ajouter à la facture' }).click();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toBeVisible();
  await page.reload();
  await edit();
  await expect(page.locator('#work-date-1')).toHaveValue('2011-12-30');
  const response = await page.request.get('/api/invoices/' + draft.id, { headers });
  await expect(response).toBeOK();
  const saved: Invoice = await response.json();
  expect(saved.lines).toHaveLength(2);
  expect(saved.lines[1]?.workTicket).toMatchObject({ truck: 'Apia fictif', workDate: '2011-12-30' });
}
