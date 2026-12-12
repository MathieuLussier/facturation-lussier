import 'reflect-metadata';
import { inflateSync } from 'node:zlib';
import { InvoicePdfService } from './invoice-pdf.service';
import type { Invoice, IssuerProfile } from '@facturation/core';

const invoice: Invoice = {
  id: 'inv1',
  number: 42,
  reference: 'FAC-2026-0042',
  sequenceYear: 2026,
  sequenceNo: 42,
  status: 'ENVOYEE',
  clientId: 'c1',
  projectId: null,
  billingContactId: null,
  client: {
    id: 'c1',
    type: 'COMPANY',
    companyName: 'Acme',
    email: 'a@acme.com',
    phone: null,
    addressLine: '1 rue Principale',
    city: 'Québec',
    province: 'QC',
    postalCode: 'G1A 1A1',
    country: 'Canada',
    neq: null,
    contactName: 'Jean Tremblay',
    notes: null,
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  issueDate: '2026-02-01T00:00:00.000Z',
  dueDate: null,
  notes: 'Merci de votre confiance.',
  paidAt: null,
  paymentMethod: null,
  subtotalCents: 10000,
  gstCents: 500,
  qstCents: 998,
  totalCents: 11498,
  lines: [
    {
      id: 'l1',
      description: 'Consultation',
      quantity: 2,
      unitPriceCents: 5000,
      amountCents: 10000,
    },
  ],
  archivedAt: null,
  createdAt: '2026-02-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
};

const issuer: IssuerProfile = {
  id: 'i1',
  legalName: 'Lussier inc.',
  email: 'info@lussier.test',
  phone: null,
  addressLine: null,
  city: null,
  province: 'QC',
  postalCode: null,
  country: 'Canada',
  gstNumber: '123456789RT0001',
  qstNumber: '1234567890TQ0001',
  logoPath: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// Les coordonnées PDF partent du bas. Trier par position vérifie l'alignement
// visible, indépendamment de l'ordre dans lequel les cellules ont été dessinées.
function pageTextRows(pdf: Buffer) {
  const source = pdf.toString('latin1');
  return Array.from(source.matchAll(/^\/Contents (\d+) 0 R$/gm), ([, contentsId]) => {
    const streamHeader = new RegExp(
      `^${contentsId} 0 obj\\n<<\\n/Length (\\d+)\\n/Filter /FlateDecode\\n>>\\nstream\\n`,
      'm',
    ).exec(source);
    if (!streamHeader) throw new Error('Flux de page introuvable');
    const start = streamHeader.index + streamHeader[0].length;
    const content = inflateSync(pdf.subarray(start, start + Number(streamHeader[1]))).toString(
      'latin1',
    );
    const rows = new Map<number, { x: number; text: string }[]>();
    for (const [, x, y, array] of content.matchAll(
      /^1 0 0 1 ([\d.]+) ([\d.]+) Tm\n\/F\d+ [\d.]+ Tf\n\[(.*)\] TJ$/gm,
    )) {
      const text = [...array!.matchAll(/<([\da-f]+)>/gi)]
        .map((part) => Buffer.from(part[1]!, 'hex').toString('latin1'))
        .join('')
        .replaceAll('\u00a0', ' ');
      const baseline = Number(y);
      const cells = rows.get(baseline) ?? [];
      cells.push({ x: Number(x), text });
      rows.set(baseline, cells);
    }
    return [...rows]
      .sort(([a], [b]) => b - a)
      .map(([baseline, cells]) => ({
        baseline,
        cells: cells.sort((a, b) => a.x - b.x).map(({ text }) => text),
      }));
  });
}

describe('InvoicePdfService', () => {
  it.each([
    ['2026-12-05', '2026-12-06T04:59Z', false],
    ['2026-12-05', '2026-12-06T05:00Z', true],
    ['2026-07-01', '2026-07-02T03:59Z', false],
    ['2026-07-01', '2026-07-02T04:00Z', true],
  ] as const)('affiche l’échéance %s et le bandeau à %s', async (day, instant, overdue) => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      jest.setSystemTime(new Date(instant));
      const pdf = await new InvoicePdfService().generate(
        { ...invoice, dueDate: day + 'T00:00:00.000Z' }, null,
      );
      const rows = firstPageTextRows(pdf).flat();
      expect(rows).toContain('Échéance : ' + day);
      expect(rows.includes('PAIEMENT EN RETARD')).toBe(overdue);
    } finally {
      jest.useRealTimers();
    }
  });

  it('génère un buffer PDF valide', async () => {
    const buf = await new InvoicePdfService().generate(invoice, issuer);
    expect(buf.length).toBeGreaterThan(500);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('dessine la durée horaire et la quantité manuelle sur leurs lignes respectives', async () => {
    const mixedInvoice: Invoice = {
      ...invoice,
      lines: [
        {
          id: 'horaire-fictive',
          description: 'Intervention horaire',
          quantity: 449 / 60,
          workPeriod: { startTime: '07:00', endTime: '15:00', lunchMinutes: 31 },
          unitPriceCents: 13275,
          amountCents: 99341,
        },
        {
          id: 'manuelle-fictive',
          description: 'Transport à la tonne',
          quantity: 12.5,
          unitPriceCents: 780,
          amountCents: 9750,
        },
      ],
      subtotalCents: 109091,
      gstCents: 5455,
      qstCents: 10882,
      totalCents: 125428,
    };
    const [page] = pageTextRows(await new InvoicePdfService().generate(mixedInvoice, issuer));
    const rows = page!.map(({ cells }) => cells);
    const firstLine = rows.findIndex((row) => row[0] === 'Intervention horaire');
    expect(firstLine).toBeGreaterThanOrEqual(0);
    expect(rows.slice(firstLine, firstLine + 2)).toEqual([
      ['Intervention horaire', '7 h 29', '132,75 $', '993,41 $'],
      ['Transport à la tonne', '12.5', '7,80 $', '97,50 $'],
    ]);
    expect(rows.slice(firstLine + 2)).toContainEqual(['Sous-total', '1 090,91 $']);
  });

  it('place les deux inscriptions une seule fois dans les remarques, et conserve les montants enregistrés', async () => {
    const pages = pageTextRows(await new InvoicePdfService().generate(invoice, issuer));
    expect(pages).toHaveLength(1);
    const cells = pages.flat().flatMap((row) => row.cells);
    const text = cells.join(' ');
    expect(text).toMatch(
      /Remarques.*No TPS : 123456789RT0001.*No TVQ : 1234567890TQ0001.*Notes : Merci/,
    );
    expect(cells).toContain('Consultation');
    expect(text.indexOf('Consultation')).toBeLessThan(text.indexOf('Remarques'));
    for (const total of [
      ['Sous-total', '100,00 $'],
      ['TPS (5 %)', '5,00 $'],
      ['TVQ (9,975 %)', '9,98 $'],
      ['Total', '114,98 $'],
    ]) {
      expect(pages[0]!.map((row) => row.cells)).toContainEqual(total);
    }
    for (const number of [issuer.gstNumber!, issuer.qstNumber!]) {
      expect(text.split(number)).toHaveLength(2);
    }
  });

  it('saute sous la description la plus haute et répète les colonnes après un saut de page', async () => {
    const lines = Array.from({ length: 48 }, (_, index) => ({
      ...invoice.lines[0]!,
      description: `Service ${index + 1} - camion fictif, livraison au chantier de démonstration avec le bon B${index + 1}.`,
    }));
    const pages = pageTextRows(
      await new InvoicePdfService().generate({ ...invoice, lines }, issuer),
    );
    expect(pages.length).toBeGreaterThan(1);
    const observed: string[] = [];
    for (const [index, rows] of pages.entries()) {
      expect(rows.at(-1)?.cells).toEqual([`Page ${index + 1} / ${pages.length}`]);
      const header = rows.findIndex((row) => row.cells[0] === 'Description');
      rows.forEach(({ cells, baseline }, pos) => {
        if (!cells[0]?.startsWith('Service ')) return;
        expect(header).toBeGreaterThanOrEqual(0);
        expect(header).toBeLessThan(pos);
        expect(cells.slice(1)).toEqual(['2', '50,00 $', '100,00 $']);
        const end = rows[pos + 1]!;
        observed.push(cells[0].trimEnd() + ' ' + end.cells.join(' '));
        expect(baseline - end.baseline).toBeGreaterThanOrEqual(9);
        expect(end.baseline - rows[pos + 2]!.baseline).toBeGreaterThanOrEqual(9);
      });
    }
    expect(observed).toEqual(lines.map((line) => line.description));
  });

  it('laisse une très longue description et les notes se poursuivre sur les pages suivantes', async () => {
    const description = Array.from({ length: 90 }, (_, i) => `D${i}`).join('\n');
    const notes = Array.from({ length: 100 }, (_, i) => `Note ${i}`).join('\n');
    const lines = [{ ...invoice.lines[0]!, description }, ...invoice.lines];
    const pages = pageTextRows(
      await new InvoicePdfService().generate(
        { ...invoice, lines, notes },
        { ...issuer, gstNumber: null },
      ),
    );
    const cells = pages.flat().flatMap((row) => row.cells);
    expect(cells.filter((cell) => /^D\d+$/.test(cell))).toEqual(description.split('\n'));
    expect(cells.indexOf('D89')).toBeLessThan(cells.indexOf('Consultation'));
    expect(cells).toContain(`No TVQ : ${issuer.qstNumber}`);
    expect(cells.join(' ')).not.toContain('No TPS');
    expect(cells.filter((cell) => cell.startsWith('Note ') || cell.startsWith('Notes :'))).toEqual(
      `Notes : ${notes}`.split('\n'),
    );
    expect(cells.at(-1)).toBe(`Page ${pages.length} / ${pages.length}`);
  });

  it('fonctionne même sans profil émetteur', async () => {
    const buf = await new InvoicePdfService().generate(invoice, null);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('génère un PDF valide pour un brouillon (sans référence)', async () => {
    const brouillon: Invoice = { ...invoice, status: 'BROUILLON', reference: null, sequenceYear: null, sequenceNo: null };
    const buf = await new InvoicePdfService().generate(brouillon, issuer);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(500);
  });

  it('génère un PDF valide pour une facture payée', async () => {
    const payee: Invoice = { ...invoice, status: 'PAYEE', paidAt: '2026-03-01T00:00:00.000Z', paymentMethod: 'CHEQUE' };
    const buf = await new InvoicePdfService().generate(payee, issuer);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});
