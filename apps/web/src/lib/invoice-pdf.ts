import { fetchInvoicePdfBlob } from './invoices';

export const INVOICE_PDF_VIEWER_PATH = '/apercu-facture';
export const INVOICE_PDF_VIEWER_READY = 'facturation:pdf-ready';
export const INVOICE_PDF_DOCUMENT = 'facturation:invoice-pdf';

export type InvoicePdfAction = 'preview' | 'print';

declare global {
  interface Window {
    facturationPrint?: {
      previewPdf?: (base64: string) => Promise<void>;
      printPdf: (base64: string) => Promise<void>;
    };
  }
}

export async function showInvoicePdf(id: string, action: InvoicePdfAction): Promise<void> {
  const desktop = window.facturationPrint;
  if (desktop) {
    const showPdf = action === 'print' ? desktop.printPdf : desktop.previewPdf;
    if (!showPdf) throw new Error('Mettez à jour l’application de bureau pour ouvrir le PDF.');
    const base64 = await blobToBase64(await loadPdf(id));
    try {
      await showPdf(base64);
    } catch {
      throw new Error(
        action === 'print'
          ? 'Le dialogue d’impression du PDF n’a pas pu s’ouvrir.'
          : 'Le PDF de la facture n’a pas pu s’ouvrir.',
      );
    }
    return;
  }

  // L'ouverture doit rester synchrone dans le geste de l'utilisateur.
  const viewer = window.open(INVOICE_PDF_VIEWER_PATH, '_blank');
  if (!viewer) {
    throw new Error('Autorisez les fenêtres contextuelles pour ouvrir le PDF de la facture.');
  }

  const origin = window.location.origin;
  const listener = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const ready = new Promise<void>((resolve, reject) => {
      window.addEventListener(
        'message',
        (event) => {
          if (
            event.origin === origin &&
            event.source === viewer &&
            event.data === INVOICE_PDF_VIEWER_READY
          ) {
            clearTimeout(timeout);
            resolve();
          }
        },
        { signal: listener.signal },
      );
      timeout = setTimeout(
        () => reject(new Error('Le visualiseur PDF n’a pas pu s’ouvrir.')),
        15_000,
      );
    });
    const [blob] = await Promise.all([loadPdf(id), ready]);
    if (!viewer.closed) viewer.postMessage({ type: INVOICE_PDF_DOCUMENT, blob, action }, origin);
  } catch (error) {
    if (!viewer.closed) {
      viewer.close();
      throw error;
    }
  } finally {
    listener.abort();
    clearTimeout(timeout);
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (): void => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = (): void => reject(new Error('Le PDF de la facture n’a pas pu être lu.'));
    reader.readAsDataURL(blob);
  });
}

async function loadPdf(id: string): Promise<Blob> {
  try {
    const blob = await fetchInvoicePdfBlob(id);
    if (blob.type !== 'application/pdf' || (await blob.slice(0, 5).text()) !== '%PDF-') {
      throw new Error('PDF invalide');
    }
    return blob;
  } catch {
    throw new Error('Le PDF de la facture est indisponible. Réessayez dans un instant.');
  }
}
