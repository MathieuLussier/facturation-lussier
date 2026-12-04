import { useEffect, useRef, useState } from 'react';
import { INVOICE_PDF_DOCUMENT, INVOICE_PDF_VIEWER_READY } from '../../lib/invoice-pdf';

/** Le document est transmis par l'onglet authentifié qui a ouvert ce visualiseur. */
export function InvoicePdfViewer() {
  const [pdfUrl, setPdfUrl] = useState<string>();
  const printPending = useRef(false);
  const [error, setError] = useState('');

  useEffect(() => {
    document.title = 'PDF de la facture';
    const opener = window.opener as Window | null;
    if (!opener) {
      setError('Ouvrez le visualiseur depuis le détail ou le composeur de la facture.');
      return;
    }
    const origin = window.location.origin;
    let url: string | undefined;
    function receivePdf(event: MessageEvent): void {
      if (
        event.origin !== origin ||
        event.source !== opener ||
        event.data?.type !== INVOICE_PDF_DOCUMENT
      )
        return;
      const { blob, action } = event.data;
      if (!(blob instanceof Blob) || blob.type !== 'application/pdf') return;
      window.removeEventListener('message', receivePdf);
      window.opener = null;
      url = URL.createObjectURL(blob);
      printPending.current = action === 'print';
      setPdfUrl(url);
    }
    function releasePdf(event: PageTransitionEvent): void {
      if (url && !event.persisted) URL.revokeObjectURL(url);
    }
    window.addEventListener('message', receivePdf);
    window.addEventListener('pagehide', releasePdf);
    opener.postMessage(INVOICE_PDF_VIEWER_READY, origin);
    return () => {
      window.removeEventListener('message', receivePdf);
      window.removeEventListener('pagehide', releasePdf);
      if (url) URL.revokeObjectURL(url);
    };
  }, []);

  return (
    <main className="flex h-dvh flex-col bg-surface text-fg">
      {error && (
        <p role="alert" className="p-4 text-danger">
          {error}
        </p>
      )}
      {pdfUrl ? (
        <iframe
          title="PDF de la facture"
          src={pdfUrl}
          className="min-h-0 w-full flex-1 border-0"
          onLoad={(event) => {
            if (!printPending.current) return;
            try {
              const frame = event.currentTarget.contentWindow;
              if (
                frame?.location.href !== pdfUrl ||
                frame.document.contentType !== 'application/pdf'
              )
                return;
              printPending.current = false;
              frame.focus();
              frame.print();
            } catch {
              setError(
                'Le dialogue d’impression n’a pas pu s’ouvrir. Utilisez l’imprimante du visualiseur PDF.',
              );
            }
          }}
        />
      ) : (
        !error && (
          <p role="status" className="p-4">
            Chargement du PDF de la facture…
          </p>
        )
      )}
    </main>
  );
}
