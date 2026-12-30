// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Client, Contact, Invoice, Project } from '@facturation/core';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../components/Confirm';
import { ToastProvider } from '../components/Toast';
import { InvoiceDetailPage } from './InvoiceDetailPage';

const timestamp = '2026-12-07T14:00:00.000Z';
const savedTimestamp = '2026-12-07T14:01:00.000Z';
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
const project: Project = {
  id: 'chantier-fictif',
  companyId: client.id,
  name: 'Chantier fictif',
  status: 'ACTIF',
  notes: null,
  hourlyRateCents: 9500,
  doubleTripEnabled: false,
  doubleTripRateBps: null,
  archivedAt: null,
  billingContacts: [contact],
  createdAt: timestamp,
  updatedAt: timestamp,
};
const initialLine = {
  id: 'ligne-fictive',
  description: 'Prestation fictive',
  quantity: 1,
  unitPriceCents: 1000,
  amountCents: 1000,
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

const invoicePath = `/invoices/${invoice.id}`;
const apiInvoicePath = `/api${invoicePath}`;

function mockInvoiceApi(initial: Invoice, projects: Project[] = []) {
  const edits: unknown[] = [];
  let stored = initial;
  let settleSave: ((result: Response | Error) => void) | undefined;
  let nextRead: Promise<Response> | undefined;
  const responses = new Map<string, unknown>([
    ['/api/issuer', null],
    ['/api/clients', { items: [client] }],
    ['/api/contacts', [contact, newContact]],
    ['/api/projects', projects],
    ['/api/products/active', []],
  ]);
  const fakeFetch = vi.fn(async (url: string, options: RequestInit) => {
    const path = new URL(url, 'https://exemple.invalid').pathname;
    if (options.method === 'PATCH' && path === apiInvoicePath) {
      edits.push(JSON.parse(String(options.body)));
      return new Promise<Response>((resolve, reject) => {
        settleSave = (result) => {
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
      });
    }
    if (!options.method || options.method === 'GET') {
      if (path === apiInvoicePath) {
        const response = nextRead;
        nextRead = undefined;
        return response ?? Response.json(stored);
      }
      if (responses.has(path)) return Response.json(responses.get(path));
    }
    throw new Error(`Requête inattendue dans le test : ${options.method ?? 'GET'} ${path}`);
  });
  vi.stubGlobal('fetch', fakeFetch);

  const finishSave = async (result: Response | Error): Promise<void> => {
    const settle = settleSave;
    if (!settle) throw new Error('Aucune sauvegarde simulée en cours');
    settleSave = undefined;
    await act(async () => settle(result));
  };

  const deferNextRead = () => {
    let resolveRead!: (response: Response) => void;
    nextRead = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    return async (response: Response): Promise<void> => {
      await act(async () => resolveRead(response));
    };
  };

  return {
    fakeFetch,
    edits,
    finishSave,
    deferNextRead,
    setStored: (value: Invoice) => {
      stored = value;
    },
  };
}

function CurrentPath() {
  return <output aria-label="Adresse">{useLocation().pathname}</output>;
}

function renderInvoice(nextId?: string) {
  render(
    <MemoryRouter initialEntries={[invoicePath]}>
      <CurrentPath />
      {nextId && <Link to={`/invoices/${nextId}`}>Facture suivante</Link>}
      <ToastProvider>
        <ConfirmProvider>
          <Routes>
            <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
          </Routes>
        </ConfirmProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

const draft: Invoice = {
  ...invoice,
  status: 'BROUILLON',
  reference: null,
  projectId: project.id,
  project,
  billingContactId: null,
  billingContact: undefined,
  lines: [initialLine],
};

const recipientNotice = /Aucune adresse courriel valide à proposer/;
const noRecipient: Invoice = {
  ...draft,
  client: { ...client, email: null },
  project: { ...project, billingContacts: [] },
};

it.each<[string, Invoice]>([
  ['sans coordonnées', noRecipient],
  ['adresses invalides', {
    ...noRecipient,
    client: { ...client, email: 'invalide' },
    project: { ...project, billingContacts: [{ ...contact, email: 'invalide' }] },
  }],
  ['contact archivé', {
    ...noRecipient,
    billingContactId: contact.id,
    billingContact: { ...contact, archivedAt: timestamp },
  }],
])('signale un brouillon sans destinataire (%s)', async (_, data) => {
  mockInvoiceApi(data);
  renderInvoice();
  expect((await screen.findByText(recipientNotice)).classList.contains('bg-warning-soft')).toBe(true);
  expect(screen.getByText(attachmentName)).toBeDefined();
});

it.each<[string, Partial<Invoice>]>([
  ['facture envoyée', { status: 'ENVOYEE' }],
  ['client absent', { client: undefined }],
  ['chantier non choisi', { projectId: null, project: undefined }],
  ['ancien chantier', { projectId: 'autre' }],
  ['contacts non chargés', { project: { ...project, billingContacts: undefined! } }],
  ['contact explicite manquant', { billingContactId: contact.id }],
  ['contact explicite valide', { billingContactId: contact.id, billingContact: contact }],
  ['repli client', { client }],
  ['deux choix', { project: { ...project, billingContacts: [contact, newContact] } }],
  ['doublon', { project: { ...project, billingContacts: [contact, { ...newContact, email: contact.email }] } }],
])('ne signale pas de destinataire manquant (%s)', async (_, data) => {
  mockInvoiceApi({ ...noRecipient, ...data });
  renderInvoice();
  await screen.findByText(attachmentName);
  expect(screen.queryByText(recipientNotice)).toBeNull();
});

it('masque l’avis pendant les lectures et tant que la fiche est périmée', async () => {
  const { deferNextRead } = mockInvoiceApi(noRecipient);
  const initial = deferNextRead();
  renderInvoice();
  expect(screen.queryByText(recipientNotice)).toBeNull();
  await initial(Response.json(noRecipient));
  expect(await screen.findByText(recipientNotice)).toBeDefined();
  const edit = deferNextRead();
  fireEvent.click(screen.getByRole('button', { name: 'Modifier' }));
  expect(screen.queryByText(recipientNotice)).toBeNull();
  await edit(Response.json({ ...noRecipient, project: undefined }));
  const refresh = await screen.findByRole('button', { name: 'Actualiser la facture' });
  expect(screen.queryByText(recipientNotice)).toBeNull();
  const retry = deferNextRead();
  fireEvent.click(refresh);
  expect(screen.queryByText(recipientNotice)).toBeNull();
  await retry(Response.json({ ...noRecipient, client }));
  await screen.findByText(client.email!);
  expect(screen.queryByText(recipientNotice)).toBeNull();
});

it('retire l’avis dès le passage à une autre facture', async () => {
  const { fakeFetch } = mockInvoiceApi(noRecipient);
  renderInvoice('autre');
  await screen.findByText(recipientNotice);
  let resolve!: (response: Response) => void;
  fakeFetch.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
  fireEvent.click(screen.getByText('Facture suivante'));
  await screen.findByText('Chargement…');
  expect(screen.queryByText(recipientNotice)).toBeNull();
  await act(async () => resolve(Response.json({ ...draft, id: 'autre' })));
  await screen.findByText(client.email!);
  expect(screen.queryByText(recipientNotice)).toBeNull();
});

it('recalcule l’avis avec le chantier enregistré', async () => {
  const other = { ...project, id: 'autre', name: 'Autre chantier', billingContacts: [] };
  const initial = { ...draft, client: noRecipient.client };
  const { finishSave } = mockInvoiceApi(initial, [project, other]);
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
  await screen.findByRole('option', { name: other.name });
  fireEvent.change(screen.getByLabelText('Projet'), { target: { value: other.id } });
  fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
  await finishSave(Response.json({
    ...initial, updatedAt: savedTimestamp, projectId: other.id, project: other,
  }));
  expect(await screen.findByText(recipientNotice)).toBeDefined();
});

async function openComposer() {
  fireEvent.click(await screen.findByRole('button', { name: 'Envoyer par courriel' }));
  return within(screen.getByRole('dialog', { name: 'Composer le courriel' }));
}

it.each([
  {
    name: 'choix explicite avant le chantier',
    data: {
      billingContactId: newContact.id,
      billingContact: newContact,
      project: {
        ...project,
        billingContacts: [contact, { ...contact, id: 'autre', email: 'autre@example.test' }],
      },
    },
    expected: newContact.email,
  },
  {
    name: 'contact sans lien explicite sur la facture',
    data: { billingContact: newContact },
    expected: contact.email,
  },
  {
    name: 'adresse unique du chantier après un choix invalide',
    data: {
      billingContactId: newContact.id,
      billingContact: { ...newContact, email: 'a..b@example.test' },
      project: {
        ...project,
        billingContacts: [
          { ...contact, id: 'archive', archivedAt: timestamp },
          { ...contact, id: 'externe', companyId: 'autre-client' },
          { ...contact, id: 'vide', email: '   ' },
          { ...contact, id: 'valide', email: ' chantier@example.test ' },
          { ...contact, email: 'chantier@example.test' },
        ],
      },
    },
    expected: 'chantier@example.test',
  },
  {
    name: 'client si le chantier ne fournit aucune adresse valide',
    data: { project: { ...project, billingContacts: [{ ...contact, email: 'invalide' }] } },
    expected: client.email,
  },
  {
    name: 'client si les identifiants des contacts ou du chantier ne concordent pas',
    data: { billingContactId: contact.id, billingContact: newContact, projectId: 'autre' },
    expected: client.email,
  },
])('préremplit le composeur sans envoi ($name)', async ({ data, expected }) => {
  const { fakeFetch } = mockInvoiceApi({ ...draft, ...data });
  renderInvoice();
  const dialog = await openComposer();
  expect(dialog.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(expected);
  expect(dialog.queryByText(/Aucune adresse courriel/)).toBeNull();
  expect(dialog.queryByRole('radio')).toBeNull();
  expect(fakeFetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
});

it.each([{ billingContacts: [contact, newContact] }, { billingContacts: [newContact, contact] }])(
  'propose chaque adresse du chantier une seule fois sans présélection ni repli client',
  async ({ billingContacts }) => {
    const { fakeFetch } = mockInvoiceApi({
      ...draft,
      project: {
        ...project,
        billingContacts: [
          ...billingContacts,
          { ...contact, id: 'copie', email: ' Initial@EXAMPLE.INVALID ' },
          { ...contact, id: 'externe', companyId: 'autre', email: 'externe@example.test' },
          { ...contact, id: 'archive', archivedAt: timestamp, email: 'archive@example.test' },
          { ...contact, id: 'invalide', email: 'invalide' },
        ],
      },
    });
    renderInvoice();
    const dialog = await openComposer();
    const to = dialog.getByLabelText<HTMLInputElement>('À', { exact: true });
    expect(to.value).toBe('');
    const group = within(dialog.getByRole('group', { name: 'Adresses du chantier' }));
    expect(group.getAllByRole('radio')).toHaveLength(2);
    expect(group.queryByRole('radio', { checked: true })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
    expect(dialog.getByRole('alert').textContent).toContain('adresse courriel valide');
    fireEvent.click(group.getByRole('radio', { name: 'initial@example.invalid' }));
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(to.value).toBe(contact.email);
    fireEvent.click(group.getByRole('radio', { name: 'actualise@example.invalid' }));
    expect(to.value).toBe(newContact.email);
    expect(group.getAllByRole('radio', { checked: true })).toHaveLength(1);
    fireEvent.change(to, { target: { value: 'choix@example.test' } });
    expect(to.value).toBe('choix@example.test');
    expect(group.queryByRole('radio', { checked: true })).toBeNull();
    expect(fakeFetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
  },
);

it('finalise depuis la fiche sans passer par le composeur ni envoyer de courriel', async () => {
  const { fakeFetch, setStored } = mockInvoiceApi({ ...invoice, resendFinalizationPending: true });
  renderInvoice();
  const button = await screen.findByRole('button', { name: 'Finaliser sans renvoyer' });
  expect(screen.queryByRole('button', { name: 'Envoyer par courriel' })).toBeNull();
  expect(fakeFetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
  setStored({ ...invoice, dueDate: '2030-02-09T00:00:00.000Z' });
  fakeFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  fireEvent.click(button);
  await screen.findByText('2030-02-09');
  const writes = fakeFetch.mock.calls.filter(([, options]) => options.method === 'POST');
  expect(writes.map(([url]) => url)).toEqual([`${apiInvoicePath}/finalize-resend`]);
  expect(screen.queryByRole('button', { name: 'Finaliser sans renvoyer' })).toBeNull();
});

it.each(['INVOICE_RESEND_FINALIZATION_PENDING', 'INVOICE_RESEND_ACCEPTANCE_NOT_SAVED'])(
  'empêche un nouvel essai depuis le composeur après acceptation (%s)',
  async (code) => {
    const { fakeFetch } = mockInvoiceApi(invoice);
    renderInvoice();
    const dialog = await openComposer();
    fakeFetch.mockResolvedValueOnce(Response.json({ code, message: 'Accepté' }, { status: 503 }));
    fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
    await dialog.findByText(/Le transport a accepté le renvoi/);
    expect(dialog.queryByRole('button', { name: 'Envoyer' })).toBeNull();
    expect(fakeFetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  },
);

it('garde le composeur ouvert si un autre renvoi doit être finalisé', async () => {
  const { fakeFetch, setStored } = mockInvoiceApi(invoice);
  renderInvoice();
  const dialog = await openComposer();
  const to = dialog.getByLabelText<HTMLInputElement>('À', { exact: true });
  const subject = dialog.getByLabelText<HTMLInputElement>('Objet');
  fireEvent.change(to, { target: { value: 'nouveau@example.test' } });
  fireEvent.change(subject, { target: { value: 'Nouvel objet' } });
  setStored({ ...invoice, resendFinalizationPending: true });
  fakeFetch.mockResolvedValueOnce(
    Response.json({ code: 'INVOICE_PREVIOUS_RESEND_PENDING' }, { status: 409 }),
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
  await dialog.findByText(/Aucun nouveau courriel/);
  expect(to.value).toBe('nouveau@example.test');
  expect(subject.value).toBe('Nouvel objet');
  expect(dialog.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  expect(screen.queryByText('Facture envoyée par courriel')).toBeNull();
  const writes = fakeFetch.mock.calls.filter(([, options]) => options.method === 'POST');
  expect(writes.map(([url]) => url)).toEqual([`${apiInvoicePath}/send`]);
});

it('bloque la nouvelle tentative tant que la fiche périmée ne peut pas être relue', async () => {
  const { fakeFetch, deferNextRead, setStored } = mockInvoiceApi(draft);
  renderInvoice();
  const dialog = await openComposer();
  const to = dialog.getByLabelText<HTMLInputElement>('À', { exact: true });
  fireEvent.change(to, { target: { value: 'choix@example.test' } });
  const finishRead = deferNextRead();
  fakeFetch.mockResolvedValueOnce(
    Response.json({ code: 'INVOICE_FIRST_SEND_DRAFT_STALE' }, { status: 409 }),
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
  const reload = await dialog.findByRole('button', { name: 'Actualiser le brouillon' });
  expect(dialog.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  await finishRead(Response.json({}, { status: 503 }));
  expect(dialog.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  setStored({ ...draft, updatedAt: savedTimestamp, notes: 'Montant inchangé' });
  fireEvent.click(reload);
  const verify = await dialog.findByRole('checkbox', { name: /J’ai vérifié le récapitulatif/ });
  const send = dialog.getByRole<HTMLButtonElement>('button', { name: 'Envoyer' });
  expect(send.disabled).toBe(true);
  expect(to.value).toBe('choix@example.test');
  fireEvent.click(verify);
  expect(send.disabled).toBe(false);
  expect(fakeFetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
});

it('transmet uniquement l’adresse choisie au clic sur Envoyer', async () => {
  const { fakeFetch } = mockInvoiceApi({
    ...draft,
    project: { ...project, billingContacts: [contact, newContact] },
  });
  renderInvoice();
  const dialog = await openComposer();
  fireEvent.click(dialog.getByRole('radio', { name: 'actualise@example.invalid' }));
  expect(fakeFetch).toHaveBeenCalledTimes(1);
  fakeFetch.mockResolvedValueOnce(Response.json({ sent: true, newStatus: 'ENVOYEE' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const writes = fakeFetch.mock.calls.filter(([, options]) => options.method === 'POST');
  expect(writes).toHaveLength(1);
  const [url, options] = writes[0]!;
  expect(url).toBe(`${apiInvoicePath}/send`);
  expect(JSON.parse(String(options.body))).toEqual({
    to: newContact.email,
    subject: expect.any(String),
    body: expect.any(String),
    attachmentIds: ['bon-fictif'],
    resend: false,
    expectedFirstSendUpdatedAt: draft.updatedAt,
  });
});

it('garde la fiche et bloque envoi et rappel si la relecture de Modifier omet les contacts du chantier', async () => {
  const complete = {
    ...draft,
    status: 'ENVOYEE' as const,
    reference: invoice.reference,
    project: { ...project, billingContacts: [contact, newContact] },
    notes: 'Dernière fiche complète',
  };
  const { fakeFetch, deferNextRead } = mockInvoiceApi(complete, [complete.project]);
  renderInvoice();
  const edit = await screen.findByRole('button', { name: 'Modifier' });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Envoyer par courriel' });
  const incomplete = () =>
    Response.json({
      ...complete,
      notes: 'Version incomplète',
      project: { ...project, billingContacts: undefined },
    });
  const finishEditRead = deferNextRead();
  fireEvent.click(edit);
  expect(send.disabled).toBe(true);
  await finishEditRead(incomplete());
  expect(screen.queryByRole('button', { name: 'Annuler les modifications' })).toBeNull();
  expect(screen.getByText(complete.notes)).toBeDefined();
  expect(send.disabled).toBe(true);
  const actions = screen.getByRole('button', { name: 'Action' });
  fireEvent.click(actions);
  for (const name of ['Envoyer par courriel', 'Envoyer un rappel']) {
    const item = screen.getByRole<HTMLButtonElement>('menuitem', { name });
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
  }
  fireEvent.click(actions);
  const refresh = screen.getByRole('button', { name: 'Actualiser la facture' });
  const retry = deferNextRead();
  fireEvent.click(refresh);
  await retry(incomplete());
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(refresh);
  await waitFor(() => expect(send.disabled).toBe(false));
  const dialog = await openComposer();
  expect(dialog.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe('');
  expect(dialog.getAllByRole('radio')).toHaveLength(2);
  expect(dialog.queryByRole('radio', { checked: true })).toBeNull();
  expect(fakeFetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
});

it('conserve le courriel du client pour un rappel sans contact explicite', async () => {
  const { fakeFetch } = mockInvoiceApi({
    ...invoice,
    billingContactId: null,
    billingContact: undefined,
    projectId: project.id,
    project,
  });
  renderInvoice();
  const send = await openComposer();
  expect(send.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(contact.email);
  fireEvent.click(send.getByRole('button', { name: 'Annuler' }));
  fireEvent.click(screen.getByRole('button', { name: 'Action' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Envoyer un rappel' }));
  await screen.findByLabelText('Objet');
  const reminder = within(screen.getByRole('dialog', { name: 'Composer le rappel' }));
  expect(reminder.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(client.email);
  expect(reminder.queryByRole('radio')).toBeNull();
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});

it('demande un renvoi corrigé depuis la fiche sans expédier le rappel', async () => {
  const { fakeFetch } = mockInvoiceApi({ ...invoice, reminderRequiresResend: true });
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Action' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Envoyer un rappel' }));
  await screen.findByLabelText('Objet');
  const dialog = within(screen.getByRole('dialog', { name: 'Composer le rappel' }));
  expect((await dialog.findByRole('alert')).textContent).toMatch(/montant a changé.*facture corrigée/);
  const send = dialog.getByRole('button', { name: 'Envoyer' });
  expect(send.hasAttribute('disabled')).toBe(true);
  fireEvent.click(send);
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});

it('transmet le montant du rappel sans historique et conserve le texte en cas de refus', async () => {
  const { fakeFetch } = mockInvoiceApi({ ...invoice, emailTrace: null });
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Action' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Envoyer un rappel' }));
  await screen.findByLabelText('Objet');
  const dialog = within(screen.getByRole('dialog', { name: 'Composer le rappel' }));
  const body = document.querySelector<HTMLTextAreaElement>('#send-body')!;
  const text = 'Solde à régler : 11,50 $. Merci !';
  fireEvent.change(body, { target: { value: text } });
  const message = 'Le montant a changé. Actualisez la facture et rouvrez le rappel. Aucun rappel envoyé.';
  fakeFetch.mockResolvedValueOnce(
    Response.json({ code: 'INVOICE_REMINDER_INELIGIBLE', message }, { status: 400 }),
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
  expect((await dialog.findByRole('alert')).textContent).toBe(message);
  const posts = fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url));
  expect(posts).toHaveLength(1);
  expect(posts[0]![0]).toBe(apiInvoicePath + '/remind');
  expect(JSON.parse(String(posts[0]![1].body))).toMatchObject({
    expectedReminderTotalCents: invoice.totalCents,
    body: text,
  });
  expect(body.value).toBe(text);
});

it('explique le refus du rappel quand la facture est déjà payée', async () => {
  const { fakeFetch } = mockInvoiceApi(invoice);
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Action' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Envoyer un rappel' }));
  await screen.findByLabelText('Objet');
  const dialog = within(screen.getByRole('dialog', { name: 'Composer le rappel' }));
  const message = 'Cette facture est déjà payée. Aucun rappel envoyé.';
  fakeFetch.mockResolvedValueOnce(
    Response.json({ code: 'INVOICE_REMINDER_INELIGIBLE', message }, { status: 400 }),
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
  expect((await dialog.findByRole('alert')).textContent).toBe(message);
});

it('laisse le champ vide et garde la saisie ponctuelle dans le composeur ouvert', async () => {
  const { fakeFetch } = mockInvoiceApi({
    ...draft,
    project: { ...project, billingContacts: [] },
    client: { ...client, email: 'invalide' },
  });
  renderInvoice();
  const dialog = await openComposer();
  const to = dialog.getByLabelText<HTMLInputElement>('À', { exact: true });
  expect(to.value).toBe('');
  expect(dialog.getByText(/Aucune adresse courriel/)).toBeDefined();
  for (const value of ['', 'a@example.test, b@example.test']) {
    fireEvent.change(to, { target: { value } });
    fireEvent.click(dialog.getByRole('button', { name: 'Envoyer' }));
    expect(dialog.getByRole('alert').textContent).toContain('adresse courriel valide');
  }
  fireEvent.change(to, { target: { value: 'essai@example.test' } });
  expect(dialog.getByRole('region', { name: 'Récapitulatif avant envoi' }).textContent).toContain(
    'essai@example.test',
  );
  fireEvent.click(dialog.getByRole('button', { name: 'Annuler' }));
  const next = await openComposer();
  expect(next.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe('');
  expect(fakeFetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
});

it('rouvre le composeur avec le contact du chantier effectivement enregistré', async () => {
  const other = { ...project, id: 'chantier-b', name: 'Chantier B', billingContacts: [newContact] };
  const { edits, fakeFetch, finishSave } = mockInvoiceApi(draft, [project, other]);
  renderInvoice();
  const first = await openComposer();
  expect(first.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(contact.email);
  fireEvent.click(first.getByRole('button', { name: 'Annuler' }));
  fireEvent.click(screen.getByRole('button', { name: 'Modifier' }));
  await screen.findByRole('option', { name: other.name });
  fireEvent.change(screen.getByLabelText('Projet'), { target: { value: other.id } });
  fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
  expect(edits).toEqual([expect.objectContaining({ projectId: other.id })]);
  const savedContact = { ...newContact, email: 'enregistre@example.test' };
  await finishSave(
    Response.json({
      ...draft,
      updatedAt: savedTimestamp,
      projectId: other.id,
      project: { ...other, billingContacts: [savedContact] },
    }),
  );
  const reopened = await openComposer();
  expect(reopened.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(
    savedContact.email,
  );
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});

it('garde les composeurs fermés jusqu’au retour en lecture avec le contact enregistré', async () => {
  const { fakeFetch, edits, finishSave, setStored } = mockInvoiceApi(invoice);
  renderInvoice();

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
    updatedAt: savedTimestamp,
    billingContactId: newContact.id,
    billingContact: newContact,
    notes: updatedNotes,
  };
  setStored(savedInvoice);
  await finishSave(Response.json(savedInvoice));
  expect(screen.getByRole('heading', { name: invoice.reference ?? '' })).toBeDefined();
  expect(screen.getByText(newContact.name)).toBeDefined();
  expect(screen.getByText(updatedNotes)).toBeDefined();
  expect(screen.getByText(attachmentName)).toBeDefined();
  expect(screen.queryByRole('dialog', { name: /Composer/ })).toBeNull();
  const expectedEdit = {
    expectedUpdatedAt: invoice.updatedAt,
    billingContactId: newContact.id,
    notes: updatedNotes,
  };
  expect(edits).toEqual([expectedEdit, expectedEdit]);

  const expectSavedRecipient = async (button: HTMLButtonElement, title: string) => {
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await screen.findByLabelText('Objet');
    const dialog = within(screen.getByRole('dialog', { name: title }));
    expect(dialog.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(
      newContact.email,
    );
    fireEvent.click(dialog.getByRole('button', { name: 'Annuler' }));
  };
  await expectSavedRecipient(toolbarSend, 'Composer le courriel');
  fireEvent.click(actions);
  await expectSavedRecipient(menuItem('Envoyer par courriel'), 'Composer le courriel');
  fireEvent.click(actions);
  await expectSavedRecipient(menuItem('Envoyer un rappel'), 'Composer le rappel');
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});

it('corrige la facture envoyée avec le supplément historique malgré un changement de taux', async () => {
  const project: Project = {
    id: 'chantier-fictif',
    companyId: client.id,
    name: 'Chantier fictif',
    status: 'ACTIF',
    notes: null,
    hourlyRateCents: 12500,
    doubleTripEnabled: true,
    doubleTripRateBps: 2500,
    archivedAt: null,
    billingContacts: [contact],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const base = {
    id: 'intervention-a',
    description: 'Transport A',
    quantity: 9,
    unitPriceCents: 13273,
    workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
  };
  const line = {
    ...base,
    amountCents: 119457,
    workTicket: { truck: 'A', workDate: '2026-12-14' },
    doubleTrip: { minutes: 180, rateBps: 2000, amountCents: 7964 },
  };
  const sent = { ...invoice, projectId: project.id, project, lines: [line], dueDate: timestamp };
  const { edits, fakeFetch, finishSave } = mockInvoiceApi(sent, [project]);
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
  await waitFor(() => expect(save.disabled).toBe(false));
  expect(
    screen.getByText(/Voyage en double · A · 2026-12-14 · 3 h 00 · 20 % · 79,64/),
  ).toBeDefined();
  expect(screen.getByText('1 274,21 $')).toBeDefined();
  expect(screen.getByLabelText<HTMLInputElement>('Prix unit. ($)').readOnly).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>('Fin').readOnly).toBe(true);
  expect(screen.getByLabelText<HTMLSelectElement>('Échéance').disabled).toBe(true);
  expect(screen.queryByLabelText('Durée en double (minutes)')).toBeNull();
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Libellé corrigé' } });
  fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Note corrigée' } });
  fireEvent.click(save);
  expect(edits).toEqual([
    expect.objectContaining({
      notes: 'Note corrigée',
      lines: [{ ...base, description: 'Libellé corrigé' }],
    }),
  ]);
  expect(edits[0]).not.toHaveProperty('dueDate');
  const message =
    'Après envoi, le voyage en double, son tarif horaire et sa plage de travail doivent rester inchangés.';
  await finishSave(Response.json({ message }, { status: 409 }));
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
});

it.each(['net', 'manuelle', 'inchangée'])(
  'distingue le choix de l’échéance (%s) pour une même date lors de la correction',
  async (choice) => {
    const sent = {
      ...invoice,
      projectId: project.id,
      project,
      lines: [initialLine],
      issueDate: '2029-12-21T00:00:00.000Z',
      dueDate: '2030-01-20T00:00:00.000Z',
    };
    const { edits, finishSave } = mockInvoiceApi(sent, [project]);
    renderInvoice();
    fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
    await waitFor(() => expect(save.disabled).toBe(false));
    const term = screen.getByLabelText('Échéance');
    if (choice !== 'inchangée') fireEvent.change(term, { target: { value: '30' } });
    if (choice === 'manuelle') fireEvent.change(term, { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Qté'), { target: { value: '2' } });
    fireEvent.click(save);
    expect(edits[0]).toMatchObject({ dueDate: sent.dueDate });
    if (choice === 'inchangée') expect(edits[0]).not.toHaveProperty('paymentTermDays');
    else expect(edits[0]).toHaveProperty('paymentTermDays', choice === 'net' ? 30 : null);
    await finishSave(Response.json(sent));
  },
);

it('ouvre la dernière version et préserve le prix enregistré lors de la modification d’une note', async () => {
  const displayed = { ...invoice, projectId: project.id, project, lines: [initialLine] };
  const currentLine = { ...initialLine, unitPriceCents: 2500, amountCents: 2500 };
  const latest = {
    ...displayed,
    updatedAt: '2026-12-07T14:01:00.000Z',
    lines: [currentLine],
  };
  const { edits, fakeFetch, finishSave, setStored } = mockInvoiceApi(displayed, [project]);
  renderInvoice();
  expect(await screen.findByRole('cell', { name: initialLine.description })).toBeDefined();
  setStored(latest);

  fireEvent.click(screen.getByRole('button', { name: 'Modifier' }));
  const price = await screen.findByLabelText<HTMLInputElement>('Prix unit. ($)');
  await waitFor(() => expect(price.value).toBe('25.00'));
  expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
  await waitFor(() => expect(save.disabled).toBe(false));
  const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes');
  fireEvent.change(notes, { target: { value: 'Note fictive' } });
  fireEvent.click(save);

  const saved = { ...latest, updatedAt: '2026-12-07T14:02:00.000Z', notes: 'Note fictive' };
  await finishSave(Response.json(saved));
  expect(edits).toEqual([
    expect.objectContaining({
      expectedUpdatedAt: latest.updatedAt,
      notes: saved.notes,
      lines: [{ description: initialLine.description, quantity: 1, unitPriceCents: 2500 }],
    }),
  ]);
  expect(screen.getByText('Note fictive')).toBeDefined();
  expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);

  setStored(saved);
  fireEvent.click(screen.getByRole('button', { name: 'Modifier' }));
  const secondNotes = await screen.findByLabelText<HTMLTextAreaElement>('Notes');
  const saveAgain = screen.getByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
  await waitFor(() => expect(saveAgain.disabled).toBe(false));
  fireEvent.change(secondNotes, { target: { value: 'Note à conserver' } });
  fireEvent.click(saveAgain);
  const requestCount = fakeFetch.mock.calls.length;
  await finishSave(Response.json({ message: 'Conflit fictif' }, { status: 409 }));
  expect(screen.getByRole('alert').textContent).toContain(
    'Copiez votre saisie avant d’annuler, puis rouvrez la facture',
  );
  expect(screen.getByRole('heading', { name: /Facture en cours de modification/ })).toBeDefined();
  expect(secondNotes.value).toBe('Note à conserver');
  expect(screen.getByText(attachmentName)).toBeDefined();
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Envoyer par courriel' }).disabled,
  ).toBe(true);
  expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);
  expect(edits[1]).toEqual(expect.objectContaining({ expectedUpdatedAt: saved.updatedAt }));
  expect(fakeFetch).toHaveBeenCalledTimes(requestCount);
});

it('affiche l’invitation à actualiser sans quitter la fiche après un conflit de suppression', async () => {
  const { fakeFetch } = mockInvoiceApi({
    ...invoice,
    reference: null,
    sequenceYear: null,
    sequenceNo: null,
    status: 'BROUILLON',
    deletable: true,
  });
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Action' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Supprimer' }));
  const dialog = await screen.findByRole('dialog');
  const message = 'Cette facture a été émise. Actualisez la page.';
  fakeFetch.mockResolvedValueOnce(Response.json({ message }, { status: 409 }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Supprimer' }));

  expect(await screen.findByText(message)).toBeDefined();
  expect(fakeFetch).toHaveBeenCalledWith(
    apiInvoicePath,
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);
  expect(screen.getByText(attachmentName)).toBeDefined();
});

it('revérifie la possibilité de modifier depuis le menu Action', async () => {
  const { edits, setStored } = mockInvoiceApi(invoice);
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Action' }));
  const edit = screen.getByRole('menuitem', { name: 'Modifier' });
  setStored({ ...invoice, status: 'PAYEE', editable: false });
  fireEvent.click(edit);
  expect(
    (await screen.findByText('Cette facture ne peut plus être modifiée.')).textContent,
  ).toBeTruthy();
  expect(screen.queryByRole('heading', { name: /Facture en cours de modification/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Modifier' })).toBeNull();
  expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);
  expect(edits).toEqual([]);
});

it.each([
  { name: 'conflit', result: Response.json({}, { status: 409 }), status: 'ENVOYEE' },
  {
    name: 'conflit puis facture payée',
    result: Response.json({}, { status: 409 }),
    status: 'PAYEE',
  },
  { name: 'réseau', result: new TypeError('Réponse fictive perdue'), status: 'ENVOYEE' },
  { name: 'JSON illisible', result: new Response('{'), status: 'ENVOYEE' },
  { name: 'erreur serveur', result: Response.json({}, { status: 503 }), status: 'ENVOYEE' },
  { name: 'succès sans corps', result: new Response(null, { status: 204 }), status: 'ENVOYEE' },
  {
    name: 'succès avec données incomplètes',
    result: Response.json({ id: invoice.id, updatedAt: savedTimestamp }),
    status: 'ENVOYEE',
  },
  {
    name: 'succès sans le contact enregistré',
    result: Response.json({
      ...invoice,
      updatedAt: savedTimestamp,
      billingContactId: newContact.id,
      billingContact: undefined,
    }),
    status: 'ENVOYEE',
  },
  {
    name: 'succès sans les contacts du chantier',
    result: Response.json({
      ...invoice,
      updatedAt: savedTimestamp,
      projectId: project.id,
      project: { ...project, billingContacts: undefined },
    }),
    status: 'ENVOYEE',
  },
  { name: 'succès sans nouvelle version', result: Response.json(invoice), status: 'ENVOYEE' },
] as const)(
  'attend une relecture réussie après abandon ($name)',
  async ({ name, result, status }) => {
    const { fakeFetch, edits, finishSave, deferNextRead, setStored } = mockInvoiceApi(invoice);
    renderInvoice();
    fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
    await waitFor(() => expect(save.disabled).toBe(false));
    const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes');
    const billingContact =
      await screen.findByLabelText<HTMLSelectElement>('Contact de facturation');
    await within(billingContact).findByRole('option', { name: newContact.name });
    fireEvent.change(billingContact, { target: { value: newContact.id } });
    expect(billingContact.value).toBe(newContact.id);
    fireEvent.change(notes, { target: { value: 'Saisie fictive à conserver' } });
    fireEvent.click(save);
    const persisted = {
      ...invoice,
      status,
      editable: status === 'ENVOYEE',
      updatedAt: savedTimestamp,
      billingContactId: newContact.id,
      billingContact: newContact,
      notes: 'Note enregistrée par le serveur fictif',
    };
    setStored(persisted);
    await finishSave(result);
    expect(screen.getByRole('alert').textContent).toBeTruthy();
    expect(notes.value).toBe('Saisie fictive à conserver');
    expect(billingContact.value).toBe(newContact.id);
    expect(screen.getByText(attachmentName)).toBeDefined();

    const toolbarSend = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Envoyer par courriel',
    });
    const actions = screen.getByRole('button', { name: 'Action' });
    const menuItem = (name: string) =>
      within(screen.getByRole('menu')).getByRole<HTMLButtonElement>('menuitem', { name });
    const expectBlocked = () => {
      fireEvent.click(actions);
      for (const button of [
        toolbarSend,
        menuItem('Envoyer par courriel'),
        menuItem('Envoyer un rappel'),
      ]) {
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      expect(menuItem('Enregistrer un paiement').disabled).toBe(false);
      expect(menuItem('Annuler la facture').disabled).toBe(false);
      expect(screen.queryByRole('dialog', { name: /Composer/ })).toBeNull();
      fireEvent.click(actions);
    };
    expectBlocked();

    const countReads = () =>
      fakeFetch.mock.calls.filter(([url, options]) => url === apiInvoicePath && !options.method)
        .length;
    const readsBeforeCancel = countReads();
    const failRead = deferNextRead();
    fireEvent.click(screen.getByRole('button', { name: 'Annuler les modifications' }));
    await waitFor(() => expect(countReads()).toBe(readsBeforeCancel + 1));
    expect(screen.queryByLabelText('Notes')).toBeNull();
    const refresh = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Actualiser la facture',
    });
    expect(refresh.disabled).toBe(true);
    expectBlocked();

    if (name === 'réseau') {
      await failRead(Response.json({ ...persisted, id: 'autre-facture-fictive' }));
      expect(screen.getByRole('alert').textContent).toContain('Impossible de charger');
    } else if (name === 'succès sans le contact enregistré') {
      await failRead(Response.json({ ...persisted, billingContact: undefined }));
      expect(screen.getByRole('alert').textContent).toContain('Impossible de charger');
    } else {
      await failRead(Response.json({}, { status: 503 }));
      expect(screen.getByRole('alert').textContent).toContain('Le serveur rencontre un problème');
    }
    expect(refresh.disabled).toBe(false);
    expectBlocked();

    const finishRead = deferNextRead();
    fireEvent.click(refresh);
    await waitFor(() => expect(countReads()).toBe(readsBeforeCancel + 2));
    const latestRead = fakeFetch.mock.calls.filter(([url]) => url === apiInvoicePath).at(-1);
    expect(latestRead?.[1].cache).toBe('no-store');
    expect(refresh.disabled).toBe(true);
    expectBlocked();

    await finishRead(Response.json(persisted));
    expect(screen.getByText(newContact.name)).toBeDefined();
    expect(screen.getByText('Note enregistrée par le serveur fictif')).toBeDefined();
    expect(screen.getByText(attachmentName)).toBeDefined();
    expect(screen.getByLabelText('Adresse').textContent).toBe(invoicePath);
    expect(screen.queryByRole('button', { name: 'Actualiser la facture' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: /Composer/ })).toBeNull();

    if (status === 'PAYEE') {
      expect(screen.queryByRole('button', { name: 'Envoyer par courriel' })).toBeNull();
      fireEvent.click(actions);
      const menu = within(screen.getByRole('menu'));
      for (const name of [
        'Envoyer par courriel',
        'Envoyer un rappel',
        'Enregistrer un paiement',
        'Annuler la facture',
        'Modifier',
      ]) {
        expect(menu.queryByRole('menuitem', { name })).toBeNull();
      }
    } else {
      const checkRecipient = async (button: HTMLButtonElement, title: string) => {
        expect(button.disabled).toBe(false);
        fireEvent.click(button);
        await screen.findByLabelText('Objet');
        const dialog = within(screen.getByRole('dialog', { name: title }));
        expect(dialog.getByLabelText<HTMLInputElement>('À', { exact: true }).value).toBe(
          newContact.email,
        );
        fireEvent.click(dialog.getByRole('button', { name: 'Annuler' }));
      };
      await checkRecipient(toolbarSend, 'Composer le courriel');
      fireEvent.click(actions);
      await checkRecipient(menuItem('Envoyer par courriel'), 'Composer le courriel');
      fireEvent.click(actions);
      await checkRecipient(menuItem('Envoyer un rappel'), 'Composer le rappel');
    }

    expect(edits).toHaveLength(1);
    expect(fakeFetch.mock.calls.filter(([url]) => /\/(send|remind)$/.test(url))).toEqual([]);
  },
);

it('affiche une fiche de lecture ordinaire sans les relations facultatives', async () => {
  const { fakeFetch } = mockInvoiceApi({
    ...invoice,
    client: undefined,
    billingContactId: null,
    billingContact: undefined,
    attachments: undefined,
    editable: undefined,
  });
  renderInvoice();
  await screen.findByRole('heading', { name: 'FAC-FICTIVE' });
  expect(screen.queryByRole('button', { name: 'Actualiser la facture' })).toBeNull();
  expect(screen.getByText('Aucun changement de statut enregistré.')).toBeDefined();
  expect(fakeFetch).toHaveBeenCalledTimes(1);
});

it('garde le parcours normal après un rejet de validation du PATCH', async () => {
  const { fakeFetch, finishSave } = mockInvoiceApi(invoice);
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Enregistrer' });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await finishSave(Response.json({}, { status: 422 }));
  expect(screen.getByRole('alert').textContent).toContain('Vérifiez les renseignements');
  const requestCount = fakeFetch.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Annuler les modifications' }));
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Envoyer par courriel' }).disabled,
  ).toBe(false);
  expect(screen.queryByRole('button', { name: 'Actualiser la facture' })).toBeNull();
  expect(fakeFetch).toHaveBeenCalledTimes(requestCount);
});

it.each([
  [{}, true],
  [{ archivedAt: timestamp }, false],
  [{ status: 'TERMINE' }, false],
  [{ doubleTripEnabled: false }, false],
  [{ doubleTripRateBps: 0 }, false],
  [{ hourlyRateCents: null }, false],
] as const)('limite le réglage du taux pendant la saisie des heures (%j)', async (changes, allowed) => {
  const current = { ...project, doubleTripEnabled: true, ...changes };
  mockInvoiceApi(
    { ...invoice, status: 'BROUILLON', projectId: current.id, project: current, lines: [initialLine] },
    [current],
  );
  renderInvoice();
  fireEvent.click(await screen.findByRole('button', { name: 'Modifier' }));
  const open = await screen.findByRole<HTMLButtonElement>('button', { name: 'Ajouter des journées' });
  await waitFor(() => expect(open.disabled).toBe(false));
  fireEvent.click(open);
  const days = within(screen.getByRole('dialog', { name: 'Ajouter des journées' }));
  fireEvent.change(days.getByLabelText(/Quels camions/), { target: { value: 'A' } });
  fireEvent.click(days.getByRole('button', { name: 'Suivant' }));
  fireEvent.click(days.getByLabelText(/lundi/));
  fireEvent.click(days.getByRole('button', { name: 'Suivant' }));
  expect(days.getByText('Heures du camion A')).toBeDefined();
  expect(!!days.queryByRole('button', { name: 'Ajouter un taux de voyage en double' })).toBe(allowed);
});
