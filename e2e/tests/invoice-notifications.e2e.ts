import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import type { InvoiceNotification } from '@facturation/core';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();

test('la cloche ouvre les deux fiches et conserve les lectures après actualisation', async ({
  authenticatedSession: { page, headers },
}) => {
  const response = await page.request.get('/api/invoices/notifications', { headers });
  expect(response.ok()).toBeTruthy();
  const initial = ((await response.json()) as InvoiceNotification[]).filter(
    (item) => !item.read,
  ).length;
  const db = new PrismaClient();
  const client = await db.client.create({ data: { companyName: 'Client fictif cloche' } });
  const clientId = client.id;
  try {
    const reserved = `FAC-TEST-${randomUUID()}`;
    const reference = `FAC-TEST-${randomUUID()}`;
    const draft = await db.invoice.create({
      data: {
        clientId,
        emailReservation: {
          create: { token: randomUUID(), needsVerification: true, reference: reserved },
        },
      },
    });
    const overdue = await db.invoice.create({
      data: {
        clientId,
        reference,
        status: 'ENVOYEE',
        totalCents: 500,
        dueDate: new Date('2000-01-01'),
      },
    });
    await page.reload();
    const bell = page.getByRole('button', { name: /^Notifications/ });
    const menu = page.getByRole('region', { name: 'Avis de facturation' });
    const verify = menu.getByRole('button', { name: new RegExp(reserved + ' · Envoi à vérifier') });
    const late = menu.getByRole('button', { name: new RegExp(reference + ' · En retard') });
    await expect(bell).toHaveText(String(initial + 2));
    await bell.press('Enter');
    await expect(verify).toHaveCount(1);
    await expect(late).toHaveCount(1);
    await page.keyboard.press('Tab');
    await expect(menu.locator(':focus')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(bell).toBeFocused();
    await bell.click();
    await verify.press('Enter');
    await expect(page).toHaveURL('/invoices/' + draft.id);
    await expect(page.getByRole('heading', { name: 'Envoi à vérifier' })).toBeVisible();
    await expect(bell).toHaveText(String(initial + 1));
    await page.reload();
    await expect(bell).toHaveText(String(initial + 1));
    await bell.click();
    await expect(verify).toContainText('Lu');
    await expect(late).toContainText('Non lu');
    await late.click();
    await expect(page).toHaveURL('/invoices/' + overdue.id);
    await expect(page.getByRole('main')).toContainText(reference);
    await expect(bell).toHaveAccessibleName(`Notifications · ${initial} non lues`);
  } finally {
    await db.invoice.deleteMany({ where: { clientId } });
    await db.client.delete({ where: { id: clientId } });
    await db.$disconnect();
  }
});
