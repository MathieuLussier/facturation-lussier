import { IsISO8601, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class SearchWorkTicketsQuery {
  @IsOptional()
  @IsString()
  @Matches(/\S/)
  @MaxLength(100)
  number?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  workDate?: string;
}
