import '../scripts/check-test-database.cjs';
import { defineConfig } from '@playwright/test';
import path from 'node:path';

/**
 * Tests E2E (navigateur réel, Chromium embarqué de Playwright).
 *
 * Prérequis : API compilée, base jetable migrée + seedée, ports 4000/4001
 * libres. Identifiants admin via E2E_EMAIL / E2E_PASSWORD.
 *
 *   npm run test:e2e
 *
 * Certains fichiers de scénarios métier gardent une session dans la même page.
 * Les tests de connexion gardent leurs contextes indépendants.
 */
const BASE_URL = 'http://localhost:4000';
if (process.env.E2E_BASE_URL !== undefined && process.env.E2E_BASE_URL !== BASE_URL) {
  throw new Error('E2E_BASE_URL must point to the local Playwright server.');
}

export default defineConfig({
  testDir: './tests',
  // Une API déjà en écoute pourrait utiliser une autre base que les fixtures Prisma.
  webServer: [
    {
      command: 'node dist/main.js',
      cwd: path.resolve(__dirname, '../apps/api'),
      env: { API_PORT: '4001', NODE_ENV: 'test', SMTP_HOST: '' },
      port: 4001,
      reuseExistingServer: false,
    },
    {
      command: 'npm run -w @facturation/web dev -- --strictPort',
      cwd: path.resolve(__dirname, '..'),
      port: 4000,
      reuseExistingServer: false,
    },
  ],
  // Exécution SÉRIELLE : le refresh token est à usage unique + rotation ; des
  // contextes/pages concurrents se voleraient le cookie (réutilisation détectée).
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: [['list']],
  outputDir: path.join(__dirname, 'test-results'),
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testMatch: /.*\.e2e\.ts/,
      use: {
        browserName: 'chromium',
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
});
