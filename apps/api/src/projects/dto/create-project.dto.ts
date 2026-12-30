import {
  IsArray,
  IsBoolean,
  ValidateIf,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_PROJECT_HOURLY_RATE_CENTS, PAYMENT_TERM_DAYS } from '@facturation/core';

export class CreateProjectDto {
  @IsString()
  @MinLength(1, { message: "L'identifiant de l'entreprise est requis" })
  companyId!: string;

  @IsString()
  @MinLength(1, { message: 'Le nom du projet est requis' })
  @MaxLength(255)
  name!: string;

  @IsOptional()
  @IsIn(['ACTIF', 'TERMINE'], { message: 'Le statut doit être ACTIF ou TERMINE' })
  status?: 'ACTIF' | 'TERMINE';

  @IsOptional()
  @IsIn(PAYMENT_TERM_DAYS)
  paymentTermDays?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PROJECT_HOURLY_RATE_CENTS)
  hourlyRateCents?: number | null;

  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  doubleTripEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  doubleTripRateBps?: number | null;

  @IsOptional()
  @IsArray({ message: 'billingContactIds doit être un tableau' })
  @IsString({ each: true, message: 'Chaque identifiant de contact doit être une chaîne' })
  billingContactIds?: string[];
}
