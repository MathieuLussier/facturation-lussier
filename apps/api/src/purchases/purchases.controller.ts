import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { Response } from 'express';
import { decodeOriginalName } from '../uploads/upload-storage';
import { MAX_ATTACHMENT_BYTES, validateAttachmentUpload } from '../uploads/upload-validation';
import { CreatePurchaseDto, ListPurchasesQuery, UpdatePurchaseDto } from './dto/purchase.dto';
import { finishReceiptUpload, receiptUploadStorage } from './purchase-receipt-staging';
import { receiptDownloadPath } from './purchase-receipt-storage';
import { PurchasesService } from './purchases.service';

@ApiTags('Purchases')
@Controller('purchases')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Get()
  list(@Query() query: ListPurchasesQuery) {
    return this.purchases.list(query);
  }

  @Post()
  create(@Body() input: CreatePurchaseDto) {
    return this.purchases.create(input);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() input: UpdatePurchaseDto) {
    return this.purchases.update(id, input);
  }

  @Put(':id/receipt')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: receiptUploadStorage,
      // Busboy interrompt le flux dès qu'il atteint sa limite.
      limits: { fileSize: MAX_ATTACHMENT_BYTES + 1, files: 1, fields: 0 },
    }),
  )
  async saveReceipt(
    @Param('id') id: string,
    @Query('replaces') previousId: unknown,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    if (!file) throw new BadRequestException('Aucun fichier fourni.');

    try {
      if (
        previousId !== undefined &&
        (typeof previousId !== 'string' || !isUUID(previousId, '4'))
      ) {
        throw new BadRequestException('Identifiant du reçu à remplacer invalide.');
      }
      const { mimeType } = await validateAttachmentUpload(file);
      return await this.purchases.saveReceipt(id, previousId ?? null, {
        fileName: decodeOriginalName(file.originalname),
        mimeType,
        tempPath: file.path,
      });
    } finally {
      await finishReceiptUpload(file.path);
    }
  }

  @Get(':id/receipt/:receiptId')
  async downloadReceipt(
    @Param('id') id: string,
    @Param('receiptId', new ParseUUIDPipe({ version: '4' })) receiptId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { fileName, mimeType } = await this.purchases.getReceipt(id, receiptId);
    response.download(await receiptDownloadPath(receiptId), fileName, {
      headers: {
        'Content-Type': mimeType,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  @Delete(':id/receipt/:receiptId')
  @HttpCode(204)
  removeReceipt(
    @Param('id') id: string,
    @Param('receiptId', new ParseUUIDPipe({ version: '4' })) receiptId: string,
  ) {
    return this.purchases.removeReceipt(id, receiptId);
  }
}
