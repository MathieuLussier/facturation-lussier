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
  import { syncBuiltinESMExports } from 'node:module';
  net.createConnection = ({ host, port }) => {
    throw new Error('TEST: network probe ' + host + ':' + port + ' intercepted');
  };
  children.spawn = () => { throw new Error('TEST: subprocess blocked'); };
  syncBuiltinESMExports();
`)}`;

function run(localUrl) {
  const env = { ...process.env, DATABASE_URL: target };
  delete env.NODE_OPTIONS;
  delete env.LOCAL_TEST_DATABASE_URL;
  if (localUrl !== undefined) env.LOCAL_TEST_DATABASE_URL = localUrl;
  const result = spawnSync(process.execPath, ['--import', probe, script], {
    encoding: 'utf8',
    env,
    timeout: 5_000,
  });
  assert.ifError(result.error);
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
  ['remote PostgreSQL', target.replace('127.0.0.1', 'db.example.test'), /literal loopback/],
  ['missing port', target.replace(':55432', ''), /explicit PostgreSQL port/],
  ['directing Prisma to a different socket', target + '?host=%2Ftmp', /optional \?schema=public/],
  ['another schema', target + '?schema=other', /optional \?schema=public/],
  ['malformed URL', 'not-a-url-with-private-values', /not a valid PostgreSQL URL/],
]) {
  test(`rejects ${name} without opening a connection or starting a subprocess`, () => {
    const stderr = run(url);
    assert.match(stderr, message);
    assert.doesNotMatch(stderr, /TEST:|test-password|private-values/);
  });
}

test('the dedicated test target reaches only the mocked network probe', () => {
  assert.match(
    run(target + '?schema=public'),
    /TEST: network probe 127\.0\.0\.1:55432 intercepted/,
  );
});
