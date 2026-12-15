const LOCAL_HOSTS = new Set(['127.0.0.1', '[::1]']);
const TEST_DATABASE = 'facturation_test_reset';
const TEST_ROLE = 'facturation_test_reset';

function parseDatabaseUrl(databaseUrl) {
  if (!databaseUrl) {
    throw new Error('Set LOCAL_TEST_DATABASE_URL explicitly to the disposable test database.');
  }

  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('LOCAL_TEST_DATABASE_URL is not a valid PostgreSQL URL.');
  }
  if (!['postgresql:', 'postgres:'].includes(url.protocol)) {
    throw new Error('LOCAL_TEST_DATABASE_URL must use the postgresql:// protocol.');
  }
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error('Test database must use literal loopback (127.0.0.1 or [::1]).');
  }
  if (url.pathname !== `/${TEST_DATABASE}` || url.username !== TEST_ROLE) {
    throw new Error(`Tests require the dedicated database and role "${TEST_DATABASE}".`);
  }
  // Do not allow URL parameters to redirect Prisma to another socket or schema.
  if ((url.search && url.search !== '?schema=public') || url.hash) {
    throw new Error('Test database: only the optional ?schema=public parameter is allowed.');
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error('LOCAL_TEST_DATABASE_URL must include an explicit PostgreSQL port.');
  }

  // Pass exactly the validated URL to Prisma, including in the test runners.
  if (url.href !== databaseUrl || databaseUrl.includes('#') || databaseUrl.endsWith('?')) {
    throw new Error('LOCAL_TEST_DATABASE_URL must be a canonical PostgreSQL URL.');
  }

  return {
    host: url.hostname === '[::1]' ? '::1' : url.hostname,
    port,
    database: TEST_DATABASE,
    databaseUrl: url.href,
  };
}

module.exports = { parseDatabaseUrl };
