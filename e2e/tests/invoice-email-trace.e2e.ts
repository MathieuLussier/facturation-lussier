import { expect, test, type Page } from '@playwright/test';
import type { Invoice } from '@facturation/core';
import { mockBrowserResume, MOCK_RESUME_PROOF } from './helpers';

const invoicePath = '/invoices/fiction';
const successTime = '2026-12-04T14:00:00.000Z';
const failureTime = '2026-12-04T14:15:00.000Z';
const internalDetail = 'Détail interne fictif de l’envoi';
const serverMessage = 'Le serveur ne confirme pas l’envoi. Vérifiez son état avant de réessayer.';

const draft: Invoice = {
  id: 'fiction',
  number: 1,
  reference: null,
  sequenceYear: null,
  sequenceNo: null,
  status: 'BROUILLON',
  clientId: 'client-fictif',
  projectId: null,
  billingContactId: null,
  issueDate: '2026-12-04T00:00:00.000Z',
  dueDate: '2030-01-20T00:00:00.000Z',
  notes: null,
  archivedAt: null,
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 10000,
  gstCents: 500,
  qstCents: 998,
  totalCents: 11498,
  lines: [
    { id: 'transport', description: 'Transport', quantity: 1, unitPriceCents: 10000, amountCents: 10000 },
  ],
  attachments: [
    {
      id: 'piece-fictive',
      invoiceId: 'fiction',
      fileName: 'note-fictive.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 200,
      createdAt: successTime,
    },
  ],
  emailTrace: null,
  createdAt: successTime,
  updatedAt: successTime,
};

async function mockInvoiceApi(
  page: Page,
  outcomes: Array<'SUCCEEDED' | 'FAILED' | 'UNCONFIRMED' | 'BLOCKED'>,
  initialInvoice: Invoice = draft,
) {
  await mockBrowserResume(page.context(), test.info().project.use.baseURL!);
  let invoice = { ...initialInvoice };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/refresh') {
      return route.fulfill({ json: { accessToken: 'jeton-fictif', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
    }
    if (path === '/api/issuer') return route.fulfill({ status: 204 });
    if (path === '/api/auth/me') {
      return route.fulfill({
        json: { email: 'web@example.test', name: 'Web fictif', role: 'MEMBER' },
      });
    }
    if (path === `/api${invoicePath}` && route.request().method() === 'GET') {
      return route.fulfill({
        json: {
          editable: true,
          client: { id: invoice.clientId, companyName: 'Client fictif', email: null },
          ...invoice,
        },
      });
    }
    if (path === `/api${invoicePath}/send` && route.request().method() === 'POST') {
      const outcome = outcomes.shift();
      if (!outcome) return route.fulfill({ status: 500 });
      const { to, subject } = route.request().postDataJSON();
      const succeeded = outcome === 'SUCCEEDED';
      const blocked = outcome === 'UNCONFIRMED' || outcome === 'BLOCKED';
      invoice = {
        ...invoice,
        emailNeedsVerification: outcome === 'UNCONFIRMED',
        emailSendBlocked: blocked,
        reservedReference: blocked ? 'FAC-2026-0001' : null,
        ...(succeeded && { status: 'ENVOYEE', reference: 'FAC-2026-0001' }),
        emailTrace: {
          attemptedAt: succeeded ? successTime : failureTime,
          recipients: [to],
          subject,
          outcome: succeeded ? 'SUCCEEDED' : 'FAILED',
          errorMessage: succeeded ? null : internalDetail,
          lastSuccessAt: succeeded ? successTime : (invoice.emailTrace?.lastSuccessAt ?? null),
        },
      };
      return succeeded
        ? route.fulfill({ status: 201, json: { sent: true, newStatus: 'ENVOYEE' } })
        : route.fulfill({ status: 503, json: { message: internalDetail } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(invoicePath);
  return () => invoice;
}

async function compose(page: Page, to: string, subject: string) {
  await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
  const dialog = page.getByRole('dialog', { name: 'Composer le courriel' });
  await dialog.getByLabel('À', { exact: true }).fill(to);
  await dialog.getByLabel('Objet').fill(subject);
  return dialog;
}

for (const mode of ['send', 'remind'] as const) {
  test(`affiche un expéditeur neutre dans le composeur (${mode})`, async ({ page }) => {
    const companyName = 'Carrière du Nord';
    const email = 'client@example.test';
    const client: NonNullable<Invoice['client']> = {
      id: draft.clientId,
      type: 'COMPANY',
      companyName,
      email,
      phone: null,
      addressLine: null,
      city: null,
      province: null,
      postalCode: null,
      country: null,
      neq: null,
      contactName: null,
      notes: null,
      archivedAt: null,
      createdAt: successTime,
      updatedAt: successTime,
    };
    await mockInvoiceApi(page, [], {
      ...draft,
      client,
      ...(mode === 'remind' && { status: 'ENVOYEE', reference: 'FAC-2026-0001' }),
    });

    if (mode === 'remind') {
      await page.getByRole('button', { name: 'Action', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Envoyer un rappel' }).click();
    } else {
      await page.getByRole('button', { name: 'Envoyer par courriel' }).click();
    }

    const dialog = page.getByRole('dialog', {
      name: mode === 'send' ? 'Composer le courriel' : 'Composer le rappel',
    });
    const sender = dialog.getByText('De', { exact: true }).locator('..');
    await expect(sender).toContainText('Expéditeur configuré');
    await expect(sender).not.toContainText(companyName);
    await expect(dialog.getByLabel('À', { exact: true })).toHaveValue(email);
    await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
    await expect(dialog).toBeHidden();
  });
}

test('un refus avant transport conserve le brouillon et la saisie sans créer de référence', async ({ page }) => {
  await mockInvoiceApi(page, []);
  let sends = 0;
  await page.route(`**/api${invoicePath}/send`, (route) => {
    sends++;
    return route.fulfill({
      status: 503,
      json: { code: 'INVOICE_EMAIL_NOT_ATTEMPTED', message: internalDetail },
    });
  });
  const dialog = await compose(page, 'fiction@example.test', 'Objet à conserver');
  await dialog.locator('#send-body').fill('Corps à conserver');
  await dialog.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Envoi indisponible. Aucun courriel n’a été envoyé lors de cette tentative.',
  );
  await expect(dialog.getByLabel('À', { exact: true })).toHaveValue('fiction@example.test');
  await expect(dialog.getByLabel('Objet')).toHaveValue('Objet à conserver');
  await expect(dialog.locator('#send-body')).toHaveValue('Corps à conserver');
  await expect(page.getByText(internalDetail)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await page.reload();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
  await expect(page.getByText('Référence réservée')).toHaveCount(0);
  await expect(page.getByText('Référence', { exact: true }).locator('..')).toContainText('—');
  expect(sends).toBe(1);
});

const neutralWarning = 'Vérification requise, aucun nouvel envoi possible';

for (const outcome of ['UNCONFIRMED', 'BLOCKED'] as const) {
  const warning = outcome === 'UNCONFIRMED' ? 'Envoi à vérifier' : neutralWarning;
  test(`conserve « ${warning} » sans renvoyer à l’actualisation`, async ({ page }) => {
    let sends = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === `/api${invoicePath}/send`)
        sends++;
    });
    await mockInvoiceApi(page, [outcome]);
    const dialog = await compose(page, 'incertain@example.test', 'Essai fictif');
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    await send.click();
    await expect(dialog.getByRole('alert')).toHaveText(warning);
    await expect(send).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Annuler' }).click();

    const alert = page.getByRole('alert').filter({ hasText: warning });
    await expect(alert).toBeVisible();
    await page.reload();
    await expect(alert).toBeVisible();
    if (outcome === 'UNCONFIRMED') {
      await expect(alert).toContainText('Le numéro reste réservé');
    } else {
      await expect(page.getByText('Envoi à vérifier')).toHaveCount(0);
    }
    await expect(page.locator('[aria-current="step"]')).toHaveText('Brouillon');
    await expect(page.getByText('Référence réservée').locator('..')).toContainText('FAC-2026-0001');
    await expect(page.getByText('Référence', { exact: true }).locator('..')).toContainText('—');
    await expect(page.getByRole('button', { name: 'Envoyer par courriel' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Envoyer par courriel' })).toHaveCount(0);
    expect(sends).toBe(1);
  });
}

test('la référence seule ne bloque pas la finalisation d’une acceptation', async ({ page }) => {
  await mockInvoiceApi(page, ['SUCCEEDED'], {
    ...draft,
    emailNeedsVerification: false,
    emailSendBlocked: false,
    reservedReference: 'FAC-2026-0001',
  });
  await expect(page.getByText('Référence réservée')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  const dialog = await compose(page, 'reprise@example.test', 'Reprise');
  await dialog.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[aria-current="step"]')).toHaveText('Envoyée');
  await expect(page.getByText('Référence', { exact: true }).locator('..')).toContainText('FAC-2026-0001');
});

test('actualise le dernier essai après un rejet et conserve la saisie du composeur', async ({
  page,
}) => {
  await mockInvoiceApi(page, ['FAILED']);
  const trace = page.getByRole('region', { name: 'Dernier essai d’envoi par courriel' });
  await expect(trace).toContainText('Aucun essai d’envoi enregistré.');
  const dialog = await compose(page, 'rejet@example.test', 'Sujet fictif rejeté');
  await dialog.locator('#send-body').fill('Message fictif à conserver');
  const attachment = dialog.getByRole('checkbox', { name: /note-fictive.pdf/ });
  await attachment.uncheck();
  // Garder la réponse fictive en attente pour observer le bouton pendant la requête.
  let sendRequests = 0;
  let finishRequest!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishRequest = resolve;
  });
  await page.route(`**/api${invoicePath}/send`, async (route) => {
    sendRequests++;
    await pending;
    await route.fallback();
  });
  try {
    await dialog.getByRole('button', { name: 'Envoyer', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Envoi…' })).toBeDisabled();
  } finally {
    finishRequest();
  }
  await expect(dialog.getByRole('alert')).toHaveText(serverMessage);
  await expect(dialog.getByRole('button', { name: 'Envoyer', exact: true })).toBeEnabled();
  await expect(
    trace.getByText('Envoi non confirmé. Vérifiez avant de renvoyer.', { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByLabel('À', { exact: true })).toHaveValue('rejet@example.test');
  await expect(dialog.getByLabel('Objet')).toHaveValue('Sujet fictif rejeté');
  await expect(dialog.locator('#send-body')).toHaveValue('Message fictif à conserver');
  const summary = dialog.getByRole('region', { name: 'Récapitulatif avant envoi' });
  await expect(summary).toContainText('rejet@example.test');
  await expect(summary).not.toContainText('note-fictive.pdf');
  await expect(attachment).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Annuler' }).click();

  await expect(page.getByRole('heading', { name: 'Brouillon' })).toBeVisible();
  await expect(trace).toContainText('rejet@example.test');
  await expect(trace).toContainText('Sujet fictif rejeté');
  await expect(page.getByText(internalDetail)).toBeHidden();
  await expect(trace.locator('time')).toHaveAttribute('datetime', failureTime);
  await expect(trace).not.toContainText('Dernier envoi réussi');
  await expect(page.getByText('Envoi à vérifier')).toHaveCount(0);
  expect(sendRequests).toBe(1);
});

for (const keepSelected of [true, false]) {
  test(`après retrait du bon, le prochain clic envoie ${keepSelected ? 'la pièce cochée' : 'une liste vide'}`, async ({
    page,
  }) => {
    const removed = draft.attachments![0];
    const plan = { ...removed, id: 'plan', fileName: 'plan.pdf' };
    const currentInvoice = await mockInvoiceApi(page, ['FAILED', 'SUCCEEDED'], {
      ...draft,
      attachments: [removed, plan],
      lines: [
        {
          id: 'ligne',
          description: 'Transport fictif',
          quantity: 1,
          unitPriceCents: 10000,
          amountCents: 10000,
          workTicket: { truck: 'A', workDate: '2026-12-04', attachmentId: removed.id },
        },
      ],
    });
    const recipient = 'relecture@example.test';
    const dialog = await compose(page, recipient, 'Essai fictif');
    const requests: Array<{ attachmentIds: string[]; to: string }> = [];
    await page.route(`**/api${invoicePath}/send`, async (route) => {
      requests.push(route.request().postDataJSON());
      currentInvoice().attachments = [plan];
      await route.fallback();
    });
    const checkbox = dialog.getByRole('checkbox', { name: 'Joindre plan.pdf' });
    await checkbox.setChecked(keepSelected);
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    await send.click();
    await expect(dialog.getByRole('alert')).toHaveText(serverMessage);
    await expect(dialog.getByRole('status')).toContainText('Il manque 1 bon');
    const summary = dialog.getByRole('region', { name: 'Récapitulatif avant envoi' });
    await expect(summary).toContainText(recipient);
    await expect(summary).not.toContainText(removed.fileName);
    await expect(checkbox).toBeChecked({ checked: keepSelected });
    const remaining = keepSelected ? [plan.id] : [];
    expect(requests).toHaveLength(1);
    expect(requests[0].attachmentIds).toEqual([removed.id, ...remaining]);
    const confirmation = page.waitForEvent('dialog').then(async (prompt) => {
      const message = prompt.message();
      await prompt.accept();
      return message;
    });
    await send.click();
    expect(await confirmation).toContain('Il manque 1 bon');
    await expect(dialog).toBeHidden();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ to: recipient, attachmentIds: remaining });
  });
}

test('affiche le succès puis distingue sa date de celle du nouvel échec', async ({ page }) => {
  await mockInvoiceApi(page, ['SUCCEEDED', 'FAILED']);
  const trace = page.getByRole('region', { name: 'Dernier essai d’envoi par courriel' });
  const first = await compose(page, 'succes@example.test', 'Sujet fictif accepté');
  await first.getByRole('button', { name: 'Envoyer', exact: true }).click();

  await expect(first).toBeHidden();
  await expect(page.getByRole('heading', { name: 'FAC-2026-0001' })).toBeVisible();
  await expect(trace).toContainText('Réussi');
  await expect(trace).toContainText('succes@example.test');
  await expect(trace).toContainText('Sujet fictif accepté');
  await expect(trace.locator('time')).toHaveAttribute('datetime', successTime);

  const second = await compose(page, 'nouveau@example.test', 'Sujet fictif en échec');
  await second.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(second.getByRole('alert')).toHaveText(serverMessage);
  await second.getByRole('button', { name: 'Annuler' }).click();

  await expect(page.getByRole('heading', { name: 'FAC-2026-0001' })).toBeVisible();
  await expect(page.getByText('2030-01-20', { exact: true })).toBeVisible();
  await expect(
    trace.getByText('Envoi non confirmé. Vérifiez avant de renvoyer.', { exact: true }),
  ).toBeVisible();
  await expect(trace).toContainText('nouveau@example.test');
  await expect(trace).toContainText('Sujet fictif en échec');
  await expect(trace.getByText('Date et heure').locator('..').locator('time')).toHaveAttribute(
    'datetime',
    failureTime,
  );
  await expect(
    trace.getByText('Dernier envoi réussi').locator('..').locator('time'),
  ).toHaveAttribute('datetime', successTime);
});

for (const { name, status, message } of [
  {
    name: 'validation',
    status: 400,
    message: 'Vérifiez le destinataire, l’objet, le message et les pièces jointes.',
  },
  {
    name: 'réseau',
    status: null,
    message:
      'Connexion réseau indisponible. Rétablissez-la et vérifiez l’état de l’envoi avant de réessayer.',
  },
]) {
  test(`explique l’erreur d’envoi (${name}) sans perdre le brouillon`, async ({ page }) => {
    await mockInvoiceApi(page, []);
    await page.route(`**/api${invoicePath}/send`, (route) =>
      status === null
        ? route.abort('internetdisconnected')
        : route.fulfill({ status, json: { message: [internalDetail] } }),
    );
    const dialog = await compose(page, 'brouillon@example.test', 'Objet fictif');
    await dialog.locator('#send-body').fill('Message fictif');
    const attachment = dialog.getByRole('checkbox', { name: /note-fictive.pdf/ });
    await attachment.uncheck();
    await dialog.getByRole('button', { name: 'Envoyer', exact: true }).click();

    await expect(dialog.getByRole('alert')).toHaveText(message);
    await expect(page.getByText(internalDetail)).toBeHidden();
    await expect(dialog.getByLabel('À', { exact: true })).toHaveValue('brouillon@example.test');
    await expect(dialog.getByLabel('Objet')).toHaveValue('Objet fictif');
    await expect(dialog.locator('#send-body')).toHaveValue('Message fictif');
    await expect(attachment).not.toBeChecked();
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon' })).toBeVisible();
    await expect(page.getByText('note-fictive.pdf', { exact: true })).toBeVisible();
  });
}

test('relit le dernier rappel sans remplacer la trace de facture', async ({ page }) => {
  const invoice = await mockInvoiceApi(page, ['SUCCEEDED']);
  const first = await compose(page, 'client@example.test', 'Facture fictive');
  await first.getByRole('button', { name: 'Envoyer', exact: true }).click();
  const trace = page.getByRole('region', { name: 'Dernier essai d’envoi par courriel' });
  await expect(trace).toContainText('Facture fictive');
  await expect(trace.getByText('Dernier rappel envoyé')).toHaveCount(0);

  const reminderTime = '2026-12-05T16:00:00.000Z';
  let requests = 0;
  await page.route(`**/api${invoicePath}/remind`, (route) => {
    requests++;
    if (requests > 1) return route.fulfill({ status: 503, json: { message: internalDetail } });
    invoice().lastReminderSentAt = reminderTime;
    return route.fulfill({ status: 201, json: { sent: true } });
  });
  const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
  const openReminder = async () => {
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Envoyer un rappel' }).click();
    await dialog.getByLabel('À', { exact: true }).fill('client@example.test');
  };
  const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
  const close = dialog.getByRole('button', { name: 'Annuler' });
  await openReminder();
  await send.click();
  await expect(trace.getByText('Dernier rappel envoyé')).toBeVisible();
  await openReminder();
  await close.click();
  expect(requests).toBe(1);
  await openReminder();
  await send.click();
  await expect(dialog.getByRole('alert')).toHaveText(serverMessage);
  await close.click();
  await page.reload();
  await expect(trace).toContainText('Facture fictive');
  await expect(trace.getByText('Dernier rappel envoyé')).toBeVisible();
  await expect(trace.locator('time').first()).toHaveAttribute('datetime', successTime);
  await expect(trace.locator('time').last()).toHaveAttribute('datetime', reminderTime);
  expect(requests).toBe(2);
});

for (const cause of ['réponse perdue', 'refus non libéré', 'relecture impossible']) {
  test(`bloque le rappel jusqu’à la relecture de la garde (${cause})`, async ({ page }) => {
    const invoice = await mockInvoiceApi(page, [], {
      ...draft,
      status: 'ENVOYEE',
      reference: 'FAC-2026-0001',
      lastReminderSentAt: successTime,
    });
    let posts = 0;
    await page.route(`**/api${invoicePath}/remind`, (route) => {
      posts++;
      invoice().pendingReminder = { id: 'tentative-2', startedAt: failureTime };
      return cause === 'refus non libéré'
        ? route.fulfill({ status: 503, json: { code: 'INVOICE_REMINDER_REJECTED' } })
        : route.abort('failed');
    });
    const actions = page.getByRole('button', { name: 'Action', exact: true });
    const remind = page.getByRole('menuitem', { name: 'Envoyer un rappel' });
    await actions.click();
    await remind.click();
    const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
    await dialog.getByLabel('À', { exact: true }).fill('fiction@example.test');
    await dialog.locator('#send-body').fill('Message relu');
    if (cause === 'relecture impossible') {
      await page.route(`**/api${invoicePath}`, (route) => route.abort(), { times: 1 });
    }
    const read = page.waitForRequest(`**/api${invoicePath}`);
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    await send.click();
    expect((await read).method()).toBe('GET');
    await expect(dialog.getByRole('alert')).toContainText(
      cause === 'refus non libéré' ? 'Le relais a refusé' : 'Connexion réseau indisponible',
    );
    await expect(send).toHaveCount(0);
    await expect(dialog.locator('#send-body')).not.toBeEditable();
    await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Rappel à vérifier' })).toBeVisible();
    await actions.click();
    await expect(remind).toBeDisabled();
    await page.keyboard.press('Escape');
    if (cause === 'relecture impossible') {
      await page.getByRole('button', { name: 'Actualiser la facture' }).click();
    }
    await expect(page.getByRole('button', { name: 'Vérifier la tentative' })).toBeVisible();
    await expect(page.getByText('Dernier rappel envoyé').locator('..').locator('time'))
      .toHaveAttribute('datetime', successTime);
    expect(posts).toBe(1);
  });
}

for (const { code, message, accepted } of [
  {
    code: 'INVOICE_REMINDER_TRACE_UNCONFIRMED',
    message:
      'Rappel accepté par le relais. Enregistrement à vérifier. Ne le renvoyez pas avant vérification.',
    accepted: true,
  },
  {
    code: 'INVOICE_REMINDER_REJECTED',
    message: 'Le relais a refusé le rappel. Vérifiez le destinataire avant de réessayer.',
    accepted: false,
  },
  { code: 'INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED', message: serverMessage, accepted: false },
  { code: undefined, message: serverMessage, accepted: false },
]) {
  test(`rend visible le résultat du rappel (${code ?? 'indéterminé'})`, async ({ page }) => {
    await mockInvoiceApi(page, [], {
      ...draft,
      status: 'ENVOYEE',
      reference: 'FAC-2026-0001',
      lastReminderSentAt: successTime,
    });
    let requests = 0;
    await page.route(`**/api${invoicePath}/remind`, (route) => {
      requests++;
      return route.fulfill({ status: 503, json: { code, message: internalDetail } });
    });
    await page.getByRole('button', { name: 'Action', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Envoyer un rappel' }).click();
    const dialog = page.getByRole('dialog', { name: 'Composer le rappel' });
    const to = dialog.getByLabel('À', { exact: true });
    const subject = dialog.getByLabel('Objet');
    const body = dialog.locator('#send-body');
    const attachment = dialog.getByRole('checkbox', { name: /note-fictive.pdf/ });
    const send = dialog.getByRole('button', { name: 'Envoyer', exact: true });
    await to.fill('essai@example.test');
    await subject.fill('Rappel fictif');
    await body.fill('Message relu');
    await attachment.uncheck();
    await send.click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText(message);
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(to).toHaveValue('essai@example.test');
    await expect(subject).toHaveValue('Rappel fictif');
    await expect(body).toHaveValue('Message relu');
    await expect(attachment).not.toBeChecked();
    if (accepted || code === 'INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED') {
      await expect(dialog.getByText('Récapitulatif du rappel accepté')).toHaveCount(accepted ? 1 : 0);
      if (accepted) await expect(dialog.getByText('Récapitulatif du rappel accepté')).toBeVisible();
      await expect(send).toHaveCount(0);
      for (const field of [to, subject, body]) await expect(field).not.toBeEditable();
      await expect(attachment).toBeDisabled();
    } else {
      await expect(send).toBeEnabled();
    }
    await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await expect(
      page.getByText('Dernier rappel envoyé').locator('..').locator('time'),
    ).toHaveAttribute('datetime', successTime);
    expect(requests).toBe(1);
  });
}

test('la vérification du rappel survit au rechargement et ne déclenche aucun envoi', async ({ page }) => {
  const pendingReminder = { id: 'tentative-2', startedAt: failureTime };
  const invoice = await mockInvoiceApi(page, [], {
    ...draft,
    reference: 'FAC-2026-0001',
    status: 'ENVOYEE',
    lastReminderSentAt: successTime,
    pendingReminder,
  });
  const posts: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.startsWith('/api/invoices/')) posts.push(path);
  });
  const stale = `/api${invoicePath}/reminders/${pendingReminder.id}/verify`;
  const verify = `/api${invoicePath}/reminders/tentative-3/verify`;
  await page.route(`**${stale}`, (route) => route.fulfill({ status: 409 }));
  await page.route(`**${verify}`, (route) => {
    delete invoice().pendingReminder;
    return route.fulfill({ status: 204 });
  });
  const warning = page.getByRole('alert').filter({ hasText: 'Rappel à vérifier' });
  await expect(warning).toBeVisible();
  await page.reload();
  await expect(warning).toBeVisible();
  const actions = page.getByRole('button', { name: 'Action', exact: true });
  const remind = page.getByRole('menuitem', { name: 'Envoyer un rappel' });
  await actions.click();
  await expect(remind).toBeDisabled();
  await page.keyboard.press('Escape');
  const check = page.getByRole('button', { name: 'Vérifier la tentative' });
  await check.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Annuler' }).click();
  await expect(warning).toBeVisible();
  expect(posts).toEqual([]);

  // Une autre session vérifie T2 et laisse T3 en attente pendant la confirmation.
  const confirm = page.getByRole('button', { name: 'J’ai vérifié, autoriser la reprise' });
  const t2Warning = await warning.innerText();
  await check.click();
  invoice().pendingReminder = { id: 'tentative-3', startedAt: '2026-12-05T14:15:00.000Z' };
  await confirm.click();
  await expect(page.getByText(/Reprise non confirmée/)).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(warning).not.toHaveText(t2Warning, { useInnerText: true });
  expect(posts).toEqual([stale]);
  await actions.click();
  await expect(remind).toBeDisabled();
  await page.keyboard.press('Escape');

  await check.click();
  await confirm.click();
  await expect(warning).toBeHidden();
  await page.reload();
  await expect(page.getByText('Dernier rappel envoyé').locator('..').locator('time'))
    .toHaveAttribute('datetime', successTime);
  await actions.click();
  await expect(remind).toBeEnabled();
  await remind.click();
  await expect(page.getByRole('dialog', { name: 'Composer le rappel' })).toBeVisible();
  expect(posts).toEqual([stale, verify]);
});
