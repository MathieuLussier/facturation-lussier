import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { BillingContactOptionsPage, Contact } from '@facturation/core';
import { ContactsService } from './contacts.service';
import { BillingContactOptionsDto } from './dto/billing-contact-options.dto';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';

// Routes protégées par le JwtAuthGuard global : tout utilisateur authentifié.
@ApiTags('Contacts')
@Controller('contacts')
export class ContactsController {
  constructor(private readonly contacts: ContactsService) {}

  @Get()
  list(
    @Query('companyId') companyId: string,
    @Query('includeArchived') includeArchived?: string,
  ): Promise<Contact[]> {
    return this.contacts.list(companyId, includeArchived === 'true');
  }

  @Get('billing-options')
  listBillingOptions(@Query() query: BillingContactOptionsDto): Promise<BillingContactOptionsPage> {
    return this.contacts.listBillingOptions(query.companyId, query.search, query.cursor);
  }

  @Get(':id')
  findOne(@Param('id') id: string): Promise<Contact> {
    return this.contacts.findById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateContactDto): Promise<Contact> {
    return this.contacts.create(dto);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateContactDto): Promise<Contact> {
    return this.contacts.update(id, dto);
  }

  @Patch(':id/archive')
  archive(@Param('id') id: string): Promise<Contact> {
    return this.contacts.archive(id);
  }

  @Patch(':id/unarchive')
  unarchive(@Param('id') id: string): Promise<Contact> {
    return this.contacts.unarchive(id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string): Promise<void> {
    return this.contacts.remove(id);
  }
}
