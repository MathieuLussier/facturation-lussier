import type { PaymentMethod } from '@facturation/core';

/** Modes de paiement, dans l'ordre d'affichage. */
export { PAYMENT_METHODS } from '@facturation/core';

/** Libellés français des modes de paiement. */
export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  VIREMENT: 'Virement bancaire',
  DEPOT_DIRECT: 'Dépôt direct',
  CHEQUE: 'Chèque',
  CARTE: 'Carte',
  COMPTANT: 'Comptant',
  AUTRE: 'Autre',
};
