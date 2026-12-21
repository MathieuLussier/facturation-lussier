import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { URL } from 'node:url';
import log from 'electron-log';
import { config } from './config';
import { listScanDevices, performScan, type ScanOptions } from './scan/index';

const APP_URL = config.appUrl;
const APP_ORIGIN = new URL(APP_URL).origin;

/** N'autorise la navigation que sur l'origine de l'app web. */
function isAllowedOrigin(url: string): boolean {
  try {
    return new URL(url).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: 'Facturation Lussier',
    backgroundColor: '#0b0f14',
    webPreferences: {
      contextIsolation: true, // isole le preload du contenu web
      nodeIntegration: false, // jamais de Node dans le renderer
      sandbox: true, // sandbox Chromium complet
      preload: path.join(__dirname, 'preload.js'),
      allowRunningInsecureContent: false,
      webSecurity: true,
    },
  });

  // ── Garde-fous de sécurité : uniquement sur la fenêtre du contenu distant ──
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedOrigin(url)) {
      log.warn(`Navigation bloquée : ${url}`);
      event.preventDefault();
    }
  });
  // Les sous-frames (iframes) ont leur propre événement : on applique la même
  // restriction d'origine (« will-navigate » ne couvre que la frame principale).
  mainWindow.webContents.on('will-frame-navigate', (details) => {
    if (!isAllowedOrigin(details.url)) {
      log.warn(`Navigation (sous-frame) bloquée : ${details.url}`);
      details.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Les liens ouverts par le site vont au navigateur. Le PDF passe par IPC.
    if (url.startsWith('https://') || url.startsWith('http://')) {
      setImmediate(() => {
        void shell.openExternal(url);
      });
    }
    return { action: 'deny' };
  });

  void mainWindow.loadURL(APP_URL);
  if (config.isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    // Refuser toutes les permissions web (caméra, géoloc, etc.) — non requises.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });

    createWindow();

    app.on('activate', () => {
      if (mainWindow === null) createWindow();
    });

    if (app.isPackaged && !config.localTest) {
      void setupAutoUpdater();
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ── IPC : numérisation ─────────────────────────────────────────────────────
ipcMain.handle('scan:list', () => listScanDevices());
ipcMain.handle('scan:acquire', (_event, opts: ScanOptions) => performScan(opts));

// ── IPC : aperçu du PDF et impression native ───────────────────────────────
ipcMain.handle('pdf:preview', (event, base64: unknown) => showInvoicePdf(event, base64, false));
ipcMain.handle('print:pdf', (event, base64: unknown) => showInvoicePdf(event, base64, true));

async function showInvoicePdf(
  event: IpcMainInvokeEvent,
  base64: unknown,
  print: boolean,
): Promise<void> {
  const parent = mainWindow;
  const frame = event.senderFrame;
  if (
    !parent ||
    event.sender !== parent.webContents ||
    !frame ||
    frame !== parent.webContents.mainFrame ||
    !isAllowedOrigin(frame.url)
  ) {
    throw new Error('Fenêtre de facture non autorisée.');
  }
  const pdf = typeof base64 === 'string' ? Buffer.from(base64, 'base64') : Buffer.alloc(0);
  if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('PDF de la facture invalide.');

  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'facture-pdf-'));
  const cleanup = (): Promise<void> =>
    fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
  let win: BrowserWindow | undefined;
  try {
    const file = path.join(folder, 'facture.pdf');
    await fs.writeFile(file, pdf, { mode: 0o600 });
    win = new BrowserWindow({
      width: 900,
      height: 1000,
      title: print ? 'Imprimer la facture' : 'Aperçu de la facture',
      parent,
      autoHideMenuBar: true,
      backgroundColor: '#525659',
      webPreferences: {
        plugins: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (navigation) => navigation.preventDefault());
    win.on('closed', () => {
      void cleanup().catch((err: unknown) =>
        log.warn('Nettoyage du PDF temporaire impossible', err),
      );
    });

    await win.loadFile(file);
  } catch (error) {
    if (win?.isDestroyed()) return; // La fenêtre a été fermée pendant le chargement.
    if (win) win.destroy();
    else await cleanup();
    log.warn('Ouverture du PDF de la facture impossible', error);
    throw new Error('Le PDF de la facture n’a pas pu s’ouvrir.');
  }
  if (print) await printInvoicePdf(win);
}

async function printInvoicePdf(viewer: BrowserWindow): Promise<void> {
  // Le visualiseur Chromium initialise le document après la navigation du fichier.
  await new Promise<void>((ready) => setTimeout(ready, 700));
  if (viewer.isDestroyed()) return;

  await new Promise<void>((resolve, reject) => {
    viewer.once('closed', resolve);
    viewer.webContents.print({ silent: false }, (success, reason) => {
      viewer.removeListener('closed', resolve);
      if (success || viewer.isDestroyed() || reason === 'Print job canceled') {
        resolve();
        return;
      }
      log.warn('Impression de la facture impossible', reason);
      viewer.close();
      reject(new Error('Le dialogue d’impression du PDF n’a pas pu s’ouvrir.'));
    });
  });
}

// ── Mises à jour automatiques (prod packagée uniquement) ───────────────────
async function setupAutoUpdater(): Promise<void> {
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.logger = log;
  log.transports.file.level = 'info';

  autoUpdater.on('update-available', (info) => {
    log.info(`Mise à jour disponible : v${info.version}`);
  });
  autoUpdater.on('update-downloaded', (info) => {
    log.info(`Mise à jour téléchargée : v${info.version}`);
    // Demander confirmation avant de fermer l'app (ne pas tuer un travail en
    // cours sans prévenir). Sinon, la mise à jour s'installe au prochain quit.
    void dialog
      .showMessageBox({
        type: 'info',
        buttons: ['Redémarrer maintenant', 'Plus tard'],
        defaultId: 0,
        cancelId: 1,
        title: 'Mise à jour disponible',
        message: `Une nouvelle version (v${info.version}) est prête.`,
        detail: 'Redémarrer maintenant pour l’installer, ou plus tard à la fermeture.',
      })
      .then((res) => {
        if (res.response === 0) {
          autoUpdater.quitAndInstall();
        }
      });
  });
  autoUpdater.on('error', (err) => {
    log.error('Erreur auto-update :', err);
  });

  void autoUpdater.checkForUpdates();
}
