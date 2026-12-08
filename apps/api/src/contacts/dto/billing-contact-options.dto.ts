import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class BillingContactOptionsDto {
  @IsString()
  @IsNotEmpty()
  companyId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cursor?: string;
}
