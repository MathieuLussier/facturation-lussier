import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { rateChanges, toRateChanges, type RateChangeRow } from './double-trip-rates';
import type { Prisma, Contact as DbContact, Project as DbProject } from '@prisma/client';
import type {
  Contact,
  Project,
  CreateProjectRequest,
  UpdateProjectRequest,
} from '@facturation/core';
import { PrismaService } from '../prisma/prisma.service';

const projectDetails = {
  billingContacts: true,
  doubleTripRateChanges: rateChanges,
  _count: { select: { invoices: true } },
} as const;

type DbProjectWithContacts = DbProject & {
  billingContacts: DbContact[];
  doubleTripRateChanges: RateChangeRow[];
  _count?: { invoices: number };
};

/** Mappe une ligne Prisma Contact vers le type partagé. */
function toContact(row: DbContact): Contact {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    email: row.email,
    phone: row.phone,
    title: row.title,
    isBillingContact: row.isBillingContact,
    notes: row.notes,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Mappe une ligne Prisma Project (avec billingContacts) vers le type partagé. */
function toProject(row: DbProjectWithContacts): Project {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    status: row.status as 'ACTIF' | 'TERMINE',
    notes: row.notes,
    hourlyRateCents: row.hourlyRateCents,
    paymentTermDays: row.paymentTermDays,
    doubleTripEnabled: row.doubleTripEnabled,
    doubleTripRateBps: row.doubleTripRateBps,
    doubleTripRateChanges: toRateChanges(row.doubleTripRateChanges),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    billingContacts: row.billingContacts.map(toContact),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row._count !== undefined ? { deletable: row._count.invoices === 0 } : {}),
  };
}

function rateUpdate(
  existing: DbProject & { doubleTripRateChanges: RateChangeRow[] },
  data: UpdateProjectRequest,
) {
  const { doubleTripEffectiveFrom: date, doubleTripRateBps: rate, expectedUpdatedAt } = data;
  const last = existing.doubleTripRateChanges[0];
  const known = last?.rateBps ?? existing.doubleTripRateBps;
  const changesRate = rate !== undefined && rate !== known;
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== existing.updatedAt.toISOString()) {
    throw new ConflictException('Le chantier a changé. Rouvrez-le pour vérifier les taux.');
  }
  if (existing.archivedAt && (changesRate || data.doubleTripEnabled !== undefined)) {
    throw new ConflictException('Ce chantier est archivé.');
  }
  if (changesRate && known !== null) {
    if (rate === null || !date) {
      throw new BadRequestException('Indiquez le nouveau pourcentage et sa date d’effet.');
    }
    if (
      !expectedUpdatedAt ||
      !existing.doubleTripEnabled ||
      data.doubleTripEnabled === false ||
      existing.status !== 'ACTIF' ||
      data.status === 'TERMINE'
    ) {
      throw new ConflictException('Vérifiez la version et l’admissibilité du chantier.');
    }
    if (last && date <= last.effectiveFrom.toISOString().slice(0, 10)) {
      throw new ConflictException('La date doit suivre le dernier changement de taux.');
    }
  } else if (date) {
    throw new BadRequestException('La date d’effet exige un changement de pourcentage connu.');
  }

  // La valeur de départ reste applicable avant le premier changement daté.
  if (date && rate != null) {
    return { doubleTripRateChanges: { create: { effectiveFrom: new Date(date), rateBps: rate } } };
  }
  return known === null ? { doubleTripRateBps: rate } : {};
}

@Injectable()
export class ProjectsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(companyId?: string, includeArchived?: boolean): Promise<Project[]> {
    const baseWhere = companyId ? { companyId } : {};
    const where = includeArchived ? baseWhere : { ...baseWhere, archivedAt: null };
    const rows = await this.prisma.client.project.findMany({
      where,
      include: projectDetails,
      orderBy: { name: 'asc' },
    });
    return rows.map(toProject);
  }

  async findById(id: string): Promise<Project> {
    const row = await this.prisma.client.project.findUnique({
      where: { id },
      include: projectDetails,
    });
    if (!row) {
      throw new NotFoundException('Projet introuvable');
    }
    return toProject(row);
  }

  async archive(id: string): Promise<Project> {
    return this.prisma.client.$transaction(
      async (tx) => {
        // Création et réaffectation tiennent FOR SHARE sur le chantier cible.
        // Lire les brouillons après l’attente pour voir les rattachements validés.
        const [project] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM projects WHERE id = ${id} FOR UPDATE
        `;
        if (!project) throw new NotFoundException('Projet introuvable');

        const draft = await tx.invoice.findFirst({
          where: { projectId: id, status: 'BROUILLON' },
          select: { id: true },
        });
        if (draft) {
          throw new ConflictException(
            'Impossible d’archiver ce chantier tant qu’un brouillon y est rattaché. Dans Factures, vérifiez aussi « Archivées seulement ».',
          );
        }
        const row = await tx.project.update({
          where: { id },
          data: { archivedAt: new Date() },
          include: projectDetails,
        });
        return toProject(row);
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }

  async unarchive(id: string): Promise<Project> {
    const existing = await this.prisma.client.project.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Projet introuvable');
    }
    const row = await this.prisma.client.project.update({
      where: { id },
      data: { archivedAt: null },
      include: projectDetails,
    });
    return toProject(row);
  }

  async create(data: CreateProjectRequest): Promise<Project> {
    const company = await this.prisma.client.client.findUnique({
      where: { id: data.companyId },
    });
    if (!company) {
      throw new NotFoundException('Entreprise introuvable');
    }

    const contactIds = data.billingContactIds ?? [];
    if (contactIds.length > 0) {
      await this.validateBillingContacts(contactIds, data.companyId);
    }

    const row = await this.prisma.client.project.create({
      data: {
        companyId: data.companyId,
        name: data.name,
        ...(data.status ? { status: data.status } : {}),
        ...(data.notes !== undefined ? { notes: data.notes } : {}),
        ...(data.paymentTermDays !== undefined ? { paymentTermDays: data.paymentTermDays } : {}),
        ...(data.hourlyRateCents !== undefined ? { hourlyRateCents: data.hourlyRateCents } : {}),
        doubleTripEnabled: data.doubleTripEnabled ?? undefined,
        doubleTripRateBps: data.doubleTripRateBps,
        billingContacts:
          contactIds.length > 0 ? { connect: contactIds.map((id) => ({ id })) } : undefined,
      },
      include: projectDetails,
    });
    return toProject(row);
  }

  async update(id: string, data: UpdateProjectRequest): Promise<Project> {
    return this.prisma.client.$transaction(async (tx) => {
      // Même verrou que la lecture de tarification et les UPDATE d’initialisation/archivage.
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.project.findUnique({
        where: { id },
        include: {
          billingContacts: { select: { id: true } },
          doubleTripRateChanges: { ...rateChanges, orderBy: { effectiveFrom: 'desc' }, take: 1 },
        },
      });
      if (!existing) {
        throw new NotFoundException('Projet introuvable');
      }

      const rates = rateUpdate(existing, data);
      if (data.billingContactIds !== undefined) {
        await this.validateBillingContacts(
          data.billingContactIds,
          existing.companyId,
          new Set(existing.billingContacts.map((contact) => contact.id)),
          tx,
        );
      }

      const row = await tx.project.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.notes !== undefined ? { notes: data.notes } : {}),
          ...(data.paymentTermDays !== undefined ? { paymentTermDays: data.paymentTermDays } : {}),
          ...(data.hourlyRateCents !== undefined ? { hourlyRateCents: data.hourlyRateCents } : {}),
          doubleTripEnabled: data.doubleTripEnabled ?? undefined,
          ...rates,
          updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)),
          ...(data.billingContactIds !== undefined
            ? { billingContacts: { set: data.billingContactIds.map((cid) => ({ id: cid })) } }
            : {}),
        },
        include: projectDetails,
      });
      return toProject(row);
    });
  }

  async initializeDoubleTripRate(id: string, doubleTripRateBps: number): Promise<void> {
    // Vérifier et écrire dans le même UPDATE, même si deux brouillons confirment ensemble.
    const { count } = await this.prisma.client.project.updateMany({
      where: {
        id,
        status: 'ACTIF',
        archivedAt: null,
        doubleTripEnabled: true,
        doubleTripRateBps: null,
      },
      data: { doubleTripRateBps },
    });
    if (!count) {
      throw new ConflictException('Le chantier ou son taux a changé. Vérifiez le réglage actuel.');
    }
  }

  async remove(id: string): Promise<void> {
    const invoiceCount = await this.prisma.client.invoice.count({ where: { projectId: id } });
    if (invoiceCount > 0) {
      throw new ConflictException(
        `Impossible de supprimer ce projet : ${invoiceCount} facture(s) y sont rattachée(s). Archivez-le plutôt.`,
      );
    }
    const existing = await this.prisma.client.project.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Projet introuvable');
    }
    await this.prisma.client.project.delete({ where: { id } });
  }

  /**
   * Vérifie le client de chaque contact. Un lien existant peut être conservé
   * si le contact a depuis été archivé ou a perdu son statut de facturation.
   */
  private async validateBillingContacts(
    contactIds: string[],
    companyId: string,
    previouslyLinked = new Set<string>(),
    db: Pick<Prisma.TransactionClient, 'contact'> = this.prisma.client,
  ): Promise<void> {
    if (contactIds.length === 0) return;

    const contacts = await db.contact.findMany({
      where: { id: { in: contactIds } },
    });

    const contactMap = new Map(contacts.map((c) => [c.id, c]));

    for (const cid of contactIds) {
      const contact = contactMap.get(cid);
      if (!contact) {
        throw new BadRequestException(`Contact introuvable : ${cid}`);
      }
      if (contact.companyId !== companyId) {
        throw new BadRequestException(`Le contact ${cid} n'appartient pas à cette entreprise`);
      }
      if (!previouslyLinked.has(cid) && (!contact.isBillingContact || contact.archivedAt)) {
        throw new BadRequestException(`Le contact ${cid} n'est pas un contact de facturation`);
      }
    }
  }
}
