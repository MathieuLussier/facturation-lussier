import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeInvoiceTotals, computeLineAmountCents } from '../../core/src/invoice';
import { demoInvoices } from './demo-fixtures';
import { resolveDemoTarget } from './demo-target';

const testUrl =
  'postgresql://facturation_demo_test_seed:fictif@127.0.0.1:55432/facturation_demo_test';
const stagingUrl = 'postgresql://facturation_demo_seed:fictif@demo-postgres:5432/facturation_demo';

describe('Cibles du seed de démonstration', () => {
  it('exige la confirmation et la variable dédiée', () => {
    expect(() => resolveDemoTarget([], testUrl)).toThrow('--confirm');
    expect(() => resolveDemoTarget(['--confirm', '--autre'], testUrl)).toThrow('--confirm');
    expect(() => resolveDemoTarget(['--confirm'], undefined)).toThrow(
      'DEMO_DATABASE_URL est requise',
    );
  });

  it.each([testUrl, stagingUrl])('accepte une cible explicitement autorisée', (url) => {
    expect(resolveDemoTarget(['--confirm'], url).url).toBe(url);
  });

  it.each([
    stagingUrl.replace('demo-postgres', 'postgres'),
    stagingUrl.replace('demo-postgres', 'demo-postgres.example.test'),
    stagingUrl.replace(':5432', ':15432'),
    stagingUrl.replace('/facturation_demo', '/facturation'),
    stagingUrl.replace('facturation_demo_seed', 'postgres'),
    stagingUrl.replace(':fictif', ''),
    stagingUrl.replace('postgresql:', 'http:'),
    `${stagingUrl}?host=postgres`,
    `${stagingUrl}?`,
    `${stagingUrl}#fragment`,
    'url-invalide',
  ])('refuse une URL hors liste sans l’afficher', (url) => {
    expect(() => resolveDemoTarget(['--confirm'], url)).toThrow(
      'DEMO_DATABASE_URL ne correspond à aucune cible de démo autorisée.',
    );
  });

  it('refuse la cible interdite avant de tenter une connexion', () => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve('prisma/seed-demo.ts'), '--confirm'],
      {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DATABASE_URL: testUrl,
          DEMO_DATABASE_URL: stagingUrl.replace('/facturation_demo', '/facturation'),
        },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      'DEMO_DATABASE_URL ne correspond à aucune cible de démo autorisée.',
    );
    expect(result.stdout).toBe('');
  });
});

describe('Montants des factures de démonstration', () => {
  it.each(demoInvoices)('respecte les arrondis de l’application ($id)', (invoice) => {
    expect(invoice).toMatchObject(computeInvoiceTotals(invoice.lines));
    for (const line of invoice.lines) {
      expect(line.amountCents).toBe(computeLineAmountCents(line.quantity, line.unitPriceCents));
    }
  });
});
