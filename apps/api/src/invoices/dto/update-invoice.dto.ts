import { PAYMENT_TERM_DAYS } from '@facturation/core';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsIn,
  IsInt,
  IsObject,
  Matches,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { FuelRateDto, InvoiceLineInput, InvoiceWorkDayDto } from './create-invoice.dto';

export class CorrectInvoiceFuelDto extends FuelRateDto {
  @IsISO8601({ strict: true })
  expectedUpdatedAt!: string;
}

class InvoiceWorkTicketDto extends InvoiceWorkDayDto {
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  number?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  attachmentId?: string;
}

class UpdateInvoiceLineDto extends InvoiceLineInput {
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MinLength(1)
  id?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  confirmedPreviousRateBps?: number;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => InvoiceWorkTicketDto)
  workTicket?: InvoiceWorkTicketDto | null;
}

/**
 * Édition du contenu d'une facture. Les lignes fournies remplacent toutes les lignes.
 * Leur omission sert à modifier l'en-tête d'une facture déjà sans projet.
 */
export class UpdateInvoiceDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => FuelRateDto)
  fuelRates?: FuelRateDto[];

  @IsISO8601({ strict: true })
  expectedUpdatedAt!: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  clientId?: string;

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

  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UpdateInvoiceLineDto)
  lines?: UpdateInvoiceLineDto[];
}
