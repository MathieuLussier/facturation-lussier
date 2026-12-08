import type { AuthTokens, Client, Invoice } from '@facturation/core';
import { expect, test } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { login } from './helpers';

test.use({ timezoneId: 'America/Toronto' });

test('affiche la chronologie et les transitions enregistrées depuis la fiche', async ({
  page,
  request,
}) => {
  const loginResponse = page.waitForResponse('**/api/auth/login');
  await login(page);
  const auth = (await (await loginResponse).json()) as AuthTokens;
  const headers = { Authorization: `Bearer ${auth.accessToken}` };
  const me = await request.get('/api/auth/me', { headers });
  await expect(me).toBeOK();
  const actor = (await me.json()) as { id: string; name: string };

  const clientResponse = await request.post('/api/clients', {
    headers,
    data: { companyName: 'Client fictif — historique des statuts' },
  });
  await expect(clientResponse).toBeOK();
  const client = (await clientResponse.json()) as Client;

  async function createInvoice() {
    const response = await request.post('/api/invoices', {
      headers,
      data: {
        clientId: client.id,
        lines: [{ description: 'Service fictif', quantity: 1, unitPriceCents: 10000 }],
      },
    });
    await expect(response).toBeOK();
    return (await response.json()) as Invoice;
  }

  const toPay = await createInvoice();
  const toCancel = await createInvoice();
  const sentAt = '2026-02-01T15:30:00.000Z';
  async function openInvoice(invoice: Invoice) {
    const nav = page.getByRole('navigation').first();
    await nav.getByRole('link', { name: 'Factures', exact: true }).click();
    await page.getByRole('cell', { name: `FAC-TEST-HIST-${invoice.number}`, exact: true }).click();
    await expect(page).toHaveURL(`/invoices/${invoice.id}`);
  }

  const db = new PrismaClient();
  try {
    // Prépare une facture avec une transition fictive et une facture historique sans journal.
    await db.$transaction([
      db.invoice.update({
        where: { id: toPay.id },
        data: {
          status: 'ENVOYEE',
          reference: `FAC-TEST-HIST-${toPay.number}`,
          statusHistory: {
            create: {
              previousStatus: 'BROUILLON',
              newStatus: 'ENVOYEE',
              actorId: actor.id,
              actorName: actor.name,
              transitionedAt: new Date(sentAt),
            },
          },
        },
      }),
      db.invoice.update({
        where: { id: toCancel.id },
        data: { status: 'ENVOYEE', reference: `FAC-TEST-HIST-${toCancel.number}` },
      }),
    ]);

    await openInvoice(toPay);
    const history = page.getByRole('region', { name: 'Historique des statuts' });
    await expect(history.getByRole('listitem')).toHaveCount(1);
    await expect(history.locator('time')).toHaveAttribute('datetime', sentAt);
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Enregistrer un paiement' }).click();
    const payment = page.getByRole('dialog', { name: 'Enregistrer un paiement' });
    await payment.getByLabel('Date du paiement').fill('2026-02-03');
    await payment.getByLabel('Mode de paiement').selectOption('CHEQUE');
    const beforePayment = Date.now();
    await payment.getByRole('button', { name: 'Confirmer le paiement intégral' }).click();

    const entries = history.getByRole('listitem');
    await expect(entries).toHaveText([/Brouillon → Envoyée/, /Envoyée → Payée/]);
    await expect(entries.last()).toContainText(actor.name);
    const transition = await entries.last().locator('time').getAttribute('datetime');
    expect(Date.parse(transition!)).toBeGreaterThanOrEqual(beforePayment);
    expect(Date.parse(transition!)).toBeLessThanOrEqual(Date.now());
    await expect(page.getByText('2026-02-03 — Chèque')).toBeVisible();
    await openInvoice(toPay);
    await expect(entries).toHaveText([/Brouillon → Envoyée/, /Envoyée → Payée/]);

    await openInvoice(toCancel);
    await expect(history.getByText('Aucun changement de statut enregistré.')).toBeVisible();
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Annuler la facture' }).click();
    await page.getByRole('button', { name: 'Confirmer l’annulation' }).click();
    await expect(entries).toHaveText([/Envoyée → Annulée/]);
    await expect(entries.first()).toContainText(actor.name);
  } finally {
    await db.invoice.deleteMany({ where: { id: { in: [toPay.id, toCancel.id] } } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
});
