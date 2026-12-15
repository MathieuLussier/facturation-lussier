import { IsISO8601, IsString, Matches } from 'class-validator';

export class AttachWorkTicketDto {
  @IsString()
  @Matches(/\S/)
  attachmentId!: string;

  @IsISO8601({ strict: true })
  expectedUpdatedAt!: string;
}
