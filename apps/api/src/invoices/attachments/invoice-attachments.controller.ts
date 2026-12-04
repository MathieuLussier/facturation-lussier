import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import * as fs from 'fs';
import type { Response } from 'express';
import type { InvoiceAttachment } from '@facturation/core';
import { InvoiceAttachmentsService } from './invoice-attachments.service';
import { RenameAttachmentDto } from './dto/rename-attachment.dto';
import { decodeOriginalName, privateAttachmentStorage } from './attachment-storage';
import { discardUpload } from '../../uploads/upload-storage';
import { MAX_ATTACHMENT_BYTES, validateAttachmentUpload } from '../../uploads/upload-validation';

@ApiTags('Invoice attachments')
@Controller('invoices/:invoiceId/attachments')
export class InvoiceAttachmentsController {
  constructor(private readonly attachments: InvoiceAttachmentsService) {}

  @Get()
  list(@Param('invoiceId') invoiceId: string): Promise<InvoiceAttachment[]> {
    return this.attachments.list(invoiceId);
  }

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      storage: privateAttachmentStorage,
      limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
    }),
  )
  async upload(
    @Param('invoiceId') invoiceId: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<InvoiceAttachment[]> {
    if (!file) {
      throw new BadRequestException('Aucun fichier fourni.');
    }
    try {
      const { extension, mimeType } = await validateAttachmentUpload(file);
      return await this.attachments.add(invoiceId, {
        fileName: decodeOriginalName(file.originalname),
        storedName: `${randomUUID()}${extension}`,
        mimeType,
        tempPath: file.path,
        sizeBytes: file.size,
      });
    } finally {
      await discardUpload(file.path);
    }
  }

  @Patch(':attId')
  rename(
    @Param('invoiceId') invoiceId: string,
    @Param('attId') attId: string,
    @Body() dto: RenameAttachmentDto,
  ): Promise<InvoiceAttachment[]> {
    return this.attachments.rename(invoiceId, attId, dto.fileName);
  }

  @Delete(':attId')
  remove(
    @Param('invoiceId') invoiceId: string,
    @Param('attId') attId: string,
  ): Promise<InvoiceAttachment[]> {
    return this.attachments.remove(invoiceId, attId);
  }

  @Get(':attId/download')
  async download(
    @Param('invoiceId') invoiceId: string,
    @Param('attId') attId: string,
    @Res() res: Response,
  ): Promise<void> {
    const { absPath, fileName } = await this.attachments.getForDownload(invoiceId, attId);
    if (!fs.existsSync(absPath)) {
      throw new NotFoundException('Fichier introuvable');
    }
    res.download(absPath, fileName, {
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
}
