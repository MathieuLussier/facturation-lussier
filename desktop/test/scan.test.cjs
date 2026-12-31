const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

test('le pont borne le BMP avant lecture et nettoie les deux fichiers temporaires', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'scan.bmp');
  const load = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === './wia' || id === 'electron-log') return {};
    if (id === '../config') return { config: { scan: { esclHost: 'fictif' } } };
    if (id === './escl') return { scanViaESCL: async () => file };
    return load.call(this, id, ...args);
  });
  const { performScan } = require('../dist/scan');
  const scan = () => performScan({ deviceId: 'escl:fictif' });
  const read = t.mock.method(fs, 'readFile');
  await fs.writeFile(file, 'BM');
  await fs.truncate(file, 40 * 1024 * 1024 + 1);
  await assert.rejects(scan(), /40 Mio/);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(dir), []);

  await fs.writeFile(file, 'BM');
  const result = await scan();
  assert.equal(result.mimeType, 'image/bmp');
  assert.match(result.fileName, /\.bmp$/);
  assert.equal(Buffer.from(result.base64, 'base64').toString(), 'BM');
  assert.deepEqual(await fs.readdir(dir), []);
});
