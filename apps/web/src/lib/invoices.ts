import type {
  Contact,
  CreateInvoiceRequest,
  FuelRate,
  Invoice,
  InvoiceAttachment,
  InvoiceStats,
  InvoiceStatus,
  Paginated,
  RecordInvoicePaymentRequest,
  RecordInvoicePaymentsRequest,
  InvoicePaymentResult,
  SendInvoiceRequest,
  SendInvoiceResponse,
  UpdateInvoiceRequest,
} from '@facturation/core';
import { ApiError, ApiNetworkError, apiFetch, apiFetchBlob, apiFetchBlobWithHeaders } from './api';

export interface ListInvoicesParams {
  page?: number;
  pageSize?: number;
  /** true → afficher uniquement les factures archivées (sinon, uniquement les actives). */
  archivedOnly?: boolean;
  /** Filtrer par statut. */
  status?: InvoiceStatus;
  /** Seulement les factures ENVOYÉE en retard. */
  overdue?: boolean;
}

/** Query string pour GET /invoices. Pure, testable. */
export function buildInvoicesQuery(params: ListInvoicesParams): string {
  const sp = new URLSearchParams();
  if (params.page) sp.set('page', String(params.page));
  if (params.pageSize) sp.set('pageSize', String(params.pageSize));
  if (params.archivedOnly) sp.set('archivedOnly', 'true');
  if (params.status) sp.set('status', params.status);
  if (params.overdue) sp.set('overdue', 'true');
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

/** Convertit une saisie en dollars (« 50 », « 50.5 », « 50,50 ») en cents entiers. Pure. */
export function dollarsToCents(input: string): number {
  const n = Number.parseFloat(input.replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** Cents → saisie en dollars à 2 décimales. Pure. */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function getInvoiceStats(): Promise<InvoiceStats> {
  return apiFetch<InvoiceStats>('/invoices/stats');
}

export function listInvoices(params: ListInvoicesParams = {}): Promise<Paginated<Invoice>> {
  return apiFetch<Paginated<Invoice>>(`/invoices${buildInvoicesQuery(params)}`, { cache: 'no-store' });
}

const invoiceStatuses: readonly InvoiceStatus[] = ['BROUILLON', 'ENVOYEE', 'PAYEE', 'ANNULEE'];

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

export function hasInvoiceRecipientData(invoice: Partial<Invoice>): boolean {
  const { client, clientId, project, projectId, billingContact, billingContactId } = invoice;
  if (
    typeof clientId !== 'string' ||
    client?.id !== clientId ||
    typeof client.companyName !== 'string' ||
    !isNullableString(client.email)
  ) {
    return false;
  }
  const hasContactData = (contact: Contact) =>
    typeof contact?.id === 'string' &&
    contact.companyId === clientId &&
    isNullableString(contact.archivedAt) &&
    isNullableString(contact.email);

  // Après édition, un chantier incomplet ne doit pas déclencher un repli sur le client.
  if (projectId === null) {
    if (project != null) return false;
  } else if (
    typeof projectId !== 'string' ||
    project?.id !== projectId ||
    project.companyId !== clientId ||
    !Array.isArray(project.billingContacts) ||
    !project.billingContacts.every(hasContactData)
  ) {
    return false;
  }

  if (billingContactId === null) return billingContact == null;
  return (
    typeof billingContactId === 'string' &&
    billingContact?.id === billingContactId &&
    typeof billingContact.name === 'string' &&
    hasContactData(billingContact)
  );
}

/** Vérifie la version, le statut et les données de détail nécessaires au composeur. */
function readInvoiceDetail(response: unknown, id: string): Invoice {
  const invoice = response as Partial<Invoice> | null | undefined;
  if (
    !invoice ||
    invoice.id !== id ||
    typeof invoice.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(invoice.updatedAt)) ||
    !invoice.status ||
    !invoiceStatuses.includes(invoice.status) ||
    typeof invoice.editable !== 'boolean' ||
    typeof invoice.issueDate !== 'string' ||
    !isNullableString(invoice.dueDate) ||
    !isNullableString(invoice.reference) ||
    !isNullableString(invoice.notes) ||
    ![
      invoice.number,
      invoice.subtotalCents,
      invoice.gstCents,
      invoice.qstCents,
      invoice.totalCents,
    ].every(Number.isFinite) ||
    !Array.isArray(invoice.lines) ||
    invoice.lines.some(
      (line) => typeof line?.id !== 'string' || typeof line.description !== 'string',
    ) ||
    !Array.isArray(invoice.attachments) ||
    invoice.attachments.some(
      (attachment) =>
        typeof attachment?.id !== 'string' ||
        attachment.invoiceId !== id ||
        typeof attachment.fileName !== 'string',
    ) ||
    !hasInvoiceRecipientData(invoice)
  ) {
    throw new Error('Réponse de facture incomplète ou inattendue.');
  }
  return invoice as Invoice;
}

export async function getInvoice(
  id: string,
  options: Pick<RequestInit, 'signal' | 'cache'> & { requireComplete?: boolean } = {},
): Promise<Invoice> {
  const { requireComplete, ...requestOptions } = options;
  const invoice = await apiFetch<Invoice>(`/invoices/${id}`, requestOptions);
  return requireComplete ? readInvoiceDetail(invoice, id) : invoice;
}

export function createInvoice(data: CreateInvoiceRequest): Promise<Invoice> {
  return apiFetch<Invoice>('/invoices', { method: 'POST', body: JSON.stringify(data) });
}

/** Édite le contenu d'une facture (BROUILLON ou ENVOYEE). */
export async function updateInvoice(id: string, data: UpdateInvoiceRequest): Promise<Invoice> {
  return saveRevision(id, `/invoices/${id}`, data);
}

export function correctInvoiceFuel(invoice: Invoice, change: FuelRate): Promise<Invoice> {
  return saveRevision(invoice.id, `/invoices/${invoice.id}/fuel`, {
    ...change,
    expectedUpdatedAt: invoice.updatedAt,
  });
}

async function saveRevision(id: string, path: string, data: { expectedUpdatedAt: string }) {
  const response = await apiFetch<unknown>(path, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
  const saved = readInvoiceDetail(response, id);
  if (Date.parse(saved.updatedAt) <= Date.parse(data.expectedUpdatedAt)) {
    throw new Error('La réponse ne confirme pas une nouvelle version de la facture.');
  }
  return saved;
}

export async function attachWorkTicket(
  invoice: Pick<Invoice, 'id' | 'updatedAt'>,
  lineId: string,
  attachmentId: string,
): Promise<Invoice> {
  const response = await apiFetch<unknown>(`/invoices/${invoice.id}/lines/${lineId}/work-ticket`, {
    method: 'PATCH',
    body: JSON.stringify({ attachmentId, expectedUpdatedAt: invoice.updatedAt }),
  });
  return readInvoiceDetail(response, invoice.id);
}

export function recordInvoicePayment(
  id: string,
  payment: RecordInvoicePaymentRequest,
): Promise<Invoice> {
  return apiFetch<Invoice>(`/invoices/${id}/payment`, {
    method: 'PATCH',
    body: JSON.stringify(payment),
  });
}

export function recordInvoicePayments(
  payment: RecordInvoicePaymentsRequest,
): Promise<InvoicePaymentResult[]> {
  return apiFetch<InvoicePaymentResult[]>('/invoices/payments', {
    method: 'POST',
    body: JSON.stringify(payment),
  });
}

export function cancelInvoice(id: string): Promise<Invoice> {
  return apiFetch<Invoice>(`/invoices/${id}/cancel`, { method: 'PATCH' });
}

/** Envoie la facture par courriel (PDF joint). Finalise un brouillon (FAC-AAAA + ENVOYEE). */
export function sendInvoice(id: string, data: SendInvoiceRequest): Promise<SendInvoiceResponse> {
  return apiFetch<SendInvoiceResponse>(`/invoices/${id}/send`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export function finalizeInvoiceResend(id: string): Promise<void> {
  return apiFetch<void>(`/invoices/${id}/finalize-resend`, { method: 'POST' });
}

export function verifyInvoiceReminder(id: string, attemptId: string): Promise<void> {
  return apiFetch<void>(`/invoices/${id}/reminders/${attemptId}/verify`, { method: 'POST' });
}

/** Envoie un rappel de paiement par courriel (facture ENVOYEE). */
export function sendInvoiceReminder(id: string, data: SendInvoiceRequest): Promise<{ sent: boolean }> {
  return apiFetch<{ sent: boolean }>(`/invoices/${id}/remind`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export function deleteInvoice(id: string): Promise<void> {
  return apiFetch<void>(`/invoices/${id}`, { method: 'DELETE' });
}

export function archiveInvoice(id: string): Promise<Invoice> {
  return apiFetch<Invoice>(`/invoices/${id}/archive`, { method: 'PATCH' });
}

export function unarchiveInvoice(id: string): Promise<Invoice> {
  return apiFetch<Invoice>(`/invoices/${id}/unarchive`, { method: 'PATCH' });
}

/** Récupère le PDF d'une facture (fetch authentifié + refresh 401 → blob). */
export function fetchInvoicePdfBlob(id: string): Promise<Blob> {
  return apiFetchBlob(`/invoices/${id}/pdf`);
}

export async function fetchFirstSendPreview(id: string) {
  const { blob, headers } = await apiFetchBlobWithHeaders(`/invoices/${id}/first-send-pdf`);
  const version = headers.get('X-First-Send-Preview');
  const totalCents = Number(headers.get('X-First-Send-Total-Cents') || NaN);
  const dueDate = headers.get('X-First-Send-Due-Date');
  if (!version || !Number.isSafeInteger(totalCents) || dueDate === null) {
    throw new Error('Aperçu du premier envoi incomplet.');
  }
  return { blob, version, totalCents, dueDate: dueDate || null };
}

export async function fetchResendPreview(id: string) {
  const { blob, headers } = await apiFetchBlobWithHeaders(`/invoices/${id}/resend-pdf`);
  const version = headers.get('X-Resend-Preview');
  const totalCents = Number(headers.get('X-Resend-Total-Cents') || NaN);
  if (!version || !Number.isSafeInteger(totalCents)) {
    throw new Error('Version ou montant de l’aperçu manquant.');
  }
  return { blob, version, totalCents };
}

/** Télécharge le PDF d'une facture (fetch authentifié → blob → téléchargement navigateur). */
export async function downloadInvoicePdf(id: string, refOrNumber: string | number): Promise<void> {
  const blob = await fetchInvoicePdfBlob(id);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `facture-${refOrNumber}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// Pièces jointes (les endpoints retournent la liste à jour)
// ---------------------------------------------------------------------------

function attachmentUploadErrorMessage(error: unknown): string {
  const checkAttachments = 'Rechargez la facture et vérifiez ses pièces jointes avant de réessayer.';
  if (error instanceof ApiNetworkError) {
    return `Connexion réseau interrompue. ${checkAttachments}`;
  }
  if (error instanceof ApiError) {
    if (error.status === 400) {
      return 'Fichier invalide ou non pris en charge. Choisissez un fichier PDF, PNG ou JPEG lisible.';
    }
    if (error.status === 413) {
      return 'Le fichier dépasse la limite de 15 Mo. Choisissez un fichier plus petit.';
    }
    if (error.status >= 500) {
      return `Le serveur ne confirme pas le téléversement. ${checkAttachments}`;
    }
  }
  return `Téléversement non confirmé. ${checkAttachments}`;
}

export async function uploadInvoiceAttachment(invoiceId: string, file: File): Promise<InvoiceAttachment[]> {
  const formData = new FormData();
  formData.append('file', file);
  try {
    return await apiFetch<InvoiceAttachment[]>(`/invoices/${invoiceId}/attachments`, {
      method: 'POST',
      body: formData,
    });
  } catch (error) {
    throw new Error(attachmentUploadErrorMessage(error));
  }
}

export function renameInvoiceAttachment(
  invoiceId: string,
  attId: string,
  fileName: string,
): Promise<InvoiceAttachment[]> {
  return apiFetch<InvoiceAttachment[]>(`/invoices/${invoiceId}/attachments/${attId}`, {
    method: 'PATCH',
    body: JSON.stringify({ fileName }),
  });
}

export function deleteInvoiceAttachment(invoiceId: string, attId: string): Promise<InvoiceAttachment[]> {
  return apiFetch<InvoiceAttachment[]>(`/invoices/${invoiceId}/attachments/${attId}`, {
    method: 'DELETE',
  });
}

export function fetchInvoiceAttachmentBlob(invoiceId: string, attId: string): Promise<Blob> {
  return apiFetchBlob(`/invoices/${invoiceId}/attachments/${attId}/download`);
}

/** Télécharge une pièce jointe (fetch authentifié → blob → téléchargement). */
export async function downloadInvoiceAttachment(
  invoiceId: string,
  attId: string,
  fileName: string,
): Promise<void> {
  const blob = await fetchInvoiceAttachmentBlob(invoiceId, attId);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
