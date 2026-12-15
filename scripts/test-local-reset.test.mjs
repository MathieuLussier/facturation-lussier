import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./test-local-reset.mjs', import.meta.url));
const target =
  'postgresql://facturation_test_reset:test-password@127.0.0.1:55432/facturation_test_reset';
const probe = `data:text/javascript,${encodeURIComponent(`
  import net from 'node:net';
  import children from 'node:child_process';
  import { EventEmitter } from 'node:events';
  import { syncBuiltinESMExports } from 'node:module';
  if (process.argv.includes('--mock-success')) {
    const calls = [];
    net.createConnection = () => {
      const socket = new EventEmitter();
      socket.end = () => {};
      process.nextTick(() => socket.emit('connect'));
      return socket;
    };
    children.spawn = (_command, args, { env }) => {
      const npmArgs = process.platform === 'win32' ? args.at(-1).split(' ').slice(1) : args;
      calls.push({ step: npmArgs[2] ?? npmArgs[0], force: env.TURBO_FORCE ?? null });
      const child = new EventEmitter();
      process.nextTick(() => child.emit('exit', 0));
      return child;
    };
    process.on('exit', () => {
      console.log('TEST: ' + JSON.stringify({ calls, parentForce: process.env.TURBO_FORCE ?? null }));
    });
  } else {
    net.createConnection = ({ host, port }) => {
      throw new Error('TEST: network probe ' + host + ':' + port + ' intercepted');
    };
    children.spawn = () => { throw new Error('TEST: subprocess blocked'); };
  }
  syncBuiltinESMExports();
`)}`;

function run(localUrl, { mockSuccess = false } = {}) {
  const env = { PATH: process.env.PATH, DATABASE_URL: target, NODE_ENV: 'test' };
  if (localUrl !== undefined) env.LOCAL_TEST_DATABASE_URL = localUrl;
  const args = ['--import', probe, script];
  if (mockSuccess) args.push('--mock-success');
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  });
  assert.ifError(result.error);
  return result;
}

function runRejected(localUrl) {
  const result = run(localUrl);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stderr;
}

for (const [name, url, message] of [
  ['no implicit fallback to DATABASE_URL', undefined, /Set LOCAL_TEST_DATABASE_URL explicitly/],
  [
    'another local database',
    target.replace(/\/facturation_test_reset$/, '/facturation'),
    /dedicated database and role/,
  ],
  [
    'another local role',
    target.replace('facturation_test_reset:', 'admin:'),
    /dedicated database and role/,
  ],
  ['localhost name', target.replace('127.0.0.1', 'localhost'), /literal loopback/],
  [
    'noncanonical path',
    target.replace(/\/facturation_test_reset$/, '/other/../facturation_test_reset'),
    /canonical PostgreSQL URL/,
  ],
  ['remote PostgreSQL', target.replace('127.0.0.1', 'db.example.test'), /literal loopback/],
  ['missing port', target.replace(':55432', ''), /explicit PostgreSQL port/],
  ['directing Prisma to a different socket', target + '?host=%2Ftmp', /optional \?schema=public/],
  ['another schema', target + '?schema=other', /optional \?schema=public/],
  ['malformed URL', 'not-a-url-with-private-values', /not a valid PostgreSQL URL/],
]) {
  test(`rejects ${name} without opening a connection or starting a subprocess`, () => {
    const stderr = runRejected(url);
    assert.match(stderr, message);
    assert.doesNotMatch(stderr, /TEST:|test-password|private-values/);
  });
}

test('the dedicated test target reaches only the mocked network probe', () => {
  assert.match(
    runRejected(target + '?schema=public'),
    /TEST: network probe 127\.0\.0\.1:55432 intercepted/,
  );
});

test('forces Turbo only for npm test after the reset and seed', () => {
  const { status, stdout, stderr } = run(target, { mockSuccess: true });
  assert.equal(status, 0, stdout + stderr);
  const report = stdout.match(/^TEST: (.+)$/m);
  assert.ok(report, stdout);
  assert.deepEqual(JSON.parse(report[1]), {
    calls: [
      { step: 'prisma', force: null },
      { step: 'tsx', force: null },
      { step: 'test', force: 'true' },
    ],
    parentForce: null,
  });
});
