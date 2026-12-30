import type { Contact } from './contact';

export type ProjectStatus = 'ACTIF' | 'TERMINE';

/** Plus grande valeur en cents stockable dans un entier PostgreSQL. */
export const MAX_PROJECT_HOURLY_RATE_CENTS = 2_147_483_647;

/** Projet rattaché à une entreprise, avec ses contacts de facturation. */
export interface Project {
  id: string;
  companyId: string;
  name: string;
  status: ProjectStatus;
  notes: string | null;
  /** Délai proposé sur les nouvelles factures. Null pour utiliser le niveau suivant. */
  paymentTermDays?: number | null;
  /** Taux horaire contractuel en cents. Null si aucun taux n'est configuré. */
  hourlyRateCents: number | null;
  doubleTripEnabled: boolean;
  /** Taux de départ sans date connue (100 = 1 %). Null si inconnu. */
  doubleTripRateBps: number | null;
  /** Changements par date civile croissante, indépendants des dates de facturation. */
  doubleTripRateChanges?: { effectiveFrom: string; rateBps: number }[];
  /** Date d'archivage (ISO) ; null si actif. */
  archivedAt: string | null;
  /** Calculé serveur : suppression définitive possible (aucune facture rattachée). */
  deletable?: boolean;
  /** Contacts de facturation rattachés au projet (relation plusieurs-à-plusieurs). */
  billingContacts: Contact[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectRequest {
  companyId: string;
  name: string;
  status?: ProjectStatus;
  notes?: string | null;
  /** Délai proposé sur les nouvelles factures. Null pour utiliser le niveau suivant. */
  paymentTermDays?: number | null;
  hourlyRateCents?: number | null;
  doubleTripEnabled?: boolean;
  doubleTripRateBps?: number | null;
  /** Ids des contacts de facturation (doivent appartenir à l'entreprise). */
  billingContactIds: string[];
}

export type UpdateProjectRequest = Partial<Omit<CreateProjectRequest, 'companyId'>> & {
  doubleTripEffectiveFrom?: string;
  expectedUpdatedAt?: string;
};

export type DoubleTripSchedule = Pick<
  Project,
  'doubleTripEnabled' | 'doubleTripRateBps' | 'doubleTripRateChanges'
>;

/** Les dates YYYY-MM-DD se comparent directement, sans conversion de fuseau. */
export function doubleTripRateOn(project: DoubleTripSchedule | null | undefined, workDate: string) {
  if (!project?.doubleTripEnabled || !workDate) return null;
  let rate = project.doubleTripRateBps;
  for (const change of project.doubleTripRateChanges ?? []) {
    if (change.effectiveFrom > workDate) break;
    rate = change.rateBps;
  }
  return rate;
}
