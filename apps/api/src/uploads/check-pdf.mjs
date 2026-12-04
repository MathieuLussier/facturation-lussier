import process from 'node:process';
import createQpdf from '@neslinesli93/qpdf-wasm';

// Le module WASM local ne dispose pas de transport réseau. Son seul montage
// hôte est le fichier privé lui-même, que qpdf parcourt par lectures positionnées.
const qpdf = await createQpdf();
const input = '/document.pdf';
qpdf.FS.mkdir(input);
qpdf.FS.mount(qpdf.NODEFS, { root: process.argv[2] }, input);

// Contrôle de structure et de décodage des flux, sans rendu ni exécution des actions PDF.
process.exitCode = qpdf.callMain(['--suppress-recovery', '--check', '--show-npages', input]);
