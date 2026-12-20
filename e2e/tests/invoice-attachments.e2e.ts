import { expect, test } from '@playwright/test';
import { draftInvoice } from './invoice-fixtures';
import { mockBrowserResume, MOCK_RESUME_PROOF } from './helpers';

const invoicePath = `/invoices/${draftInvoice.id}`;
const invoiceEndpoint = `/api${invoicePath}`;
const internalDetail = 'Détail interne fictif du téléversement';
const cases = [
  {
    status: 400,
    message:
      'Fichier invalide ou non pris en charge. Choisissez un fichier PDF, PNG ou JPEG lisible.',
  },
  {
    status: 503,
    message:
      'Le serveur ne confirme pas le téléversement. Rechargez la facture et vérifiez ses pièces jointes avant de réessayer.',
  },
];

for (const { status, message } of cases) {
  test(`affiche la consigne de téléversement pour HTTP ${status}`, async ({ page, baseURL }) => {
    await mockBrowserResume(page.context(), baseURL!);
    const origin = new URL(baseURL!).origin;
    const unexpectedRequests: string[] = [];
    await page.context().route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();

      const endpoint = `${request.method()} ${url.pathname}`;
      switch (endpoint) {
        case 'GET /api/invoices/notifications':
          return route.fulfill({ json: [] });
        case 'POST /api/auth/refresh':
          return route.fulfill({ json: { accessToken: 'test-token', expiresInSec: 3600, resumeProof: MOCK_RESUME_PROOF } });
        case 'GET /api/auth/me':
          return route.fulfill({
            json: {
              id: 'utilisateur-fictif',
              role: 'ADMIN',
              name: 'Test',
              email: 'test@example.invalid',
            },
          });
        case `GET ${invoiceEndpoint}`:
          return route.fulfill({ json: draftInvoice });
        case `POST ${invoiceEndpoint}/attachments`:
          return route.fulfill({ status, json: { message: internalDetail } });
        default:
          unexpectedRequests.push(endpoint);
          return route.abort();
      }
    });

    await page.goto(invoicePath);
    const draft = page.getByRole('heading', { name: 'Brouillon', exact: true });
    const existingAttachment = page.getByText('bon-fictif.pdf', { exact: true });
    await expect(draft).toBeVisible();
    await expect(existingAttachment).toBeVisible();

    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Ajouter un fichier' }).click(),
    ]);
    const response = page.waitForResponse(
      (result) =>
        new URL(result.url()).pathname === `${invoiceEndpoint}/attachments` &&
        result.request().method() === 'POST',
    );
    await chooser.setFiles({
      name: 'note-fictive.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Note fictive'),
    });

    expect((await response).status()).toBe(status);
    const notification = page.getByRole('status').and(page.getByText(message, { exact: true }));
    await expect(notification).toBeVisible();
    await expect(page.getByText(internalDetail)).toBeHidden();
    await expect(existingAttachment).toBeVisible();
    await expect(draft).toBeVisible();
    await expect(page).toHaveURL(invoicePath);
    expect(unexpectedRequests).toEqual([]);
  });
}
