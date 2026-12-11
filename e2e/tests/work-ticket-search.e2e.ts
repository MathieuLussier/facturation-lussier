import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { login } from './helpers';

test.use({ channel: 'chromium', timezoneId: 'America/Toronto' });

test('retrouve et ouvre les bons par date travaillée et numéro imprimé', async ({ page }) => {
  const db = new PrismaClient();
  const suffix = randomUUID();
  const chantier = 'Chantier fictif ' + suffix;
  const workDate = '2032-01-06';
  const client = await db.client.create({ data: { companyName: chantier } });
  const uploaded: string[] = [];
  let headers: { Authorization: string } | undefined;
  try {
    const project = await db.project.create({ data: { name: chantier, companyId: client.id } });
    const invoice = await db.invoice.create({
      data: {
        clientId: client.id,
        projectId: project.id,
        issueDate: new Date('2032-01-20'),
        lines: {
          create: ['A', 'B', 'C'].map((truck, i) => ({
            description: 'Travaux fictifs',
            quantity: 1,
            unitPriceCents: 100,
            amountCents: 100,
            workTruck: truck,
            workDate: new Date(workDate),
            workTicketNumber: i === 2 ? '142' : '0142',
          })),
        },
      },
      include: { lines: true },
    });
    const [loggedIn] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/auth/login')),
      login(page),
    ]);
    headers = { Authorization: 'Bearer ' + (await loggedIn.json()).accessToken };
    const files = new Map<string, string>();
    for (const truck of ['A', 'B']) {
      const fileName = 'scan-' + truck + '.png';
      const response = await page.request.post('/api/invoices/' + invoice.id + '/attachments', {
        headers,
        multipart: {
          file: {
            name: fileName,
            mimeType: 'image/png',
            buffer: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGNkYPjPAANMDEgANwcAMdMBB1sLEtoAAAAASUVORK5CYII=',
              'base64',
            ),
          },
        },
      });
      await expect(response).toBeOK();
      const attachment = (await response.json()).find(
        (a: { fileName: string }) => a.fileName === fileName,
      );
      uploaded.push('/api/invoices/' + invoice.id + '/attachments/' + attachment.id);
      expect(attachment.createdAt.slice(0, 10)).not.toBe(workDate);
      files.set(truck, attachment.id);
      await db.invoiceLine.update({
        where: { id: invoice.lines.find((l) => l.workTruck === truck)!.id },
        data: { workAttachmentId: attachment.id },
      });
    }
    const archivedAt = new Date('2032-01-25');
    await page
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Bons de travail' })
      .click();
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
      'America/Toronto',
    );
    const results = page.getByRole('row').filter({ hasText: chantier });
    const row = (truck: string) =>
      results.filter({ has: page.getByRole('cell', { name: truck, exact: true }) });
    const search = () => page.getByRole('button', { name: 'Rechercher', exact: true }).click();
    await page.getByLabel('Numéro exact').fill('0142');
    await search();
    await expect(results).toHaveCount(2);
    for (const truck of ['A', 'B']) {
      await expect(row(truck)).toContainText(workDate);
      await expect(row(truck).getByRole('link')).toHaveAttribute('href', '/invoices/' + invoice.id);
      const received = page.waitForResponse((r) =>
        r.url().endsWith('/attachments/' + files.get(truck) + '/download'),
      );
      await row(truck).getByRole('button').click();
      expect((await received).status()).toBe(200);
      const dialog = page.getByRole('dialog', { name: 'scan-' + truck + '.png' });
      await expect(dialog.getByRole('img')).toBeVisible();
      await dialog.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    }
    await db.invoiceLine.update({
      where: { id: invoice.lines.find((line) => line.workTruck === 'A')!.id },
      data: { workTicketNumber: null },
    });
    await db.invoiceLine.update({
      where: { id: invoice.lines.find((line) => line.workTruck === 'B')!.id },
      data: { workAttachmentId: null },
    });
    await db.invoice.update({
      where: { id: invoice.id },
      data: { status: 'PAYEE', archivedAt, paidAt: archivedAt },
    });
    await page.getByLabel('Rechercher par').selectOption('workDate');
    const date = page.locator('input[type=date]');
    await date.fill('2032-01-20');
    await search();
    await expect(page.getByText('Aucun bon trouvé.')).toBeVisible();
    await date.fill(workDate);
    await search();
    await expect(results).toHaveCount(3);
    await expect(row('A').getByRole('cell', { name: 'Numéro non renseigné' })).toBeVisible();
    await expect(row('B').getByRole('cell', { name: '0142' })).toBeVisible();
    await expect(row('B')).toContainText('Scan manquant');
    await expect(row('B').getByRole('button')).toHaveCount(0);
    await row('A').getByRole('button').click();
    await expect(page.getByRole('dialog').getByRole('img', { name: 'scan-A.png' })).toBeVisible();
    await page.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    // Simuler la perte du fichier stocké, en conservant le rattachement.
    await page.route('**/attachments/' + files.get('A') + '/download', (route) =>
      route.fulfill({ status: 404 }),
    );
    await row('A').getByRole('button').click();
    await expect(page.getByRole('dialog')).toContainText('ne peut pas être affichée');
    await page.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    await expect(date).toHaveValue(workDate);
    expect(
      await db.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
        select: { status: true, archivedAt: true },
      }),
    ).toEqual({ status: 'PAYEE', archivedAt });
  } finally {
    for (const path of uploaded) await page.request.delete(path, { headers });
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.project.deleteMany({ where: { companyId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.$disconnect();
  }
});
