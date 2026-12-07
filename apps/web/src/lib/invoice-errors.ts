import { ApiError, ApiNetworkError } from './api';

const RETRY_NETWORK = 'Vérifiez votre connexion Internet et réessayez.';
const SERVER_RETRY = 'Le serveur rencontre un problème. Réessayez dans quelques instants.';

export function invoiceLoadError(error: unknown): string {
  if (error instanceof ApiNetworkError) {
    return 'Connexion réseau indisponible. Vérifiez votre connexion Internet, puis rechargez la page.';
  }
  if (error instanceof ApiError) {
    if (error.status === 404) return 'Facture introuvable. Revenez à la liste des factures.';
    if (error.status >= 500)
      return 'Le serveur rencontre un problème. Rechargez la page dans quelques instants.';
  }
  return 'Impossible de charger les données de la facture. Rechargez la page.';
}

export function invoiceSaveError(error: unknown): string {
  if (error instanceof ApiNetworkError) return `Connexion réseau indisponible. ${RETRY_NETWORK}`;
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
      case 422:
        return 'Vérifiez les renseignements et les lignes de la facture, puis réessayez.';
      case 404:
        return 'Une donnée de la facture est introuvable. Vérifiez le client et le projet sélectionnés.';
      case 409:
        return 'La facture ne peut pas être modifiée. Vérifiez son état avant de réessayer.';
    }
    if (error.status >= 500) return SERVER_RETRY;
  }
  return 'Impossible d’enregistrer la facture. Réessayez.';
}

export function hourlyRateSaveError(error: unknown): string {
  if (error instanceof ApiNetworkError) return `Connexion réseau indisponible. ${RETRY_NETWORK}`;
  if (error instanceof ApiError && error.status >= 500) return SERVER_RETRY;
  return 'Impossible d’enregistrer le taux horaire. Vérifiez le montant, puis réessayez.';
}

export function invoiceSendError(error: unknown): string {
  if (error instanceof ApiNetworkError) {
    return 'Connexion réseau indisponible. Rétablissez-la et vérifiez l’état de l’envoi avant de réessayer.';
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
      case 422:
        return 'Vérifiez le destinataire, l’objet, le message et les pièces jointes.';
      case 404:
        return 'Facture introuvable. Revenez à la liste des factures.';
      case 409:
        return 'Le courriel ne peut pas être envoyé. Vérifiez l’état de la facture.';
      case 429:
        return 'Trop de tentatives d’envoi. Patientez avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur ne confirme pas l’envoi. Vérifiez son état avant de réessayer.';
    }
  }
  return 'Impossible de confirmer l’envoi. Vérifiez son état avant de réessayer.';
}
