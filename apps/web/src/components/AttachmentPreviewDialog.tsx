import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@facturation/ui';
import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

interface Size {
  width: number;
  height: number;
}

interface AttachmentPreviewDialogProps {
  details?: ReactNode | ((ready: boolean) => ReactNode);
  fileName: string;
  load: () => Promise<Blob>;
  onClose: () => void;
  onFirstPageRendered?: () => void;
}

export function supportsAttachmentPreview(mimeType: string): boolean {
  return ['application/pdf', 'image/jpeg', 'image/png'].includes(mimeType);
}

const minZoom = 75;
const maxZoom = 300;
const fitZoom = 100;
const zoomStep = 25;
const unavailable = 'Cette pièce jointe ne peut pas être affichée. Réessayez dans un instant.';

/** Affiche un fichier récupéré par l’appelant dans sa session authentifiée. */
export function AttachmentPreviewDialog({
  fileName,
  load,
  onClose,
  onFirstPageRendered,
  details,
}: AttachmentPreviewDialogProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState<Size>({ width: 0, height: 0 });
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [pageNumber, setPageNumber] = useState(1);
  const [image, setImage] = useState<{ url: string; size?: Size }>();
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(fitZoom);
  const fail = useCallback(() => setFailed(true), []);
  const [firstPageRendered, setFirstPageRendered] = useState(false);
  const markFirstPageRendered = useCallback(() => {
    setFirstPageRendered(true);
    onFirstPageRendered?.();
  }, [onFirstPageRendered]);
  const loaded = pdf || image?.size;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    const element = viewport.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      // Le document dispose d'une marge de 12 px de chaque côté.
      setAvailable({ width: Math.max(1, width - 24), height: Math.max(1, height - 24) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    let pdfLoading: PDFDocumentLoadingTask | undefined;
    void Promise.resolve()
      .then(async () => {
        if (!active) return;
        const blob = await load();
        if (!active) return;
        if (!blob.size || !supportsAttachmentPreview(blob.type)) {
          setFailed(true);
          return;
        }
        if (blob.type === 'application/pdf') {
          const [{ getDocument, GlobalWorkerOptions }, data] = await Promise.all([
            import('pdfjs-dist'),
            blob.arrayBuffer(),
          ]);
          if (!active) return;
          GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
          const assets = `${import.meta.env.BASE_URL}pdfjs/`;
          pdfLoading = getDocument({
            data,
            cMapUrl: `${assets}cmaps/`,
            iccUrl: `${assets}iccs/`,
            standardFontDataUrl: `${assets}standard_fonts/`,
            wasmUrl: `${assets}wasm/`,
          });
          const document = await pdfLoading.promise;
          if (active) setPdf(document);
        } else {
          objectUrl = URL.createObjectURL(blob);
          setImage({ url: objectUrl });
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      void pdfLoading?.destroy().catch(() => {});
    };
  }, [load]);

  const imageScale = image?.size ? attachmentScale(image.size, available, zoom) : 0;

  const ready = !failed && (firstPageRendered || imageScale > 0);

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="fixed m-auto h-[90dvh] max-h-[60rem] w-[calc(100%_-_1.5rem)] max-w-6xl overflow-hidden rounded-xl border border-border bg-surface p-0 text-fg shadow-xl backdrop:bg-black/60"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2 sm:px-5">
          <h2 id={titleId} className="min-w-0 truncate text-base font-semibold" title={fileName}>
            {fileName}
          </h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Fermer l’aperçu">
            <X className="h-5 w-5" aria-hidden="true" />
          </Button>
        </header>
        {loaded && !failed && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-5">
            <Button
              variant="secondary"
              size="sm"
              aria-label="Zoom arrière"
              onClick={() => setZoom((value) => Math.max(minZoom, value - zoomStep))}
              disabled={zoom === minZoom}
            >
              <Minus className="h-4 w-4" aria-hidden="true" />
            </Button>
            <output aria-label="Niveau de zoom" className="w-12 text-center text-sm tabular-nums">
              {zoom} %
            </output>
            <Button
              variant="secondary"
              size="sm"
              aria-label="Zoom avant"
              onClick={() => setZoom((value) => Math.min(maxZoom, value + zoomStep))}
              disabled={zoom === maxZoom}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setZoom(fitZoom)}>
              Ajuster à la fenêtre
            </Button>
            {pdf && pdf.numPages > 1 && (
              <div className="flex items-center gap-2 sm:ml-auto">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label="Page précédente"
                  disabled={pageNumber === 1}
                  onClick={() => {
                    viewport.current?.scrollTo(0, 0);
                    setPageNumber(pageNumber - 1);
                  }}
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </Button>
                <output aria-label="Page du PDF" className="text-sm tabular-nums">
                  {pageNumber} / {pdf.numPages}
                </output>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label="Page suivante"
                  disabled={
                    pageNumber === pdf.numPages ||
                    (typeof details === 'function' && !firstPageRendered)
                  }
                  onClick={() => {
                    viewport.current?.scrollTo(0, 0);
                    setPageNumber(pageNumber + 1);
                  }}
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
        )}
        <div
          className={
            details
              ? 'grid min-h-0 flex-1 grid-rows-[minmax(10rem,1fr)_auto] overflow-auto md:grid-cols-[minmax(0,1fr)_18rem] md:grid-rows-1'
              : 'flex min-h-0 flex-1'
          }
        >
          <div
            ref={viewport}
            tabIndex={loaded && !failed ? 0 : -1}
            role="region"
            aria-label="Document"
            className="min-h-0 flex-1 overflow-auto bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
          >
            <div className="flex w-max min-w-full justify-center p-3">
              {failed ? (
                <p role="alert" className="max-w-[75vw] p-3 text-sm text-danger">
                  {unavailable}
                </p>
              ) : pdf ? (
                <PdfAttachmentPage
                  key={pageNumber}
                  pdf={pdf}
                  pageNumber={pageNumber}
                  available={available}
                  zoom={zoom}
                  onRendered={pageNumber === 1 ? markFirstPageRendered : undefined}
                  onError={fail}
                />
              ) : image ? (
                <>
                  {!image.size && <LoadingAttachment />}
                  <img
                    src={image.url}
                    alt={fileName}
                    onError={fail}
                    onLoad={(event) => {
                      const { naturalWidth, naturalHeight } = event.currentTarget;
                      setImage({
                        url: image.url,
                        size: { width: naturalWidth, height: naturalHeight },
                      });
                    }}
                    style={{ width: (image.size?.width ?? 0) * imageScale }}
                    className="block h-auto max-w-none self-start"
                  />
                </>
              ) : (
                <LoadingAttachment />
              )}
            </div>
          </div>
          {details && (
            <div className="overflow-auto border-t border-border md:border-l md:border-t-0">
              {typeof details === 'function' ? details(ready) : details}
            </div>
          )}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

function LoadingAttachment() {
  return (
    <p role="status" className="p-3 text-sm">
      Chargement de la pièce jointe…
    </p>
  );
}

function attachmentScale(size: Size, available: Size, zoom: number): number {
  return Math.min(available.width / size.width, available.height / size.height) * (zoom / 100);
}

interface PdfAttachmentPageProps {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  available: Size;
  zoom: number;
  onRendered?: () => void;
  onError: () => void;
}

function PdfAttachmentPage({
  pdf,
  pageNumber,
  available,
  zoom,
  onError,
  onRendered,
}: PdfAttachmentPageProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [page, setPage] = useState<PDFPageProxy>();
  const [painted, setPainted] = useState(false);

  useEffect(() => {
    if (painted) onRendered?.();
  }, [painted, onRendered]);

  useEffect(() => {
    let active = true;
    void pdf.getPage(pageNumber).then(
      (result) => {
        if (active) setPage(result);
      },
      () => {
        if (active) onError();
      },
    );
    return () => {
      active = false;
    };
  }, [pdf, pageNumber, onError]);

  useEffect(() => {
    if (!page || !canvas.current || !available.width || !available.height) return;
    const element = canvas.current;
    const scale = attachmentScale(page.getViewport({ scale: 1 }), available, zoom);
    const viewport = page.getViewport({ scale });
    // Limite la taille du canvas sur les écrans haute densité.
    const pixelRatio = Math.min(
      window.devicePixelRatio,
      Math.sqrt(16_000_000 / (viewport.width * viewport.height)),
    );
    element.width = Math.ceil(viewport.width * pixelRatio);
    element.height = Math.ceil(viewport.height * pixelRatio);
    element.style.width = `${viewport.width}px`;
    element.style.height = `${viewport.height}px`;
    const render = page.render({
      canvas: element,
      viewport,
      transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
    });
    let active = true;
    void render.promise.then(
      () => {
        if (active) setPainted(true);
      },
      () => {
        if (active) onError();
      },
    );
    return () => {
      active = false;
      render.cancel();
    };
  }, [page, available, zoom, onError]);

  return (
    <>
      {!painted && <LoadingAttachment />}
      <canvas
        ref={canvas}
        role="img"
        aria-label={`Page ${pageNumber} du PDF`}
        className={`max-w-none self-start bg-white ${painted ? 'block' : 'hidden'}`}
      />
    </>
  );
}
