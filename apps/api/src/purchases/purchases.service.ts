import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Purchase as DbPurchase } from '@prisma/client';
import type { Paginated, Purchase, PurchaseInput, PurchaseReceipt } from '@facturation/core';
import { randomUUID } from 'node:crypto';
import { link } from 'node:fs/promises';
import { PrismaService } from '../prisma/prisma.service';
import { discardUpload } from '../uploads/upload-storage';
import type { ListPurchasesQuery } from './dto/purchase.dto';
import { receiptPath } from './purchase-receipt-storage';

function toPurchase({
  date,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  receiptId,
  receiptFileName,
  receiptMimeType: _receiptMimeType,
  ...fields
}: DbPurchase): Purchase {
  return {
    ...fields,
    date: date.toISOString().slice(0, 10),
    receipt:
      receiptId !== null && receiptFileName !== null
        ? { id: receiptId, fileName: receiptFileName }
        : null,
  };
}

@Injectable()
export class PurchasesService {
  constructor(private readonly prisma: PrismaService) {}

  async list({ from, to, page }: ListPurchasesQuery): Promise<Paginated<Purchase>> {
    if (from && to && from > to) {
      throw new BadRequestException(
        'La date de fin doit être égale ou postérieure à la date de début.',
      );
    }
    const db = this.prisma.client;
    const pageSize = 20;
    const where = { date: { gte: from && new Date(from), lte: to && new Date(to) } };
    const [rows, total] = await db.$transaction([
      db.purchase.findMany({
        where,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.purchase.count({ where }),
    ]);
    return { items: rows.map(toPurchase), total, page, pageSize };
  }

  async create(input: PurchaseInput): Promise<Purchase> {
    const row = await this.prisma.client.purchase.create({
      data: { ...input, date: new Date(input.date) },
    });
    return toPurchase(row);
  }

  async update(id: string, input: Partial<PurchaseInput>): Promise<Purchase> {
    try {
      const row = await this.prisma.client.purchase.update({
        where: { id },
        data: { ...input, date: input.date && new Date(input.date) },
      });
      return toPurchase(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        throw new NotFoundException('Achat introuvable');
      }
      throw err;
    }
  }

  async saveReceipt(
    id: string,
    previousId: string | null,
    file: { fileName: string; mimeType: string; tempPath: string },
  ): Promise<PurchaseReceipt> {
    const db = this.prisma.client;
    const receiptId = randomUUID();
    let published = false;

    try {
      await db.$transaction(
        async (tx) => {
          const current = await this.lockReceipt(tx, id);
          if (!current) throw new NotFoundException('Achat introuvable');
          if (current.receiptId !== previousId) {
            throw new ConflictException(
              'Le reçu a changé. Fermez cette fenêtre et rouvrez la dépense.',
            );
          }

          await link(file.tempPath, receiptPath(receiptId));
          published = true;
          await tx.purchase.update({
            where: { id },
            data: { receiptId, receiptFileName: file.fileName, receiptMimeType: file.mimeType },
            select: { id: true },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      if (published) {
        await this.reconcileReceipt(id, previousId, receiptId).catch(() => {
          // Si le verrou ne peut pas être repris, conserver les deux fichiers.
        });
      }
      throw error;
    }

    if (previousId) await discardUpload(receiptPath(previousId));
    return { id: receiptId, fileName: file.fileName };
  }

  private async lockReceipt(tx: Prisma.TransactionClient, id: string) {
    const [current] = await tx.$queryRaw<Array<Pick<DbPurchase, 'receiptId'>>>`
      SELECT "receiptId" FROM "purchases" WHERE "id" = ${id} FOR UPDATE
    `;
    return current;
  }

  private async reconcileReceipt(id: string, previousId: string | null, receiptId: string) {
    await this.prisma.client.$transaction(
      async (tx) => {
        // L'écriture initiale prenait le même verrou avant de publier le fichier.
        // En READ COMMITTED, cette requête attend sa fin et lit la version courante.
        const current = await this.lockReceipt(tx, id);
        if (current?.receiptId !== receiptId) await discardUpload(receiptPath(receiptId));
        if (previousId && current?.receiptId !== previousId) {
          await discardUpload(receiptPath(previousId));
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async getReceipt(id: string, receiptId: string): Promise<{ fileName: string; mimeType: string }> {
    const purchase = await this.prisma.client.purchase.findUnique({
      where: { id, receiptId },
      select: { receiptFileName: true, receiptMimeType: true },
    });
    if (purchase?.receiptFileName == null || purchase.receiptMimeType == null) {
      throw new NotFoundException('Reçu introuvable');
    }
    return { fileName: purchase.receiptFileName, mimeType: purchase.receiptMimeType };
  }

  async removeReceipt(id: string, receiptId: string): Promise<void> {
    const { count } = await this.prisma.client.purchase.updateMany({
      where: { id, receiptId },
      data: { receiptId: null, receiptFileName: null, receiptMimeType: null },
    });
    if (count === 0) throw new NotFoundException('Ce reçu n’est plus associé à cette dépense.');
    await discardUpload(receiptPath(receiptId));
  }
}
