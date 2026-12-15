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
  /** Taux horaire contractuel en cents. Null si aucun taux n'est configuré. */
  hourlyRateCents: number | null;
  doubleTripEnabled: boolean;
  /** Points de base (100 = 1 %). Null si le pourcentage est inconnu. */
  doubleTripRateBps: number | null;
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
  hourlyRateCents?: number | null;
  doubleTripEnabled?: boolean;
  doubleTripRateBps?: number | null;
  /** Ids des contacts de facturation (doivent appartenir à l'entreprise). */
  billingContactIds: string[];
}

export type UpdateProjectRequest = Partial<Omit<CreateProjectRequest, 'companyId'>>;
