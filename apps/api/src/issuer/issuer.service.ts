import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { IssuerProfile as DbIssuer } from '@prisma/client';
import { reminderError, reminderTemplate, type IssuerProfile, type UpsertIssuerRequest } from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';
import { discardUpload, writeUpload } from '../uploads/upload-storage';
import { MAX_LOGO_BYTES, logoMimeType, matchesFileSignature } from '../uploads/upload-validation';

// Les versions précédentes utilisaient un horodatage au lieu d'un UUID.
const LOGO_NAME = /^logo-(?:[0-9]+|[0-9a-f-]{36})\.(?:png|jpe?g)$/;

function toIssuer(row: DbIssuer): IssuerProfile {
  return {
    id: row.id,
    legalName: row.legalName,
    email: row.email,
    phone: row.phone,
    addressLine: row.addressLine,
    city: row.city,
    province: row.province,
    postalCode: row.postalCode,
    country: row.country,
    gstNumber: row.gstNumber,
    qstNumber: row.qstNumber,
    logoPath: row.logoPath,
    reminderSubject: row.reminderSubject,
    reminderBody: row.reminderBody,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Profil émetteur unique (singleton : au plus une ligne). */
@Injectable()
export class IssuerService {
  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<IssuerProfile | null> {
    const row = await this.prisma.client.issuerProfile.findFirst();
    return row ? toIssuer(row) : null;
  }

  async upsert(data: UpsertIssuerRequest): Promise<IssuerProfile> {
    const error = reminderError(reminderTemplate(data), 'template');
    if (error) throw new BadRequestException(error);
    // Upsert ATOMIQUE sur le verrou de singleton (slot=1) : deux requêtes
    // concurrentes ne peuvent plus créer deux en-têtes distincts.
    const row = await this.prisma.client.issuerProfile.upsert({
      where: { slot: 1 },
      create: { ...data, slot: 1 },
      update: data,
    });
    return toIssuer(row);
  }

  async updateLogo(contents: Buffer, extension: string): Promise<IssuerProfile> {
    const profile = this.prisma.client.issuerProfile;
    const existing = await profile.findFirst();
    if (!existing) {
      throw new NotFoundException(
        "Profil émetteur non configuré. Enregistrez d'abord les coordonnées de l'entreprise.",
      );
    }

    const logoPath = `uploads/logo-${randomUUID()}${extension}`;
    const absPath = resolve(process.cwd(), logoPath);
    await writeUpload(absPath, contents);

    // Rend le nouveau fichier public après son écriture. Une mise à jour concurrente
    // doit repartir du logo courant avant de pouvoir le remplacer.
    let row: DbIssuer;
    try {
      [row] = await profile.updateManyAndReturn({
        where: { id: existing.id, logoPath: existing.logoPath },
        data: { logoPath },
      });
      if (!row) {
        throw new ConflictException("Le logo de l'émetteur a changé. Réessayez.");
      }
    } catch (error) {
      await discardUpload(absPath);
      throw error;
    }

    if (existing.logoPath?.startsWith('uploads/') && LOGO_NAME.test(existing.logoPath.slice(8))) {
      await discardUpload(resolve(process.cwd(), existing.logoPath));
    }
    return toIssuer(row);
  }

  async getPublicLogo(fileName: string) {
    const mimeType = logoMimeType(fileName);
    if (!LOGO_NAME.test(fileName) || !mimeType) {
      throw new NotFoundException('Logo introuvable.');
    }

    const logoPath = `uploads/${fileName}`;
    const profile = await this.prisma.client.issuerProfile.findFirst({
      where: { logoPath },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('Logo introuvable.');
    }

    const absPath = resolve(process.cwd(), logoPath);
    try {
      const stat = await lstat(absPath);
      if (stat.isFile() && stat.size <= MAX_LOGO_BYTES) {
        const contents = await readFile(absPath);
        if (matchesFileSignature(contents, mimeType)) {
          return { contents, mimeType };
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    throw new NotFoundException('Logo introuvable.');
  }
}
