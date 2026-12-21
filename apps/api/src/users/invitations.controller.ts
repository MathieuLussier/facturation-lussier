import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiTags, PickType } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Matches } from 'class-validator';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { CreateUserDto } from './dto/create-user.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { InvitationsService } from './invitations.service';

class InviteDto extends PickType(CreateUserDto, ['email', 'role']) {}

class AcceptInvitationDto extends ResetPasswordDto {
  @Matches(/^invite_[A-Za-z0-9_-]{43}$/)
  token!: string;
}

@ApiTags('Invitations')
@Controller('invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Roles('ADMIN')
  @Get()
  list() {
    return this.invitations.list();
  }

  @Roles('ADMIN')
  @UseGuards(ThrottlerGuard)
  @Post()
  @HttpCode(204)
  invite(@Body() dto: InviteDto) {
    return this.invitations.invite(dto.email.toLowerCase(), dto.role);
  }

  @Roles('ADMIN')
  @UseGuards(ThrottlerGuard)
  @Post(':id/resend')
  @HttpCode(204)
  resend(@Param('id') id: string) {
    return this.invitations.resend(id);
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('accept')
  @HttpCode(204)
  accept(@Body() dto: AcceptInvitationDto) {
    return this.invitations.accept(dto.token, dto.password);
  }
}
