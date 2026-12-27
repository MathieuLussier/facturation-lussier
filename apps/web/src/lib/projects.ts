import type { Project, CreateProjectRequest, UpdateProjectRequest } from '@facturation/core';
import { MAX_PROJECT_HOURLY_RATE_CENTS } from '@facturation/core';
import { apiFetch } from './api';
import { dollarsToCents } from './invoices';

/** Valide la saisie avant de la convertir en cents, sans arrondir de décimales en trop. */
export function parseHourlyRate(input: string): number | null {
  const value = input.trim();
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(value)) return null;
  const dollars = Number(value.replace(',', '.'));
  if (dollars > MAX_PROJECT_HOURLY_RATE_CENTS / 100) return null;
  return dollarsToCents(value);
}

export const HOURLY_RATE_ERROR = 'Saisissez un taux horaire valide avec au plus deux décimales.';

export const DOUBLE_TRIP_RATE_ERROR =
  'Saisissez un pourcentage entre 0 et 100 avec au plus deux décimales.';

export function parseDoubleTripRate(input: string): number | null {
  const rate = input.trim();
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(rate)) return null;
  const [whole, fraction = ''] = rate.split(/[.,]/);
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return bps <= 10_000 ? bps : null;
}

export interface ListProjectsParams {
  companyId?: string;
  /** Inclure les projets archivés (masqués par défaut). */
  includeArchived?: boolean;
}

export function listProjects(params: ListProjectsParams = {}): Promise<Project[]> {
  const sp = new URLSearchParams();
  if (params.companyId) sp.set('companyId', params.companyId);
  if (params.includeArchived) sp.set('includeArchived', 'true');
  const qs = sp.toString();
  return apiFetch<Project[]>(`/projects${qs ? `?${qs}` : ''}`);
}

export function getProject(id: string): Promise<Project> {
  return apiFetch<Project>(`/projects/${id}`, { cache: 'no-store' });
}

export function initializeDoubleTripRate(id: string, doubleTripRateBps: number): Promise<void> {
  return apiFetch<void>(`/projects/${id}/initial-double-trip-rate`, {
    method: 'PATCH',
    body: JSON.stringify({ doubleTripRateBps }),
  });
}

export function createProject(data: CreateProjectRequest): Promise<Project> {
  return apiFetch<Project>('/projects', { method: 'POST', body: JSON.stringify(data) });
}

export function updateProject(id: string, data: UpdateProjectRequest): Promise<Project> {
  return apiFetch<Project>(`/projects/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
}

export function deleteProject(id: string): Promise<void> {
  return apiFetch<void>(`/projects/${id}`, { method: 'DELETE' });
}

export function archiveProject(id: string): Promise<Project> {
  return apiFetch<Project>(`/projects/${id}/archive`, { method: 'PATCH' });
}

export function unarchiveProject(id: string): Promise<Project> {
  return apiFetch<Project>(`/projects/${id}/unarchive`, { method: 'PATCH' });
}
