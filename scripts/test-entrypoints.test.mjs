import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target =
  'postgresql://facturation_test_reset:fake-password@127.0.0.1:55432/facturation_test_reset';

// Installed before the runners load. Block sockets, Prisma's native engine and
// subprocesses (servers, CLI migrations, seed) even if a guard regresses.
const probe = `data:text/javascript,${encodeURIComponent(`
  import net from 'node:net';
  import children from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const calls = [];
  const block = name => () => {
    calls.push(name);
    throw new Error('Unexpected call to ' + name);
  };
  net.Socket.prototype.connect = net.connect = net.createConnection = block('connect');
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    children[method] = block(method);
  }
  const load = process.dlopen;
  process.dlopen = function (module, path, ...args) {
    if (String(path).includes('query_engine')) return block('Prisma')();
    return load.call(this, module, path, ...args);
  };
  syncBuiltinESMExports();
  process.on('exit', () => console.log('CALLS: ' + JSON.stringify(calls)));
`)}`;

function rejected(args, env, message) {
  const result = spawnSync(process.execPath, ['--import', probe, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, NODE_ENV: 'test', CI: 'true', DATABASE_URL: target, ...env },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, message);
  assert.match(output, /^CALLS: \[\]$/m);
  assert.doesNotMatch(output, /fake-password|example\.test/);
}

const chromium = [
  'node_modules/@playwright/test/cli.js',
  'test',
  '-c',
  'e2e/playwright.config.ts',
  'smoke.e2e.ts',
];
for (const [name, command] of [
  ['CI', ['scripts/check-test-database.cjs']],
  [
    'API',
    [
      'node_modules/jest/bin/jest.js',
      '--config',
      'apps/api/package.json',
      '--runInBand',
      // Keep Jest file discovery in Node so any child process is unexpected.
      '--no-watchman',
      '--haste={"forceNodeFilesystemAPI":true}',
      'auth.e2e.spec.ts',
    ],
  ],
  ['Chromium', chromium],
]) {
  test(`${name}: no implicit authorization from CI, NODE_ENV or DATABASE_URL`, () => {
    rejected(command, {}, /Set LOCAL_TEST_DATABASE_URL explicitly/);
  });
  test(`${name}: refuse a local shared database before any connection`, () => {
    const shared = target.replace(/\/facturation_test_reset$/, '/shared');
    rejected(
      command,
      { LOCAL_TEST_DATABASE_URL: shared, DATABASE_URL: shared },
      /dedicated database and role/,
    );
  });
  test(`${name}: refuse conflicting targets before any connection`, () => {
    rejected(
      command,
      {
        LOCAL_TEST_DATABASE_URL: target,
        DATABASE_URL: target.replace('127.0.0.1', 'db.example.test'),
      },
      /DATABASE_URL must match/,
    );
  });
}

test('CI: reject a non-test environment even with a dedicated target', () => {
  rejected(
    ['scripts/check-test-database.cjs'],
    { LOCAL_TEST_DATABASE_URL: target, NODE_ENV: 'production' },
    /outside NODE_ENV=test/,
  );
});

test('Chromium: refuse an external app even with a dedicated Prisma target', () => {
  rejected(
    chromium,
    { LOCAL_TEST_DATABASE_URL: target, E2E_BASE_URL: 'https://web.example.test' },
    /E2E_BASE_URL must point/,
  );
});
