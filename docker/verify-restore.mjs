// Linux. Run from the trusted parent directory with the ID and digest recorded at capture.
// This command never creates a manifest or accepts paths from one.
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';

const components = [
  ['dump', 'db.dump'],
  ['storage', 'storage.tar.gz'],
  ['uploads', 'uploads.tar.gz'],
];
const manifest = 'MANIFEST';
const options = { bigint: true };
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function unchanged(name, before, after) {
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink']) {
    if (before[key] !== after[key]) throw new Error(`${name} modifié pendant le contrôle`);
  }
}

function verify(id, expected) {
  if (!/^[a-f0-9]{32}$/.test(id)) {
    throw new Error('identifiant de capture attendu (32 caractères hexadécimaux)');
  }
  if (process.argv.length !== 4 || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('SHA-256 du MANIFEST attendu à la capture');
  }
  // Pin the directory even if its name is replaced midway through the scan.
  if (!lstatSync(id, options).isDirectory()) throw new Error('répertoire de lot invalide ou lié');
  const dir = openSync(id, flags | constants.O_DIRECTORY);
  try {
    const parent = fstatSync(dir, options);
    const root = `/proc/self/fd/${dir}`;
    const entries = new Set(readdirSync(root));
    const files = new Map();
    for (const name of [manifest, ...components.map(([, file]) => file)]) {
      if (!entries.delete(name)) throw new Error(`${name} absent`);
      const stat = lstatSync(`${root}/${name}`, options);
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== parent.dev) {
        throw new Error(`${name} doit être un fichier ordinaire local sans lien`);
      }
      if (!stat.size) throw new Error(`${name} vide`);
      files.set(name, stat);
    }
    if (entries.size) throw new Error('lot avec entrée supplémentaire inattendue');

    function read(name, consume) {
      const stat = files.get(name);
      const fd = openSync(`${root}/${name}`, flags);
      try {
        unchanged(name, stat, fstatSync(fd, options));
        const result = consume(fd, stat.size);
        unchanged(name, stat, fstatSync(fd, options));
        return result;
      } finally {
        closeSync(fd);
      }
    }

    const raw = read(manifest, (fd, size) => {
      if (size > 512n) throw new Error('MANIFEST trop long');
      const data = Buffer.alloc(Number(size));
      if (readSync(fd, data) !== data.length) throw new Error('MANIFEST tronqué');
      return data;
    });
    const lines = raw.toString('latin1').split('\n');
    if (lines[0] !== `facturation-v1 ${id}`)
      throw new Error('MANIFEST version ou identifiant incorrect');
    if (lines.length !== 5 || lines[4] !== '')
      throw new Error('MANIFEST lignes manquantes ou supplémentaires');
    for (const [index, [role, name]] of components.entries()) {
      const line = lines[index + 1];
      const prefix = `${role} ${name} `;
      const digest = line.slice(prefix.length);
      if (!line.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error(`MANIFEST ${role} : rôle, nom ou SHA-256 invalide`);
      }
      const actual = read(name, (fd, size) => {
        const buffer = Buffer.alloc(128 * 1024);
        const hash = createHash('sha256');
        while (size > 0n) {
          const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(size)));
          if (!count) throw new Error(`${name} tronqué`);
          hash.update(buffer.subarray(0, count));
          size -= BigInt(count);
        }
        return hash.digest('hex');
      });
      if (actual !== digest) throw new Error(`${role} (${name}) : SHA-256 différent`);
    }
    // A copied file and its matching line from another valid manifest must also fail.
    if (createHash('sha256').update(raw).digest('hex') !== expected) {
      throw new Error('MANIFEST différent de la référence de capture');
    }
    for (const [name, stat] of files) unchanged(name, stat, lstatSync(`${root}/${name}`, options));
    unchanged('répertoire du lot', parent, lstatSync(id, options));
  } finally {
    closeSync(dir);
  }
}

try {
  verify(process.argv[2], process.argv[3]);
  console.log(`Lot ${process.argv[2]} vérifié (dump, storage, uploads).`);
} catch (error) {
  console.error(`Lot refusé : ${error.message}`);
  process.exitCode = 1;
}
