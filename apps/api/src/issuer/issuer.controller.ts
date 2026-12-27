import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Put,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import type { IssuerProfile } from '@facturation/core';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { MAX_LOGO_BYTES, validateLogoUpload } from '../uploads/upload-validation';
import { IssuerService } from './issuer.service';
import { UpsertIssuerDto } from './dto/upsert-issuer.dto';

@ApiTags('Issuer')
@Controller('issuer')
export class IssuerController {
  constructor(private readonly issuer: IssuerService) {}

  // Lecture : tout utilisateur authentifié (en-tête de facture, écran de paramètres).
  @Get()
  async get(@Res({ passthrough: true }) response: Response): Promise<IssuerProfile | null> {
    const profile = await this.issuer.get();
    // Nest renvoie sinon une réponse 200 vide, impossible à lire comme JSON.
    if (!profile) response.status(204);
    return profile;
  }

  // Écriture : ADMIN uniquement.
  @Put()
  @Roles('ADMIN')
  upsert(@Body() dto: UpsertIssuerDto): Promise<IssuerProfile> {
    return this.issuer.upsert(dto);
  }

  @Post('logo')
  @Roles('ADMIN')
  @UseInterceptors(
    FileInterceptor('logo', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
    }),
  )
  async uploadLogo(@UploadedFile() file: Express.Multer.File): Promise<IssuerProfile> {
    const { extension } = await validateLogoUpload(file);
    return this.issuer.updateLogo(file.buffer, extension);
  }
}

@ApiTags('Issuer')
@Controller('uploads')
export class IssuerLogoController {
  constructor(private readonly issuer: IssuerService) {}

  // Conserve l'URL publique des logos existants sans exposer le répertoire.
  @Public()
  @Get(':fileName')
  @Header('X-Content-Type-Options', 'nosniff')
  async getLogo(@Param('fileName') fileName: string): Promise<StreamableFile> {
    const { contents, mimeType } = await this.issuer.getPublicLogo(fileName);
    return new StreamableFile(contents, { type: mimeType });
  }
}
