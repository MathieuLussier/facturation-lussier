import type { Contact, Invoice } from '@facturation/core';
import isEmail from 'validator/lib/isEmail';

/** Même validation que @IsEmail côté API, pour une seule adresse. */
export function recipientEmail(value: string | null | undefined): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return isEmail(email) ? email : '';
}

/** Seules les adresses du niveau prioritaire sont proposées. */
export function invoiceRecipientOptions(invoice: Invoice): string[] {
  const { clientId, client, billingContactId, billingContact, projectId, project } = invoice;
  if (!clientId) return [];

  const contactEmail = (contact: Contact) =>
    contact?.id && contact.companyId === clientId && contact.archivedAt === null
      ? recipientEmail(contact.email)
      : '';

  // Seul le lien sur la facture identifie un choix explicite (#60).
  if (billingContactId && billingContact?.id === billingContactId) {
    const email = contactEmail(billingContact);
    if (email) return [email];
  }

  if (
    projectId &&
    project?.id === projectId &&
    project.companyId === clientId &&
    Array.isArray(project.billingContacts)
  ) {
    const emails = new Map<string, string>();
    for (const contact of project.billingContacts) {
      const email = contactEmail(contact);
      if (email && !emails.has(email.toLowerCase())) emails.set(email.toLowerCase(), email);
    }
    if (emails.size) return [...emails.values()];
  }
  const email = client?.id === clientId ? recipientEmail(client.email) : '';
  return email ? [email] : [];
}
