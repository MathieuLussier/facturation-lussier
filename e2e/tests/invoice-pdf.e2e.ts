import { expect, test, type Locator, type Page } from '@playwright/test';
import { draftInvoice as invoice } from './invoice-fixtures';
import { mockBrowserResume, MOCK_RESUME_PROOF } from './helpers';

// Le Chromium complet embarque le visualiseur PDF, y compris en mode headless.
test.use({ channel: 'chromium' });

let pdf: Buffer;
let workOrderPdf: Buffer;
let workOrderImage: Buffer;
let jpegWorkOrder: Buffer;
const pdfAttachment = invoice.attachments![0];
const imageAttachment = {
  ...pdfAttachment,
  id: 'bon-image-fictif',
  fileName: 'bon-camion-b.png',
  mimeType: 'image/png',
};
const jpegAttachment = {
  ...pdfAttachment,
  id: 'bon-jpeg-fictif',
  fileName: 'bon-camion-c.jpg',
  mimeType: 'image/jpeg',
};
const missingAttachment = {
  ...pdfAttachment,
  id: 'bon-introuvable',
  fileName: 'bon-introuvable.pdf',
};

test.beforeAll(async ({ browser }) => {
  const fixture = await browser.newPage({ viewport: { width: 840, height: 560 } });
  await fixture.setContent('<h1 style="background:#c00">Facture fictive 8</h1>');
  pdf = await fixture.pdf({ printBackground: true });
  await fixture.setContent(`
    <h1 style="background:#060">Bon fictif · Camion A · A-042</h1>
    <p style="position:absolute;bottom:40px;right:40px">Signature fictive : Alice</p>
    <section style="break-before:page;background:#00c">Deuxième page du bon A-042</section>
  `);
  workOrderPdf = await fixture.pdf({ printBackground: true });
  await fixture.setContent(`
    <h1 style="position:absolute;bottom:10px;right:40px">Bon fictif · Camion B · B-071</h1>
    <p style="position:absolute;top:40px;left:40px">Signature fictive : Benoît</p>
  `);
  workOrderImage = await fixture.screenshot();
  await fixture.setContent('<h1>Bon fictif · Camion C · C-013</h1>');
  jpegWorkOrder = await fixture.screenshot({ type: 'jpeg' });
  await fixture.close();
});

async function openInvoice(
  page: Page,
  {
    pdfStatus = 200,
    includeScans = false,
    sent = false,
    workTickets = false,
    changeTotal = false,
    staleDraft = false,
    changeDue = false,
  } = {},
) {
  const calls: string[] = [];
  const sends: unknown[] = [];
  const external: string[] = [];
  const endpoint = `/api/invoices/${invoice.id}`;
  const baseURL = test.info().project.use.baseURL!;
  await mockBrowserResume(page.context(), baseURL);
  const origin = new URL(baseURL).origin;
  const detail = {
    ...invoice,
    firstSendDueDate: '2027-01-07T00:00:00.000Z',
    ...(sent && {
      status: 'ENVOYEE',
      reference: 'FAC-FICTIVE-34',
      client: { id: invoice.clientId, companyName: 'Transport fictif', email: null },
    }),
    ...(workTickets && {
      client: { id: invoice.clientId, companyName: 'Transport fictif', email: 'initial@example.test' },
      projectId: 'chantier-fictif',
      project: {
        id: 'chantier-fictif',
        companyId: invoice.clientId,
        name: 'Chantier des Pins',
        billingContacts: [],
      },
      lines: ['A', 'B'].map((truck, index) => ({
        id: truck,
        description: 'Travaux camion ' + truck,
        quantity: 1,
        unitPriceCents: 5000,
        amountCents: 5000,
        workTicket: {
          truck,
          workDate: '2026-01-15',
          attachmentId: index === 0 ? pdfAttachment.id : undefined,
        },
      })),
    }),
    attachments: workTickets
      ? [pdfAttachment, { ...pdfAttachment, id: 'plan', fileName: 'plan.pdf' }]
      : includeScans
        ? [pdfAttachment, imageAttachment, jpegAttachment, missingAttachment]
        : invoice.attachments,
  };
  await page.context().route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      external.push(url.origin);
      return route.abort();
    }
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/auth/refresh' && req.method() === 'POST') {
      return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
    }
    if (path === '/api/auth/me' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          id: 'utilisateur-fictif',
          role: 'ADMIN',
          name: 'Test',
          email: 'test@example.invalid',
        },
      });
    }
    if (req.headers().authorization !== 'Bearer test-token') return route.fulfill({ status: 401 });
    if (path === '/api/invoices/notifications' && req.method() === 'GET') {
      return route.fulfill({ json: [] });
    }
    if (path === endpoint && req.method() === 'GET') {
      return route.fulfill({ json: detail });
    }
    if (sent && req.method() === 'GET') {
      if (path === '/api/clients') return route.fulfill({ json: { items: [] } });
      if (['/api/contacts', '/api/projects', '/api/products/active'].includes(path)) {
        return route.fulfill({ json: [] });
      }
    }
    calls.push(`${req.method()} ${path}`);
    if (sent && path === `${endpoint}/resend-pdf` && req.method() === 'GET') {
      return route.fulfill({
        contentType: 'application/pdf',
        headers: {
          'X-Resend-Preview': (sends.length ? 'b' : 'a').repeat(64),
          'X-Resend-Total-Cents': String(detail.totalCents),
        },
        body: pdf,
      });
    }
    if (path === `${endpoint}/first-send-pdf` && req.method() === 'GET') {
      if (pdfStatus !== 200) return route.fulfill({ status: pdfStatus });
      return route.fulfill({
        contentType: 'application/pdf',
        headers: {
          'X-First-Send-Preview': (sends.length ? 'b' : 'a').repeat(64),
          'X-First-Send-Total-Cents': String(detail.totalCents),
          'X-First-Send-Due-Date': detail.firstSendDueDate,
        },
        body: pdf,
      });
    }
    if (path === `${endpoint}/pdf` && req.method() === 'GET') {
      if (pdfStatus !== 200) return route.fulfill({ status: pdfStatus });
      return route.fulfill({ contentType: 'application/pdf', body: pdf });
    }
    if (req.method() === 'GET') {
      if (path === `${endpoint}/attachments/${pdfAttachment.id}/download`) {
        return route.fulfill({ contentType: pdfAttachment.mimeType, body: workOrderPdf });
      }
      if (path === `${endpoint}/attachments/${imageAttachment.id}/download`) {
        return route.fulfill({ contentType: imageAttachment.mimeType, body: workOrderImage });
      }
      if (path === `${endpoint}/attachments/${jpegAttachment.id}/download`) {
        return route.fulfill({ contentType: jpegAttachment.mimeType, body: jpegWorkOrder });
      }
      if (path === `${endpoint}/attachments/${missingAttachment.id}/download`) {
        return route.fulfill({ status: 404, json: { message: 'Emplacement interne fictif' } });
      }
    }
    if (path === `${endpoint}/send` && req.method() === 'POST') {
      sends.push(req.postDataJSON());
      if (changeDue && sends.length === 1) {
        detail.firstSendDueDate = '2027-01-08T00:00:00.000Z';
        return route.fulfill({ status: 409, json: { code: 'INVOICE_FIRST_SEND_PREVIEW_STALE' } });
      }
      if (staleDraft && sends.length === 1) {
        detail.updatedAt = '2026-12-08T18:00:00.000Z';
        detail.totalCents = 22995;
        return route.fulfill({ status: 409, json: { code: 'INVOICE_FIRST_SEND_DRAFT_STALE' } });
      }
      if (changeTotal && sends.length === 1) {
        detail.totalCents = 22995;
        if (!sent) {
          detail.emailTrace = {
            attemptedAt: '2026-12-08T18:00:00.000Z',
            recipients: ['test@example.invalid'],
            subject: 'Facture #8',
            outcome: 'FAILED',
            errorMessage: 'Refus du transport fictif',
            lastSuccessAt: null,
          };
          return route.fulfill({ status: 503, json: { message: 'Refus du transport fictif' } });
        }
        return route.fulfill({ status: 409, json: { code: 'INVOICE_RESEND_PREVIEW_STALE' } });
      }
      return route.fulfill({ json: { sent: true } });
    }
    return route.fulfill({ status: 501 });
  });
  await page.goto(`/invoices/${invoice.id}`);
  await expect(page.getByRole('button', { name: 'Voir le PDF', exact: true })).toBeVisible();
  return { calls, sends, external, endpoint };
}

async function editComposer(page: Page) {
  await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
  await composer.getByLabel('À', { exact: true }).fill('destinataire@example.invalid');
  await composer.getByLabel('Objet').fill('Objet corrigé');
  await composer.locator('textarea').fill('Message corrigé');
  await composer.getByRole('checkbox', { name: /bon-fictif.pdf/ }).uncheck();
  return composer;
}

async function expectOriginalPdf(viewer: Page) {
  const frame = viewer.locator('iframe[title="PDF de la facture"]');
  await expect(frame).toBeVisible();
  await expect
    .poll(() => frame.evaluate((el: HTMLIFrameElement) => el.contentDocument?.contentType))
    .toBe('application/pdf');
  const bytes = await frame.evaluate(async (el: HTMLIFrameElement) => {
    const contents = await (await fetch(el.src)).arrayBuffer();
    return Array.from(new Uint8Array(contents));
  });
  expect(Buffer.from(bytes)).toEqual(pdf);
}

async function expectEditedComposer(composer: Locator) {
  await expect(composer.getByLabel('À', { exact: true })).toHaveValue(
    'destinataire@example.invalid',
  );
  await expect(composer.getByLabel('Objet')).toHaveValue('Objet corrigé');
  await expect(composer.locator('textarea')).toHaveValue('Message corrigé');
  await expect(composer.getByRole('checkbox', { name: /bon-fictif.pdf/ })).not.toBeChecked();
}

async function expectCanvasColor(canvas: Locator, channel: number) {
  // Les trois pages fictives ont des repères rouges, verts ou bleus distincts.
  await expect(canvas).toBeVisible();
  await expect
    .poll(() =>
      canvas.evaluate((element: HTMLCanvasElement, color) => {
        const pixels = element.getContext('2d')!.getImageData(0, 0, element.width, element.height);
        for (let index = 0; index < pixels.data.length; index += 4) {
          if (
            pixels.data[index + color] > 80 &&
            pixels.data[index + ((color + 1) % 3)] < 30 &&
            pixels.data[index + ((color + 2) % 3)] < 30
          ) {
            return true;
          }
        }
        return false;
      }, channel),
    )
    .toBe(true);
}

async function expectZoom(viewer: Locator, document: Locator) {
  const width = () => document.evaluate((element) => element.getBoundingClientRect().width);
  const fittedWidth = await width();
  await viewer.getByRole('button', { name: 'Zoom avant' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('125 %');
  await expect.poll(width).toBeGreaterThan(fittedWidth);
  await viewer.getByRole('button', { name: 'Zoom arrière' }).click();
  await viewer.getByRole('button', { name: 'Zoom arrière' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('75 %');
  await expect.poll(width).toBeLessThan(fittedWidth);
  await viewer.getByRole('button', { name: 'Ajuster à la fenêtre' }).click();
  await expect(viewer.getByLabel('Niveau de zoom')).toHaveText('100 %');
  await expect.poll(width).toBeCloseTo(fittedWidth);
}

async function expectImageBytes(image: Locator, expected: Buffer) {
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute('src', /^blob:/);
  const bytes = await image.evaluate(async (element: HTMLImageElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
  );
  expect(Buffer.from(bytes)).toEqual(expected);
}

test('ouvre la facture et ses bons PDF, PNG et JPEG depuis la même fiche', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, { includeScans: true });

  await test.step('agrandir le PDF de la facture et retrouver le focus', async () => {
    const trigger = page.getByRole('button', { name: 'Voir le PDF', exact: true });
    await trigger.click();
    const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
    const canvas = viewer.getByRole('img', { name: 'Page 1 du PDF' });
    await expectCanvasColor(canvas, 0);
    await expectZoom(viewer, canvas);
    await page.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  await test.step('vérifier les deux pages du bon PDF', async () => {
    await page
      .getByRole('button', { name: `Voir la pièce jointe : ${pdfAttachment.fileName}` })
      .click();
    const viewer = page.getByRole('dialog', { name: pdfAttachment.fileName });
    await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 1);
    await viewer.getByRole('button', { name: 'Page suivante' }).click();
    await expectCanvasColor(viewer.getByRole('img', { name: 'Page 2 du PDF' }), 2);
    await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  });

  await test.step('ouvrir et agrandir chacun des deux bons image', async () => {
    for (const [attachment, bytes] of [
      [imageAttachment, workOrderImage],
      [jpegAttachment, jpegWorkOrder],
    ] as const) {
      await page
        .getByRole('button', { name: `Voir la pièce jointe : ${attachment.fileName}` })
        .click();
      const viewer = page.getByRole('dialog', { name: attachment.fileName });
      const image = viewer.getByRole('img', { name: attachment.fileName });
      await expectImageBytes(image, bytes);
      await expectZoom(viewer, image);
      await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    }
  });

  await expect(page).toHaveURL(`/invoices/${invoice.id}`);
  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  await expect(page.getByRole('heading', { name: 'Pièces jointes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Envoyer par courriel' })).toBeVisible();
  expect(calls).toEqual([
    `GET ${endpoint}/pdf`,
    ...[pdfAttachment, imageAttachment, jpegAttachment].map(
      ({ id }) => `GET ${endpoint}/attachments/${id}/download`,
    ),
  ]);
  expect(external).toEqual([]);
});

test('préserve la saisie et les gardes de courriel après un aperçu en édition', async ({
  page,
}) => {
  const { calls, endpoint, external } = await openInvoice(page, { includeScans: true, sent: true });
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const editHeading = page.getByRole('heading', { name: /Facture en cours de modification/ });
  await expect(editHeading).toBeVisible();
  const notes = page.getByLabel('Notes', { exact: true });
  await notes.fill('Notes en cours de saisie');

  await page.getByRole('button', { name: 'Voir le PDF', exact: true }).click();
  const invoiceViewer = page.getByRole('dialog', { name: 'facture-FAC-FICTIVE-34.pdf' });
  await expectCanvasColor(invoiceViewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
  await page.keyboard.press('Escape');
  await expect(invoiceViewer).toBeHidden();

  const missingTrigger = page.getByRole('button', {
    name: `Voir la pièce jointe : ${missingAttachment.fileName}`,
  });
  await missingTrigger.click();
  const missingViewer = page.getByRole('dialog', { name: missingAttachment.fileName });
  await expect(missingViewer.getByRole('alert')).toContainText(
    'Cette pièce jointe ne peut pas être affichée',
  );
  await expect(missingViewer.getByText('Emplacement interne fictif')).toBeHidden();
  await missingViewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expect(missingTrigger).toBeFocused();

  await expect(editHeading).toBeVisible();
  await expect(notes).toHaveValue('Notes en cours de saisie');
  await expect(page).toHaveURL(`/invoices/${invoice.id}`);
  await expect(page.locator('[aria-current="step"]')).toHaveText('Envoyée');
  await expect(page.getByRole('button', { name: /Voir la pièce jointe/ })).toHaveCount(4);
  await expect(
    page.getByRole('button', { name: 'Envoyer par courriel', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Action', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Envoyer par courriel' })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: 'Envoyer un rappel' })).toBeDisabled();
  expect(calls).toEqual([
    `GET ${endpoint}/pdf`,
    `GET ${endpoint}/attachments/${missingAttachment.id}/download`,
  ]);
  expect(external).toEqual([]);
});

test('récapitule la sélection avant le premier envoi et revient au brouillon', async ({ page }) => {
  const { calls, sends, endpoint } = await openInvoice(page, { workTickets: true });
  await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
  const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
  const summary = composer.getByRole('region', { name: 'Récapitulatif avant envoi' });
  await expect(composer.getByLabel('À', { exact: true })).toHaveValue('initial@example.test');
  for (const value of [
    'Transport fictif',
    'Chantier des Pins',
    'initial@example.test',
    '114,97',
    '2 sur 2',
    'Attendus : 2 · Joints : 1',
    'bon-fictif.pdf',
    'plan.pdf',
  ]) {
    await expect(summary).toContainText(value);
  }
  await expect(composer.getByRole('status')).toContainText('Il manque 1 bon');
  await composer.getByLabel('À', { exact: true }).fill('comptes-payables@example.test');
  await composer.getByLabel('Joindre bon-fictif.pdf').uncheck();
  const checkSelection = async () => {
    await expect(summary).toContainText('comptes-payables@example.test');
    await expect(summary).not.toContainText('initial@example.test');
    await expect(summary).not.toContainText('bon-fictif.pdf');
    await expect(summary).toContainText('facture-8.pdf, plan.pdf');
    await expect(summary).toContainText('Attendus : 2 · Joints : 0');
    await expect(composer.getByRole('status')).toContainText('Il manque 2 bons');
  };
  await checkSelection();
  await composer.getByRole('button', { name: /Voir le PDF/ }).click();
  const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
  await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await checkSelection();
  await composer.getByRole('button', { name: 'Revenir au brouillon' }).click();
  await expect(composer).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Brouillon', exact: true })).toBeVisible();
  expect(calls).toEqual([`GET ${endpoint}/first-send-pdf`]);
  expect(sends).toEqual([]);
});

for (const custom of [false, true]) {
  test(`brouillon périmé sans aperçu — message ${custom ? 'personnalisé' : 'proposé'}`, async ({
    page,
  }) => {
    const { calls, endpoint, sends } = await openInvoice(page, { staleDraft: true });
    await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
    const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
    const body = composer.locator('textarea');
    const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
    await composer.getByLabel('À', { exact: true }).fill('test@example.invalid');
    await composer.getByLabel('Objet').fill('Objet choisi');
    const original = 'Texte libre 114,97 $';
    if (custom) await body.fill(original);
    await send.click();
    await expect(composer.getByRole('alert')).toContainText('Le brouillon a changé');
    await expect(composer.getByRole('region', { name: /Récapitulatif/ })).toContainText('229,95');
    await expect(body).toHaveValue(custom ? original : /229,95/);
    await expect(send).toBeDisabled();
    const check = composer.getByRole('checkbox', { name: /J’ai vérifié le récapitulatif/ });
    await check.check();
    if (custom) {
      await body.fill('Texte libre révisé');
      await expect(send).toBeDisabled();
      await check.check();
    }
    const reviewed = await body.inputValue();
    expect(sends).toEqual([expect.objectContaining({ expectedFirstSendUpdatedAt: invoice.updatedAt })]);
    await send.click();
    await expect(composer).toBeHidden();
    expect(calls).toEqual([`POST ${endpoint}/send`, `POST ${endpoint}/send`]);
    expect(sends[1]).toMatchObject({
      expectedFirstSendUpdatedAt: '2026-12-08T18:00:00.000Z',
      to: 'test@example.invalid',
      subject: 'Objet choisi',
      body: reviewed,
    });
  });

  test(`premier envoi sans aperçu après refus — message ${custom ? 'personnalisé' : 'proposé'}`, async ({
    page,
  }) => {
    const { calls, endpoint, sends } = await openInvoice(page, { changeTotal: true });
    await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
    const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
    const summary = composer.getByRole('region', { name: 'Récapitulatif avant envoi' });
    const body = composer.locator('textarea');
    const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
    await composer.getByLabel('À', { exact: true }).fill('test@example.invalid');
    await expect(summary).toContainText('114,97');
    await expect(body).toHaveValue(/114,97/);
    const original = 'Bonjour, voici la facture de 114,97 $.';
    if (custom) await body.fill(original);
    await send.click();
    await expect(composer.getByRole('alert')).toBeVisible();
    await expect(summary).toContainText('229,95');
    await expect(summary).toContainText('2027-01-07');
    const check = composer.getByRole('checkbox', { name: /J’ai vérifié le message.*229,95/ });
    if (custom) {
      await expect(body).toHaveValue(original);
      await expect(send).toBeDisabled();
      await check.check();
      await body.fill(original.replace('114,97', '229,95'));
      await expect(check).not.toBeChecked();
      await expect(send).toBeDisabled();
      await check.check();
    } else {
      await expect(check).toHaveCount(0);
    }
    await expect(body).toHaveValue(/229,95/);
    const reviewed = await body.inputValue();
    expect(sends).toHaveLength(1);
    await send.click();
    await expect(composer).toBeHidden();
    expect(calls).toEqual([`POST ${endpoint}/send`, `POST ${endpoint}/send`]);
    expect(sends[1]).toMatchObject({
      to: 'test@example.invalid',
      body: reviewed,
      expectedFirstSendDueDate: '2027-01-07T00:00:00.000Z',
      resend: false,
    });
    expect(sends[1]).not.toHaveProperty('firstSendPreview');
  });
}

test('le premier envoi exige de relire un aperçu périmé sans perdre la saisie', async ({
  page,
}) => {
  const { sends } = await openInvoice(page, { changeDue: true });
  const composer = await editComposer(page);
  const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
  const preview = async () => {
    await composer.getByRole('button', { name: /Voir le PDF/ }).click();
    const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
    await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
    await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  };
  await expect(composer).toContainText('Aperçu du brouillon');
  await expect(composer).toContainText('2027-01-07');
  await preview();
  await send.click();
  await expect(composer.getByRole('alert')).toContainText('Relisez le nouvel aperçu');
  await expect(send).toBeHidden();
  await preview();
  await expectEditedComposer(composer);
  await expect(composer).toContainText('2027-01-08');
  expect(sends).toHaveLength(1);
  await send.click();
  await expect(composer).toBeHidden();
  expect(sends).toEqual(
    ['a', 'b'].map((letter, index) =>
      expect.objectContaining({
        firstSendPreview: letter.repeat(64),
        expectedFirstSendDueDate: `2027-01-0${7 + index}T00:00:00.000Z`,
      }),
    ),
  );
});

for (const interruption of ['échec PDF.js', 'fermeture anticipée', 'montant concurrent']) {
  test(`premier envoi après 409 — ${interruption}`, async ({ page }) => {
    const { sends, endpoint } = await openInvoice(page, { changeDue: true });
    await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
    const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
    await composer.getByLabel('À', { exact: true }).fill('test@example.invalid');
    const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
    await send.click();
    await expect(composer.getByRole('alert')).toContainText('Relisez le nouvel aperçu');
    const open = composer.getByRole('button', { name: /Voir le PDF/ });
    const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
    const close = viewer.getByRole('button', { name: 'Fermer l’aperçu' });
    const summary = composer.getByRole('region', { name: 'Récapitulatif avant envoi' });
    const body = composer.locator('textarea');
    const serve = (version: string, total: number, bytes: Buffer) =>
      page.route(
        `**${endpoint}/first-send-pdf`,
        (route) =>
          route.fulfill({
            contentType: 'application/pdf',
            headers: {
              'X-First-Send-Preview': version.repeat(64),
              'X-First-Send-Total-Cents': String(total),
              'X-First-Send-Due-Date': '2027-01-08T00:00:00.000Z',
            },
            body: bytes,
          }),
        { times: 1 },
      );

    if (interruption !== 'montant concurrent') {
      const early = interruption === 'fermeture anticipée';
      if (early) {
        // Suspendre la lecture du blob déjà reçu, puis la terminer après fermeture.
        await page.evaluate(() => {
          const read = Blob.prototype.arrayBuffer;
          Blob.prototype.arrayBuffer = async function () {
            Blob.prototype.arrayBuffer = read;
            document.body.dataset.reading = 'yes';
            await new Promise((resolve) =>
              window.addEventListener('resume-pdf', resolve, { once: true }),
            );
            return read.call(this);
          };
        });
      }
      await serve('c', 34500, early ? pdf : Buffer.from('%PDF-1.7 invalide'));
      await open.click();
      if (early) await expect(page.locator('body')).toHaveAttribute('data-reading', 'yes');
      else await expect(viewer.getByRole('alert')).toBeVisible();
      await close.click();
      if (early) await page.evaluate(() => window.dispatchEvent(new Event('resume-pdf')));
      await expect(send).toBeHidden();
      await expect(body).toHaveValue(/114,97/);
      await expect(summary).toContainText('114,97');
    }

    await serve('d', 22995, pdf);
    await open.click();
    await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
    await close.click();
    await expect(body).toHaveValue(/229,95/);
    await expect(summary).toContainText('229,95');
    expect(sends).toHaveLength(1);
    await send.click();
    await expect(composer).toBeHidden();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({
      firstSendPreview: 'd'.repeat(64),
      body: expect.stringMatching(/229,95/),
    });
  });
}

test('le renvoi transmet la version du PDF consulté dans le composeur', async ({ page }) => {
  const { calls, endpoint, sends } = await openInvoice(page, { sent: true });
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir le PDF/ }).click();
  const viewer = page.getByRole('dialog', { name: 'facture-FAC-FICTIVE-34.pdf' });
  await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  expect(calls).toEqual([`GET ${endpoint}/resend-pdf`]);
  expect(sends).toEqual([]);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();
  expect(sends).toEqual([expect.objectContaining({ resend: true, resendPreview: 'a'.repeat(64) })]);
});

for (const custom of [false, true]) {
  test(`reprend le renvoi après changement du total avec un message ${custom ? 'personnalisé' : 'proposé'}`, async ({
    page,
  }) => {
    const { sends } = await openInvoice(page, { sent: true, changeTotal: true });
    await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
    const composer = page.getByRole('dialog', { name: 'Composer le courriel' });
    const body = composer.locator('textarea');
    const send = composer.getByRole('button', { name: 'Envoyer', exact: true });
    const preview = async () => {
      await composer.getByRole('button', { name: /Voir le PDF/ }).click();
      const viewer = page.getByRole('dialog', { name: 'facture-FAC-FICTIVE-34.pdf' });
      await expectCanvasColor(viewer.getByRole('img', { name: 'Page 1 du PDF' }), 0);
      await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
    };
    await composer.getByLabel('À', { exact: true }).fill('test@example.invalid');
    await expect(body).toHaveValue(/114,97/);
    const personalized = 'Bonjour, notre facture de 114,97 $ est jointe.';
    if (custom) await body.fill(personalized);
    await preview();
    await send.click();
    await expect(composer.getByRole('alert')).toContainText('Le PDF a changé');
    await expect(send).toBeHidden();
    await expect(body).toHaveValue(custom ? personalized : /229,95/);
    await preview();
    expect(sends).toHaveLength(1);
    const check = composer.getByRole('checkbox', { name: /J’ai vérifié le message.*229,95/ });
    if (custom) {
      await expect(body).toHaveValue(personalized);
      await expect(send).toBeDisabled();
      await check.check();
      await body.fill(personalized.replace('114,97', '229,95'));
      await expect(check).not.toBeChecked();
      await expect(send).toBeDisabled();
      await check.check();
    } else {
      await expect(check).toHaveCount(0);
    }
    await expect(body).toHaveValue(/229,95/);
    await send.click();
    await expect(composer).toBeHidden();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({
      body: expect.stringMatching(/229,95/),
      resendPreview: 'b'.repeat(64),
    });
  });
}

test('ouvre et agrandit le PDF de la facture depuis le composeur', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page);
  const composer = await editComposer(page);
  await expect(composer.getByRole('region')).toContainText('Nombre non vérifiable');
  await expect(composer.getByRole('status')).toContainText('ne permettent pas de vérifier');
  await expect(composer.getByRole('button', { name: 'Imprimer' })).toHaveCount(0);
  const trigger = composer.getByRole('button', { name: /Voir le PDF.*facture-8.pdf/ });
  await trigger.click();
  const viewer = page.getByRole('dialog', { name: 'facture-8.pdf' });
  const canvas = viewer.getByRole('img', { name: 'Page 1 du PDF' });
  await expectCanvasColor(canvas, 0);
  await expectZoom(viewer, canvas);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(trigger).toBeFocused();
  await expectEditedComposer(composer);
  expect(calls).toEqual([`GET ${endpoint}/first-send-pdf`]);
  expect(external).toEqual([]);
});

test('ouvre le bon PDF décoché, affiche ses pages et conserve la sélection', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, { includeScans: true });
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir la pièce jointe.*bon-fictif.pdf/ }).click();
  const viewer = page.getByRole('dialog', { name: pdfAttachment.fileName });
  const first = viewer.getByRole('img', { name: 'Page 1 du PDF' });
  await expectCanvasColor(first, 1);
  await expectZoom(viewer, first);
  await viewer.getByRole('button', { name: 'Page suivante' }).click();
  await expect(viewer.getByLabel('Page du PDF')).toHaveText('2 / 2');
  await expectCanvasColor(viewer.getByRole('img', { name: 'Page 2 du PDF' }), 2);
  await viewer.getByRole('button', { name: 'Page précédente' }).click();
  await expectCanvasColor(first, 1);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  await expect(composer.getByRole('checkbox', { name: /bon-camion-b.png/ })).toBeChecked();
  expect(calls).toEqual([`GET ${endpoint}/attachments/${pdfAttachment.id}/download`]);
  expect(external).toEqual([]);
});

test('ouvre et agrandit le bon image à partir du composeur', async ({ page }) => {
  const { calls, endpoint, external } = await openInvoice(page, { includeScans: true });
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: /Voir la pièce jointe.*bon-camion-b.png/ }).click();
  const viewer = page.getByRole('dialog', { name: imageAttachment.fileName });
  const image = viewer.getByRole('img', { name: imageAttachment.fileName });
  await expectImageBytes(image, workOrderImage);
  const desktopWidth = await image.evaluate((element) => element.getBoundingClientRect().width);
  await page.setViewportSize({ width: 390, height: 740 });
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeLessThan(desktopWidth);
  await expectZoom(viewer, image);
  await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
  await expectEditedComposer(composer);
  await expect(composer.getByRole('checkbox', { name: /bon-camion-b.png/ })).toBeChecked();
  expect(calls).toEqual([`GET ${endpoint}/attachments/${imageAttachment.id}/download`]);
  expect(external).toEqual([]);
});

test('explique l’indisponibilité d’un bon et de la facture sans perdre le brouillon', async ({
  page,
}) => {
  const { calls, endpoint, external } = await openInvoice(page, {
    includeScans: true,
    pdfStatus: 503,
  });
  const composer = await editComposer(page);
  for (const [name, button] of [
    [missingAttachment.fileName, `Voir la pièce jointe : ${missingAttachment.fileName}`],
    ['facture-8.pdf', 'Voir le PDF : facture-8.pdf'],
  ] as const) {
    await test.step(`vérifier le message pour ${name}`, async () => {
      await composer.getByRole('button', { name: button, exact: true }).click();
      const viewer = page.getByRole('dialog', { name });
      await expect(viewer.getByRole('alert')).toContainText(
        'Cette pièce jointe ne peut pas être affichée',
      );
      await expect(viewer.getByText('Emplacement interne fictif')).toBeHidden();
      await viewer.getByRole('button', { name: 'Fermer l’aperçu' }).click();
      await expectEditedComposer(composer);
      await expect(composer.getByRole('checkbox', { name: /bon-introuvable.pdf/ })).toBeChecked();
    });
  }
  await composer.getByRole('button', { name: 'Annuler' }).click();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  expect(calls).toEqual([
    `GET ${endpoint}/attachments/${missingAttachment.id}/download`,
    `GET ${endpoint}/first-send-pdf`,
  ]);
  expect(external).toEqual([]);
});

test('demande l’impression du PDF seul et conserve le statut après fermeture', async ({ page }) => {
  await page.context().addInitScript(() => {
    // Observer le document ciblé au lieu d’ouvrir une boîte native dans le test headless.
    const prototype = HTMLIFrameElement.prototype;
    const { get } = Object.getOwnPropertyDescriptor(prototype, 'contentWindow')!;
    Object.defineProperty(prototype, 'contentWindow', {
      get(this: HTMLIFrameElement) {
        const child = get!.call(this) as Window | null;
        if (child && this.contentDocument?.contentType === 'application/pdf') {
          child.print = () => {
            this.dataset.printedType = this.contentDocument?.contentType;
          };
        }
        return child;
      },
    });
  });
  const { calls, endpoint } = await openInvoice(page);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Imprimer' }).click();
  const viewer = await popup;
  await expectOriginalPdf(viewer);
  await expect(viewer.locator('iframe')).toHaveAttribute('data-printed-type', 'application/pdf');
  await viewer.close();

  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  await expect(page.getByText('bon-fictif.pdf')).toBeVisible();
  expect(calls).toEqual([`GET ${endpoint}/pdf`]);
});

test('permet l’envoi explicite simulé sans ouvrir d’aperçu', async ({ page }) => {
  const { calls, sends } = await openInvoice(page);
  const composer = await editComposer(page);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();
  expect(calls).not.toContain(`GET /api/invoices/${invoice.id}/first-send-pdf`);
  expect(sends).toEqual([
    {
      to: 'destinataire@example.invalid',
      subject: 'Objet corrigé',
      body: 'Message corrigé',
      attachmentIds: [],
      resend: false,
      expectedFirstSendUpdatedAt: invoice.updatedAt,
      expectedFirstSendDueDate: '2027-01-07T00:00:00.000Z',
    },
  ]);
});
