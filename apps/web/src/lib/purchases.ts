import type { Paginated, Purchase, PurchaseInput } from '@facturation/core';
import { apiFetch } from './api';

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
