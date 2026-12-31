import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Card, Input } from '@facturation/ui';
import {
  computeHourlyLineAmountCents,
  computeInvoiceTotalsFromAmounts,
  computeLineAmountCents,
  priceDoubleTrip,
  priceFuel,
  savedFuel,
  MAX_INVOICE_INT,
  PAYMENT_TERM_DAYS,
  INVOICE_OVERFLOW,
  ISSUED_FUEL_ERROR,
  type FuelRate,
  doubleTripRateOn,
  type DoubleTripInput,
  type DoubleTrip,
  doubleTripDescription,
  formatDoubleTripRate,
  ISSUED_DOUBLE_TRIP_ERROR,
  formatBillableMinutes,
  formatCents,
  type Client,
  type Contact,
  type CreateInvoiceRequest,
  type Invoice,
  type InvoiceWorkTicket,
  type UpdateInvoiceRequest,
  type Product,
  type Project,
} from '@facturation/core';
import { invoiceLoadError, invoiceSaveError, invoiceSaveRequiresReread } from '../lib/invoice-errors';
import { listClients } from '../lib/clients';
import { listContacts } from '../lib/contacts';
import { ApiError } from '../lib/api';
import { getProject, listProjects, parseHourlyRate } from '../lib/projects';
import { listActiveProducts } from '../lib/products';
import { centsToInput, createInvoice, dollarsToCents, getInvoice, updateInvoice } from '../lib/invoices';
import {
  changePeriod,
  EMPTY_WORK_PERIOD,
  OvernightFields,
  periodDraft,
  readWorkPeriod,
  type WorkPeriodDraft,
} from './invoices/OvernightFields';
import { workWeekDates } from './invoices/work-week';
import { FuelDialog } from './invoices/FuelDialog';
import { WorkDaysDialog } from './invoices/WorkDaysDialog';
import { DoubleTripFields } from './invoices/DoubleTripFields';
import { WorkTicketFields } from './invoices/WorkTicketFields';
import { ProjectRateDialog } from './invoices/ProjectRateDialog';

type LinePrice = { value: string; source: 'project' | 'catalog' | 'manual' | 'saved' };

interface LineDraft {
  id?: string;
  workTicket?: InvoiceWorkTicket | null;
  doubleTrip?: DoubleTripInput | null;
  issuedTrip?: DoubleTrip;
  issuedFuel?: number;
  description: string;
  quantity: string;
  isHourly: boolean;
  isPersisted: boolean;
  /** Plage conservée en mémoire pendant un changement de produit. */
  workPeriod: WorkPeriodDraft | null;
  unitPrice: LinePrice | null;
  /** Tarif horaire manuel ou enregistré conservé pendant le passage à un produit non horaire. */
  hourlyPriceOverride?: LinePrice;
}

const EMPTY_LINE: LineDraft = {
  description: '',
  quantity: '1',
  isHourly: false,
  isPersisted: false,
  workPeriod: null,
  unitPrice: null,
};
const HOURLY_UNITS = new Set(['h', 'heure', 'heures']);
const SELECT_CLASS =
  'block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50';

function savedLineDraft(line: Invoice['lines'][number], sent = false): LineDraft {
  return {
    id: line.id,
    workTicket: line.workTicket,
    issuedFuel: sent ? line.fuelAmountCents : undefined,
    issuedTrip: sent ? line.doubleTrip : undefined,
    doubleTrip:
      !sent && line.doubleTrip
        ? { minutes: line.doubleTrip.minutes, expectedRateBps: line.doubleTrip.rateBps }
        : undefined,
    description: line.description,
    quantity: String(line.quantity),
    isHourly: Boolean(line.workPeriod),
    isPersisted: true,
    workPeriod: line.workPeriod ? periodDraft(line.workPeriod) : null,
    unitPrice: { value: centsToInput(line.unitPriceCents), source: 'saved' },
  };
}

function applyProjectHourlyPrice(line: LineDraft, value: string | null): LineDraft {
  const price = line.unitPrice;
  if (!line.isHourly || price?.source === 'saved' || price?.source === 'manual') return line;
  if (value !== null) return { ...line, unitPrice: { value, source: 'project' } };
  return price?.source === 'project' ? { ...line, unitPrice: null } : line;
}

function parseQty(v: string): number {
  return Number.parseFloat(v.replace(',', '.')) || 0;
}

function formatPreviewCents(cents: number | null | undefined): string {
  return cents == null ? '—' : formatCents(cents);
}

/** Délais de paiement proposés ('' = aucune échéance, 'custom' = date manuelle). */
const PAYMENT_TERMS: { value: string; label: string }[] = [
  { value: '', label: 'Aucune échéance' },
  ...PAYMENT_TERM_DAYS.map((days) => ({ value: String(days), label: `Net ${days} jours` })),
  { value: 'custom', label: 'Date personnalisée' },
];

// Seul null est un réglage absent. Une réponse incomplète ne vaut pas Net 30.
function paymentProposal(client?: Client, project?: Project) {
  if (!client || !project || client.archivedAt || project.archivedAt ||
      project.companyId !== client.id) return null;
  const valid = (days: number | null | undefined) =>
    days === null || PAYMENT_TERM_DAYS.some((value) => value === days);
  if (!valid(client.paymentTermDays) || !valid(project.paymentTermDays)) return null;
  if (project.paymentTermDays) return { days: project.paymentTermDays, source: 'du chantier' };
  if (client.paymentTermDays) return { days: client.paymentTermDays, source: 'du client' };
  return { days: 30, source: 'par défaut' };
}

/** Date du jour au format YYYY-MM-DD (local, sans décalage de fuseau). */
function todayYmd(): string {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

/** baseYmd (ou aujourd'hui) + N jours → YYYY-MM-DD, en calcul local. */
function addDays(baseYmd: string, days: number): string {
  const parts = (baseYmd || todayYmd()).split('-');
  const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  dt.setDate(dt.getDate() + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function InvoiceFormPage() {
  const { id } = useParams<{ id?: string }>();
  return <InvoiceForm key={id ?? 'new'} id={id} />;
}

type InvoiceFormProps =
  | { id?: string; embedded?: never }
  | {
      id?: never;
      embedded: {
        invoice: Invoice;
        openFuel?: boolean;
        attachments?: Invoice['attachments'];
        onSaved: (invoice: Invoice) => void;
        onCancel: () => void;
        onRereadRequired: () => void;
      };
    };

export function InvoiceForm({ id: routeId, embedded }: InvoiceFormProps) {
  const navigate = useNavigate();
  const initialInvoice = embedded?.invoice;
  const id = initialInvoice?.id ?? routeId;
  const isEdit = Boolean(id);
  const editHeading = useRef<HTMLHeadingElement>(null);
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [clients, setClients] = useState<Client[] | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [companyContacts, setCompanyContacts] = useState<Contact[]>([]);
  const [products, setProducts] = useState<Product[]>([]);

  const [projectId, setProjectId] = useState('');
  const [clientId, setClientId] = useState('');
  const [billingContactId, setBillingContactId] = useState('');
  const [chosenIssueDate, setIssueDate] = useState<string>();
  const [customDueDate, setCustomDueDate] = useState('');
  const [chosenTerm, setDueTerm] = useState('');
  const [dueChoiceChanged, setDueChoiceChanged] = useState(false);
  const [notes, setNotes] = useState('');
  const [fuelRates, setFuelRates] = useState<FuelRate[]>([]);
  const [fuelDialog, setFuelDialog] = useState<{ workDate?: string; fromMenu?: boolean } | null>(
    embedded?.openFuel ? { fromMenu: true } : null,
  );
  const [lines, setLines] = useState<LineDraft[]>([EMPTY_LINE]);
  const [error, setError] = useState('');
  const [existingDraftId, setExistingDraftId] = useState<string>();
  const duplicateAlert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error && existingDraftId) duplicateAlert.current?.focus();
  }, [error, existingDraftId]);
  const [showWorkPeriodErrors, setShowWorkPeriodErrors] = useState(false);
  const [workWeek, setWorkWeek] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [rateDialog, setRateDialog] = useState<'hourly' | 'doubleTrip' | null>(null);
  const [rateMessage, setRateMessage] = useState('');

  useEffect(() => {
    let active = true;
    const showError = (err: unknown) => {
      if (active) setError(invoiceLoadError(err));
    };
    void listClients({ pageSize: 100 }).then(({ items }) => {
      if (active) setClients(items);
    }, showError);
    void listProjects().then((items) => {
      if (active) setProjects(items);
    }, showError);
    // Catalogue produits (autocomplete) — échec non bloquant.
    void (async () => {
      try {
        const items = await listActiveProducts();
        if (active) setProducts(items);
      } catch {
        if (active) setProducts([]);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Mode édition : précharge la facture existante dans le formulaire.
  useEffect(() => {
    if (!isEdit || !id) return;
    if (initialInvoice) editHeading.current?.focus();
    let active = true;
    void (async () => {
      try {
        const inv = initialInvoice ?? (await getInvoice(id, { cache: 'no-store' }));
        if (!active) return;
        if (!inv.editable) {
          setError('Cette facture ne peut plus être modifiée. Revenez à la liste des factures.');
          return;
        }
        setInvoice(inv);
        setFuelRates(inv.fuelRates ?? []);
        setProjectId(inv.projectId ?? '');
        setClientId(inv.clientId);
        setBillingContactId(inv.billingContactId ?? '');
        setIssueDate(inv.issueDate.slice(0, 10));
        if (inv.dueDate) {
          setDueTerm('custom');
          setCustomDueDate(inv.dueDate.slice(0, 10));
        }
        setNotes(inv.notes ?? '');
        setLines(
          inv.lines.length > 0
            ? inv.lines.map((line) => savedLineDraft(line, inv.status === 'ENVOYEE'))
            : [EMPTY_LINE],
        );
      } catch (err) {
        if (active) setError(invoiceLoadError(err));
      }
    })();
    return () => {
      active = false;
    };
  }, [isEdit, id, initialInvoice]);

  // La facture peut référencer un client hors de la première page ou un chantier archivé.
  const savedClient = invoice?.client;
  const clientOptions =
    clients && savedClient && !clients.some((client) => client.id === savedClient.id)
      ? [...clients, savedClient]
      : (clients ?? []);
  const projectOptions = projects?.filter((project) => project.companyId === clientId) ?? [];
  const savedProject = invoice?.project;
  if (
    projects &&
    savedProject?.companyId === clientId &&
    !projectOptions.some((project) => project.id === savedProject.id)
  ) {
    projectOptions.push(savedProject);
  }
  const selectedClient = clientOptions.find((client) => client.id === clientId);
  const selectedProject = projectOptions.find((project) => project.id === projectId);
  const invoiceReady = !isEdit || invoice !== null;
  const attachments = embedded?.attachments ?? invoice?.attachments ?? [];
  const hasIssuedTrip = lines.some((line) => line.issuedTrip);
  const savedWorkTickets = invoice?.lines.some((line) => line.workTicket);
  const hasWorkTickets = savedWorkTickets || lines.some((line) => line.workTicket || line.doubleTrip);
  const canEditTickets =
    invoice?.status === 'BROUILLON' && Boolean(projectId && projectId === invoice.projectId);
  const canAddDays = !isEdit || canEditTickets;
  const lastWorkDate = lines.reduce((latest, line) => {
    const date = line.workTicket?.workDate;
    return date && date > latest ? date : latest;
  }, '');
  const issueDate = chosenIssueDate ?? (isEdit ? '' : lastWorkDate);
  // Dériver la proposition des deux sélections courantes, sans recopier un ancien délai.
  const proposing = !isEdit && !dueChoiceChanged;
  const proposal = proposing ? paymentProposal(selectedClient, selectedProject) : null;
  const dueTerm = proposal ? String(proposal.days) : chosenTerm;
  const dueDate = dueTerm === 'custom' ? customDueDate : dueTerm ? addDays(issueDate, Number(dueTerm)) : '';
  const usedAttachmentIds = new Set(
    lines.flatMap((line) => line.workTicket?.attachmentId ? [line.workTicket.attachmentId] : []),
  );
  const canEditLines = invoiceReady && Boolean(selectedClient && selectedProject);
  const headerOnlyInvoice = projectId === '' && invoice?.projectId === null ? invoice : null;
  const canSubmit =
    (canEditLines || Boolean(selectedClient && headerOnlyInvoice)) && (!proposing || !!proposal);
  const canStartEmpty = !isEdit && selectedProject && lines.length === 1 && lines[0] === EMPTY_LINE;
  const displayedLines = (
    headerOnlyInvoice?.lines.map((line) => savedLineDraft(line)) ?? lines
  ).map((line) => (!line.isHourly && line.workPeriod ? { ...line, workPeriod: null } : line));
  const selectionLoading = !invoiceReady || (clientId && !clients) || (projectId && !projects);
  const hourlyRateCents = selectedProject?.hourlyRateCents ?? null;
  const hourlyUnitPrice = hourlyRateCents === null ? null : centsToInput(hourlyRateCents);

  // En création, les contacts du client restent disponibles après le choix du chantier.
  const loadCompanyContacts = Boolean(clientId && (!isEdit || !projectId));
  useEffect(() => {
    if (!loadCompanyContacts) {
      setCompanyContacts([]);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const cs = await listContacts(clientId);
        if (active) setCompanyContacts(cs);
      } catch {
        if (active) setCompanyContacts([]);
      }
    })();
    return () => {
      active = false;
    };
  }, [clientId, loadCompanyContacts]);

  const getLinkedBillingContacts = (project?: Project) =>
    project?.billingContacts.filter((c) => c.companyId === clientId && !c.archivedAt) ?? [];
  const linkedBillingContacts = getLinkedBillingContacts(selectedProject);
  const selectedClientBillingContacts = companyContacts.filter(
    (c) => c.companyId === clientId && c.isBillingContact && !c.archivedAt,
  );
  const canKeepBillingContact = (projectContacts: Contact[]) =>
    projectContacts.some(({ id }) => id === billingContactId) ||
    selectedClientBillingContacts.some(({ id }) => id === billingContactId);
  const selectedBillingContactId =
    isEdit || canKeepBillingContact(linkedBillingContacts) ? billingContactId : '';
  const isNewInvoiceWithProject = !isEdit && Boolean(selectedProject);
  const availableBillingContacts =
    isEdit && selectedProject
      ? linkedBillingContacts
      : selectedClientBillingContacts.filter(
          (contact) => !linkedBillingContacts.some(({ id }) => id === contact.id),
        );
  // Conserve le contact enregistré quand l’édition porte sur le même client et chantier.
  const savedContact = invoice?.billingContact;
  const billingContactOptions =
    invoice?.projectId === projectId &&
    invoice.clientId === clientId &&
    savedContact?.companyId === clientId &&
    savedContact.id === invoice.billingContactId &&
    !availableBillingContacts.some(({ id }) => id === savedContact.id)
      ? [...availableBillingContacts, savedContact]
      : availableBillingContacts;
  const contactOptions = (contacts: Contact[]) =>
    contacts.map((contact) => (
      <option key={contact.id} value={contact.id}>
        {contact.name}
        {contact.title ? ` (${contact.title})` : ''}
      </option>
    ));

  const workPeriods = displayedLines.map((line) => {
    if (!line.workPeriod) return null;
    const { workPeriod, result } = readWorkPeriod(line.workPeriod, line.workTicket?.workDate);
    if ('error' in result) return { ...result, billableMinutes: null, duration: '', workPeriod };
    return {
      ...result,
      error: null,
      duration: formatBillableMinutes(result.billableMinutes),
      workPeriod,
    };
  });
  const amounts = displayedLines.map((line, i) => {
    const period = workPeriods[i];
    const price = dollarsToCents(line.unitPrice?.value ?? '');
    if (!period) return computeLineAmountCents(parseQty(line.quantity), price);
    return period.billableMinutes === null
      ? null
      : computeHourlyLineAmountCents(period.billableMinutes, price);
  });
  const needsDoubleTripRate =
    (!isEdit || invoice?.status === 'BROUILLON') &&
    selectedProject?.status === 'ACTIF' &&
    !selectedProject.archivedAt &&
    selectedProject.doubleTripEnabled &&
    selectedProject.doubleTripRateBps == null;
  const canConfigureDayRate = needsDoubleTripRate && hourlyRateCents !== null;
  const trips = displayedLines.map((line, i) => {
    if (line.issuedTrip) return line.issuedTrip;
    if (!line.doubleTrip) return null;
    if (!line.workTicket?.truck.trim() || !line.workTicket.workDate) {
      return { error: 'Le voyage en double nécessite un camion et une date de travaux.' };
    }
    const price = parseHourlyRate(line.unitPrice?.value ?? '');
    if (price === null) return { error: 'Indiquez un taux horaire valide sur la ligne.' };
    return priceDoubleTrip(
      line.doubleTrip,
      selectedProject,
      line.workTicket.workDate,
      workPeriods[i]?.billableMinutes ?? null,
      price,
    );
  });
  const services = displayedLines.map((line, i) =>
    line.workPeriod && line.workTicket?.workDate
      ? {
          workDate: line.workTicket.workDate,
          truck: line.workTicket.truck,
          amountCents:
            parseHourlyRate(line.unitPrice?.value ?? '') === null ? null : (amounts[i] ?? null),
        }
      : null,
  );
  const fuelDays = new Set(services.map((service) => service?.workDate));
  const activeRates = fuelRates.filter(({ workDate }) => fuelDays.has(workDate));
  // Un jour entièrement retiré ne doit pas retrouver son taux si on le recrée.
  useEffect(() => {
    const days = new Set(lines.map((l) => l.isHourly && l.workPeriod && l.workTicket?.workDate));
    if (fuelRates.some((r) => r.rateBps && !days.has(r.workDate))) {
      setFuelRates(fuelRates.map((r) => (days.has(r.workDate) ? r : { ...r, rateBps: 0 })));
    }
  }, [lines, fuelRates]);
  const fuel =
    invoice?.status === 'ENVOYEE'
      ? { amounts: displayedLines.map((line) => line.issuedFuel ?? null) }
      : priceFuel(services, activeRates);
  const fuelRows = displayedLines.map((line, i) =>
    'amounts' in fuel
      ? savedFuel({ workTicket: line.workTicket, fuelAmountCents: fuel.amounts[i] }, activeRates)
      : null,
  );
  const totals =
    headerOnlyInvoice ??
    ('amounts' in fuel &&
    amounts.every((amount) => amount !== null) &&
    !trips.some((trip) => trip && 'error' in trip)
      ? computeInvoiceTotalsFromAmounts([
          ...amounts,
          ...fuel.amounts.map((amount) => amount ?? 0),
          ...trips.flatMap((trip) => (trip && 'amountCents' in trip ? [trip.amountCents] : [])),
        ])
      : undefined);

  const onProjectChange = (id: string): void => {
    setRateDialog(null);
    setRateMessage('');
    const nextProject = projectOptions.find((project) => project.id === id);
    const nextRate = nextProject?.hourlyRateCents ?? null;
    const value = nextRate === null ? null : centsToInput(nextRate);
    setLines((prev) => prev.map((line) => applyProjectHourlyPrice(line, value)));
    setProjectId(id);
    if (isEdit || !canKeepBillingContact(getLinkedBillingContacts(nextProject))) {
      setBillingContactId('');
    }
  };

  const setLine = (i: number, changes: Partial<LineDraft>) =>
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...changes } : l)));
  const setWorkPeriod = (i: number, changes: Partial<WorkPeriodDraft>) =>
    setLines((prev) =>
      prev.map((line, idx) =>
        idx === i && line.workPeriod
          ? { ...line, workPeriod: changePeriod(line.workPeriod, changes) }
          : line,
      ),
    );
  const addLine = () => setLines((prev) => [...prev, { ...EMPTY_LINE }]);
  const addHourlyLine = () => {
    const line: LineDraft = {
      ...EMPTY_LINE,
      isHourly: true,
      workPeriod: EMPTY_WORK_PERIOD,
      unitPrice: hourlyUnitPrice === null ? null : { value: hourlyUnitPrice, source: 'project' },
    };
    // La ligne vide affichée à l'ouverture n'est encore qu'un emplacement de saisie.
    setLines((prev) => (prev.length === 1 && prev[0] === EMPTY_LINE ? [line] : [...prev, line]));
  };
  const removeLine = (i: number) =>
    setLines((prev) => (prev.length > 1 ? prev.filter((_, idx) => idx !== i) : prev));

  const selectProduct = (index: number, product: Product) => {
    const isHourly = HOURLY_UNITS.has(product.unit?.trim().toLowerCase() ?? '');
    const prefilledPrice: LineDraft['unitPrice'] =
      isHourly && hourlyUnitPrice !== null
        ? { value: hourlyUnitPrice, source: 'project' }
        : { value: centsToInput(product.unitPriceCents), source: 'catalog' };
    setLines((prev) =>
      prev.map((line, i) => {
        if (i !== index) return line;
        const price = line.unitPrice;
        const manualOrSavedPrice =
          price?.source === 'manual' || price?.source === 'saved' ? price : undefined;
        const hourlyPriceOverride =
          line.isHourly && line.workPeriod ? manualOrSavedPrice : line.hourlyPriceOverride;
        const reactivatesWorkPeriod = !line.isHourly && line.workPeriod !== null;
        const retainedPrice = reactivatesWorkPeriod ? hourlyPriceOverride : manualOrSavedPrice;
        return {
          ...line,
          isHourly,
          workPeriod:
            line.workPeriod ?? (isHourly && !line.isPersisted ? EMPTY_WORK_PERIOD : null),
          description: product.description
            ? `${product.name} — ${product.description}`
            : product.name,
          unitPrice: isHourly ? (retainedPrice ?? prefilledPrice) : prefilledPrice,
          hourlyPriceOverride: isHourly ? undefined : hourlyPriceOverride,
        };
      }),
    );
  };

  const onRateSaved = (updated: Project, message?: string): void => {
    setProjects((prev) =>
      prev?.map((project) => (project.id === updated.id ? updated : project)) ?? null,
    );
    setInvoice((prev) => (prev?.project?.id === updated.id ? { ...prev, project: updated } : prev));
    if (rateDialog === 'hourly' && updated.id === selectedProject?.id && updated.hourlyRateCents !== null) {
      const value = centsToInput(updated.hourlyRateCents);
      setLines((prev) => prev.map((line) => applyProjectHourlyPrice(line, value)));
    }
    setRateMessage(message ?? '');
    setRateDialog(null);
  };

  const finishSave = (saved: Invoice): void => {
    if (embedded) embedded.onSaved(saved);
    else navigate(`/invoices/${saved.id}`);
  };

  const submit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (!canSubmit || !selectedClient || (isEdit && !invoice)) return;
    setError('');
    setExistingDraftId(undefined);
    const startEmpty = canStartEmpty && (e.nativeEvent as SubmitEvent).submitter?.id === 'start-empty';
    setShowWorkPeriodErrors(true);
    if ('error' in fuel) return;
    if (totals && (!Number.isSafeInteger(totals.totalCents) || totals.totalCents > MAX_INVOICE_INT)) {
      setError(INVOICE_OVERFLOW);
      return;
    }
    const invoiceLines: NonNullable<UpdateInvoiceRequest['lines']> = [];
    if (!headerOnlyInvoice && !startEmpty) {
      if (lines.some((l) => !l.description.trim())) {
        setError('Chaque ligne doit avoir une description.');
        return;
      }
      for (const [index, line] of lines.entries()) {
        const unitPrice = line.unitPrice?.value ?? null;
        if (unitPrice === null) {
          setError('Chaque ligne doit avoir un prix unitaire.');
          return;
        }
        const period = workPeriods[index];
        if (period && period.billableMinutes === null) {
          setError(`Corrigez la plage horaire de la ligne ${index + 1}.`);
          return;
        }
        const ticket = line.workTicket;
        if (ticket && (!ticket.truck.trim() || !ticket.workDate)) {
          setError(`Ligne ${index + 1} — indiquez le camion et la date des travaux.`);
          return;
        }
        if (
          invoice?.status === 'BROUILLON' &&
          ticket?.attachmentId &&
          !attachments.some((a) => a.id === ticket.attachmentId)
        ) {
          setError(`Ligne ${index + 1} — choisissez une pièce encore jointe à cette facture.`);
          return;
        }
        const trip = trips[index];
        if (trip && 'error' in trip) {
          setError(`Ligne ${index + 1} — ${trip.error}`);
          return;
        }
        const previousRate = line.id
          ? invoice?.lines.find((saved) => saved.id === line.id)?.doubleTrip?.rateBps
          : undefined;
        invoiceLines.push({
          ...(line.doubleTrip &&
            previousRate != null &&
            previousRate !== line.doubleTrip.expectedRateBps && {
              confirmedPreviousRateBps: previousRate,
            }),
          ...(line.doubleTrip !== undefined && { doubleTrip: line.doubleTrip }),
          ...(hasWorkTickets && line.id && { id: line.id }),
          ...((!isEdit || invoice?.status === 'BROUILLON') && (ticket || savedWorkTickets) && {
            workTicket: ticket ?? null,
          }),
          description: line.description.trim(),
          quantity: period ? period.billableMinutes / 60 : parseQty(line.quantity),
          unitPriceCents: dollarsToCents(unitPrice),
          ...(period ? { workPeriod: period.workPeriod } : {}),
        });
      }
    }
    setSubmitting(true);
    try {
      // À la réouverture, une date existante apparaît en mode personnalisé.
      // En modification, préserver le délai enregistré tant que le choix reste intact.
      const netDays = dueTerm && dueTerm !== 'custom' ? Number(dueTerm) : null;
      const paymentTermDays = !isEdit || dueChoiceChanged ? netDays : undefined;
      if (headerOnlyInvoice) {
        const original = headerOnlyInvoice;
        const inv = await updateInvoice(original.id, {
          expectedUpdatedAt: original.updatedAt,
          paymentTermDays,
          clientId: clientId === original.clientId ? undefined : clientId,
          billingContactId:
            billingContactId === (original.billingContactId ?? '')
              ? undefined
              : billingContactId || null,
          notes: notes === (original.notes ?? '') ? undefined : notes.trim() || null,
          issueDate:
            issueDate && issueDate !== original.issueDate.slice(0, 10)
              ? new Date(issueDate).toISOString()
              : undefined,
          dueDate:
            dueDate === (original.dueDate?.slice(0, 10) ?? '')
              ? undefined
              : dueDate
                ? new Date(dueDate).toISOString()
                : null,
        });
        finishSave(inv);
        return;
      }
      const payload: CreateInvoiceRequest = {
        clientId: selectedClient.id,
        projectId: selectedProject?.id,
        billingContactId: selectedBillingContactId || undefined,
        notes: notes.trim() || undefined,
        issueDate: issueDate ? new Date(issueDate).toISOString() : undefined,
        paymentTermDays,
        dueDate: !hasIssuedTrip && dueDate ? new Date(dueDate).toISOString() : undefined,
        lines: invoiceLines,
        ...(invoice?.status !== 'ENVOYEE' && activeRates.length && { fuelRates: activeRates }),
      };
      const inv = invoice
        ? await updateInvoice(invoice.id, { ...payload, expectedUpdatedAt: invoice.updatedAt })
        : await createInvoice(payload);
      finishSave(inv);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'DUPLICATE_DRAFT') {
        setError(
          'Enregistrement refusé. Ces interventions et leurs bons figurent déjà dans un autre brouillon. Votre saisie reste dans ce formulaire.',
        );
        setExistingDraftId(err.existingDraftId);
        return;
      }
      if (err instanceof ApiError && err.code === 'DOUBLE_TRIP_RATE_CHANGED' && selectedProject) {
        // Relire uniquement le chantier. Les lignes, les bons et la version restent ceux du formulaire.
        try {
          const current = await getProject(selectedProject.id);
          if (
            current.id !== selectedProject.id ||
            current.companyId !== selectedProject.companyId
          ) {
            throw new Error();
          }
          onRateSaved(current);
          setError(err.message);
        } catch {
          setError(
            'Le taux a changé. Impossible de relire le chantier. Réessayez l’enregistrement.',
          );
        }
        return;
      }
      if (embedded && invoiceSaveRequiresReread(err)) embedded.onRereadRequired();
      setError(invoiceSaveError(err, isEdit));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6" inert={rateDialog !== null || workWeek !== null || fuelDialog !== null}>
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-brand bg-surface-2 px-4 py-3">
          <h1 ref={editHeading} tabIndex={-1} className="text-xl font-bold tracking-tight">
            Facture en cours de modification · {embedded.invoice.reference ?? 'Brouillon'}
          </h1>
          <Button type="button" variant="secondary" disabled={submitting} onClick={embedded.onCancel}>
            Annuler les modifications
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-2xl font-bold tracking-tight">
            {isEdit ? 'Modifier la facture' : 'Nouvelle facture'}
          </h1>
          <Link
            to="/invoices"
            className="text-sm text-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            ← Factures
          </Link>
        </div>
      )}

      {error && (
        <div ref={duplicateAlert} tabIndex={-1} role="alert" className="rounded-lg border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger">
          {error}
          {existingDraftId && (
            <Link
              to={`/invoices/${existingDraftId}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 block font-medium underline"
            >
              Ouvrir le brouillon existant dans un nouvel onglet
            </Link>
          )}
        </div>
      )}

      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-6">
        {/* Client / projet / contact / dates */}
        <Card padded>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="inv-client" className="text-sm font-medium text-fg">
                Client *
              </label>
              <select
                id="inv-client"
                value={clientId}
                onChange={(e) => {
                  setClientId(e.target.value);
                  setBillingContactId('');
                  onProjectChange('');
                }}
                disabled={submitting || !invoiceReady || !clients || hasWorkTickets}
                className={SELECT_CLASS}
              >
                <option value="">— Sélectionner un client —</option>
                {clientOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.companyName}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="inv-project" className="text-sm font-medium text-fg">
                Projet
              </label>
              <select
                id="inv-project"
                value={projectId}
                onChange={(e) => onProjectChange(e.target.value)}
                disabled={submitting || !invoiceReady || !selectedClient || !projects || hasWorkTickets}
                className={SELECT_CLASS}
              >
                <option value="">— Sélectionner un projet —</option>
                {projectOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            {hasWorkTickets && (
              <p className="text-sm text-muted sm:col-span-2">
                Le client et le chantier sont liés aux bons de travail de cette facture.
              </p>
            )}
            <div className="flex flex-col gap-1">
              <label htmlFor="inv-contact" className="text-sm font-medium text-fg">
                Contact de facturation
              </label>
              <select
                id="inv-contact"
                value={selectedBillingContactId}
                onChange={(e) => setBillingContactId(e.target.value)}
                disabled={
                  submitting ||
                  !invoiceReady ||
                  (billingContactOptions.length === 0 && linkedBillingContacts.length === 0)
                }
                className={SELECT_CLASS}
              >
                <option value="">— Aucun —</option>
                {isNewInvoiceWithProject && linkedBillingContacts.length > 0 && (
                  <optgroup label="Contacts du chantier">
                    {contactOptions(linkedBillingContacts)}
                  </optgroup>
                )}
                {isNewInvoiceWithProject && billingContactOptions.length > 0 ? (
                  <optgroup label="Contacts du client">
                    {contactOptions(billingContactOptions)}
                  </optgroup>
                ) : (
                  contactOptions(billingContactOptions)
                )}
              </select>
            </div>

            <Input
              id="inv-issueDate"
              label="Date d'émission"
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              disabled={submitting || !invoiceReady}
            />
            <div className="flex flex-col gap-1" onChangeCapture={() => setDueChoiceChanged(true)}>
              <label htmlFor="inv-dueTerm" className="text-sm font-medium text-fg">
                Échéance
              </label>
              <select
                id="inv-dueTerm"
                value={proposing && !proposal ? 'pending' : dueTerm}
                onChange={(e) => {
                  if (e.target.value === 'custom') setCustomDueDate(dueDate);
                  setDueTerm(e.target.value);
                }}
                disabled={submitting || !invoiceReady || hasIssuedTrip}
                className={SELECT_CLASS}
              >
                {proposing && !proposal && (
                  <option value="pending" disabled>
                    {selectedProject ? 'Délai indisponible' : 'Choisir un client et un chantier'}
                  </option>
                )}
                {PAYMENT_TERMS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              {proposal && (
                <div className="text-xs text-muted">
                  <span aria-live="polite">Délai {proposal.source} · Net {proposal.days} jours</span>{' '}
                  <button
                    type="button"
                    className="text-brand underline"
                    disabled={submitting}
                    onClick={() => {
                      setDueTerm(dueTerm);
                      setDueChoiceChanged(true);
                    }}
                  >
                    Fixer pour cette facture
                  </button>
                </div>
              )}
              {!isEdit && dueChoiceChanged && (
                <span className="text-xs text-muted">Choix propre à cette facture</span>
              )}
              {dueTerm === 'custom' && (
                <input
                  id="inv-dueDate"
                  type="date"
                  value={dueDate}
                  onChange={(e) => setCustomDueDate(e.target.value)}
                  disabled={submitting || !invoiceReady || hasIssuedTrip}
                  className={`${SELECT_CLASS} mt-1`}
                />
              )}
              {dueTerm !== '' && dueTerm !== 'custom' && dueDate && (
                <p className="text-xs text-muted">Échéance le {dueDate}</p>
              )}
            </div>
          </div>
          {canEditLines && (['hourly', 'doubleTrip'] as const).map((kind) => {
            const hourly = kind === 'hourly';
            if (hourly ? hourlyRateCents !== null : !needsDoubleTripRate) return null;
            return (
              <div key={kind} className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2">
                <p role="status" className="text-sm text-fg">
                  {hourly
                    ? 'Aucun taux horaire n’est configuré pour ce chantier.'
                    : 'Aucun taux de voyage en double n’est configuré pour ce chantier.'}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={submitting}
                  onClick={() => setRateDialog(kind)}
                >
                  {hourly ? 'Ajouter un taux horaire' : 'Ajouter un taux de voyage en double'}
                </Button>
              </div>
            );
          })}
          {rateMessage && <p role="status" className="mt-4 text-sm">{rateMessage}</p>}
        </Card>

        {/* Lignes */}
        <Card padded>
          <h2 className="mb-4 text-sm font-semibold text-fg">Lignes</h2>
          {!canEditLines && (
            <p role="status" className="mb-3 text-sm text-muted">
              {selectionLoading && !error
                ? 'Chargement du client et du chantier…'
                : headerOnlyInvoice
                  ? 'Les lignes enregistrées sont en lecture seule sans chantier.'
                  : 'Sélectionnez un client puis un chantier pour modifier les lignes.'}
            </p>
          )}
          <fieldset disabled={submitting || !canEditLines} className="min-w-0 space-y-3">
            {displayedLines.map((l, i) => (
              <div
                key={i}
                role="group"
                aria-label={`Ligne ${i + 1}`}
                className="grid grid-cols-12 items-end gap-2"
              >
                {!l.issuedTrip && l.issuedFuel == null && products.length > 0 && (
                  <div className="col-span-12">
                    <select
                      aria-label="Choisir un produit du catalogue"
                      value=""
                      onChange={(e) => {
                        const p = products.find((pr) => pr.id === e.target.value);
                        if (p) selectProduct(i, p);
                      }}
                      className={`${SELECT_CLASS} text-xs`}
                    >
                      <option value="">+ Depuis le catalogue…</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.unit ? ` (${p.unit})` : ''} — {formatCents(p.unitPriceCents)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className={l.workPeriod ? 'col-span-12 sm:col-span-6' : 'col-span-6'}>
                  <Input
                    id={`line-desc-${i}`}
                    label={i === 0 ? 'Description' : ''}
                    type="text"
                    value={l.description}
                    onChange={(e) => setLine(i, { description: e.target.value })}
                  />
                </div>
                <div className={l.workPeriod ? 'col-span-4 sm:col-span-2' : 'col-span-2'}>
                  {l.workPeriod ? (
                    <Input
                      id={`line-qty-${i}`}
                      label="Durée facturable"
                      value={workPeriods[i]?.duration ?? ''}
                      readOnly
                    />
                  ) : (
                    <Input
                      id={`line-qty-${i}`}
                      label={i === 0 ? 'Qté' : ''}
                      type="text"
                      inputMode="decimal"
                      value={l.quantity}
                      onChange={(e) => setLine(i, { quantity: e.target.value })}
                    />
                  )}
                </div>
                <div className={l.workPeriod ? 'col-span-4 sm:col-span-2' : 'col-span-2'}>
                  <Input
                    id={`line-price-${i}`}
                    readOnly={Boolean(l.issuedTrip) || l.issuedFuel != null}
                    label={i === 0 ? 'Prix unit. ($)' : ''}
                    type="text"
                    inputMode="decimal"
                    value={l.unitPrice?.value ?? ''}
                    onChange={(e) => {
                      const value = e.target.value;
                      setLine(i, { unitPrice: value.trim() ? { value, source: 'manual' } : null });
                    }}
                  />
                </div>
                <div
                  className={`${l.workPeriod ? 'col-span-4 sm:col-span-2' : 'col-span-2'} flex items-center justify-between gap-1 pb-2`}
                >
                  <span className="text-sm text-muted">
                    {formatPreviewCents(headerOnlyInvoice?.lines[i]?.amountCents ?? amounts[i])}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeLine(i)}
                    disabled={
                      displayedLines.length <= 1 || (invoice?.status === 'ENVOYEE' && Boolean(l.workTicket))
                    }
                    aria-label="Retirer la ligne"
                    className="text-muted hover:text-danger disabled:opacity-30"
                  >
                    ✕
                  </button>
                </div>
                {l.workPeriod && (
                  <div className="col-span-12 grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Input
                      id={`line-start-${i}`}
                      readOnly={Boolean(l.issuedTrip) || l.issuedFuel != null}
                      label="Début"
                      type="time"
                      value={l.workPeriod.startTime}
                      onChange={(e) => setWorkPeriod(i, { startTime: e.target.value })}
                    />
                    <Input
                      id={`line-end-${i}`}
                      readOnly={Boolean(l.issuedTrip) || l.issuedFuel != null}
                      label="Fin"
                      type="time"
                      value={l.workPeriod.endTime}
                      onChange={(e) => setWorkPeriod(i, { endTime: e.target.value })}
                    />
                    <Input
                      id={`line-lunch-${i}`}
                      readOnly={Boolean(l.issuedTrip) || l.issuedFuel != null}
                      label="Lunch (minutes)"
                      inputMode="numeric"
                      value={l.workPeriod.lunchMinutes}
                      onChange={(e) => setWorkPeriod(i, { lunchMinutes: e.target.value })}
                    />
                    {(l.workTicket || l.workPeriod.endsNextDay) && (
                      <OvernightFields
                        id={`validated-minutes-${i}`}
                        draft={l.workPeriod}
                        readOnly={Boolean(l.issuedTrip) || l.issuedFuel != null}
                        requiresManualTotal={workPeriods[i]?.requiresManualTotal}
                        onChange={(changes) => setWorkPeriod(i, changes)}
                      />
                    )}
                    {showWorkPeriodErrors && workPeriods[i]?.error && (
                      <p role="alert" className="text-xs text-danger sm:col-span-3">
                        {workPeriods[i]?.error}
                      </p>
                    )}
                  </div>
                )}
                {l.issuedTrip && l.workTicket && (
                  <div className="col-span-12 rounded-lg border border-border p-3 text-sm">
                    <p>
                      {doubleTripDescription(l.workTicket)} · {formatBillableMinutes(l.issuedTrip.minutes)}
                      {' · '}{formatDoubleTripRate(l.issuedTrip.rateBps)}
                      {' · '}{formatCents(l.issuedTrip.amountCents)}
                    </p>
                    <p className="text-xs text-muted">{ISSUED_DOUBLE_TRIP_ERROR}</p>
                  </div>
                )}
                {l.workPeriod && l.workTicket?.workDate && l.workTicket.truck.trim() && (
                  <div className="col-span-12 flex flex-wrap items-center gap-3 text-sm">
                    {canAddDays && (
                      <Button type="button" variant="secondary" size="sm" onClick={() => setFuelDialog({ workDate: l.workTicket!.workDate })}>
                        {activeRates.some((r) => r.workDate === l.workTicket?.workDate && r.rateBps)
                          ? 'Modifier la surcharge carburant'
                          : 'Ajouter une surcharge carburant'}
                      </Button>
                    )}
                    {fuelRows[i] && (
                      <span>
                        {fuelRows[i].description} · {fuelRows[i].rate} · {formatCents(fuelRows[i].amountCents)}
                      </span>
                    )}
                    {l.issuedFuel != null && <p className="text-xs text-muted">{ISSUED_FUEL_ERROR}</p>}
                  </div>
                )}
                {!isEdit && l.workTicket && (
                  <p className="col-span-12 text-sm text-muted">
                    {l.workTicket.truck} · {l.workTicket.workDate}
                  </p>
                )}
                {canEditTickets && invoice && (
                  <WorkTicketFields
                    index={i}
                    projectId={projectId}
                    lineId={l.id}
                    ticket={l.workTicket}
                    invoiceId={invoice.id}
                    description={l.description}
                    period={l.workPeriod}
                    duration={workPeriods[i]?.duration}
                    attachments={attachments}
                    usedIds={usedAttachmentIds}
                    onChange={(workTicket) => {
                      const previous = l.workTicket;
                      const number = previous?.number?.trim();
                      // Le premier scan complète le bon sur lequel le total a été validé.
                      if (
                        previous?.workDate !== workTicket?.workDate ||
                        previous?.truck !== workTicket?.truck ||
                        (number && number !== workTicket?.number?.trim()) ||
                        (previous?.attachmentId && previous.attachmentId !== workTicket?.attachmentId)
                      ) {
                        setWorkPeriod(i, { validatedMinutes: undefined });
                      }
                      setLine(i, { workTicket });
                    }}
                  />
                )}
                {(canEditTickets || (!isEdit && l.workTicket)) && (
                  <DoubleTripFields
                    index={i}
                    rateBps={
                      l.workPeriod && l.workTicket
                        ? doubleTripRateOn(selectedProject, l.workTicket.workDate)
                        : null
                    }
                    input={l.doubleTrip}
                    preview={trips[i]}
                    billableMinutes={workPeriods[i]?.billableMinutes}
                    showErrors={showWorkPeriodErrors}
                    onChange={(doubleTrip) => {
                      if (doubleTrip?.expectedRateBps !== l.doubleTrip?.expectedRateBps)
                        setError('');
                      setLine(i, { doubleTrip });
                    }}
                  />
                )}
              </div>
            ))}
            {'error' in fuel && <p role="alert" className="text-sm text-danger">{fuel.error}</p>}
            <div className="mt-4 flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={addLine}>
                + Ajouter une ligne
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={addHourlyLine}
              >
                + Ajouter une ligne horaire
              </Button>
              {canAddDays && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setRateMessage('');
                    setWorkWeek(issueDate || todayYmd());
                  }}
                >
                  Ajouter des journées
                </Button>
              )}
              {canAddDays && (
                <Button type="button" variant="secondary" size="sm" onClick={() => setFuelDialog({})}>
                  Ajouter une surcharge carburant
                </Button>
              )}
            </div>
          </fieldset>
        </Card>

        {/* Totaux */}
        <Card padded>
          <dl className="ml-auto max-w-xs space-y-1 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted">Sous-total</dt>
              <dd className="text-fg">{formatPreviewCents(totals?.subtotalCents)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">TPS (5 %)</dt>
              <dd className="text-fg">{formatPreviewCents(totals?.gstCents)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted">TVQ (9,975 %)</dt>
              <dd className="text-fg">{formatPreviewCents(totals?.qstCents)}</dd>
            </div>
            <div className="flex justify-between border-t border-border pt-2 font-semibold">
              <dt className="text-fg">Total</dt>
              <dd className="text-fg">{formatPreviewCents(totals?.totalCents)}</dd>
            </div>
          </dl>
        </Card>

        {/* Notes */}
        <Card padded>
          <div className="flex flex-col gap-1">
            <label htmlFor="inv-notes" className="text-sm font-medium text-fg">
              Notes
            </label>
            <textarea
              id="inv-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={submitting || !invoiceReady}
              rows={2}
              className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
            />
          </div>
        </Card>

        <Button type="submit" disabled={submitting || !canSubmit}>
          {isEdit
            ? submitting
              ? 'Enregistrement…'
              : 'Enregistrer'
            : submitting
              ? 'Création…'
              : 'Créer la facture'}
        </Button>
        {canStartEmpty && (
          <Button id="start-empty" className="ml-3" type="submit" variant="secondary" disabled={submitting || !canSubmit}>
            Créer un brouillon pour numériser les bons
          </Button>
        )}
      </form>
      {fuelDialog && canAddDays && (
        <FuelDialog
          initialDate={fuelDialog.workDate}
          services={services}
          hasUndatedHours={displayedLines.some((line) => line.workPeriod && !line.workTicket?.workDate)}
          rates={activeRates}
          onCancel={() => {
            setFuelDialog(null);
            if (fuelDialog.fromMenu) embedded?.onCancel();
          }}
          onConfirm={(changes) => {
            const changed = new Set(changes.map((r) => r.workDate));
            setFuelRates((prev) => [...prev.filter((r) => !changed.has(r.workDate)), ...changes]);
            setFuelDialog(null);
            setError('');
          }}
        />
      )}
      {workWeek !== null && canAddDays && selectedProject && (
        <WorkDaysDialog
          open={rateDialog === null}
          onConfigureRate={canConfigureDayRate ? () => setRateDialog('doubleTrip') : undefined}
          rateMessage={rateMessage}
          weekDate={workWeek}
          onWeekChange={setWorkWeek}
          dates={workWeek ? workWeekDates(workWeek) : []}
          project={selectedProject}
          onCancel={() => setWorkWeek(null)}
          onAdd={(days) => {
            const added = days.map(({ truck, workDate, period, doubleTrip }): LineDraft => ({
              ...EMPTY_LINE,
              description: 'Intervention — ' + truck,
              isHourly: true,
              workPeriod: periodDraft(period),
              workTicket: { truck, workDate },
              doubleTrip,
              unitPrice:
                hourlyUnitPrice === null ? null : { value: hourlyUnitPrice, source: 'project' },
            }));
            setLines((prev) =>
              prev.length === 1 && prev[0] === EMPTY_LINE ? added : [...prev, ...added],
            );
            setWorkWeek(null);
          }}
        />
      )}
      {/* Conserver le résultat du PATCH tant que la relecture du taux reste à faire. */}
      {(rateDialog || canConfigureDayRate) && selectedProject && (
        <ProjectRateDialog
          key={selectedProject.id + (rateDialog ?? 'doubleTrip')}
          open={rateDialog !== null}
          kind={rateDialog ?? 'doubleTrip'}
          project={selectedProject}
          onCancel={() => setRateDialog(null)}
          onSaved={onRateSaved}
        />
      )}
    </div>
  );
}
