const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

// BMP 24 bits non compressé. La zone de pixels étendue par truncate est noire.
async function writeLargeBmp(file) {
  const width = 4096;
  const height = 3500;
  const size = 54 + width * height * 3;
  const header = Buffer.alloc(54);
  header.write('BM');
  header.writeUInt32LE(size, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  await fs.writeFile(file, header);
  await fs.truncate(file, size);
  assert.ok((await fs.stat(file)).size > 40 * 1024 * 1024);
}

test('le pont borne la lecture et nettoie les fichiers temporaires', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let file;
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
  for (const name of ['scan.bmp', 'scan.jpg']) {
    await t.test(`refuse le BMP de plus de 40 Mio nommé ${name} avant lecture`, async () => {
      file = join(dir, name);
      await writeLargeBmp(file);
      await assert.rejects(scan(), /40 Mio/);
      assert.equal(read.mock.callCount(), 0);
      assert.deepEqual(await fs.readdir(dir), []);
    });
  }

  file = join(dir, 'scan.bmp');
  await fs.writeFile(file, 'BM');
  const result = await scan();
  assert.equal(result.mimeType, 'image/bmp');
  assert.match(result.fileName, /\.bmp$/);
  assert.equal(Buffer.from(result.base64, 'base64').toString(), 'BM');
  assert.deepEqual(await fs.readdir(dir), []);
});
