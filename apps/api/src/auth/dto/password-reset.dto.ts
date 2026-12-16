import { IsEmail, Matches, MaxLength } from 'class-validator';
import { ResetPasswordDto } from '../../users/dto/reset-password.dto';

export class RequestPasswordResetDto {
  @IsEmail()
  @MaxLength(255)
  email!: string;
}

export class ConfirmPasswordResetDto extends ResetPasswordDto {
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token!: string;
}
