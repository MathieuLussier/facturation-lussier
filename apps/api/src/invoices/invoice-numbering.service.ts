import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface InvoiceNumber {
  sequenceYear: number;
  sequenceNo: number;
  reference: string;
}

/** Prépare une référence officielle pour le PDF du premier envoi. */
@Injectable()
export class InvoiceNumberingService {
  constructor(private readonly prisma: PrismaService) {}

  async reserveNumber(tx: Prisma.TransactionClient, issueDate: string): Promise<InvoiceNumber> {
    // FAC-AAAA suit la date civile d’émission affichée sur le PDF. L’ISO encode
    // déjà ce jour, sans conversion dans le fuseau du serveur ou de Montréal.
    const civilYear = issueDate.slice(0, 4);
    const year = Number(civilYear);
    const [result] = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO invoice_sequences ("year", "lastNumber")
      VALUES (${year}, 1)
      ON CONFLICT ("year") DO UPDATE SET "lastNumber" = invoice_sequences."lastNumber" + 1
      RETURNING "lastNumber"
    `;
    const sequenceNo = result.lastNumber;
    return {
      sequenceYear: year,
      sequenceNo,
      reference: `FAC-${civilYear}-${String(sequenceNo).padStart(4, '0')}`,
    };
  }

  /** Rend le numéro si le compteur n'a pas avancé depuis sa réservation. */
  async releaseNumber({ sequenceYear, sequenceNo }: InvoiceNumber): Promise<void> {
    await this.prisma.client.$executeRaw`
      UPDATE invoice_sequences
      SET "lastNumber" = "lastNumber" - 1
      WHERE "year" = ${sequenceYear} AND "lastNumber" = ${sequenceNo}
    `;
  }
}
