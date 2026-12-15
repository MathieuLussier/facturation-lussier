import type { Contact, Invoice } from '@facturation/core';
import isEmail from 'validator/lib/isEmail';

/** Même validation que @IsEmail côté API, pour une seule adresse. */
export function recipientEmail(value: string | null | undefined): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return isEmail(email) ? email : '';
}

// null signale plusieurs adresses de chantier possibles, '' une absence d’adresse.
export function suggestedInvoiceRecipient(invoice: Invoice): string | null {
  const { clientId, client, billingContactId, billingContact, projectId, project } = invoice;
  if (!clientId) return '';

  const contactEmail = (contact: Contact) =>
    contact?.id && contact.companyId === clientId && contact.archivedAt === null
      ? recipientEmail(contact.email)
      : '';

  // Seul le lien sur la facture identifie un choix explicite (#60).
  if (billingContactId && billingContact?.id === billingContactId) {
    const email = contactEmail(billingContact);
    if (email) return email;
  }

  if (
    projectId &&
    project?.id === projectId &&
    project.companyId === clientId &&
    Array.isArray(project.billingContacts)
  ) {
    // Aucun contact principal dans le modèle. L’ordre de lecture ne fixe pas la priorité.
    let projectEmail = '';
    for (const contact of project.billingContacts) {
      const email = contactEmail(contact);
      if (!email) continue;
      if (projectEmail && projectEmail !== email) return null;
      projectEmail = email;
    }
    if (projectEmail) return projectEmail;
  }
  return client?.id === clientId ? recipientEmail(client.email) : '';
}
