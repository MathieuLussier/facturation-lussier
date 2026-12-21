import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

export class TotpCodeDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Saisissez les six chiffres de votre application.' })
  code!: string;
}

export class TotpConfirmDto extends TotpCodeDto {
  @IsString()
  @MaxLength(1024)
  setup!: string;

  @IsString()
  @IsNotEmpty({ message: 'Saisissez votre mot de passe actuel.' })
  @MaxLength(128)
  currentPassword!: string;
}
