import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { testWithAuthenticatedSession } from './helpers';

const test = testWithAuthenticatedSession();
test.use({ timezoneId: 'America/Toronto' });

async function fixtures() {
  const db = new PrismaClient();
  const client = await db.client.create({ data: { companyName: 'Client fictif — dépôt' } });
  const prefix = `FAC-TEST-${randomUUID().slice(0, 8)}`;
  const invoices = await Promise.all(
    [1, 2, 3, 4].map((n) =>
      db.invoice.create({
        data: {
          clientId: client.id,
          reference: `${prefix}-${n}`,
          issueDate: new Date('2026-12-01'),
          status: 'ENVOYEE',
          subtotalCents: n * 10000,
          gstCents: n * 500,
          qstCents: Math.round(n * 997.5),
          totalCents: n * 10500 + Math.round(n * 997.5),
        },
      }),
    ),
  );
  async function cleanup() {
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
  return { db, invoices, cleanup };
}

function list(page: Page) {
  return page
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Factures', exact: true })
    .click();
}

async function review(page: Page, references: string[]) {
  for (const ref of references) {
    await page.getByRole('checkbox', { name: `Sélectionner ${ref}`, exact: true }).check();
  }
  await page.getByRole('button', { name: `Marquer comme payées (${references.length})` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Vérifier les factures' })).toBeDisabled();
  await dialog.getByLabel('Date réelle de réception').fill('2026-12-11');
  await dialog.getByLabel('Mode de paiement').selectOption({ label: 'Dépôt direct' });
  await dialog.getByRole('button', { name: 'Vérifier les factures' }).click();
  await expect(dialog).toContainText(`${references.length} factures sélectionnées`);
  await expect(dialog).toContainText('2026-12-11 — Dépôt direct');
  await expect(dialog.getByRole('listitem')).toHaveCount(references.length);
  for (const ref of references) await expect(dialog).toContainText(ref);
  return dialog;
}

test('avis fictif du 10 décembre, dépôt réel le 11 pour trois factures sur quatre et CSV #15', async ({
  authenticatedSession: { page },
}) => {
  const { db, invoices, cleanup } = await fixtures();
  try {
    // Corps fictif sans pièce jointe. Les références 1, 3 et 4 sont cochées manuellement.
    const avis = {
      date: '2026-12-10',
      references: [invoices[0], invoices[2], invoices[3]].map((i) => i.reference!),
    };
    const untouched = invoices[1];
    let requests = 0;
    await page.route('**/api/invoices/payments', async (route) => {
      requests++;
      await route.continue();
    });
    await list(page);
    const dialog = await review(page, avis.references);
    await expect(dialog).not.toContainText(untouched.reference!);
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(dialog).toBeHidden();
    expect(requests).toBe(0);
    for (const invoice of invoices) {
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toEqual(invoice);
    }

    await review(page, avis.references);
    await dialog.getByRole('button', { name: 'Confirmer le paiement intégral' }).dblclick();
    await expect(dialog.getByRole('status')).toHaveText('Paiements confirmés : 3 sur 3');
    expect(requests).toBe(1);
    await dialog.getByRole('button', { name: 'Terminer' }).click();
    for (const ref of avis.references) {
      const row = page.getByRole('row').filter({ hasText: ref });
      await expect(row.getByText('Payée', { exact: true })).toBeVisible();
      await expect(row.getByRole('checkbox')).toHaveCount(0);
      await row.getByText(ref, { exact: true }).click();
      await expect(page.locator('[aria-current="step"]')).toHaveText('Payée');
      await expect(page.getByText('2026-12-11 — Dépôt direct')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Modifier', exact: true })).toHaveCount(0);
      await expect(
        page.getByRole('region', { name: 'Historique des statuts' }).getByRole('listitem'),
      ).toHaveText([/Envoyée → Payée/]);
      await list(page);
    }
    await expect(page.getByRole('row').filter({ hasText: untouched.reference! })).toContainText(
      'Envoyée',
    );
    expect(await db.invoice.findUniqueOrThrow({ where: { id: untouched.id } })).toEqual(untouched);
    await page.getByRole('button', { name: 'Payée', exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Exporter les factures (CSV)' }).click(),
    ]);
    const csv = await readFile(await download.path(), 'utf8');
    for (const ref of avis.references) {
      const line = csv.split('\r\n').find((line) => line.startsWith(`"${ref}";`));
      expect(line).toContain(';"PAYEE";');
      expect(line).toMatch(/;"2026-12-11";"DEPOT_DIRECT"$/);
      expect(line).not.toContain(avis.date);
    }
    expect(csv).not.toContain(untouched.reference!);
  } finally {
    await cleanup();
  }
});

test('signale la correction à total égal et le paiement concurrent, puis synchronise la fiche et la liste', async ({
  authenticatedSession: { page, headers },
  request,
}) => {
  const { db, invoices, cleanup } = await fixtures();
  try {
    const [changed, paid, valid, individual] = invoices;
    await list(page);
    const dialog = await review(
      page,
      [changed, paid, valid].map((i) => i.reference!),
    );
    const correction = await request.patch(`/api/invoices/${changed.id}`, {
      headers,
      data: { notes: 'Correction fictive', expectedUpdatedAt: changed.updatedAt.toISOString() },
    });
    await expect(correction).toBeOK();
    expect(await correction.json()).toMatchObject({
      totalCents: changed.totalCents,
      status: 'ENVOYEE',
    });
    await expect(
      await request.patch(`/api/invoices/${paid.id}/payment`, {
        headers,
        data: { amountCents: paid.totalCents, paidAt: '2026-12-09', paymentMethod: 'CHEQUE' },
      }),
    ).toBeOK();
    await dialog.getByRole('button', { name: 'Confirmer le paiement intégral' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Paiements confirmés : 1 sur 3');
    const result = (reference: string) =>
      dialog.getByRole('listitem').filter({ hasText: reference });
    await expect(result(changed.reference!)).toContainText('modifiée depuis la sélection');
    await expect(result(paid.reference!)).toContainText('déjà payée');
    await expect(result(valid.reference!)).toContainText('Paiement enregistré');
    await dialog.getByRole('button', { name: 'Terminer' }).click();
    expect(await db.invoice.findUniqueOrThrow({ where: { id: changed.id } })).toMatchObject({
      notes: 'Correction fictive',
      status: 'ENVOYEE',
      paidAt: null,
      paymentMethod: null,
    });
    expect(await db.invoice.findUniqueOrThrow({ where: { id: paid.id } })).toMatchObject({
      paidAt: new Date('2026-12-09'),
      paymentMethod: 'CHEQUE',
    });
    await page.getByText(individual.reference!, { exact: true }).click();
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Enregistrer un paiement' }).click();
    await dialog.getByLabel('Date du paiement').fill('2026-12-12');
    await dialog.getByLabel('Mode de paiement').selectOption('CARTE');
    await dialog.getByRole('button', { name: 'Confirmer le paiement intégral' }).click();
    await expect(page.getByText('2026-12-12 — Carte')).toBeVisible();
    await list(page);
    await expect(page.getByRole('row').filter({ hasText: individual.reference! })).toContainText(
      'Payée',
    );
  } finally {
    await cleanup();
  }
});
