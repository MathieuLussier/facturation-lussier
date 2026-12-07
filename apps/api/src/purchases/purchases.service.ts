import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Purchase as DbPurchase } from '@prisma/client';
import type { Paginated, Purchase, PurchaseInput } from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';
import type { ListPurchasesQuery } from './dto/purchase.dto';

function toPurchase({
  date,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  ...fields
}: DbPurchase): Purchase {
  return { ...fields, date: date.toISOString().slice(0, 10) };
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
}
