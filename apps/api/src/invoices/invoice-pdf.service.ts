import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import * as path from 'path';
import * as fs from 'fs';
import {
  formatInvoiceLineQuantity,
  formatBillableMinutes,
  doubleTripDescription,
  savedFuel,
  formatDoubleTripRate,
  isInvoiceOverdue,
  quebecCivilDay,
  formatCents,
  type Invoice,
  type InvoiceStatus,
  type InvoiceLine,
  type IssuerProfile,
  type PaymentMethod,
} from '@facturation/core';

const STATUS_LABEL: Record<InvoiceStatus, string> = {
  BROUILLON: 'Brouillon',
  ENVOYEE: 'Envoyée',
  PAYEE: 'Payée',
  ANNULEE: 'Annulée',
};

const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  VIREMENT: 'Virement bancaire',
  DEPOT_DIRECT: 'Dépôt direct',
  CHEQUE: 'Chèque',
  CARTE: 'Carte',
  COMPTANT: 'Comptant',
  AUTRE: 'Autre',
};

/**
 * Résout le chemin du logo à afficher : logo téléversé de l'émetteur, sinon
 * logo statique compilé, sinon aucun. (PDFKit ne gère que PNG/JPEG.)
 */
function resolveLogoPath(issuer: IssuerProfile | null): string | null {
  if (issuer?.logoPath) {
    const abs = path.isAbsolute(issuer.logoPath)
      ? issuer.logoPath
      : path.join(process.cwd(), issuer.logoPath);
    if (fs.existsSync(abs)) {
      return abs;
    }
  }
  const fallback = path.join(__dirname, 'logo.png');
  return fs.existsSync(fallback) ? fallback : null;
}

function interventionDetails({ workTicket, workPeriod }: InvoiceLine): string {
  if (!workTicket) return '';
  const parts = [workTicket.workDate];
  if (workPeriod) {
    const { startTime, endTime, endsNextDay, lunchMinutes } = workPeriod;
    parts.push(
      `${startTime}–${endTime}${endsNextDay ? ' (lendemain)' : ''}`,
      `Lunch ${lunchMinutes} min`,
    );
  }
  if (workTicket.number) parts.push(`Bon ${workTicket.number}`);
  return parts.join('   ·   ');
}

@Injectable()
export class InvoicePdfService {
  /** Génère le PDF d'une facture (émetteur, lignes, totaux et remarques). */
  generate(
    invoice: Invoice,
    issuer: IssuerProfile | null,
    civilDay = quebecCivilDay(new Date()),
  ): Promise<Buffer> {
    const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    // Logo (haut-droite) — optionnel (logo émetteur téléversé ou statique)
    const logoPath = resolveLogoPath(issuer);
    if (logoPath) {
      try {
        // Logo en haut à droite, borné à 120×80 pt (proportions conservées).
        doc.image(logoPath, 425, 45, { fit: [120, 80], align: 'right' });
      } catch {
        /* format non supporté / fichier corrompu : on continue sans */
      }
    }

    // En-tête de l'émetteur
    doc
      .font('Helvetica-Bold')
      .fontSize(18)
      .text(issuer?.legalName ?? 'Lussier Facturation');
    doc.font('Helvetica').fontSize(9).fillColor('#555555');
    const issuerLines = [
      issuer?.addressLine,
      [issuer?.city, issuer?.province, issuer?.postalCode].filter(Boolean).join(', ') || null,
      issuer?.email,
      issuer?.phone,
    ].filter((l): l is string => Boolean(l));
    issuerLines.forEach((l) => doc.text(l));
    doc.fillColor('#000000');

    // En présence de bons, partager la largeur sous le logo entre les
    // références de la facture et le client pour libérer de la hauteur.
    const sideBySide = invoice.lines.some((line) => line.workTicket);
    // Titre (référence officielle « FAC-AAAA-NNNN » ou « BROUILLON » si non finalisée)
    doc.moveDown(1.2);
    if (sideBySide && logoPath) doc.y = Math.max(doc.y, 130);
    const titleTop = doc.y;
    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .text(`FACTURE ${invoice.reference ?? 'BROUILLON'}`);
    doc.font('Helvetica').fontSize(9).fillColor('#555555');
    doc.text(`Statut : ${STATUS_LABEL[invoice.status]}`);
    doc.text(`Date d'émission : ${invoice.issueDate.slice(0, 10)}`);
    if (invoice.dueDate) {
      doc.text(`Échéance : ${invoice.dueDate.slice(0, 10)}`);
    }
    if (invoice.status === 'PAYEE' && invoice.paidAt) {
      const mode = invoice.paymentMethod
        ? ` par ${PAYMENT_METHOD_LABEL[invoice.paymentMethod]}`
        : '';
      doc
        .fillColor('#157347')
        .text(`Payée le ${invoice.paidAt.slice(0, 10)}${mode}`)
        .fillColor('#555555');
    }
    if (isInvoiceOverdue(invoice, civilDay)) {
      doc
        .font('Helvetica-Bold')
        .fillColor('#cc0000')
        .text('PAIEMENT EN RETARD')
        .font('Helvetica')
        .fillColor('#555555');
    }
    doc.fillColor('#000000');

    // Client
    const titleBottom = doc.y;
    if (sideBySide) {
      doc.x = 295;
      doc.y = titleTop;
    } else {
      doc.moveDown(1);
    }
    doc.font('Helvetica-Bold').fontSize(11).text('Facturé à :');
    doc.font('Helvetica').fontSize(10).fillColor('#333333');
    if (invoice.client) {
      const c = invoice.client;
      [
        c.companyName,
        c.contactName,
        c.addressLine,
        [c.city, c.province, c.postalCode].filter(Boolean).join(', ') || null,
        c.email,
      ]
        .filter((l): l is string => Boolean(l))
        .forEach((l) => doc.text(l));
    }

    // Contact de facturation (à l'attention de) + projet
    if (invoice.billingContact) {
      const bc = invoice.billingContact;
      doc.fontSize(9).fillColor('#555555');
      doc.text(`À l'attention de : ${bc.name}${bc.title ? ` (${bc.title})` : ''}`);
    }
    if (invoice.project) {
      doc.fontSize(9).fillColor('#555555');
      doc.text(`Projet : ${invoice.project.name}`);
    }
    doc.fillColor('#000000');

    if (sideBySide) {
      doc.x = doc.page.margins.left;
      doc.y = Math.max(doc.y, titleBottom);
    }

    // Lignes
    doc.moveDown(1.2);
    const descriptionWidth = 270;
    const numberColumns = [
      { label: 'Qté', x: 330, width: 50 },
      { label: 'Prix unit.', x: 390, width: 70 },
      { label: 'Montant', x: 470, width: 80 },
    ] as const;
    const pageBottom = doc.page.height - doc.page.margins.bottom;
    const headerHeight = 20;
    const drawHeader = () => {
      const y = doc.y;
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#555555');
      doc.text('Description', 50, y, { width: descriptionWidth });
      for (const { label, x, width } of numberColumns) {
        doc.text(label, x, y, { width, align: 'right' });
      }
      doc
        .moveTo(50, y + 14)
        .lineTo(550, y + 14)
        .strokeColor('#cccccc')
        .stroke();
      doc.font('Helvetica').fillColor('#000000');
      doc.y = y + headerHeight;
    };

    const legal =
      'Montants en dollars canadiens (CAD). Facture assujettie à la TPS (5 %) et à la TVQ (9,975 %).' +
      (issuer?.legalName
        ? ` Veuillez libeller votre paiement à l'ordre de ${issuer.legalName}.`
        : '');
    doc.font('Helvetica').fontSize(8);
    const legalHeight = doc.heightOfString(legal, { width: 500 });
    doc.fontSize(10);
    const totalsHeight = 10 + 4 * (doc.currentLineHeight(true) + 4);
    const summaryHeight = totalsHeight + 8 + legalHeight;

    doc.fontSize(9);
    const makeRow = (
      description: string,
      quantity: string,
      rate: string,
      amountCents: number,
      indent = 0,
    ) => {
      const numbers = [quantity, rate, formatCents(amountCents)];
      const cells = numberColumns.map((column, index) => ({ ...column, text: numbers[index]! }));
      const numberHeight = Math.max(
        ...cells.map(({ text, width }) => doc.heightOfString(text, { width })),
      );
      const rowHeight = Math.max(
        numberHeight,
        doc.heightOfString(description, { width: descriptionWidth - indent }),
      );
      return { description, cells, numberHeight, rowHeight, indent };
    };
    // Une intervention conserve ses propres suppléments, même si deux bons
    // ont le même numéro. Garder l'ordre des lignes et interrompre le bloc
    // camion dès qu'une ligne libre intervient.
    const groups = invoice.lines.map((l, index) => {
      const quantity = formatInvoiceLineQuantity(l);
      const base = makeRow(
        l.description,
        quantity,
        formatCents(l.unitPriceCents),
        l.amountCents,
        l.workTicket ? 8 : 0,
      );
      const rows = [base];
      if (l.doubleTrip && l.workTicket) {
        rows.push(
          makeRow(
            doubleTripDescription(l.workTicket),
            formatBillableMinutes(l.doubleTrip.minutes),
            formatDoubleTripRate(l.doubleTrip.rateBps),
            l.doubleTrip.amountCents,
            20,
          ),
        );
      }
      const fuel = savedFuel(l, invoice.fuelRates);
      if (fuel) rows.push(makeRow(fuel.description, '', fuel.rate, fuel.amountCents, 20));
      const truck = l.workTicket?.truck;
      const previous = invoice.lines[index - 1]?.workTicket?.truck;
      const title = truck ? `Chauffeur-propriétaire — plaque ${truck}` : '';
      const details = interventionDetails(l);
      doc.font('Helvetica-Bold');
      const titleHeight = title ? doc.heightOfString(title, { width: 490 }) + 4 : 0;
      const detailsHeight = details ? doc.heightOfString(details, { width: 500 }) : 0;
      doc.font('Helvetica');
      const separator = !truck && previous ? 4 : 0;
      const startsTruck = truck !== previous;
      const height =
        (startsTruck ? titleHeight : 0) +
        separator +
        detailsHeight +
        rows.reduce((sum, row) => sum + row.rowHeight, 0);
      return { rows, title, titleHeight, details, detailsHeight, height, separator, startsTruck };
    });

    // Réduire uniquement les espaces, jamais la taille des caractères.
    const height = groups.reduce((sum, group) => sum + group.height, 0);
    const gaps = groups.reduce(
      (sum, group) => sum + group.rows.length + Number(!!group.details),
      0,
    );
    const freeSpace = pageBottom - doc.y - headerHeight - height - summaryHeight;
    const rowGap = freeSpace < 2 * gaps && freeSpace >= gaps ? 1 : 2;
    const freshRowSpace = pageBottom - doc.page.margins.top - headerHeight;
    let needsHeader = true;
    for (const group of groups) {
      const { rows, title, titleHeight, details, detailsHeight, separator, startsTruck } = group;
      // Reporter tout le groupe ensemble s'il tient sur une page neuve.
      const groupHeight = group.height + rowGap * (rows.length - (details ? 0 : 1));
      const freshHeight = groupHeight + (startsTruck ? 0 : titleHeight);
      const needed =
        freshHeight <= freshRowSpace
          ? groupHeight
          : (startsTruck ? titleHeight : 0) + detailsHeight + rowGap + rows[0]!.numberHeight;
      if (doc.y + (needsHeader ? headerHeight : 0) + needed > pageBottom) {
        doc.addPage();
        needsHeader = true;
      }
      if (needsHeader) drawHeader();
      if (title && (startsTruck || needsHeader)) {
        const top = doc.y;
        doc.rect(50, top, 500, titleHeight).fill('#e6edf3');
        doc
          .font('Helvetica-Bold')
          .fillColor('#20364a')
          .text(title, 55, top + 2, { width: 490 });
        doc.y = top + titleHeight;
      }
      if (details) {
        doc.font('Helvetica-Bold').fillColor('#333333').text(details, 50, doc.y, { width: 500 });
        doc.y += rowGap;
      } else if (separator && !needsHeader) {
        doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor('#cccccc').stroke();
        doc.y += separator;
      }
      needsHeader = false;
      doc.font('Helvetica').fillColor('#000000');
      for (const { description, cells, rowHeight, numberHeight, indent } of rows) {
        // Une description exceptionnelle peut s'étendre sur plusieurs pages.
        if (doc.y + numberHeight > pageBottom) {
          doc.addPage();
          drawHeader();
        }
        const y = doc.y;
        const page = doc.page;
        for (const { text, x, width } of cells) {
          doc.text(text, x, y, { width, align: 'right' });
        }
        doc.on('pageAdded', drawHeader);
        doc.text(description, 50 + indent, y, { width: descriptionWidth - indent });
        doc.off('pageAdded', drawHeader);
        doc.y = (doc.page === page ? y + rowHeight : doc.y) + rowGap;
      }
    }

    // Éviter une dernière page réservée aux seules mentions légales.
    if (doc.y + summaryHeight > pageBottom) doc.addPage();
    const summaryTop = doc.y + 10;
    let y = doc.y;
    doc
      .moveTo(330, y + 2)
      .lineTo(550, y + 2)
      .strokeColor('#cccccc')
      .stroke();
    y += 10;
    const totalLine = (label: string, value: string, bold = false): void => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10);
      doc.text(label, 330, y, { width: 120, align: 'right' });
      doc.text(value, 460, y, { width: 90, align: 'right' });
      y = doc.y + 4;
    };
    totalLine('Sous-total', formatCents(invoice.subtotalCents));
    totalLine('TPS (5 %)', formatCents(invoice.gstCents));
    totalLine('TVQ (9,975 %)', formatCents(invoice.qstCents));
    totalLine('Total', formatCents(invoice.totalCents), true);

    const remarks = [
      issuer?.gstNumber && `No TPS : ${issuer.gstNumber}`,
      issuer?.qstNumber && `No TVQ : ${issuer.qstNumber}`,
      invoice.notes && `Notes : ${invoice.notes}`,
    ].filter((line): line is string => Boolean(line));
    if (remarks.length) {
      const text = remarks.join('\n');
      doc.font('Helvetica').fontSize(9).fillColor('#555555');
      const titleHeight = doc.currentLineHeight(true);
      // Les remarques courtes occupent l'espace libre à gauche des totaux.
      // Les notes longues disposent de toute la largeur et peuvent continuer sur une autre page.
      const besideTotals =
        titleHeight + doc.heightOfString(text, { width: descriptionWidth }) <= y - summaryTop;
      const width = besideTotals ? descriptionWidth : 500;
      doc.y = besideTotals ? summaryTop : y + 8;
      if (doc.y + 2 * titleHeight > pageBottom) doc.addPage();
      doc.font('Helvetica-Bold').text('Remarques', 50, doc.y, { width });
      doc.font('Helvetica').text(text, 50, doc.y, { width });
      if (besideTotals) doc.y = Math.max(doc.y, y);
    }

    doc.font('Helvetica').fontSize(8).fillColor('#777777');
    if (doc.y + 8 + legalHeight > pageBottom) doc.addPage();
    doc.text(legal, 50, Math.max(doc.y, pageBottom - legalHeight - 1), {
      width: 500,
      align: 'center',
    });

    const { count } = doc.bufferedPageRange();
    for (let index = 0; index < count; index++) {
      doc.switchToPage(index);
      const pagination = `Page ${index + 1} / ${count}`;
      doc.text(pagination, (doc.page.width - doc.widthOfString(pagination)) / 2, pageBottom + 10, {
        lineBreak: false,
      });
    }

    doc.end();
    return done;
  }
}
