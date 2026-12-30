import { MAX_INVOICE_INT, PAYMENT_TERM_DAYS } from '@facturation/core';
import { Type } from 'class-transformer';
import {
  Allow,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/** La validation de la plage est partagée avec le formulaire. */
class InvoiceWorkPeriodInput {
  @Allow()
  startTime!: string;

  @Allow()
  endTime!: string;

  @Allow()
  lunchMinutes!: number;

  @Allow()
  endsNextDay?: boolean;

  @Allow()
  validatedMinutes?: number;
}

class DoubleTripDto {
  @IsInt()
  minutes!: number;

  @IsInt()
  expectedRateBps!: number;
}

export class InvoiceLineInput {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => DoubleTripDto)
  doubleTrip?: DoubleTripDto | null;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  description!: string;

  @IsNumber()
  @Min(0)
  quantity!: number;

  @IsInt()
  @Min(0)
  unitPriceCents!: number;

  @ValidateIf((_object, value) => value !== undefined)
  @IsObject({ message: 'La plage horaire doit contenir le début, la fin et le lunch.' })
  @ValidateNested()
  @Type(() => InvoiceWorkPeriodInput)
  workPeriod?: InvoiceWorkPeriodInput;
}

export class InvoiceWorkDayDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  truck!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  workDate!: string;
}

class CreateInvoiceLineDto extends InvoiceLineInput {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => InvoiceWorkDayDto)
  workTicket?: InvoiceWorkDayDto | null;
}

export class FuelRateDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  workDate!: string;

  @IsInt()
  @Min(0)
  @Max(MAX_INVOICE_INT)
  rateBps!: number;
}

export class CreateInvoiceDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => FuelRateDto)
  fuelRates?: FuelRateDto[];

  @IsString()
  @MinLength(1)
  clientId!: string;

  @IsOptional()
  @IsString()
  projectId?: string;

  @IsOptional()
  @IsString()
  billingContactId?: string;

  @IsOptional()
  @IsISO8601()
  issueDate?: string;

  @IsOptional()
  @IsISO8601()
  dueDate?: string;

  @IsOptional()
  @IsIn(PAYMENT_TERM_DAYS)
  paymentTermDays?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceLineDto)
  lines!: CreateInvoiceLineDto[];
}
