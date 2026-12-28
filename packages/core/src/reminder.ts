import { formatCents, type Invoice } from './invoice';
import type { IssuerProfile } from './issuer';

export const REMINDER_REQUIRES_RESEND =
  'Le montant a changé. Renvoyez la facture corrigée avec succès avant d’envoyer un rappel.';

export const REMINDER_VARIABLES = [
  '{{nom_client}}',
  '{{numero_facture}}',
  '{{date_echeance}}',
  '{{solde_restant}}',
] as const;

const dueClause = ' (échéance : {{date_echeance}})';
export const DEFAULT_REMINDER = {
  subject: 'Rappel — Facture {{numero_facture}}',
  body:
    'Bonjour,\n\nNous vous rappelons que la facture {{numero_facture}} ' +
    "d'un montant de {{solde_restant}} est toujours en attente de règlement" +
    dueClause +
    '.\n\nMerci de régulariser cette situation.\n\nCordialement',
};

type Template = Partial<Pick<IssuerProfile, 'reminderSubject' | 'reminderBody'>>;
type ReminderInvoice = Pick<Invoice, 'client' | 'reference' | 'number' | 'totalCents' | 'dueDate'>;

export function reminderTemplate(issuer?: Template | null) {
  return {
    subject: issuer?.reminderSubject ?? DEFAULT_REMINDER.subject,
    body: issuer?.reminderBody ?? DEFAULT_REMINDER.body,
  };
}

// Conserver les jetons sans valeur dans le brouillon pour permettre une correction ponctuelle.
// Une seule passe : les données du client ne sont jamais interprétées à leur tour.
const token = /(?<!\{)\{\{[^{}]*\}\}(?!\})/g;
export function renderReminder(invoice: ReminderInvoice, issuer?: Template | null) {
  const { subject, body } = reminderTemplate(issuer);
  const values = new Map<string, string | undefined>([
    ['{{nom_client}}', invoice.client?.companyName?.trim()],
    [
      '{{numero_facture}}',
      invoice.reference ?? (invoice.number != null ? '#' + invoice.number : undefined),
    ],
    ['{{date_echeance}}', invoice.dueDate?.slice(0, 10)],
    [
      '{{solde_restant}}',
      Number.isSafeInteger(invoice.totalCents) ? formatCents(invoice.totalCents) : undefined,
    ],
  ]);
  const render = (text: string) => text.replace(token, (key) => values.get(key) || key);
  // Seul le texte historique omet la mention facultative d'échéance.
  const omitDue = issuer?.reminderBody == null && !invoice.dueDate;
  return { subject: render(subject), body: render(omitDue ? body.replace(dueClause, '') : body) };
}

export function reminderError(
  { subject, body }: typeof DEFAULT_REMINDER,
  stage: 'template' | 'final',
) {
  if (!subject.trim() || !body.trim()) return 'Renseignez l’objet et le message du rappel.';
  if (/[\r\n]/.test(subject)) return 'L’objet du rappel doit tenir sur une ligne.';
  if (subject.length > 255 || body.length > 5000) {
    return 'Limitez l’objet à 255 caractères et le message à 5 000 caractères.';
  }
  for (const text of [subject, body]) {
    const remaining =
      stage === 'template'
        ? text.replace(token, (key) => (REMINDER_VARIABLES.some((v) => v === key) ? '' : key))
        : text;
    if (/\{\{|\}\}/.test(remaining)) {
      return stage === 'template'
        ? 'Variable inconnue ou mal formée. Utilisez les variables indiquées.'
        : 'Variable inconnue ou valeur manquante. Remplacez ou retirez les variables dans l’objet et le message avant l’envoi.';
    }
  }
  return null;
}
