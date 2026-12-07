// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Client, Contact, Invoice } from '@facturation/core';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../components/Confirm';
import { ToastProvider } from '../components/Toast';
import { InvoiceDetailPage } from './InvoiceDetailPage';

const timestamp = '2026-12-07T14:00:00Z';
const client: Client = {
  id: 'client-fictif',
  type: 'COMPANY',
  companyName: 'Client fictif',
  email: 'bureau@example.invalid',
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
  createdAt: timestamp,
  updatedAt: timestamp,
};
const contact: Contact = {
  id: 'contact-fictif',
  companyId: client.id,
  name: 'Contact initial',
  email: 'initial@example.invalid',
  phone: null,
  title: null,
  isBillingContact: true,
  notes: null,
  archivedAt: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const newContact: Contact = {
  ...contact,
  id: 'contact-fictif-actualise',
  name: 'Contact actualisé',
  email: 'actualise@example.invalid',
};
const attachmentName = 'bon-fictif.pdf';
const invoice: Invoice = {
  id: 'facture-fictive',
  number: 1,
  reference: 'FAC-FICTIVE',
  sequenceYear: 2026,
  sequenceNo: 1,
  status: 'ENVOYEE',
  editable: true,
  clientId: client.id,
  client,
  projectId: null,
  billingContactId: contact.id,
  billingContact: contact,
  issueDate: timestamp,
  dueDate: null,
  notes: null,
  archivedAt: null,
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 1000,
  gstCents: 50,
  qstCents: 100,
  totalCents: 1150,
  lines: [],
  attachments: [
    {
      id: 'bon-fictif',
      invoiceId: 'facture-fictive',
      fileName: attachmentName,
      mimeType: 'application/pdf',
      sizeBytes: 100,
      createdAt: timestamp,
    },
  ],
  createdAt: timestamp,
  updatedAt: timestamp,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('garde les composeurs fermés jusqu’au retour en lecture avec le contact enregistré', async () => {
  const invoicePath = `/invoices/${invoice.id}`;
  const edits: unknown[] = [];
  let resolveSave: ((response: Response) => void) | undefined;
  const responses = new Map<string, unknown>([
    [`/api${invoicePath}`, invoice],
    ['/api/clients', { items: [client] }],
    ['/api/contacts', [contact, newContact]],
    ['/api/projects', []],
    ['/api/products/active', []],
  ]);
  const fakeFetch = vi.fn(async (url: string, options: RequestInit) => {
    const path = new URL(url, 'https://exemple.invalid').pathname;
    if (options.method === 'PATCH' && path === `/api${invoicePath}`) {
      edits.push(JSON.parse(String(options.body)));
      return new Promise<Response>((resolve) => {
        resolveSave = resolve;
      });
    }
    if ((options.method && options.method !== 'GET') || !responses.has(path)) {
      throw new Error(`Requête inattendue dans le test : ${options.method ?? 'GET'} ${path}`);
    }
    return Response.json(responses.get(path));
  });
  vi.stubGlobal('fetch', fakeFetch);

  const finishSave = async (response: Response): Promise<void> => {
    const resolve = resolveSave;
    if (!resolve) throw new Error('Aucune sauvegarde simulée en cours');
    resolveSave = undefined;
    await act(async () => resolve(response));
  };

  render(
    <MemoryRouter initialEntries={[invoicePath]}>
      <ToastProvider>
        <ConfirmProvider>
          <Routes>
            <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
          </Routes>
        </ConfirmProvider>
      </ToastProvider>
    </MemoryRouter>,
  );

  const toolbarSend = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Envoyer par courriel',
  });
  const actions = screen.getByRole('button', { name: 'Action' });
  const menuItem = (name: string) =>
    within(screen.getByRole('menu')).getByRole<HTMLButtonElement>('menuitem', { name });
  const expectEmailActionsDisabled = () => {
    fireEvent.click(actions);
    const menuSend = menuItem('Envoyer par courriel');
    const menuRemind = menuItem('Envoyer un rappel');
    expect(menuItem('Enregistrer un paiement').disabled).toBe(false);
    expect(menuItem('Annuler la facture').disabled).toBe(false);
    for (const control of [toolbarSend, menuSend, menuRemind]) {
      expect(control.disabled).toBe(true);
      fireEvent.click(control);
    }
    expect(screen.queryByRole('dialog', { name: /Composer/ })).toBeNull();
    fireEvent.click(actions);
  };

  fireEvent.click(screen.getByRole('button', { name: 'Modifier' }));
  const billingContact = await screen.findByLabelText<HTMLSelectElement>('Contact de facturation');
  await screen.findByRole('option', { name: newContact.name });
  fireEvent.change(billingContact, { target: { value: newContact.id } });
  const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes');
  const updatedNotes = 'Notes fictives à conserver';
  fireEvent.change(notes, { target: { value: updatedNotes } });
  expectEmailActionsDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Enregistrement…' }).disabled).toBe(
    true,
  );
  expectEmailActionsDisabled();
  await finishSave(Response.json({ message: 'Échec fictif' }, { status: 503 }));
  expect(screen.getByRole('alert').textContent).toContain('Réessayez dans quelques instants.');
  expect(notes.value).toBe(updatedNotes);
  expect(billingContact.value).toBe(newContact.id);
  expect(screen.getByText(attachmentName)).toBeDefined();
  expectEmailActionsDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
  expectEmailActionsDisabled();
  const savedInvoice = {
    ...invoice,
    billingContactId: newContact.id,
    billingContact: newContact,
    notes: updatedNotes,
  };
  await finishSave(Response.json(savedInvoice));
  expect(screen.getByRole('heading', { name: invoice.reference ?? '' })).toBeDefined();
  expect(screen.getByText(newContact.name)).toBeDefined();
  expect(screen.getByText(updatedNotes)).toBeDefined();
  expect(screen.getByText(attachmentName)).toBeDefined();
  expect(screen.queryByRole('dialog', { name: /Composer/ })).toBeNull();
  const expectedEdit = {
    billingContactId: newContact.id,
    notes: updatedNotes,
  };
  expect(edits).toEqual([expectedEdit, expectedEdit]);

  const expectSavedRecipient = (button: HTMLButtonElement, title: string) => {
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    const dialog = within(screen.getByRole('dialog', { name: title }));
    expect(dialog.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(
      newContact.email,
    );
    fireEvent.click(dialog.getByRole('button', { name: 'Annuler' }));
  };
  expectSavedRecipient(toolbarSend, 'Composer le courriel');
  fireEvent.click(actions);
  expectSavedRecipient(menuItem('Envoyer par courriel'), 'Composer le courriel');
  fireEvent.click(actions);
  expectSavedRecipient(menuItem('Envoyer un rappel'), 'Composer le rappel');
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});
