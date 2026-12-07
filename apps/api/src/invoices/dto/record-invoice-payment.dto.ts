import { IsIn, IsInt, IsISO8601, Min } from 'class-validator';
import type { PaymentMethod, RecordInvoicePaymentRequest } from '@facturation/core';

const PAYMENT_METHODS: PaymentMethod[] = ['VIREMENT', 'CHEQUE', 'CARTE', 'COMPTANT', 'AUTRE'];

export class RecordInvoicePaymentDto implements RecordInvoicePaymentRequest {
  @IsISO8601({ strict: true })
  paidAt!: string;

  @IsIn(PAYMENT_METHODS, { message: 'Mode de paiement invalide' })
  paymentMethod!: PaymentMethod;

  @IsInt()
  @Min(0)
  amountCents!: number;
}
