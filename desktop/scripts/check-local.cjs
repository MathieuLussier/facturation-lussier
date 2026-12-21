// Contrôle statique du paquet généré, sans lancer Electron ni le setup.
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { extractFile } = require('@electron/asar');
const { version } = require('../package.json');

const root = 'release/local';
const resources = root + '/win-unpacked/resources';
const archive = resources + '/app.asar';
const manifest = JSON.parse(extractFile(archive, 'package.json'));
assert.equal(manifest.localTest, true);
assert.equal(manifest.main, 'dist/main.js');
assert.equal(existsSync(resources + '/app-update.yml'), false);
assert.doesNotMatch(readFileSync(root + '/local.nsi', 'utf8'), /!insertmacro StartApp/);

const setup = root + '/Facturation-Local-Setup-' + version + '-x64.exe';
const exe = readFileSync(setup);
assert.equal(exe.toString('ascii', 0, 2), 'MZ');
const pe = exe.readUInt32LE(0x3c);
assert.equal(exe.readUInt32LE(pe), 0x4550);
// Répertoire des certificats PE, entrée 4 du tableau des répertoires.
const optional = pe + 24;
const directories = optional + (exe.readUInt16LE(optional) === 0x20b ? 112 : 96);
assert.equal(exe.readBigUInt64LE(directories + 4 * 8), 0n, 'Signature inattendue');
console.log(setup, exe.length, 'octets, profil local, sans signature intégrée');
