import { ConflictException } from '@nestjs/common';
import type { InvoiceAttachment, InvoiceLine, Prisma } from '@prisma/client';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { MAX_ATTACHMENT_BYTES } from '../uploads/upload-validation';
import { attachmentAbsPath } from './attachments/attachment-storage';

type Proof = Pick<InvoiceAttachment, 'id' | 'storedName' | 'sizeBytes'>;
type Work = { lines: InvoiceLine[]; attachments: Proof[] };

function interventions({ lines, attachments }: Work) {
  const files = new Map(attachments.map((file) => [file.id, file]));
  const groups = new Map<string, Proof[]>();
  for (const line of lines) {
    const { workTruck, workDate, startTime, endTime, lunchMinutes, endsNextDay, workTicketNumber } =
      line;
    const proof = line.workAttachmentId && files.get(line.workAttachmentId);
    // Une seule ligne libre, incomplète ou sans preuve rend l'ensemble incertain.
    if (
      !workTruck?.trim() ||
      !workDate ||
      !startTime ||
      !endTime ||
      lunchMinutes == null ||
      !workTicketNumber?.trim() ||
      !proof ||
      proof.sizeBytes <= 0 ||
      proof.sizeBytes > MAX_ATTACHMENT_BYTES
    ) {
      return null;
    }
    const key = JSON.stringify([
      workTruck,
      workDate,
      startTime,
      endTime,
      endsNextDay,
      lunchMinutes,
      workTicketNumber,
    ]);
    const group = groups.get(key) ?? [];
    group.push(proof);
    groups.set(key, group);
  }
  return groups;
}

// Lecture bornée, même si les métadonnées ne correspondent plus au fichier sur disque.
async function identical(a: Proof, b: Proof): Promise<boolean> {
  if (a.sizeBytes !== b.sizeBytes) return false;
  const access = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handles = [];
  try {
    for (const file of [a, b]) {
      if (!/^[a-zA-Z0-9_-]+\.(pdf|jpg|jpeg|png)$/i.test(file.storedName)) return false;
      const handle = await open(attachmentAbsPath(file.storedName), access);
      handles.push(handle);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== file.sizeBytes) return false;
    }
    const left = Buffer.allocUnsafe(64 * 1024);
    const right = Buffer.allocUnsafe(left.length);
    for (let offset = 0; offset < a.sizeBytes; offset += left.length) {
      const length = Math.min(left.length, a.sizeBytes - offset);
      const [x, y] = await Promise.all([
        handles[0]!.read(left, 0, length, offset),
        handles[1]!.read(right, 0, length, offset),
      ]);
      if (
        x.bytesRead !== length ||
        y.bytesRead !== length ||
        !left.subarray(0, length).equals(right.subarray(0, length))
      )
        return false;
    }
    return true;
  } catch {
    // Fichier absent ou illisible : aucune certitude de doublon.
    return false;
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
}

async function sameProofs(expected: Map<string, Proof[]>, candidate: Work) {
  const remaining = interventions(candidate);
  if (!remaining || expected.size !== remaining.size) return false;
  for (const [key, files] of expected) {
    if (remaining.get(key)?.length !== files.length) return false;
  }
  // Les lignes identiques peuvent se répéter. Consommer chaque copie une seule fois,
  // uniquement dans son groupe, sans trier les bons indépendamment des interventions.
  for (const [key, files] of expected) {
    const copies = remaining.get(key)!;
    for (const file of files) {
      let index = 0;
      while (index < copies.length && !(await identical(file, copies[index]!))) index++;
      if (index === copies.length) return false;
      copies.splice(index, 1);
    }
  }
  return true;
}

export async function rejectDuplicateDraft(
  tx: Prisma.TransactionClient,
  draft: Work & { id: string; clientId: string; projectId: string | null; status: string },
) {
  const { id, clientId, projectId, lines } = draft;
  if (draft.status !== 'BROUILLON' || !projectId || !lines.length) return;
  const expected = interventions(draft);
  if (!expected) return;

  // Verrou commun même pour deux factures différentes. La lecture suivante en
  // READ COMMITTED voit la sauvegarde validée par le détenteur précédent.
  // Ne jamais verrouiller la facture concurrente : elle peut attendre ce verrou.
  const key = 'draft-work:' + projectId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const { workDate, workTruck, workTicketNumber } = lines[0]!;
  let after: string | undefined;
  for (;;) {
    const candidates = await tx.invoice.findMany({
      where: {
        id: { not: id, gt: after },
        clientId,
        projectId,
        status: 'BROUILLON',
        lines: { some: { workDate, workTruck, workTicketNumber } },
      },
      select: {
        id: true,
        archivedAt: true,
        lines: true,
        attachments: { select: { id: true, storedName: true, sizeBytes: true } },
      },
      orderBy: { id: 'asc' },
      take: 10,
    });
    for (const candidate of candidates) {
      if (candidate.lines.length === lines.length && (await sameProofs(expected, candidate))) {
        // Comme la liste active et la fiche, accessibles à tous les comptes authentifiés.
        throw new ConflictException({
          code: 'DUPLICATE_DRAFT',
          message: 'Ces interventions et leurs bons figurent déjà dans un autre brouillon.',
          ...(!candidate.archivedAt && { existingDraftId: candidate.id }),
        });
      }
    }
    if (candidates.length < 10) return;
    after = candidates.at(-1)!.id;
  }
}
