// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../components/Confirm';
import { ToastProvider } from '../components/Toast';
import { InvoicesPage } from './InvoicesPage';

const date = '2020-01-02T00:00:00.000Z';
const row = (id: string, number: number) => ({
  id,
  number,
  reference: 'FAC-' + id,
  status: 'ENVOYEE',
  clientId: 'client',
  client: { id: 'client', companyName: 'Client fictif', email: 'test@example.invalid' },
  projectId: null,
  billingContactId: null,
  issueDate: date,
  dueDate: date,
  updatedAt: date,
  paidAt: null,
  paymentMethod: null,
  notes: null,
  subtotalCents: 1000,
  gstCents: 50,
  qstCents: 100,
  totalCents: 1150,
  lines: [],
});
const a = row('A', 1);
const b = row('B', 2);

function detail(row: typeof a, file: string, linked = true) {
  return Response.json({
    ...row,
    editable: true,
    attachments: [
      {
        id: file,
        invoiceId: row.id,
        fileName: file + '.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 20,
      },
    ],
    lines: [
      {
        id: 'ligne-' + row.id,
        description: 'Transport',
        workTicket: {
          truck: row.id,
          workDate: '2020-01-01',
          attachmentId: linked ? file : undefined,
        },
      },
    ],
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole('button', { name });
async function open(id: string) {
  const row = await screen.findByRole('row', { name: new RegExp('FAC-' + id) });
  fireEvent.click(within(row).getByRole('button', { name: 'Rappel' }));
}

function renderList(...responses: Promise<Response>[]) {
  const reads: string[] = [];
  const sends: unknown[] = [];
  const templates: Promise<Response>[] = [];
  // Les promesses sont livrées même après la fermeture du dialogue.
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      sends.push({ url, ...JSON.parse(String(init.body)) });
      return Response.json({ sent: true });
    }
    if (url === '/api/issuer') return templates.shift() ?? new Response(null, { status: 204 });
    reads.push(url);
    if (url === '/api/invoices?pageSize=500') return Response.json({ items: [a, b] });
    return responses.shift() ?? new Response(null, { status: 500 });
  });
  render(
    <MemoryRouter>
      <ToastProvider>
        <ConfirmProvider>
          <InvoicesPage />
        </ConfirmProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  return { reads, sends, templates };
}

it('bloque le composeur si une autre session a laissé un rappel à vérifier', async () => {
  const pending = { ...a, pendingReminder: { id: 'tentative', startedAt: date } };
  const { sends } = renderList(Promise.resolve(detail(pending, 'A')));
  await open('A');
  expect((await screen.findByRole('alert')).textContent).toContain('Rappel à vérifier');
  expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  expect(sends).toEqual([]);
});

it('garde le rappel bloqué pendant et après une relecture de liste en échec', async () => {
  renderList(Promise.resolve(detail(a, 'A')));
  await open('A');
  const send = await screen.findByRole('button', { name: 'Envoyer' });
  let finish!: (response: Response) => void;
  const list = new Promise<Response>((resolve) => { finish = resolve; });
  const pending = { ...a, pendingReminder: { id: 'tentative', startedAt: date } };
  const fetch = vi.fn()
    .mockRejectedValueOnce(new TypeError('Réponse perdue'))
    .mockReturnValueOnce(list)
    .mockResolvedValueOnce(Response.json({ items: [pending, b] }));
  vi.stubGlobal('fetch', fetch);
  fireEvent.click(send);
  await screen.findByText(/Connexion réseau indisponible/);
  expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  await act(async () => finish(new Response(null, { status: 503 })));
  expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  fireEvent.click(button('Fermer le rappel'));
  fireEvent.click(button('Actualiser la liste'));
  const invoiceRow = await screen.findByRole('row', { name: /FAC-A/ });
  expect(within(invoiceRow).getByText('Rappel à vérifier')).toBeDefined();
  expect(within(invoiceRow).queryByRole('button', { name: 'Rappel' })).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/invoices/A/remind',
    '/api/invoices?pageSize=500',
    '/api/invoices?pageSize=500',
  ]);
});

it('demande un renvoi corrigé depuis En retard en se fiant au détail relu', async () => {
  const corrected = { ...a, reminderRequiresResend: true };
  const { sends } = renderList(Promise.resolve(detail(corrected, 'A')));
  await open('A');
  expect((await screen.findByRole('alert')).textContent).toMatch(/montant a changé.*facture corrigée/);
  expect(button('Envoyer').hasAttribute('disabled')).toBe(true);
  fireEvent.click(button('Envoyer'));
  expect(sends).toEqual([]);
});

it.each([true, false])(
  'ignore la première lecture A après A → B → A (nouveau bon lié : %s)',
  async (linked) => {
    let release!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { reads, sends } = renderList(
      first,
      Promise.resolve(detail(b, 'B')),
      Promise.resolve(detail(a, 'A2', linked)),
    );

    await open('A');
    expect(screen.getByRole('status').textContent).toContain('Chargement');
    expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
    fireEvent.click(button('Annuler'));
    await open('B');
    await screen.findByLabelText('Joindre B.pdf');
    fireEvent.click(button('Annuler'));
    await open('A');
    await screen.findByLabelText('Joindre A2.pdf');
    await act(async () => release(detail(a, 'A1')));

    expect(reads).toEqual([
      '/api/invoices?pageSize=500',
      '/api/invoices/A',
      '/api/invoices/B',
      '/api/invoices/A',
    ]);
    expect(screen.getAllByLabelText(/^Joindre /)).toEqual([
      screen.getByLabelText('Joindre A2.pdf'),
    ]);
    expect(sends).toEqual([]);
    const send = button('Envoyer');
    expect(send.hasAttribute('disabled')).toBe(!linked);
    fireEvent.click(send);
    if (linked) {
      await screen.findByText('Rappel envoyé');
      expect(sends).toEqual([
        expect.objectContaining({ url: '/api/invoices/A/remind', attachmentIds: ['A2'] }),
      ]);
    } else {
      expect(sends).toEqual([]);
    }
  },
);

it('refuse une erreur, une ligne légère ou une autre facture, puis permet une reprise', async () => {
  const { sends } = renderList(
    Promise.resolve(new Response(null, { status: 503 })),
    Promise.resolve(Response.json(a)),
    Promise.resolve(detail(b, 'B')),
    Promise.resolve(detail(a, 'A')),
  );
  await open('A');
  for (let i = 0; i < 3; i++) {
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
    expect(screen.queryByLabelText(/^Joindre /)).toBeNull();
    fireEvent.click(button('Réessayer'));
  }
  await screen.findByLabelText('Joindre A.pdf');
  fireEvent.click(button('Annuler'));
  expect(sends).toEqual([]);
});

it.each([{ status: 'PAYEE' }, { status: 'ANNULEE' }, { status: 'BROUILLON' }, { totalCents: 0 }])(
  'ne propose pas le rappel si le détail a changé (%o)',
  async (change) => {
    const { sends } = renderList(Promise.resolve(detail({ ...a, ...change }, 'A')));
    await open('A');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(change.status === 'PAYEE' ? 'déjà payée' : 'ne peut plus');
    expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
    expect(sends).toEqual([]);
  },
);

it('isole le modèle et la saisie après A → B → A malgré une ancienne réponse du profil', async () => {
  const { templates, sends } = renderList(
    Promise.resolve(detail(a, 'A')),
    Promise.resolve(detail(b, 'B')),
    Promise.resolve(detail(a, 'A2')),
  );
  let release!: (response: Response) => void;
  templates.push(
    new Promise<Response>((resolve) => {
      release = resolve;
    }),
    Promise.resolve(Response.json({ reminderSubject: 'Pour {{numero_facture}}' })),
    Promise.resolve(Response.json({ reminderSubject: 'Nouveau {{numero_facture}}' })),
  );
  await open('A');
  await screen.findByText('Chargement du modèle de rappel…');
  fireEvent.click(button('Annuler'));
  await open('B');
  const subject = await screen.findByLabelText<HTMLInputElement>('Objet');
  expect(subject.value).toBe('Pour FAC-B');
  fireEvent.change(subject, { target: { value: 'Seulement B' } });
  fireEvent.click(button('Annuler'));
  await open('A');
  const next = await screen.findByLabelText<HTMLInputElement>('Objet');
  expect(next.value).toBe('Nouveau FAC-A');
  fireEvent.change(next, { target: { value: 'Relu {{inconnue}}' } });
  await act(async () => release(Response.json({ reminderSubject: 'Périmé' })));
  expect(next.value).toBe('Relu {{inconnue}}');
  expect(screen.getByRole('alert').textContent).toContain('Variable inconnue');
  fireEvent.click(button('Envoyer'));
  expect(sends).toEqual([]);
  fireEvent.change(next, { target: { value: 'Relu' } });
  fireEvent.click(button('Envoyer'));
  await screen.findByText('Rappel envoyé');
  expect(sends).toEqual([expect.objectContaining({ subject: 'Relu', attachmentIds: ['A2'] })]);
});

it('bloque une lecture en erreur, puis permet de corriger une valeur absente sans toucher au modèle', async () => {
  const { templates, sends } = renderList(
    Promise.resolve(detail({ ...a, client: { ...a.client, companyName: '' } }, 'A')),
  );
  templates.push(
    Promise.resolve(new Response(null, { status: 503 })),
    Promise.resolve(Response.json({ reminderBody: 'Bonjour {{nom_client}}' })),
  );
  await open('A');
  expect((await screen.findByRole('alert')).textContent).toContain('charger le modèle');
  expect(screen.queryByRole('button', { name: 'Envoyer' })).toBeNull();
  fireEvent.click(button('Réessayer'));
  const body = await screen.findByDisplayValue('Bonjour {{nom_client}}');
  expect(screen.getByRole('alert').textContent).toContain('valeur manquante');
  expect(button('Envoyer').hasAttribute('disabled')).toBe(true);
  expect(sends).toEqual([]);
  fireEvent.change(body, { target: { value: 'Bonjour,' } });
  fireEvent.click(button('Envoyer'));
  await screen.findByText('Rappel envoyé');
  expect(sends).toEqual([expect.objectContaining({ body: 'Bonjour,' })]);
});
