const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');
const profile = require('../electron-builder.local.cjs');
const manifest = require('../package.json');

test('NSIS local x64 sans publication ni démarrage automatique', () => {
  assert.match(
    manifest.scripts['build:win:local'],
    /--config electron-builder\.local\.cjs --win nsis --x64 --publish never$/,
  );
  assert.equal(profile.publish, null);
  assert.equal(profile.nsis.runAfterFinish, false);
  assert.equal(profile.extraMetadata.localTest, true);
});

test('démarrage empaqueté local sans importer l’updater', async (t) => {
  const urls = [];
  const loaded = [];
  class BrowserWindow {
    webContents = { on() {}, setWindowOpenHandler() {} };
    on() {}
    loadURL(url) {
      urls.push(url);
    }
  }
  const electron = {
    BrowserWindow,
    app: {
      isPackaged: true,
      on() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
    },
    session: { defaultSession: { setPermissionRequestHandler() {} } },
    ipcMain: { handle() {} },
  };
  const load = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    loaded.push(id);
    if (id === 'electron') return electron;
    if (id === 'electron-updater') throw new Error('Updater interdit');
    if (id === 'electron-log' || id === './scan/index') return {};
    if (id === '../package.json') return { ...manifest, ...profile.extraMetadata };
    return load.call(this, id, ...args);
  });
  process.env.FACT_APP_URL = 'http://127.0.0.1:49120';
  require('..');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(urls, ['http://127.0.0.1:49119']);
  assert.ok(!loaded.includes('electron-updater'));
});

test('les variables de signature bloquent le profil avant le build', () => {
  const { spawnSync } = require('node:child_process');
  for (const name of ['CSC_LINK', 'WIN_CSC_LINK']) {
    const result = spawnSync(process.execPath, ['electron-builder.local.cjs'], {
      env: { [name]: 'fictif' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Profil local non signé/);
  }
});
