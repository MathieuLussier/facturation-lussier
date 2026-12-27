import { IsInt, Max, Min } from 'class-validator';

export class InitialDoubleTripRateDto {
  @IsInt()
  @Min(0)
  @Max(10_000)
  doubleTripRateBps!: number;
}
