import { IsISO8601, Matches, ValidateIf } from 'class-validator';
import { PartialType, OmitType } from '@nestjs/swagger';
import { CreateProjectDto } from './create-project.dto';

/** Tous les champs optionnels sauf companyId ; les règles de validation s'appliquent si présents. */
export class UpdateProjectDto extends PartialType(
  OmitType(CreateProjectDto, ['companyId'] as const),
) {
  @ValidateIf((_object, value) => value !== undefined)
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  doubleTripEffectiveFrom?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsISO8601({ strict: true })
  expectedUpdatedAt?: string;
}
