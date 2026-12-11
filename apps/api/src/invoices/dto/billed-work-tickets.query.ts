import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class BilledWorkTicketsQuery {
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  projectId!: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  number!: string;

  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  lineId?: string;
}
