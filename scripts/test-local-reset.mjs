import net from 'node:net';
import { parseDatabaseUrl } from './test-database.cjs';
import { spawn } from 'node:child_process';

const DEFAULTS = {
  ADMIN_EMAIL: 'admin@facturation.local',
  ADMIN_PASSWORD: 'local-admin-password-not-for-prod',
  JWT_ACCESS_SECRET: 'local-test-access-secret-not-for-prod',
  JWT_REFRESH_SECRET: 'local-test-refresh-secret-not-for-prod',
  NODE_ENV: 'test',
  COOKIE_SECURE: 'false',
};

const isWindows = process.platform === 'win32';

function buildEnv(databaseUrl) {
  const parentEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key, value]) => !key.startsWith('=') && value != null),
  );

  return {
    ...parentEnv,
    LOCAL_TEST_DATABASE_URL: databaseUrl,
    DATABASE_URL: databaseUrl,
    ADMIN_EMAIL: process.env.LOCAL_TEST_ADMIN_EMAIL ?? DEFAULTS.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.LOCAL_TEST_ADMIN_PASSWORD ?? DEFAULTS.ADMIN_PASSWORD,
    JWT_ACCESS_SECRET: process.env.LOCAL_TEST_JWT_ACCESS_SECRET ?? DEFAULTS.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: process.env.LOCAL_TEST_JWT_REFRESH_SECRET ?? DEFAULTS.JWT_REFRESH_SECRET,
    NODE_ENV: DEFAULTS.NODE_ENV,
    COOKIE_SECURE: DEFAULTS.COOKIE_SECURE,
  };
}

function assertReachable({ host, port }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`PostgreSQL is not reachable at ${host}:${port}.`));
    }, 5_000);

    socket.once('connect', () => {
      clearTimeout(timeout);
      socket.end();
      resolve();
    });
    socket.once('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`PostgreSQL is not reachable at ${host}:${port}: ${error.message}`));
    });
  });
}

function run(label, args, env) {
  console.log(`\n> ${label}`);

  return new Promise((resolve, reject) => {
    const command = isWindows ? (process.env.ComSpec ?? 'cmd.exe') : 'npm';
    const commandArgs = isWindows ? ['/d', '/s', '/c', ['npm', ...args].join(' ')] : args;
    const child = spawn(command, commandArgs, {
      env,
      stdio: 'inherit',
      shell: false,
    });

    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${label} failed with exit code ${code}.`));
    });
  });
}

async function main() {
  const database = parseDatabaseUrl(process.env.LOCAL_TEST_DATABASE_URL);
  const env = buildEnv(database.databaseUrl);

  console.log(`Local test database: ${database.host}:${database.port}/${database.database}`);
  await assertReachable(database);

  await run(
    'Reset local database and apply Prisma migrations',
    [
      'exec',
      '--',
      'prisma',
      'migrate',
      'reset',
      '--schema',
      'packages/db/prisma/schema.prisma',
      '--force',
      '--skip-seed',
    ],
    env,
  );
  await run('Seed local admin user', ['exec', '--', 'tsx', 'packages/db/prisma/seed.ts'], env);
  await run('Run workspace tests', ['test'], { ...env, TURBO_FORCE: 'true' });
}

main().catch((error) => {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
