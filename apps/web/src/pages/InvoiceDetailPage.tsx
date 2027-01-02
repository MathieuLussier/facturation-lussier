import { Fragment, type ChangeEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Card } from '@facturation/ui';
import {
  formatInvoiceLineQuantity,
  formatBillableMinutes,
  doubleTripDescription,
  savedFuel,
  formatDoubleTripRate,
  isInvoiceOverdue,
  quebecCivilDay,
  formatCents,
  type FuelRate,
  type Invoice,
  type InvoiceLine,
  type InvoiceAttachment as InvoiceAttachmentType,
  type RecordInvoicePaymentRequest,
} from '@facturation/core';
import {
  archiveInvoice,
  attachWorkTicket,
  cancelInvoice,
  correctInvoiceFuel,
  deleteInvoice,
  downloadInvoicePdf,
  fetchInvoiceAttachmentBlob,
  fetchInvoicePdfBlob,
  finalizeInvoiceResend,
  verifyInvoiceReminder,
  getInvoice,
  hasInvoiceRecipientData,
  unarchiveInvoice,
  recordInvoicePayment,
  uploadInvoiceAttachment,
} from '../lib/invoices';
import { ArrowLeft, Eye, Loader2, Paperclip, Pencil, Printer, ScanLine, Send } from 'lucide-react';
import { invoiceRecipientOptions } from '../lib/invoice-recipient';
import { invoiceLoadError } from '../lib/invoice-errors';
import { invoiceSendWarning } from '../lib/invoice-view';
import { showInvoicePdf } from '../lib/invoice-pdf';
import { useApiResource } from '../lib/useApiResource';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { AttachmentPreviewDialog } from '../components/AttachmentPreviewDialog';
import { PaymentModal } from '../components/PaymentModal';
import { FuelDialog } from './invoices/FuelDialog';
import { SendInvoiceModal } from './invoices/SendInvoiceModal';
import { InvoiceActionsMenu } from './invoices/InvoiceActionsMenu';
import { WorkTicketDetail, WorkTicketLineSummary } from './invoices/WorkTicketDetail';
import { InvoiceAttachments } from './invoices/InvoiceAttachments';
import { InvoiceStatusBar } from './invoices/InvoiceStatusBar';
import { PAYMENT_METHOD_LABEL } from '../lib/payment-method';
import { isDesktopScanAvailable } from '../lib/desktop-scan';
import { ScanDialog } from './invoices/ScanDialog';
import { InvoiceEmailTraceCard } from './invoices/InvoiceEmailTraceCard';
import { InvoiceStatusHistory } from './invoices/InvoiceStatusHistory';
import { InvoiceForm } from './InvoiceFormPage';

/** Ruban d'angle (façon Odoo) selon l'état de la facture. */
function ribbonFor(invoice: Invoice, overdue: boolean): { label: string; cls: string } | null {
  if (invoice.status === 'PAYEE') return { label: 'PAYÉ', cls: 'bg-success' };
  if (invoice.status === 'ANNULEE') return { label: 'ANNULÉ', cls: 'bg-danger' };
  if (overdue) return { label: 'EN RETARD', cls: 'bg-warning' };
  return null;
}

export function InvoiceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { notify } = useToast();
  const confirm = useConfirm();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [editingInvoice, setEditingInvoice] = useState<{
    invoice: Invoice;
    openFuel: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<{
    line?: InvoiceLine;
    invoiceId: string;
    fileName: string;
    load: () => Promise<Blob>;
  } | null>(null);
  const [staleSince, setStaleSince] = useState<{ id: string; attempt: number } | null>(null);
  const [reminderCheckId, setReminderCheckId] = useState<string | null>(null);
  const checkingReminder = !!id && id === reminderCheckId;
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const editLoad = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [sendModal, setSendModal] = useState<{ open: boolean; mode: 'send' | 'remind' }>({
    open: false,
    mode: 'send',
  });
  const desktopScan = isDesktopScanAvailable();
  const AttachmentIcon = desktopScan ? ScanLine : Paperclip;
  const scanInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [scanDialogOpen, setScanDialogOpen] = useState(false);

  const {
    data: invoiceData,
    loading,
    error,
    reload: load,
  } = useApiResource(
    async (signal) => {
      if (!id) throw new Error('Facture introuvable. Revenez à la liste des factures.');
      try {
        return {
          invoice: await getInvoice(id, {
            signal,
            cache: 'no-store',
            requireComplete:
              checkingReminder || (staleSince?.id === id && refreshAttempt > staleSince.attempt),
          }),
          attempt: refreshAttempt,
        };
      } catch (err) {
        throw new Error(invoiceLoadError(err));
      }
    },
    [id, refreshAttempt],
  );

  // Copie locale éditable : statut/pièces jointes/archivage sont mis à jour en place.
  // Appliquer la relecture avant de réafficher les avis de la fiche.
  useLayoutEffect(() => {
    if (!invoiceData || invoiceData.invoice.id !== id || invoiceData.attempt !== refreshAttempt) return;
    setInvoice(invoiceData.invoice);
    setReminderCheckId((current) => (current === id ? null : current));
    // Seule une relecture lancée après le signalement peut rendre la fiche à jour.
    setStaleSince((current) =>
      current && current.id === id && current.attempt < invoiceData.attempt ? null : current,
    );
  }, [id, invoiceData, refreshAttempt]);

  const associateTicket = async (lineId: string, attachmentId: string): Promise<void> => {
    if (!invoice || invoice.id !== id || busy) return;
    setBusy(true);
    try {
      const saved = await attachWorkTicket(invoice, lineId, attachmentId);
      setInvoice((current) => {
        if (current?.id !== saved.id) return current;
        return current.attachments === invoice.attachments
          ? saved
          : { ...saved, attachments: current.attachments };
      });
      notify('Bon associé à l’intervention. Aucun courriel envoyé.', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Actualisez la facture avant de réessayer.', 'error');
      load();
    } finally {
      setBusy(false);
    }
  };

  const handlePaymentConfirm = async (payment: RecordInvoicePaymentRequest): Promise<void> => {
    if (!id) return;
    setBusy(true);
    try {
      setInvoice(await recordInvoicePayment(id, payment));
      setPaymentModalOpen(false);
      notify('Paiement enregistré', 'success');
    } catch (err) {
      setPaymentModalOpen(false);
      notify(
        err instanceof Error ? err.message : 'Erreur lors de l’enregistrement du paiement.',
        'error',
      );
      void load();
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async (): Promise<void> => {
    if (!id) return;
    if (
      !(await confirm({
        title: 'Annuler la facture',
        message: 'Confirmez-vous l’annulation de cette facture ?',
        confirmLabel: 'Confirmer l’annulation',
        tone: 'danger',
      }))
    )
      return;
    setBusy(true);
    try {
      setInvoice(await cancelInvoice(id));
      notify('Facture annulée', 'success');
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Erreur lors de l’annulation de la facture.',
        'error',
      );
      void load();
    } finally {
      setBusy(false);
    }
  };

  const previewPdf = (): void => {
    if (!invoice || invoice.id !== id) return;
    setPreview({
      invoiceId: invoice.id,
      fileName: `facture-${invoice.reference ?? invoice.number}.pdf`,
      load: () => fetchInvoicePdfBlob(invoice.id),
    });
  };

  const previewAttachment = (attachment: InvoiceAttachmentType, line?: InvoiceLine): void => {
    if (attachment.invoiceId !== id) return;
    setPreview({
      line,
      invoiceId: attachment.invoiceId,
      fileName: attachment.fileName,
      load: () => fetchInvoiceAttachmentBlob(attachment.invoiceId, attachment.id),
    });
  };

  const printPdf = async (): Promise<void> => {
    if (!invoice) return;
    try {
      await showInvoicePdf(invoice.id, 'print');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Impossible d’ouvrir le PDF de la facture.', 'error');
    }
  };

  const downloadPdf = async (): Promise<void> => {
    if (!invoice) return;
    try {
      await downloadInvoicePdf(invoice.id, invoice.reference ?? invoice.number);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur lors du téléchargement du PDF.', 'error');
    }
  };

  const attachScannedFile = async (file: File): Promise<void> => {
    if (!invoice) return;
    setUploading(true);
    try {
      const list = await uploadInvoiceAttachment(invoice.id, file);
      setInvoice((prev) => (prev ? { ...prev, attachments: list } : prev));
      notify('Document ajouté en pièce jointe', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : "Erreur lors de l'ajout du document.", 'error');
    } finally {
      setUploading(false);
    }
  };

  // App de bureau : dialogue de numérisation (choix scanner + aperçu). Sinon : sélecteur de fichier / caméra.
  const scanner = (): void => {
    if (desktopScan) {
      setScanDialogOpen(true);
    } else {
      scanInputRef.current?.click();
    }
  };

  const handleScanFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await attachScannedFile(file);
  };

  const remove = async (): Promise<void> => {
    if (!id) return;
    if (!(await confirm({ message: 'Supprimer cette facture ?', tone: 'danger', confirmLabel: 'Supprimer' }))) return;
    setBusy(true);
    try {
      await deleteInvoice(id);
      notify('Facture supprimée', 'success');
      navigate('/invoices');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur lors de la suppression.', 'error');
      setBusy(false);
    }
  };

  const toggleArchive = async (): Promise<void> => {
    if (!invoice) return;
    setBusy(true);
    try {
      const updated = invoice.archivedAt
        ? await unarchiveInvoice(invoice.id)
        : await archiveInvoice(invoice.id);
      setInvoice(updated);
      notify(invoice.archivedAt ? 'Facture désarchivée' : 'Facture archivée', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : "Erreur lors de l'archivage.", 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleAttachmentsChange = (list: InvoiceAttachmentType[]): void => {
    setInvoice((prev) => (prev ? { ...prev, attachments: list } : prev));
  };

  useEffect(() => {
    setEditingInvoice(null);
    setPreview(null);
    setStaleSince(null);
    setLoadingEdit(false);
    return () => {
      editLoad.current?.abort();
      editLoad.current = null;
    };
  }, [id]);

  const invoiceToEdit = editingInvoice && editingInvoice.invoice.id === id ? editingInvoice.invoice : null;
  const staleInvoice = staleSince?.id === id ? staleSince : null;
  const refreshing =
    staleInvoice !== null &&
    refreshAttempt > staleInvoice.attempt &&
    (loading || (!error && invoiceData?.attempt !== refreshAttempt));
  const emptyDraft = invoice?.status === 'BROUILLON' && invoice.lines.length === 0;
  const emailActionsDisabled = emptyDraft || busy || loadingEdit || Boolean(invoiceToEdit || staleInvoice);
  const refreshInvoice = (): void => setRefreshAttempt((attempt) => attempt + 1);

  const closeEditing = (invoiceId: string): void => {
    setEditingInvoice((current) => (current?.invoice.id === invoiceId ? null : current));
    if (staleInvoice?.id === invoiceId) refreshInvoice();
  };
  const markInvoiceStale = (invoiceId: string): void => {
    setStaleSince({ id: invoiceId, attempt: refreshAttempt });
    setSendModal((current) => ({ ...current, open: false }));
  };
  const startEditing = async (openFuel = false): Promise<void> => {
    if (
      !invoice?.editable ||
      invoice.id !== id ||
      invoiceToEdit ||
      busy ||
      refreshing ||
      editLoad.current
    ) return;

    const request = new AbortController();
    editLoad.current = request;
    setLoadingEdit(true);
    setSendModal((current) => ({ ...current, open: false }));
    try {
      const latest = await getInvoice(invoice.id, {
        signal: request.signal,
        cache: 'no-store',
        requireComplete: true,
      });
      if (request.signal.aborted) return;
      setInvoice((current) => {
        if (current?.id !== latest.id) return current;
        return current.attachments === invoice.attachments
          ? latest
          : { ...latest, attachments: current.attachments };
      });
      setStaleSince((current) => (current === staleInvoice ? null : current));
      if (!latest.editable) {
        notify('Cette facture ne peut plus être modifiée.', 'error');
        return;
      }
      if (
        openFuel &&
        (latest.status !== invoice.status ||
          !latest.projectId ||
          (latest.status === 'ENVOYEE' && !latest.canCorrectFuel))
      ) {
        notify('La surcharge carburant est indisponible sur cette facture.', 'error');
        return;
      }
      setEditingInvoice({ invoice: latest, openFuel });
    } catch (err) {
      if (request.signal.aborted) return;
      markInvoiceStale(invoice.id);
      notify(invoiceLoadError(err), 'error');
    } finally {
      if (editLoad.current === request) {
        editLoad.current = null;
        setLoadingEdit(false);
      }
    }
  };
  const finishEditing = (saved: Invoice): void => {
    setInvoice((current) => {
      if (current?.id !== saved.id) return current;
      // Une pièce jointe peut avoir été modifiée pendant la saisie ou l’enregistrement.
      return current.attachments === invoiceToEdit?.attachments
        ? saved
        : { ...saved, attachments: current.attachments };
    });
    closeEditing(saved.id);
  };

  const fuelCorrection =
    editingInvoice?.openFuel && invoiceToEdit?.status === 'ENVOYEE' ? invoiceToEdit : null;
  const saveFuel = async ([change]: FuelRate[]) => {
    if (!fuelCorrection || !change || busy) return;
    setBusy(true);
    try {
      finishEditing(await correctInvoiceFuel(fuelCorrection, change));
      notify('Surcharge enregistrée. Renvoyez la facture corrigée par courriel.', 'success');
    } catch (err) {
      closeEditing(fuelCorrection.id);
      markInvoiceStale(fuelCorrection.id);
      notify(
        err instanceof Error ? err.message : 'Vérifiez la facture avant de réessayer.',
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  const canAttachTicket =
    invoice?.status === 'ENVOYEE' &&
    invoice.id === id &&
    invoice.projectId &&
    !invoice.archivedAt &&
    !invoice.paidAt &&
    !staleInvoice;
  const linkedIds = new Set(invoice?.lines.map((line) => line.workTicket?.attachmentId));
  const availableTickets = invoice?.attachments?.filter(
    (item) => item.invoiceId === id && !linkedIds.has(item.id),
  ) ?? [];

  const sendWarning = invoice && invoiceSendWarning(invoice);
  const canSend =
    invoice !== null && !sendWarning && (invoice.status === 'BROUILLON' || invoice.status === 'ENVOYEE');
  const finalizeResend = async () => {
    if (!invoice?.resendFinalizationPending || invoice.id !== id || emailActionsDisabled) return;
    setBusy(true);
    try {
      await finalizeInvoiceResend(id);
      notify('Renvoi finalisé sans nouvel envoi.', 'success');
    } catch {
      notify('Finalisation non confirmée. Vérifiez la fiche. Aucun nouveau courriel envoyé.', 'error');
    } finally {
      setBusy(false);
      load();
    }
  };
  const verifyReminder = async () => {
    if (!invoice?.pendingReminder || invoice.id !== id || emailActionsDisabled) return;
    const attempt = invoice.pendingReminder;
    const verified = await confirm({
      title: 'Autoriser un prochain rappel ?',
      message: 'Confirmez que vous avez vérifié cette tentative et qu’aucun envoi n’est encore en cours. Cette action n’envoie rien et ne confirme pas la réception.',
      confirmLabel: 'J’ai vérifié, autoriser la reprise',
    });
    if (!verified) return;
    setBusy(true);
    try {
      await verifyInvoiceReminder(id, attempt.id);
      notify('Vérification enregistrée. Aucun rappel envoyé.', 'success');
    } catch {
      notify('Reprise non confirmée. La tentative peut être en cours ou avoir changé. Vérifiez la fiche.', 'error');
    } finally {
      setBusy(false);
      load();
    }
  };
  const openEmailComposer = (mode: 'send' | 'remind'): void => {
    if (
      emailActionsDisabled ||
      !canSend ||
      invoice.id !== id ||
      (mode === 'remind' && (checkingReminder || invoice.status !== 'ENVOYEE' || invoice.pendingReminder))
    ) {
      return;
    }
    setSendModal({ open: true, mode });
  };
  const overdue = !!invoice && isInvoiceOverdue(invoice, quebecCivilDay(new Date()));
  const ribbon = invoice ? ribbonFor(invoice, overdue) : null;
  const missingRecipient =
    !loading && !error && !loadingEdit && !staleInvoice && !invoiceToEdit &&
    invoice?.status === 'BROUILLON' &&
    invoice.id === id && invoiceData?.invoice.id === id &&
    invoiceData.attempt === refreshAttempt &&
    Boolean(invoice.clientId && invoice.projectId) &&
    hasInvoiceRecipientData(invoice) &&
    invoiceRecipientOptions(invoice).length === 0;
  const client = invoice?.client;
  const cityLine = client
    ? [client.city, client.province, client.postalCode].filter(Boolean).join(' ')
    : '';

  return (
    <div className="space-y-4">
      {/* Barre d'outils façon Odoo — retour à gauche, actions à droite */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <Link
          to="/invoices"
          className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Factures
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          {invoice?.editable && !invoiceToEdit && (
            <Button
              variant="secondary"
              disabled={busy || loadingEdit || refreshing}
              onClick={() => void startEditing()}
            >
              <Pencil className="h-4 w-4" aria-hidden="true" />
              Modifier
            </Button>
          )}
          {canSend && !invoice.resendFinalizationPending && (
            <Button
              variant="primary"
              disabled={emailActionsDisabled}
              onClick={() => openEmailComposer('send')}
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              Envoyer par courriel
            </Button>
          )}
          {invoice && (
            <>
              <Button variant="secondary" disabled={busy} onClick={previewPdf}>
                <Eye className="h-4 w-4" aria-hidden="true" />
                Voir le PDF
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => void printPdf()}>
                <Printer className="h-4 w-4" aria-hidden="true" />
                Imprimer
              </Button>
              <Button variant="secondary" disabled={busy || uploading} onClick={scanner}>
                {uploading ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <AttachmentIcon className="h-4 w-4" aria-hidden="true" />
                )}
                {uploading ? 'Ajout…' : desktopScan ? 'Scanner' : 'Joindre un fichier numérisé'}
              </Button>
              <input
                ref={scanInputRef}
                type="file"
                accept="application/pdf,image/*"
                className="hidden"
                onChange={(e) => void handleScanFile(e)}
              />
              <InvoiceActionsMenu
                reminderUnavailable={checkingReminder}
                invoice={invoice}
                canSend={canSend && !invoice.resendFinalizationPending}
                busy={busy || loadingEdit}
                editDisabled={refreshing}
                emailActionsDisabled={emailActionsDisabled}
                onRecordPayment={() => setPaymentModalOpen(true)}
                onCancelInvoice={() => void handleCancel()}
                onEdit={() => void startEditing()}
                onAddFuel={invoiceToEdit ? undefined : () => void startEditing(true)}
                onSend={() => openEmailComposer('send')}
                onRemind={() => openEmailComposer('remind')}
                onDownloadPdf={() => void downloadPdf()}
                onToggleArchive={() => void toggleArchive()}
                onDelete={() => void remove()}
              />
            </>
          )}
        </div>
      </div>

      {emptyDraft && (
        <p role="status" className="text-sm text-muted">
          Ajoutez au moins une ligne à la facture avant de l’envoyer.
        </p>
      )}

      {/* Pipeline de statut (droite) */}
      {invoice && (
        <div className="flex justify-end">
          <InvoiceStatusBar
            status={invoice.status}
            overdue={overdue}
            archived={Boolean(invoice.archivedAt)}
          />
        </div>
      )}

      {checkingReminder && (
        <div className="space-y-2 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-fg">
          <div role="alert">
            <h2 className="font-semibold">Rappel à vérifier</h2>
            <p>Les rappels sont bloqués jusqu’à la relecture de la facture.</p>
          </div>
          <Button disabled={loading} onClick={refreshInvoice}>Actualiser la facture</Button>
        </div>
      )}

      {!checkingReminder && invoice?.pendingReminder && invoice.id === id && (
        <div className="space-y-2 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-fg">
          <div role="alert">
            <h2 className="font-semibold">Rappel à vérifier</h2>
            <p className="text-sm">
              Tentative commencée le {new Date(invoice.pendingReminder.startedAt).toLocaleString('fr-CA')}.
              {' '}Un envoi peut être en cours ou avoir été accepté par le relais.
              Vérifiez la tentative avec votre équipe avant d’autoriser un nouveau rappel.
            </p>
          </div>
          <Button disabled={emailActionsDisabled} onClick={() => void verifyReminder()}>
            Vérifier la tentative
          </Button>
        </div>
      )}

      {invoice?.resendFinalizationPending && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3">
          <p role="status">Le transport a accepté le renvoi. Sa finalisation reste à confirmer.</p>
          <Button disabled={emailActionsDisabled} onClick={() => void finalizeResend()}>
            Finaliser sans renvoyer
          </Button>
        </div>
      )}

      {sendWarning && (
        <div role="alert" className="rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-fg">
          <h2 className="font-semibold">{sendWarning}</h2>
          <p className="text-sm">
            {invoice?.emailNeedsVerification
              ? 'Le serveur de courriel n’a confirmé ni l’acceptation ni le refus du message. Le numéro reste réservé. Vérifiez l’envoi manuellement.'
              : 'Un envoi peut être en cours. Actualisez la fiche et vérifiez la tentative avec votre équipe.'}
          </p>
        </div>
      )}

      {loading && !refreshing && <p className="text-sm text-muted">Chargement…</p>}

      {error && (
        <p role="alert" className="rounded-lg border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger">
          {error}
        </p>
      )}

      {staleInvoice && !invoiceToEdit && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-soft px-4 py-3">
          <p role="status" className="text-sm text-fg">
            {refreshing
              ? 'Actualisation de la facture…'
              : 'Actualisez la facture avant d’envoyer un courriel ou un rappel.'}
          </p>
          <Button
            variant="secondary"
            disabled={refreshing || busy || loadingEdit}
            onClick={refreshInvoice}
          >
            Actualiser la facture
          </Button>
        </div>
      )}

      {missingRecipient && (
        <p role="status" className="rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-sm text-fg">
          Aucune adresse courriel valide à proposer. Vous pourrez en saisir une au moment de l’envoi.
        </p>
      )}

      {invoice && (
        <>
          {fuelCorrection ? (
            <FuelDialog
              correction={fuelCorrection}
              saving={busy}
              services={fuelCorrection.lines.map((line) =>
                line.workTicket && line.workPeriod
                  ? { ...line.workTicket, amountCents: line.amountCents }
                  : null,
              )}
              hasUndatedHours={false}
              rates={fuelCorrection.fuelRates ?? []}
              onCancel={() => closeEditing(fuelCorrection.id)}
              onConfirm={saveFuel}
            />
          ) : invoiceToEdit && (
            <InvoiceForm
              key={invoiceToEdit.id}
              embedded={{
                invoice: invoiceToEdit,
                openFuel: editingInvoice?.openFuel,
                attachments: invoice.attachments,
                onSaved: finishEditing,
                onCancel: () => closeEditing(invoiceToEdit.id),
                onRereadRequired: () => markInvoiceStale(invoiceToEdit.id),
              }}
            />
          )}
          {/* Carte document façon Odoo */}
          {!invoiceToEdit && <div className="relative overflow-hidden rounded-xl border border-border bg-surface p-6 shadow-sm sm:p-8">
            {ribbon && (
              <span
                className={`pointer-events-none absolute -right-12 top-6 w-44 rotate-45 py-1 text-center text-xs font-bold uppercase tracking-wider text-white shadow-md ${ribbon.cls}`}
              >
                {ribbon.label}
              </span>
            )}

            <p className="text-xs font-semibold uppercase tracking-wide text-muted">Facture client</p>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-fg">
              {invoice.reference ?? 'Brouillon'}
            </h1>

            <div className="mt-6 grid grid-cols-1 gap-6 sm:grid-cols-2">
              {/* Client + référence */}
              <dl className="space-y-3 text-sm">
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wide text-muted">Client</dt>
                  <dd className="mt-1 text-fg">
                    <p className="font-medium">{client?.companyName ?? '—'}</p>
                    {client?.addressLine && <p className="text-muted">{client.addressLine}</p>}
                    {cityLine && <p className="text-muted">{cityLine}</p>}
                    {client?.country && <p className="text-muted">{client.country}</p>}
                    {client?.email && <p className="text-muted">{client.email}</p>}
                  </dd>
                </div>
                {invoice.billingContact && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">À l'attention de</dt>
                    <dd className="text-right text-fg">{invoice.billingContact.name}</dd>
                  </div>
                )}
                <div className="flex justify-between gap-4">
                  <dt className="text-muted">Référence</dt>
                  <dd className="text-right text-fg">{invoice.reference ?? '—'}</dd>
                </div>
                {invoice.reservedReference && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Référence réservée</dt>
                    <dd className="text-right font-medium text-fg">{invoice.reservedReference}</dd>
                  </div>
                )}
              </dl>

              {/* Dates */}
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-muted">Date de facturation</dt>
                  <dd className="text-right text-fg">{invoice.issueDate.slice(0, 10)}</dd>
                </div>
                {invoice.dueDate && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Date d'échéance</dt>
                    <dd className={`text-right ${overdue ? 'font-medium text-danger' : 'text-fg'}`}>
                      {invoice.dueDate.slice(0, 10)}
                    </dd>
                  </div>
                )}
                {invoice.project && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Projet</dt>
                    <dd className="text-right text-fg">{invoice.project.name}</dd>
                  </div>
                )}
                {invoice.status === 'PAYEE' && invoice.paidAt && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Payée le</dt>
                    <dd className="text-right text-success">
                      {invoice.paidAt.slice(0, 10)}
                      {invoice.paymentMethod ? ` — ${PAYMENT_METHOD_LABEL[invoice.paymentMethod]}` : ''}
                    </dd>
                  </div>
                )}
              </dl>
            </div>
          </div>}

          {/* Lignes + totaux */}
          {!invoiceToEdit && <Card>
            <div className="overflow-x-auto rounded-t-lg">
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-left text-muted">
                  <tr>
                    <th className="px-4 py-3 font-medium">Description</th>
                    <th className="px-4 py-3 text-right font-medium">Qté</th>
                    <th className="px-4 py-3 text-right font-medium">Prix unit.</th>
                    <th className="px-4 py-3 text-right font-medium">Montant</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {invoice.lines.map((l) => {
                    const fuel = savedFuel(l, invoice.fuelRates);
                    return <Fragment key={l.id}>
                      <tr className="text-fg">
                        <td className="px-4 py-3">
                          {l.description}
                          {l.workTicket ? (
                            <WorkTicketDetail
                              ticket={l.workTicket}
                              attachments={invoice.attachments ?? []}
                              compare={invoice.status === 'BROUILLON'}
                              available={availableTickets}
                              disabled={busy || loadingEdit}
                              onAssociate={
                                canAttachTicket && !l.workTicket.attachmentId
                                  ? (attachmentId) => void associateTicket(l.id, attachmentId)
                                  : undefined
                              }
                              onPreview={(attachment) =>
                                previewAttachment(
                                  attachment,
                                  invoice.status === 'BROUILLON' || !l.workTicket?.attachmentId
                                    ? l
                                    : undefined,
                                )
                              }
                            />
                          ) : invoice.status === 'BROUILLON' && l.workPeriod ? (
                            <p className="mt-1 text-xs text-muted">Pièce manquante</p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 text-right">{formatInvoiceLineQuantity(l)}</td>
                        <td className="px-4 py-3 text-right">{formatCents(l.unitPriceCents)}</td>
                        <td className="px-4 py-3 text-right">{formatCents(l.amountCents)}</td>
                      </tr>
                      {l.doubleTrip && l.workTicket && (
                        <tr className="text-fg">
                          <td className="px-4 py-3">{doubleTripDescription(l.workTicket)}</td>
                          <td className="px-4 py-3 text-right">{formatBillableMinutes(l.doubleTrip.minutes)}</td>
                          <td className="px-4 py-3 text-right">{formatDoubleTripRate(l.doubleTrip.rateBps)}</td>
                          <td className="px-4 py-3 text-right">{formatCents(l.doubleTrip.amountCents)}</td>
                        </tr>
                      )}
                      {fuel && (
                        <tr className="text-fg">
                          <td className="px-4 py-3">{fuel.description}</td>
                          <td />
                          <td className="px-4 py-3 text-right">{fuel.rate}</td>
                          <td className="px-4 py-3 text-right">{formatCents(fuel.amountCents)}</td>
                        </tr>
                      )}
                    </Fragment>;
                  })}
                </tbody>
              </table>
            </div>
            <dl className="ml-auto max-w-xs space-y-1 p-4 text-sm">
              <div className="flex justify-between">
                <dt className="text-muted">Sous-total</dt>
                <dd className="text-fg">{formatCents(invoice.subtotalCents)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted">TPS (5 %)</dt>
                <dd className="text-fg">{formatCents(invoice.gstCents)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted">TVQ (9,975 %)</dt>
                <dd className="text-fg">{formatCents(invoice.qstCents)}</dd>
              </div>
              <div className="flex justify-between border-t border-border pt-2 font-semibold">
                <dt className="text-fg">Total</dt>
                <dd className="text-fg">{formatCents(invoice.totalCents)}</dd>
              </div>
            </dl>
          </Card>}

          {!invoiceToEdit && invoice.notes && (
            <Card padded>
              <p className="text-sm text-muted">{invoice.notes}</p>
            </Card>
          )}

          <InvoiceStatusHistory entries={invoice.statusHistory ?? []} />
          <InvoiceEmailTraceCard
            trace={invoice.emailTrace ?? null}
            lastReminderSentAt={invoice.lastReminderSentAt}
          />

          <InvoiceAttachments
            invoiceId={invoice.id}
            attachments={invoice.attachments ?? []}
            onChange={handleAttachmentsChange}
            onPreview={previewAttachment}
          />
          {preview && preview.invoiceId === id && (
            <AttachmentPreviewDialog
              details={preview.line?.workTicket && (
                <WorkTicketLineSummary
                  line={preview.line}
                  ticket={preview.line.workTicket}
                  quantity={formatInvoiceLineQuantity(preview.line)}
                />
              )}
              fileName={preview.fileName}
              load={preview.load}
              onClose={() => setPreview(null)}
            />
          )}

          <PaymentModal
            open={paymentModalOpen}
            onClose={() => setPaymentModalOpen(false)}
            totalCents={invoice.totalCents}
            onConfirm={(payment) => void handlePaymentConfirm(payment)}
            busy={busy}
          />
          {!staleInvoice && (
            <SendInvoiceModal
              open={sendModal.open && !invoiceToEdit}
              mode={sendModal.mode}
              invoice={invoice}
              onClose={() => setSendModal((s) => ({ ...s, open: false }))}
              reminderUnavailable={checkingReminder}
              onSendFailed={() => {
                if (sendModal.mode === 'send') return load();
                setReminderCheckId(invoice.id);
                refreshInvoice();
              }}
              onSent={() => {
                notify(sendModal.mode === 'send' ? 'Facture envoyée par courriel' : 'Rappel envoyé', 'success');
                void load();
              }}
            />
          )}
          <ScanDialog
            invoiceId={invoice.id}
            open={scanDialogOpen}
            onClose={() => setScanDialogOpen(false)}
            onAttached={(list) => setInvoice((prev) => (prev ? { ...prev, attachments: list } : prev))}
          />
        </>
      )}
    </div>
  );
}
