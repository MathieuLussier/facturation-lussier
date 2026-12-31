import { ARCHIVED_PROJECT_INVOICE_ERROR, ISSUED_DOUBLE_TRIP_ERROR } from '@facturation/core';
import { ApiError, ApiNetworkError } from './api';

const RETRY_NETWORK = 'Vérifiez votre connexion Internet et réessayez.';
const SERVER_RETRY = 'Le serveur rencontre un problème. Réessayez dans quelques instants.';
const CHECK_INVOICES = 'Vérifiez la liste des factures avant de réessayer.';

export function invoiceSaveRequiresReread(error: unknown): boolean {
  // Validation, accès et données introuvables sont rejetés avant l’écriture.
  // Un conflit et toute réponse qui ne confirme pas l’issue du PATCH exigent une relecture.
  return !(error instanceof ApiError && [400, 401, 403, 404, 422].includes(error.status));
}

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

export function invoiceSaveError(error: unknown, isEdit: boolean): string {
  if (error instanceof ApiNetworkError) {
    return isEdit
      ? `Connexion réseau indisponible. ${RETRY_NETWORK}`
      : `Connexion réseau interrompue. ${CHECK_INVOICES}`;
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
      case 422:
        return 'Vérifiez les renseignements et les lignes de la facture, puis réessayez.';
      case 404:
        return 'Une donnée de la facture est introuvable. Vérifiez le client et le projet sélectionnés.';
      case 409:
        if (error.message === ARCHIVED_PROJECT_INVOICE_ERROR) return error.message;
        if (error.message === ISSUED_DOUBLE_TRIP_ERROR) return error.message;
        return 'La facture a changé ou ne peut plus être modifiée. Copiez votre saisie avant d’annuler, puis rouvrez la facture pour vérifier la version enregistrée.';
    }
    if (error.status >= 500) {
      return isEdit
        ? SERVER_RETRY
        : `Le serveur ne confirme pas la création du brouillon. ${CHECK_INVOICES}`;
    }
  }
  return isEdit
    ? 'Impossible d’enregistrer la facture. Réessayez.'
    : `Création du brouillon non confirmée. ${CHECK_INVOICES}`;
}

export function hourlyRateSaveError(error: unknown): string {
  if (error instanceof ApiNetworkError) return `Connexion réseau indisponible. ${RETRY_NETWORK}`;
  if (error instanceof ApiError && error.status >= 500) return SERVER_RETRY;
  return 'Impossible d’enregistrer le taux horaire. Vérifiez le montant, puis réessayez.';
}

export function isFirstSendDraftStale(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'INVOICE_FIRST_SEND_DRAFT_STALE';
}

export function isFirstSendPreviewStale(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'INVOICE_FIRST_SEND_PREVIEW_STALE';
}

export function isResendPreviewStale(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'INVOICE_RESEND_PREVIEW_STALE';
}

export function resendWarning(error: unknown, pending?: boolean): string | null {
  if (error instanceof ApiError && error.code === 'INVOICE_PREVIOUS_RESEND_PENDING') {
    return 'Un renvoi précédent reste à finaliser depuis la fiche. Aucun nouveau courriel envoyé.';
  }
  if (pending || (error instanceof ApiError && error.code === 'INVOICE_RESEND_FINALIZATION_PENDING')) {
    return 'Le transport a accepté le renvoi. Fermez le composeur et finalisez le renvoi depuis la fiche.';
  }
  if (isResendPreviewStale(error)) {
    return 'Le PDF a changé. Aucun courriel envoyé. Ouvrez à nouveau le PDF joint avant de renvoyer.';
  }
  if (error instanceof ApiError && error.code === 'INVOICE_RESEND_ACCEPTANCE_NOT_SAVED') {
    return 'Le transport a accepté le renvoi. Son enregistrement reste à vérifier. Ne renvoyez pas le courriel.';
  }
  return null;
}

export function isReminderTraceUnconfirmed(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'INVOICE_REMINDER_TRACE_UNCONFIRMED';
}

export function reminderNeedsCheck(error: unknown): boolean {
  return isReminderTraceUnconfirmed(error) || (error instanceof ApiError && (
    error.code === 'INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED' ||
    error.code === 'INVOICE_REMINDER_BLOCKED'
  ));
}

// Une réponse perdue ou un refus suivi d’un échec SQL peut laisser la garde ouverte.
export function reminderNeedsReread(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || reminderNeedsCheck(error);
}

export function invoiceSendError(error: unknown): string {
  if (error instanceof ApiNetworkError) {
    return 'Connexion réseau indisponible. Rétablissez-la et vérifiez l’état de l’envoi avant de réessayer.';
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
      case 422:
        if (error.code === 'INVOICE_REMINDER_INELIGIBLE') return error.message;
        return 'Vérifiez le destinataire, l’objet, le message et les pièces jointes.';
      case 404:
        return 'Facture introuvable. Revenez à la liste des factures.';
      case 409:
        if (error.code === 'INVOICE_REMINDER_BLOCKED') {
          return 'Rappel à vérifier. Consultez la fiche avant tout nouvel envoi.';
        }
        if (isFirstSendDraftStale(error)) {
          return 'Le brouillon a changé. Aucun courriel envoyé. Vérifiez le récapitulatif actualisé et le message.';
        }
        return 'Le courriel ne peut pas être envoyé. Vérifiez l’état de la facture.';
      case 503:
        if (error.code === 'INVOICE_REMINDER_NOT_ATTEMPTED') {
          return 'Protection du rappel indisponible. Aucun rappel envoyé.';
        }
        if (isReminderTraceUnconfirmed(error)) {
          return 'Rappel accepté par le relais. Enregistrement à vérifier. Ne le renvoyez pas avant vérification.';
        }
        if (error.code === 'INVOICE_REMINDER_REJECTED') {
          return 'Le relais a refusé le rappel. Vérifiez le destinataire avant de réessayer.';
        }
        if (error.code === 'INVOICE_EMAIL_NOT_ATTEMPTED') {
          return 'Envoi indisponible. Aucun courriel n’a été envoyé lors de cette tentative.';
        }
        break;
      case 429:
        return 'Trop de tentatives d’envoi. Patientez avant de réessayer.';
    }
    if (error.status >= 500) {
      return 'Le serveur ne confirme pas l’envoi. Vérifiez son état avant de réessayer.';
    }
  }
  return 'Impossible de confirmer l’envoi. Vérifiez son état avant de réessayer.';
}
