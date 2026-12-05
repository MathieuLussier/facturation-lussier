import { applyDecorators } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { PurchaseInput } from '@facturation/core';

function CalendarDate(): PropertyDecorator {
  return applyDecorators(Matches(/^\d{4}-\d{2}-\d{2}$/), IsDateString({ strict: true }));
}

function Cents(): PropertyDecorator {
  return applyDecorators(IsInt(), Min(0), Max(2_147_483_647));
}

export class CreatePurchaseDto implements PurchaseInput {
  @CalendarDate()
  date!: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  supplier!: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(2000)
  description!: string;

  @Cents()
  subtotalCents!: number;

  @Cents()
  gstCents!: number;

  @Cents()
  qstCents!: number;

  @Cents()
  totalCents!: number;

  @IsOptional()
  @Cents()
  declaredGstCreditCents?: number | null;

  @IsOptional()
  @Cents()
  declaredQstCreditCents?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  receiptRef?: string | null;
}

export class UpdatePurchaseDto extends PartialType(CreatePurchaseDto, {
  skipNullProperties: false,
}) {}

export class ListPurchasesQuery {
  @IsOptional()
  @CalendarDate()
  from?: string;

  @IsOptional()
  @CalendarDate()
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  page = 1;
}
