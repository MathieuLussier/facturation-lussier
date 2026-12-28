import 'reflect-metadata';
import { firstPageTextRows, pageTextRows } from './test/pdf-text';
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
  reminderSubject: null,
  reminderBody: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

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

  it('rend chaque majoration une seule fois avec le camion et la date de la ligne', async () => {
    const lines = ['A', 'B'].map((truck, index) => ({
      id: truck,
      description: 'Transport ' + truck,
      quantity: 9,
      workPeriod: { startTime: '07:00', endTime: '16:30', lunchMinutes: 30 },
      workTicket: { truck, workDate: '2026-12-14', number: '0142' },
      unitPriceCents: index ? 12500 : 13273,
      amountCents: index ? 112500 : 119457,
      doubleTrip: { minutes: index ? 120 : 180, rateBps: 2000, amountCents: index ? 5000 : 7964 },
    }));
    const pdf = await new InvoicePdfService().generate(
      {
        ...invoice,
        lines,
        subtotalCents: 244921,
        gstCents: 12246,
        qstCents: 24431,
        totalCents: 281598,
      },
      issuer,
    );
    const rows = firstPageTextRows(pdf);
    const first = rows.findIndex(([label]) => label === 'Transport A');
    expect(rows.slice(first - 2, first + 6)).toEqual([
      ['Chauffeur-propriétaire — plaque A'],
      ['2026-12-14   ·   07:00–16:30   ·   Lunch 30 min   ·   Bon 0142'],
      ['Transport A', '9 h 00', '132,73 $', '1 194,57 $'],
      ['Voyage en double · A · 2026-12-14', '3 h 00', '20 %', '79,64 $'],
      ['Chauffeur-propriétaire — plaque B'],
      ['2026-12-14   ·   07:00–16:30   ·   Lunch 30 min   ·   Bon 0142'],
      ['Transport B', '9 h 00', '125,00 $', '1 125,00 $'],
      ['Voyage en double · B · 2026-12-14', '2 h 00', '20 %', '50,00 $'],
    ]);
    expect(rows.filter(([label]) => label?.startsWith('Voyage en double'))).toHaveLength(2);
    expect(rows).toContainEqual(['Sous-total', '2 449,21 $']);
  });

  it('génère un buffer PDF valide', async () => {
    const buf = await new InvoicePdfService().generate(invoice, issuer);
    expect(buf.length).toBeGreaterThan(500);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it.each([
    ['2026-12-10', undefined, 690, 152663, '11 h 30', '1 526,63 $'],
    ['2026-10-31', 751, 751, 166159, '12 h 31', '1 661,59 $'],
  ] as const)(
    'imprime le quart du %s en heures et minutes sur une seule ligne',
    async (workDate, validatedMinutes, minutes, amountCents, duration, amount) => {
      const line = {
        id: 'nuit',
        description: 'Camion fictif A',
        quantity: minutes / 60,
        unitPriceCents: 13275,
        amountCents,
        workTicket: { truck: 'A', workDate, number: 'N41' },
        workPeriod: {
          startTime: '19:00',
          endTime: '07:00',
          endsNextDay: true,
          lunchMinutes: 30,
          validatedMinutes,
        },
      };
      const pdf = await new InvoicePdfService().generate({ ...invoice, lines: [line] }, issuer);
      const rows = firstPageTextRows(pdf);
      expect(rows).toContainEqual([
        `${workDate}   ·   19:00–07:00 (lendemain)   ·   Lunch 30 min   ·   Bon N41`,
      ]);
      expect(rows.filter((row) => row[0] === line.description)).toEqual([
        [line.description, duration, '132,75 $', amount],
      ]);
    },
  );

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
    const rows = firstPageTextRows(await new InvoicePdfService().generate(mixedInvoice, issuer));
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
    expect(text).not.toMatch(/Chauffeur-propriétaire|Lunch|Bon /);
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

  it('garde les 24 lignes, les totaux et les mentions sur une page avec échéance et contact', async () => {
    const lines: Invoice['lines'] = [];
    for (const truck of ['A', 'B']) {
      const firstTruck = truck === 'A';
      for (let day = 1; day <= 5; day++) {
        const id = `${truck}-00${day}`;
        const endTime = firstTruck ? '16:30' : '15:30';
        lines.push({
          id,
          description: `Chauffeur-propriétaire - FIC-${truck}28 · Bon ${id}\nService 12 roues · 0${day + 1}/11 · 07:00-${endTime} · Lunch 30 min`,
          quantity: firstTruck ? 9 : 8,
          workPeriod: { startTime: '07:00', endTime, lunchMinutes: 30 },
          unitPriceCents: firstTruck ? 12500 : 14000,
          amountCents: firstTruck ? 112500 : 112000,
        });
        const fuel = firstTruck ? 20250 : 20160;
        lines.push({
          id: `carburant-${id}`,
          description: 'Surcharge carburant · 18 %',
          quantity: 1,
          unitPriceCents: fuel,
          amountCents: fuel,
        });
        if (day === 2 || day === 4) {
          lines.push({
            id: `double-${id}`,
            description: 'Voyage en double · majoration de 20 %',
            quantity: firstTruck ? 3 : 2,
            unitPriceCents: firstTruck ? 2500 : 2800,
            amountCents: firstTruck ? 7500 : 5600,
          });
        }
      }
    }
    const week: Invoice = {
      ...invoice,
      lines,
      status: 'BROUILLON',
      reference: null,
      issueDate: '2026-11-06',
      dueDate: '2026-12-06',
      client: { ...invoice.client!, contactName: 'Camille Exemple' },
      projectId: 'projet',
      project: {
        id: 'projet',
        companyId: invoice.clientId,
        name: 'Réfection du rang des Érables (fictif)',
        status: 'ACTIF',
        notes: null,
        hourlyRateCents: null,
        doubleTripEnabled: false,
        doubleTripRateBps: null,
        archivedAt: null,
        billingContacts: [],
        createdAt: invoice.createdAt,
        updatedAt: invoice.updatedAt,
      },
      subtotalCents: 1350750,
      gstCents: 67538,
      qstCents: 134737,
      totalCents: 1553025,
    };
    expect(lines).toHaveLength(24);
    const pages = pageTextRows(
      await new InvoicePdfService().generate(week, {
        ...issuer,
        legalName: 'Transport des Pins (fictif)',
        addressLine: '10, rue Exemple',
        city: 'Ville-Exemple',
        phone: '514 555-0100',
      }),
    );
    expect(pages).toHaveLength(1);
    const rows = pages[0]!.map((row) => row.cells);
    expect(
      rows
        .filter((row) => row.length === 4)
        .slice(1)
        .map((row) => row[0]),
    ).toEqual(lines.map((line) => line.description.split('\n')[0]));
    expect(rows.flat().filter((text) => text.startsWith('Service 12 roues'))).toHaveLength(10);
    expect(rows.flat()).toEqual(
      expect.arrayContaining(['Camille Exemple', 'Échéance : 2026-12-06']),
    );
    expect(rows.flat()).toContain(`No TPS : ${issuer.gstNumber}`);
    expect(rows.flat()).toContain(`No TVQ : ${issuer.qstNumber}`);
    expect(rows).toContainEqual(['Sous-total', '13 507,50 $']);
    expect(rows).toContainEqual(['TPS (5 %)', '675,38 $']);
    expect(rows).toContainEqual(['TVQ (9,975 %)', '1 347,37 $']);
    expect(rows).toContainEqual(['Total', '15 530,25 $']);
    expect(rows.slice(-3).flat().join(' ')).toMatch(
      /Montants en dollars canadiens.*Transport des Pins \(fictif\)\. Page 1 \/ 1$/,
    );
  });

  it('garde chaque bon de la semaine dense avec ses montants aux bonnes positions sur une page', async () => {
    const lines: Invoice['lines'] = [];
    const expected: string[][] = [];
    const fuelRates = [1700, 1800, 1800, 1900, 1800].map((rateBps, i) => ({
      rateBps,
      workDate: `2026-12-${String(i + 7).padStart(2, '0')}`,
    }));
    for (const truck of ['FIC-A', 'FIC-B']) {
      const a = truck === 'FIC-A';
      const endTime = a ? '16:30' : '15:30';
      expected.push([`Chauffeur-propriétaire — plaque ${truck}`]);
      for (const [i, { workDate, rateBps }] of fuelRates.entries()) {
        const number = `184${truck.at(-1)}${i + 1}`;
        const double = i === 0 || i === 3;
        const fuel = a ? [19125, 20250, 20250, 21375, 20250] : [19040, 20160, 20160, 21280, 20160];
        lines.push({
          id: number,
          description: 'Service 12 roues',
          workPeriod: { startTime: '07:00', endTime, lunchMinutes: 30 },
          workTicket: { truck, workDate, number },
          quantity: a ? 9 : 8,
          unitPriceCents: a ? 12500 : 14000,
          amountCents: a ? 112500 : 112000,
          fuelAmountCents: fuel[i]!,
          ...(double && {
            doubleTrip: { minutes: a ? 180 : 120, rateBps: 2000, amountCents: a ? 7500 : 5600 },
          }),
        });
        expected.push(
          [`${workDate}   ·   07:00–${endTime}   ·   Lunch 30 min   ·   Bon ${number}`],
          [
            'Service 12 roues',
            ...(a ? ['9 h 00', '125,00 $', '1 125,00 $'] : ['8 h 00', '140,00 $', '1 120,00 $']),
          ],
        );
        if (double)
          expected.push([
            `Voyage en double · ${truck} · ${workDate}`,
            a ? '3 h 00' : '2 h 00',
            '20 %',
            a ? '75,00 $' : '56,00 $',
          ]);
        expected.push([
          `Surcharge carburant · ${truck} · ${workDate}`,
          `${rateBps / 100} %`,
          (a
            ? ['191,25 $', '202,50 $', '202,50 $', '213,75 $', '202,50 $']
            : ['190,40 $', '201,60 $', '201,60 $', '212,80 $', '201,60 $'])[i]!,
        ]);
      }
    }
    const totals = { subtotalCents: 1350750, gstCents: 67538, qstCents: 134737, totalCents: 1553025 };
    const pages = pageTextRows(await new InvoicePdfService().generate(
      { ...invoice, ...totals, lines, fuelRates },
      { ...issuer, addressLine: '10 rue Exemple', phone: '514 555-0100' },
    ));
    expect(pages).toHaveLength(1);
    const rows = pages[0]!;
    const start = rows.findIndex(({ cells }) => cells[0] === 'Description') + 1;
    const end = rows.findIndex(({ cells }) => cells[0] === 'Remarques');
    expect(rows.slice(start, end).map(({ cells }) => cells)).toEqual(expected);
    for (let i = start; i <= end; i++) {
      expect(rows[i - 1]!.baseline - rows[i]!.baseline).toBeGreaterThanOrEqual(9);
    }
    expect(rows.map(({ cells }) => cells)).toContainEqual(['Total', '15 530,25 $']);
  });

  it('sépare les lignes libres et répète le camion après pagination, sans inventer de bon', async () => {
    const service = {
      ...invoice.lines[0]!,
      workTicket: { truck: 'FIC-A', workDate: '2026-12-07' },
      description: 'Transport à la tonne',
    };
    const lines = [service, ...invoice.lines, ...Array.from({ length: 30 }, () => service)];
    const pages = pageTextRows(
      await new InvoicePdfService().generate({ ...invoice, lines }, issuer),
    );
    expect(pages.length).toBeGreaterThan(1);
    const title = 'Chauffeur-propriétaire — plaque FIC-A';
    const cells = pages.flat().flatMap((row) => row.cells);
    const free = cells.indexOf('Consultation');
    expect(cells.slice(free, free + 6)).toEqual([
      'Consultation', '2', '50,00 $', '100,00 $', title, '2026-12-07',
    ]);
    expect(cells.join(' ')).not.toMatch(/Bon |Lunch/);
    const continuation = pages[1]!.slice(0, 3).map((row) => row.cells[0]);
    expect(continuation).toEqual(['Description', title, '2026-12-07']);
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

  it.each([false, true])('pagine la description et les notes longues (intervention : %s)', async (structured) => {
    const description = Array.from({ length: 90 }, (_, i) => `D${i}`).join('\n');
    const notes = Array.from({ length: 100 }, (_, i) => `Note ${i}`).join('\n');
    const ticket = { truck: 'NORD', workDate: '2026-12-07' };
    const line = { ...invoice.lines[0]!, description, ...(structured && { workTicket: ticket }) };
    const lines = [line, ...invoice.lines];
    const pages = pageTextRows(
      await new InvoicePdfService().generate(
        { ...invoice, lines, notes },
        { ...issuer, gstNumber: null },
      ),
    );
    const cells = pages.flat().flatMap((row) => row.cells);
    expect(cells.filter((cell) => /^D\d+$/.test(cell))).toEqual(description.split('\n'));
    expect(cells.indexOf('D89')).toBeLessThan(cells.indexOf('Consultation'));
    const continuation = pages.find((rows) => rows.some((row) => row.cells[0] === 'Consultation'))!;
    expect(continuation).not.toBe(pages[0]);
    expect(continuation[0]!.cells).toEqual(['Description', 'Qté', 'Prix unit.', 'Montant']);
    expect(continuation[0]!.baseline - continuation[1]!.baseline).toBeGreaterThanOrEqual(19);
    expect(continuation[1]!.cells[0]).toMatch(/^D\d+$/);
    expect(continuation.map((row) => row.cells)).toContainEqual([
      'Consultation',
      '2',
      '50,00 $',
      '100,00 $',
    ]);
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
    const buf = await new InvoicePdfService().generate({
      ...payee,
      lines: [{ ...invoice.lines[0]!, workTicket: { truck: 'NORD', workDate: '2026-02-01' } }],
    }, issuer);
    expect(firstPageTextRows(buf).flat()).toContain('Payée le 2026-03-01 par Chèque');
  });
});
