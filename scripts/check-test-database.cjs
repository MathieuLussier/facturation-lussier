// Standalone CI preflight and first import of Jest / Playwright.
// Never resolve a missing target from .env, even in CI or with NODE_ENV=test.
const { parseDatabaseUrl } = require('./test-database.cjs');

const { databaseUrl } = parseDatabaseUrl(process.env.LOCAL_TEST_DATABASE_URL);
if (process.env.DATABASE_URL !== databaseUrl) {
  throw new Error('DATABASE_URL must match the explicit LOCAL_TEST_DATABASE_URL.');
}
if (process.env.NODE_ENV && process.env.NODE_ENV !== 'test') {
  throw new Error('Refusing to run database tests outside NODE_ENV=test.');
}
