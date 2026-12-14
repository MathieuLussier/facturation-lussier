import type { Paginated, Purchase, PurchaseInput, PurchaseReceipt } from '@facturation/core';
import { ApiError, apiFetch, apiFetchBlob } from './api';

export function listPurchases(page: number, from: string, to: string, signal: AbortSignal) {
  const query = new URLSearchParams({ page: String(page) });
  if (from) query.set('from', from);
  if (to) query.set('to', to);
  return apiFetch<Paginated<Purchase>>(`/purchases?${query}`, { signal });
}

export function createPurchase(input: PurchaseInput) {
  return apiFetch<Purchase>('/purchases', { method: 'POST', body: JSON.stringify(input) });
}

export function updatePurchase(id: string, changes: Partial<PurchaseInput>) {
  return apiFetch<Purchase>(`/purchases/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
}

export async function savePurchaseReceipt(id: string, file: File, previousId?: string) {
  const body = new FormData();
  body.append('file', file);
  const query = previousId ? `?replaces=${encodeURIComponent(previousId)}` : '';
  try {
    return await apiFetch<PurchaseReceipt>(`/purchases/${id}/receipt${query}`, {
      method: 'PUT',
      body,
    });
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 400) {
        throw new Error('Fichier invalide ou illisible. Choisissez un fichier JPEG, PNG ou PDF.');
      }
      if (error.status === 413) {
        throw new Error('Le fichier dépasse 15 Mio. Choisissez un fichier plus petit.');
      }
      if (error.status < 500) throw error;
    }
    throw new Error(
      'Enregistrement du reçu non confirmé. Fermez cette fenêtre et rouvrez la dépense.',
    );
  }
}

export function fetchPurchaseReceipt(id: string, receiptId: string) {
  return apiFetchBlob(`/purchases/${id}/receipt/${receiptId}`);
}

export function removePurchaseReceipt(id: string, receiptId: string) {
  return apiFetch<void>(`/purchases/${id}/receipt/${receiptId}`, { method: 'DELETE' });
}
