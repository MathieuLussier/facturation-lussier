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

export class InvoiceLineInput {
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

export class CreateInvoiceDto {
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
  @IsIn([30, 45, 60, 90])
  paymentTermDays?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => InvoiceLineInput)
  lines!: InvoiceLineInput[];
}
