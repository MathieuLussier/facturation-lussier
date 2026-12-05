import type { Prisma } from '@prisma/client';

export const demoIssuer = {
  id: 'demo-emetteur',
  slot: 1,
  legalName: 'Transport des Nuages (démo)',
  city: 'Rive-Imaginaire',
  email: 'emetteur@example.test',
} satisfies Prisma.IssuerProfileCreateInput;

export const demoClient = {
  id: 'demo-client',
  companyName: 'Chantiers de la Comète (démo)',
  city: 'Val-des-Comètes',
  email: 'facturation@example.test',
} satisfies Prisma.ClientCreateInput;

export const demoProjects = [
  { id: 'demo-terrassement', name: 'Vallon des Étoiles — terrassement (démo)' },
  { id: 'demo-remblai', name: 'Quai des Lucioles — remblai (démo)' },
] as const;

export const demoSequence = { year: 2025, lastNumber: 2 };

export const demoInvoices = [
  {
    id: 'demo-facture-brouillon',
    projectId: demoProjects[0].id,
    status: 'BROUILLON',
    issueDate: new Date('2025-11-07'),
    dueDate: new Date('2025-12-07'),
    notes: 'Démonstration — saisie manuelle des heures et des trajets.',
    subtotalCents: 148250,
    gstCents: 7413,
    qstCents: 14788,
    totalCents: 170451,
    lines: [
      {
        description: '03 nov. 2025 · CAM-DÉMO-01 · Transport de déblais (h)',
        quantity: 6.5,
        unitPriceCents: 12500,
        amountCents: 81250,
      },
      {
        description: '04 nov. 2025 · CAM-DÉMO-02 · Transport de déblais (h)',
        quantity: 4,
        unitPriceCents: 14500,
        amountCents: 58000,
      },
      {
        description: '05 nov. 2025 · CAM-DÉMO-01 · Déplacement (forfait)',
        quantity: 1,
        unitPriceCents: 9000,
        amountCents: 9000,
      },
    ],
  },
  {
    id: 'demo-facture-impayee',
    projectId: demoProjects[1].id,
    status: 'ENVOYEE',
    reference: 'FAC-2025-0001',
    sequenceYear: demoSequence.year,
    sequenceNo: 1,
    issueDate: new Date('2025-11-06'),
    dueDate: new Date('2025-12-06'),
    notes: 'Démonstration — compte client à recevoir.',
    subtotalCents: 117250,
    gstCents: 5863,
    qstCents: 11696,
    totalCents: 134809,
    lines: [
      {
        description: '04 nov. 2025 · CAM-DÉMO-02 · Livraison de remblai (h)',
        quantity: 5.5,
        unitPriceCents: 14500,
        amountCents: 79750,
      },
      {
        description: '06 nov. 2025 · CAM-DÉMO-01 · Livraison de remblai (h)',
        quantity: 3,
        unitPriceCents: 12500,
        amountCents: 37500,
      },
    ],
  },
  {
    id: 'demo-facture-payee',
    projectId: demoProjects[0].id,
    status: 'PAYEE',
    reference: 'FAC-2025-0002',
    sequenceYear: demoSequence.year,
    sequenceNo: 2,
    issueDate: new Date('2025-11-07'),
    dueDate: new Date('2025-12-07'),
    paidAt: new Date('2025-11-14'),
    paymentMethod: 'VIREMENT',
    notes: 'Démonstration — encaissement fictif par virement.',
    subtotalCents: 92500,
    gstCents: 4625,
    qstCents: 9227,
    totalCents: 106352,
    lines: [
      {
        description: '06 nov. 2025 · CAM-DÉMO-01 · Transport de gravier (h)',
        quantity: 4.5,
        unitPriceCents: 12500,
        amountCents: 56250,
      },
      {
        description: '07 nov. 2025 · CAM-DÉMO-02 · Transport de gravier (h)',
        quantity: 2.5,
        unitPriceCents: 14500,
        amountCents: 36250,
      },
    ],
  },
] satisfies (Omit<Prisma.InvoiceUncheckedCreateInput, 'clientId' | 'lines'> & {
  lines: Omit<Prisma.InvoiceLineCreateWithoutInvoiceInput, 'id' | 'position'>[];
})[];
