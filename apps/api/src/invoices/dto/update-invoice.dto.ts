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
import { InvoiceLineInput } from './create-invoice.dto';

class InvoiceWorkTicketDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  truck!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  workDate!: string;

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

class DoubleTripDto {
  @IsInt()
  minutes!: number;

  @IsInt()
  expectedRateBps!: number;
}

class UpdateInvoiceLineDto extends InvoiceLineInput {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => DoubleTripDto)
  doubleTrip?: DoubleTripDto | null;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MinLength(1)
  id?: string;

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
  @IsIn([30, 45, 60, 90])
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
