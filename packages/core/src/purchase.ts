/** Montants du reçu en cents. Un crédit absent (null) reste à confirmer. */
export interface PurchaseInput {
  date: string;
  supplier: string;
  description: string;
  subtotalCents: number;
  gstCents: number;
  qstCents: number;
  totalCents: number;
  declaredGstCreditCents?: number | null;
  declaredQstCreditCents?: number | null;
  receiptRef?: string | null;
}

export interface Purchase extends Required<PurchaseInput> {
  id: string;
  receipt: PurchaseReceipt | null;
}

export interface PurchaseReceipt {
  id: string;
  fileName: string;
}
