import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Button, Modal, buttonClasses } from '@facturation/ui';
import type { Purchase, PurchaseReceipt } from '@facturation/core';
import {
  fetchPurchaseReceipt,
  removePurchaseReceipt,
  savePurchaseReceipt,
} from '../../lib/purchases';

function ReceiptPreview({ purchaseId, receipt }: { purchaseId: string; receipt: PurchaseReceipt }) {
  const [preview, setPreview] = useState<{ url: string; type: string }>();
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    void fetchPurchaseReceipt(purchaseId, receipt.id).then(
      (blob) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setPreview({ url, type: blob.type });
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [purchaseId, receipt.id]);

  if (error)
    return (
      <p role="alert" className="text-sm text-danger">
        Impossible de consulter ce reçu.
      </p>
    );
  if (!preview)
    return (
      <p role="status" className="text-sm text-muted">
        Chargement du reçu…
      </p>
    );

  return (
    <>
      {preview.type.startsWith('image/') && (
        <img
          src={preview.url}
          alt="Reçu joint"
          className="max-h-72 max-w-full rounded-md object-contain"
        />
      )}
      <div className="flex flex-wrap gap-2">
        {preview.type === 'application/pdf' && (
          <a
            href={preview.url}
            target="_blank"
            rel="noopener"
            className={buttonClasses('secondary')}
          >
            Ouvrir le PDF
          </a>
        )}
        <a href={preview.url} download={receipt.fileName} className={buttonClasses('secondary')}>
          Télécharger le reçu
        </a>
      </div>
    </>
  );
}

export function PurchaseReceiptModal({
  purchase,
  onClose,
}: {
  purchase: Purchase;
  onClose: () => void;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [receipt, setReceipt] = useState(purchase.receipt);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setBusy(true);
    setError('');
    setStatus('Téléversement du reçu…');
    try {
      setReceipt(await savePurchaseReceipt(purchase.id, file, receipt?.id));
      setStatus(receipt ? 'Reçu remplacé.' : 'Reçu joint.');
    } catch (error) {
      setStatus('');
      setError(error instanceof Error ? error.message : 'Impossible d’enregistrer le reçu.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!receipt) return;
    setBusy(true);
    setConfirmRemove(false);
    setError('');
    setStatus('Retrait du reçu…');
    try {
      await removePurchaseReceipt(purchase.id, receipt.id);
      setReceipt(null);
      setStatus('Reçu retiré.');
    } catch (error) {
      setStatus('');
      setError(error instanceof Error ? error.message : 'Impossible de retirer le reçu.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title="Reçu de la dépense"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="space-y-4">
        <p className="break-words font-medium">
          {purchase.supplier} · {purchase.date}
        </p>
        {receipt && (
          <div className="space-y-2">
            <p className="break-words text-sm">{receipt.fileName}</p>
            <ReceiptPreview key={receipt.id} purchaseId={purchase.id} receipt={receipt} />
          </div>
        )}
        <fieldset disabled={busy || confirmRemove} className="space-y-2">
          <legend className="mb-2 font-medium">
            {receipt ? 'Remplacer le reçu' : 'Joindre un reçu'}
          </legend>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => camera.current?.click()}>
              Prendre une photo
            </Button>
            <Button variant="secondary" onClick={() => picker.current?.click()}>
              Choisir une image ou un PDF
            </Button>
          </div>
          <p className="text-sm text-muted">JPEG, PNG ou PDF. Maximum 15 Mio.</p>
          <input
            ref={camera}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(event) => void upload(event)}
          />
          <input
            ref={picker}
            type="file"
            accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
            hidden
            onChange={(event) => void upload(event)}
          />
          {receipt && (
            <Button variant="ghost" onClick={() => setConfirmRemove(true)}>
              Retirer le reçu
            </Button>
          )}
        </fieldset>
        {confirmRemove && (
          <div className="space-y-2" role="group" aria-label="Confirmer le retrait">
            <p className="text-sm">Retirer ce reçu de la dépense ?</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setConfirmRemove(false)}>
                Annuler
              </Button>
              <Button variant="danger" onClick={() => void remove()}>
                Confirmer le retrait
              </Button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="text-sm text-muted">
            {status}
          </p>
        )}
      </div>
    </Modal>
  );
}
