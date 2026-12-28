import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  net.Server.prototype.listen = block('listen');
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

test(
  'restore preflight: offline and read-only',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'restore-test-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const a = 'a'.repeat(32);
    const b = 'b'.repeat(32);
    const [dump, storage, uploads] = ['db.dump', 'storage.tar.gz', 'uploads.tar.gz'];
    const file = (name, id = b) => join(cwd, id, name);

    function capture(id) {
      mkdirSync(join(cwd, id));
      let manifest = `facturation-v1 ${id}\n`;
      for (const [role, name] of [
        ['dump', dump],
        ['storage', storage],
        ['uploads', uploads],
      ]) {
        const data = (role + id).repeat(5000);
        writeFileSync(file(name, id), data);
        manifest += `${role} ${name} ${createHash('sha256').update(data).digest('hex')}\n`;
      }
      writeFileSync(file('MANIFEST', id), manifest);
      return manifest;
    }

    const hash = (data) => createHash('sha256').update(data).digest('hex');
    function check(id, failure, reference = hash(manifest)) {
      const result = spawnSync(
        process.execPath,
        [
          process.allowedNodeEnvironmentFlags.has('--permission')
            ? '--permission'
            : '--experimental-permission',
          '--allow-fs-read=*',
          '--import',
          probe,
          join(root, 'docker/verify-restore.mjs'),
          id,
          reference,
        ],
        { cwd, env: {}, encoding: 'utf8', timeout: 5000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, failure ? 1 : 0, result.stderr);
      assert.match(result.stdout, /^CALLS: \[\]$/m);
      if (failure) {
        assert.match(result.stderr, failure);
        assert.doesNotMatch(result.stdout, /vérifié/);
      } else {
        assert.match(result.stdout, new RegExp(`Lot ${id} vérifié`));
      }
    }

    const previous = capture(a);
    check(a, null, hash(previous));
    const manifest = capture(b);
    check(b);
    check(b, /MANIFEST différent/, hash(previous));
    check(b, /SHA-256 du MANIFEST attendu/, '');
    const change = (text) => writeFileSync(file('MANIFEST'), text);
    const remove = (name) => rmSync(file(name));
    const mix = (name) => copyFileSync(file(name, a), file(name));

    for (const [label, mutate, reason] of [
      ['dump B + storage A', () => mix(storage), /storage.*SHA-256 différent/],
      ['dump A + storage B', () => mix(dump), /dump.*SHA-256 différent/],
      ['uploads A', () => mix(uploads), /uploads.*SHA-256 différent/],
      [
        'file and matching line A',
        () => {
          mix(storage);
          change(manifest.replace(/^storage .+$/m, previous.split('\n')[2]));
        },
        /MANIFEST différent/,
      ],
      ['manifest A', () => mix('MANIFEST'), /identifiant incorrect/],
      [
        'swapped files',
        () => {
          renameSync(file(storage), file('swap'));
          renameSync(file(uploads), file(storage));
          renameSync(file('swap'), file(uploads));
        },
        /storage.*SHA-256 différent/,
      ],
      ['corruption', () => writeFileSync(file(dump), 'bad'), /dump.*SHA-256 différent/],
      ['empty', () => writeFileSync(file(uploads), ''), /uploads.tar.gz vide/],
      ['extra', () => writeFileSync(file('.extra'), ''), /entrée supplémentaire/],
      ['missing manifest', () => remove('MANIFEST'), /MANIFEST absent/],
      ['missing dump', () => remove(dump), /db.dump absent/],
      ['missing storage', () => remove(storage), /storage.tar.gz absent/],
      ['missing uploads', () => remove(uploads), /uploads.tar.gz absent/],
      [
        'duplicate role',
        () => change(manifest.replace('uploads ', 'storage ')),
        /MANIFEST uploads/,
      ],
      ['extra line', () => change(manifest + 'extra\n'), /MANIFEST lignes/],
      ['truncated', () => change(manifest.slice(0, -2)), /MANIFEST lignes/],
      ['invalid digest', () => change(manifest.replace(/[a-f0-9]{64}/, 'x')), /MANIFEST dump/],
      ['oversized', () => change('x'.repeat(513)), /MANIFEST trop long/],
      ...['/db.dump', '../db.dump', './db.dump', 'a/../db.dump', 'db.dump\0'].map((path) => [
        JSON.stringify(path),
        () => change(manifest.replace(dump, path)),
        /MANIFEST dump/,
      ]),
      [
        'symlink',
        () => {
          remove(storage);
          symlinkSync(file(storage, a), file(storage));
        },
        /storage.*sans lien/,
      ],
      [
        'manifest symlink',
        () => {
          remove('MANIFEST');
          symlinkSync(file('MANIFEST', a), file('MANIFEST'));
        },
        /MANIFEST.*sans lien/,
      ],
      ['hardlink', () => linkSync(file(dump), join(cwd, 'alias')), /dump.*sans lien/],
      [
        'directory',
        () => {
          remove(uploads);
          mkdirSync(file(uploads));
        },
        /uploads.*ordinaire/,
      ],
      [
        'symlink to lot',
        () => {
          renameSync(file(''), join(cwd, 'moved'));
          symlinkSync('moved', file(''));
        },
        /répertoire de lot invalide/,
      ],
    ]) {
      await t.test(label, () => {
        rmSync(file(''), { recursive: true });
        capture(b);
        mutate();
        check(b, reason);
      });
    }
    for (const path of [join(cwd, a), '../' + a, './' + a]) check(path, /identifiant de capture/);
  },
);
