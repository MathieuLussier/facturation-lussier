import type { Contact, Invoice } from '@facturation/core';
import isEmail from 'validator/lib/isEmail';

/** Même validation que @IsEmail côté API, pour une seule adresse. */
export function recipientEmail(value: string | null | undefined): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return isEmail(email) ? email : '';
}

export function suggestedInvoiceRecipient(invoice: Invoice): string {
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

  // Le chantier n'a pas de contact principal. Suivre l'ordre du détail enregistré.
  if (
    projectId &&
    project?.id === projectId &&
    project.companyId === clientId &&
    Array.isArray(project.billingContacts)
  ) {
    for (const contact of project.billingContacts) {
      const email = contactEmail(contact);
      if (email) return email;
    }
  }
  return client?.id === clientId ? recipientEmail(client.email) : '';
}
