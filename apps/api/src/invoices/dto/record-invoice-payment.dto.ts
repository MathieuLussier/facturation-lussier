import { PickType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  PAYMENT_METHODS,
  type PaymentMethod,
  type RecordInvoicePaymentRequest,
  type RecordInvoicePaymentsRequest,
} from '@facturation/core';

export class RecordInvoicePaymentDto implements RecordInvoicePaymentRequest {
  @IsISO8601({ strict: true })
  paidAt!: string;

  @IsIn(PAYMENT_METHODS, { message: 'Mode de paiement invalide' })
  paymentMethod!: PaymentMethod;

  @IsInt()
  @Min(0)
  amountCents!: number;
}

class SelectedInvoiceDto extends PickType(RecordInvoicePaymentDto, ['amountCents']) {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsISO8601({ strict: true })
  expectedUpdatedAt!: string;
}

export class RecordInvoicePaymentsDto
  extends PickType(RecordInvoicePaymentDto, ['paidAt', 'paymentMethod'])
  implements RecordInvoicePaymentsRequest
{
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique((invoice: SelectedInvoiceDto) => invoice?.id)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SelectedInvoiceDto)
  invoices!: SelectedInvoiceDto[];
}
