import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Purchase as DbPurchase } from '@prisma/client';
import type { Paginated, Purchase, PurchaseInput, PurchaseReceipt } from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';
import type { ListPurchasesQuery } from './dto/purchase.dto';
import {
  lockReceipt,
  PurchaseReceiptCleanup,
  receiptTransactionOptions,
} from './purchase-receipt-cleanup';
import { prepareReceiptDirectory, publishReceipt } from './purchase-receipt-storage';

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
  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: PurchaseReceiptCleanup,
  ) {}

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
    let operation: string | undefined;

    try {
      return await db.$transaction(async (tx) => {
        const current = await lockReceipt(tx, id);
        if (!current) throw new NotFoundException('Achat introuvable');
        if (current.receiptId !== previousId) {
          throw new ConflictException(
            'Le reçu a changé. Fermez cette fenêtre et rouvrez la dépense.',
          );
        }

        const pending = await this.cleanup.begin('write');
        operation = pending.name;
        const receiptId = pending.id;
        try {
          await prepareReceiptDirectory(receiptId);
          await this.cleanup.record(pending.path, {
            purchaseId: id,
            previousId,
            proposedId: receiptId,
          });
          await publishReceipt(receiptId, file.tempPath);
          await tx.purchase.update({
            where: { id },
            data: { receiptId, receiptFileName: file.fileName, receiptMimeType: file.mimeType },
            select: { id: true },
          });
          return { id: receiptId, fileName: file.fileName };
        } finally {
          await pending.lock.close();
        }
      }, receiptTransactionOptions);
    } finally {
      if (operation) await this.cleanup.reconcile(operation);
    }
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
    let operation: string | undefined;
    try {
      await this.prisma.client.$transaction(async (tx) => {
        if ((await lockReceipt(tx, id))?.receiptId !== receiptId) {
          throw new NotFoundException('Ce reçu n’est plus associé à cette dépense.');
        }
        const pending = await this.cleanup.begin('remove');
        operation = pending.name;
        try {
          await this.cleanup.record(pending.path, {
            purchaseId: id,
            previousId: receiptId,
            proposedId: null,
          });
          await tx.purchase.update({
            where: { id },
            data: { receiptId: null, receiptFileName: null, receiptMimeType: null },
            select: { id: true },
          });
        } finally {
          await pending.lock.close();
        }
      }, receiptTransactionOptions);
    } finally {
      if (operation) await this.cleanup.reconcile(operation);
    }
  }
}
