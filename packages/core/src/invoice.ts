import type { Client } from './client';
import type { Contact } from './contact';
import { crossesMontrealClockChange } from './invoice-dates';
import { doubleTripRateOn, type DoubleTripSchedule, type Project } from './project';

/** Délais Net proposés pour une facture et dans les fiches client et chantier. */
export const PAYMENT_TERM_DAYS = [30, 45, 60, 90] as const;

export type InvoiceStatus = 'BROUILLON' | 'ENVOYEE' | 'PAYEE' | 'ANNULEE';

export interface InvoiceStatusHistoryEntry {
  id: string;
  previousStatus: InvoiceStatus;
  newStatus: InvoiceStatus;
  actorId: string;
  actorName: string;
  transitionedAt: string;
  note: string | null;
}

/** Mode d'encaissement enregistré au moment de marquer une facture payée. */
export const PAYMENT_METHODS = [
  'VIREMENT', 'DEPOT_DIRECT', 'CHEQUE', 'CARTE', 'COMPTANT', 'AUTRE',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Taux de taxes du Québec. */
export const GST_RATE = 0.05; // TPS
export const QST_RATE = 0.09975; // TVQ

export interface InvoiceTotals {
  subtotalCents: number;
  gstCents: number;
  qstCents: number;
  totalCents: number;
}

/** Plage horaire locale, au format HH:mm (24 h). */
export interface InvoiceWorkPeriod {
  startTime: string;
  endTime: string;
  lunchMinutes: number;
  /** La date de départ est celle du bon de travail. */
  endsNextDay?: boolean;
  /** Total net lu sur le bon lors d'un changement d'heure. */
  validatedMinutes?: number;
}

export interface WorkTicketResult {
  id: string;
  number?: string;
  truck: string;
  workDate: string;
  project: string | null;
  invoiceId: string;
  reference: string | null;
  attachment: { id: string; fileName: string } | null;
}

export interface InvoiceWorkTicket {
  truck: string;
  workDate: string;
  number?: string;
  attachmentId?: string;
}

export const ARCHIVED_PROJECT_INVOICE_ERROR =
  'Ce chantier a été archivé. Choisissez un autre chantier ou réactivez-le avant d’enregistrer la facture.';

export const ISSUED_DOUBLE_TRIP_ERROR =
  'Après envoi, le voyage en double, son tarif horaire et sa plage de travail doivent rester inchangés.';

export interface DoubleTripInput {
  minutes: number;
  /** Contrôle de concurrence uniquement. Le serveur consulte le chantier pour le calcul. */
  expectedRateBps: number;
}

export interface DoubleTrip {
  minutes: number;
  rateBps: number;
  amountCents: number;
}

export interface FuelRate {
  workDate: string;
  /** Centièmes de pourcentage. Une saisie à zéro retire le taux de la journée. */
  rateBps: number;
}

export interface InvoiceLine {
  fuelAmountCents?: number;
  doubleTrip?: DoubleTrip;
  workTicket?: InvoiceWorkTicket;
  id: string;
  description: string;
  /** Quantité (peut être décimale, ex. des heures). */
  quantity: number;
  unitPriceCents: number;
  amountCents: number;
  workPeriod?: InvoiceWorkPeriod;
}

/** Pièce jointe d'une facture (jointe au courriel d'envoi). */
export interface InvoiceAttachment {
  id: string;
  invoiceId: string;
  /** Nom affiché, éditable. */
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

/** Dernier résultat du transport de courriel intégré, avec le dernier succès séparé. */
export interface InvoiceEmailTrace {
  attemptedAt: string;
  recipients: string[];
  subject: string;
  outcome: 'SUCCEEDED' | 'FAILED';
  errorMessage: string | null;
  lastSuccessAt: string | null;
}

export interface Invoice extends InvoiceTotals {
  fuelRates?: FuelRate[];
  id: string;
  /** Numéro interne (SERIAL) — sert de clé de tri, non affiché. */
  number: number;
  /** Référence officielle « FAC-AAAA-NNNN » (null tant que brouillon). */
  reference: string | null;
  sequenceYear: number | null;
  sequenceNo: number | null;
  status: InvoiceStatus;
  clientId: string;
  /** Présent dans le détail / la liste. */
  client?: Client;
  projectId: string | null;
  project?: Project;
  billingContactId: string | null;
  billingContact?: Contact;
  issueDate: string;
  dueDate: string | null;
  notes: string | null;
  /** Date d'archivage (ISO) ; null si actif. */
  archivedAt: string | null;
  /** Encaissement (« marquer payée ») : date ISO + mode. Null hors statut PAYEE. */
  paidAt: string | null;
  paymentMethod: PaymentMethod | null;
  /** Calculé serveur : supprimable seulement si statut BROUILLON. */
  deletable?: boolean;
  /** Calculé serveur : modifiable seulement en BROUILLON ou ENVOYEE. */
  editable?: boolean;
  /** Correction financière du carburant disponible sur la fiche envoyée. */
  canCorrectFuel?: boolean;
  /** Le montant courant diffère du dernier total accepté connu. */
  reminderRequiresResend?: boolean;
  lines: InvoiceLine[];
  /** Pièces jointes (présentes dans le détail). */
  attachments?: InvoiceAttachment[];
  /** Présente dans le détail. Null tant qu'aucun résultat n'a été enregistré. */
  emailTrace?: InvoiceEmailTrace | null;
  /** Date ISO du dernier rappel manuel accepté par le transport. */
  lastReminderSentAt?: string | null;
  /** Début d’une tentative, sans présumer son acceptation ni sa réception. */
  pendingReminder?: { id: string; startedAt: string };
  /** Premier envoi sans acceptation ni refus SMTP confirmé. Présent sur la fiche. */
  emailNeedsVerification?: boolean;
  /** La réservation empêche tout nouvel envoi de ce brouillon. */
  emailSendBlocked?: boolean;
  /** Renvoi corrigé accepté dont la publication doit être terminée sans nouvel envoi. */
  resendFinalizationPending?: boolean;
  /** Échéance prévue au premier envoi, ou conservée après acceptation. */
  firstSendDueDate?: string | null;
  /** Référence préparée pour le PDF, distincte de la référence officielle. */
  reservedReference?: string | null;
  /** Présent dans le détail, dans l’ordre des transitions enregistrées. */
  statusHistory?: InvoiceStatusHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

/** Agrégats pour le tableau de bord. */
export interface InvoiceStats {
  /** Encaissé (factures PAYÉE). */
  paidCents: number;
  /** À recevoir (factures ENVOYÉE, en attente de paiement). */
  outstandingCents: number;
  /** En retard (ENVOYÉE dont l'échéance est passée). */
  overdueCents: number;
  overdueCount: number;
  /** Chiffre d'affaires émis durant le mois courant (hors ANNULÉE). */
  currentMonthCents: number;
  countByStatus: Record<InvoiceStatus, number>;
  /** Dernières factures (avec client). */
  recent: Invoice[];
}

export interface CreateInvoiceLineInput {
  description: string;
  quantity: number;
  unitPriceCents: number;
  /** Lorsqu'elle est fournie, la plage détermine la quantité horaire. */
  workPeriod?: InvoiceWorkPeriod;
}

export interface CreateInvoiceRequest {
  fuelRates?: FuelRate[];
  clientId: string;
  projectId?: string | null;
  billingContactId?: string | null;
  issueDate?: string;
  dueDate?: string | null;
  /** Délai Net choisi explicitement. Null pour une échéance manuelle. */
  paymentTermDays?: number | null;
  notes?: string | null;
  lines: (CreateInvoiceLineInput & {
    doubleTrip?: DoubleTripInput | null;
    workTicket?: Pick<InvoiceWorkTicket, 'truck' | 'workDate'> | null;
  })[];
}

/**
 * Édition du contenu d'une facture (BROUILLON ou ENVOYEE).
 * Sur une facture déjà sans projet, omettre les lignes permet d'éditer l'en-tête seul.
 */
export interface UpdateInvoiceRequest {
  fuelRates?: FuelRate[];
  /** Version retournée dans updatedAt au chargement du formulaire. */
  expectedUpdatedAt: string;
  clientId?: string;
  projectId?: string | null;
  billingContactId?: string | null;
  issueDate?: string;
  dueDate?: string | null;
  /** Délai Net choisi explicitement. Null pour une échéance manuelle. */
  paymentTermDays?: number | null;
  notes?: string | null;
  lines?: (CreateInvoiceLineInput & {
    id?: string;
    /** Ancien taux vérifié lors de la confirmation d’une nouvelle majoration du brouillon. */
    confirmedPreviousRateBps?: number;
    workTicket?: InvoiceWorkTicket | null;
    /** Omettre pour conserver la saisie, envoyer null pour la retirer. */
    doubleTrip?: DoubleTripInput | null;
  })[];
}

export interface RecordInvoicePaymentRequest {
  paidAt: string;
  paymentMethod: PaymentMethod;
  /** Montant intégral confirmé par l’utilisateur, en cents. */
  amountCents: number;
}

export interface RecordInvoicePaymentsRequest {
  paidAt: string;
  paymentMethod: PaymentMethod;
  invoices: { id: string; amountCents: number; expectedUpdatedAt: string }[];
}

export type InvoicePaymentResult =
  | { id: string; recorded: true }
  | { id: string; recorded: false; reason: string };

/** Envoi (ou rappel) d'une facture par courriel. */
export interface SendInvoiceRequest {
  /** Demande explicite de renvoi d’une facture déjà envoyée. */
  resend?: boolean;
  /** Révision du brouillon présenté, obligatoire au premier envoi sans aperçu. */
  expectedFirstSendUpdatedAt?: string;
  /** Échéance présentée au composeur, même sans ouverture du PDF. */
  expectedFirstSendDueDate?: string | null;
  /** Version de l’aperçu du premier envoi, si consulté. */
  firstSendPreview?: string;
  /** Version des données du PDF consulté dans le composeur de renvoi. */
  resendPreview?: string;
  /** Total utilisé pour composer le rappel, avant un éventuel renvoi concurrent. */
  expectedReminderTotalCents?: number;
  to: string;
  subject: string;
  body?: string;
  /** Pièces jointes à joindre (ids). Absent = toutes les pièces jointes de la facture. */
  attachmentIds?: string[];
}

export interface SendInvoiceResponse {
  sent: boolean;
  /** Statut après envoi (la facture passe de BROUILLON à ENVOYEE). */
  newStatus?: InvoiceStatus;
}

/** Montant d'une ligne en cents (arrondi au cent le plus proche). */
export function computeLineAmountCents(quantity: number, unitPriceCents: number): number {
  return Math.round(quantity * unitPriceCents);
}

const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function minuteOfDay(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function validateInvoiceWorkPeriod(
  period: InvoiceWorkPeriod,
  workDate?: string,
): ({ billableMinutes: number } | { error: string }) & { requiresManualTotal?: boolean } {
  const { startTime, endTime, lunchMinutes } = period;
  if (
    typeof startTime !== 'string' ||
    startTime.length !== 5 ||
    !CLOCK_TIME.test(startTime) ||
    typeof endTime !== 'string' ||
    endTime.length !== 5 ||
    !CLOCK_TIME.test(endTime)
  ) {
    return { error: 'Saisissez des heures de début et de fin valides (HH:mm).' };
  }
  const { endsNextDay, validatedMinutes } = period;
  if (endsNextDay !== undefined && typeof endsNextDay !== 'boolean') {
    return { error: 'Précisez si la fin est le lendemain.' };
  }
  const duration = minuteOfDay(endTime) - minuteOfDay(startTime) + (endsNextDay ? 1440 : 0);
  if (duration > 1440) return { error: 'Un quart ne peut pas dépasser 24 heures.' };
  if (duration < 0) {
    return { error: 'L’heure de fin ne peut pas être avant l’heure de début.' };
  }
  if (!Number.isInteger(lunchMinutes) || lunchMinutes < 0) {
    return { error: 'Le lunch doit être un nombre entier de minutes, au minimum 0.' };
  }
  if (endsNextDay) {
    const day = workDate && new Date(workDate + 'T00:00:00Z');
    if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== workDate) {
      return { error: 'Indiquez la date de départ sur le bon de travail.' };
    }
    const start = day.getTime() + minuteOfDay(startTime) * 60000;
    if (crossesMontrealClockChange(start, start + duration * 60000)) {
      if (lunchMinutes > 1440) return { error: 'Le lunch ne peut pas dépasser 24 heures.' };
      if (
        validatedMinutes === undefined ||
        !Number.isInteger(validatedMinutes) ||
        validatedMinutes < 0 ||
        validatedMinutes > 1440
      ) {
        return {
          requiresManualTotal: true,
          error:
            'Changement d’heure à Montréal. Saisissez le total net validé sur le bon, en minutes entières (0 à 1 440).',
        };
      }
      if (validatedMinutes + lunchMinutes > 1440) {
        return {
          requiresManualTotal: true,
          error: 'Le total validé et le lunch ne peuvent pas dépasser 24 heures.',
        };
      }
      return { requiresManualTotal: true, billableMinutes: validatedMinutes };
    }
  }
  if (validatedMinutes !== undefined) {
    return { error: 'Le total du bon est réservé aux nuits de changement d’heure.' };
  }
  if (lunchMinutes > duration) {
    return { error: 'Le lunch ne peut pas dépasser la durée entre le début et la fin.' };
  }
  return { billableMinutes: duration - lunchMinutes };
}

export function formatInvoiceLineQuantity(line: InvoiceLine): string {
  const period =
    line.workPeriod && validateInvoiceWorkPeriod(line.workPeriod, line.workTicket?.workDate);
  return period && 'billableMinutes' in period
    ? formatBillableMinutes(period.billableMinutes)
    : String(line.quantity);
}

export function computeHourlyLineAmountCents(
  minutes: number,
  unitPriceCents: number,
  rateBps = 10_000,
): number {
  // Toutes les valeurs restent entières jusqu’à la division finale, même pour la majoration.
  return Math.round((minutes * unitPriceCents * rateBps) / (60 * 10_000));
}

export function priceDoubleTrip(
  input: DoubleTripInput,
  project: DoubleTripSchedule | null | undefined,
  workDate: string,
  billableMinutes: number | null,
  unitPriceCents: number,
): DoubleTrip | { error: string; code?: string } {
  const rateBps = doubleTripRateOn(project, workDate);
  if (rateBps == null) {
    return {
      error: 'Le chantier doit autoriser les voyages en double et préciser le pourcentage.',
    };
  }
  if (rateBps !== input.expectedRateBps) {
    return {
      code: 'DOUBLE_TRIP_RATE_CHANGED',
      error: `Le pourcentage applicable le ${workDate} est de ${formatDoubleTripRate(rateBps)}. Vérifiez le voyage en double.`,
    };
  }
  const { minutes } = input;
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes % 15 !== 0) {
    return { error: 'Saisissez une durée positive par tranches de 15 minutes.' };
  }
  if (billableMinutes === null || minutes > billableMinutes) {
    return {
      error: 'Le voyage en double doit être inclus dans la durée facturable de la ligne horaire.',
    };
  }
  return {
    minutes,
    rateBps,
    amountCents: computeHourlyLineAmountCents(minutes, unitPriceCents, rateBps),
  };
}

export function formatDoubleTripRate(rateBps: number): string {
  return (rateBps / 100).toLocaleString('fr-CA') + ' %';
}

export function doubleTripDescription(ticket: InvoiceWorkTicket): string {
  return `Voyage en double · ${ticket.truck} · ${ticket.workDate}`;
}

export function formatBillableMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * Calcule les totaux d'une facture (Québec : TPS 5 % et TVQ 9,975 %,
 * toutes deux appliquées sur le sous-total, sans composition). Tout en cents entiers.
 */
export function computeInvoiceTotals(
  lines: ReadonlyArray<{ quantity: number; unitPriceCents: number }>,
): InvoiceTotals {
  return computeInvoiceTotalsFromAmounts(
    lines.map((line) => computeLineAmountCents(line.quantity, line.unitPriceCents)),
  );
}

export function computeInvoiceTotalsFromAmounts(amountsCents: readonly number[]): InvoiceTotals {
  const subtotalCents = amountsCents.reduce((sum, amount) => sum + amount, 0);
  const gstCents = Math.round(subtotalCents * GST_RATE);
  const qstCents = Math.round(subtotalCents * QST_RATE);
  return {
    subtotalCents,
    gstCents,
    qstCents,
    totalCents: subtotalCents + gstCents + qstCents,
  };
}

/** Formate un montant en cents vers une chaîne « 1 234,56 $ » (locale fr-CA). */
export function formatCents(cents: number): string {
  return new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' }).format(cents / 100);
}

/**
 * Référence affichée d'une facture : « FAC-AAAA-NNNN » si finalisée,
 * sinon « Brouillon » (facture non encore envoyée, sans numéro officiel).
 */
export function formatInvoiceRef(invoice: Pick<Invoice, 'reference'>): string {
  return invoice.reference ?? 'Brouillon';
}

export interface InvoiceNotification {
  invoiceId: string;
  reference: string;
  kind: 'VERIFY_SEND' | 'OVERDUE';
  read: boolean;
}
