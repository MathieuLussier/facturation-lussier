import type { Invoice } from '@facturation/core';

const date = '2026-01-15T00:00:00.000Z';
export const draftInvoice: Invoice = {
  id: 'facture-fictive',
  number: 8,
  reference: null,
  sequenceYear: null,
  sequenceNo: null,
  status: 'BROUILLON',
  clientId: 'client-fictif',
  projectId: null,
  billingContactId: null,
  issueDate: date,
  dueDate: null,
  notes: null,
  archivedAt: null,
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 10000,
  gstCents: 500,
  qstCents: 997,
  totalCents: 11497,
  lines: [
    { id: 'transport', description: 'Transport', quantity: 1, unitPriceCents: 10000, amountCents: 10000 },
  ],
  createdAt: date,
  updatedAt: date,
  editable: true,
  attachments: [
    {
      id: 'bon-fictif',
      invoiceId: 'facture-fictive',
      fileName: 'bon-fictif.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 300,
      createdAt: date,
    },
  ],
};
