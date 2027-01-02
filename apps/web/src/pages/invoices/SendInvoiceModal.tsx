import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal } from '@facturation/ui';
import { Eye, Paperclip, Send } from 'lucide-react';
import { getIssuer } from '../../lib/issuer';
import { useApiResource } from '../../lib/useApiResource';
import {
  formatCents,
  REMINDER_REQUIRES_RESEND,
  reminderError,
  renderReminder,
  workTicketCoverage,
  type Invoice,
} from '@facturation/core';
import {
  AttachmentPreviewDialog,
  supportsAttachmentPreview,
} from '../../components/AttachmentPreviewDialog';
import {
  invoiceSendError,
  isFirstSendDraftStale,
  isFirstSendPreviewStale,
  isReminderTraceUnconfirmed,
  reminderNeedsCheck,
  reminderNeedsReread,
  isResendPreviewStale,
  resendWarning,
} from '../../lib/invoice-errors';
import { invoiceRecipientOptions, recipientEmail } from '../../lib/invoice-recipient';
import { invoiceSendWarning } from '../../lib/invoice-view';
import {
  fetchFirstSendPreview,
  fetchInvoiceAttachmentBlob,
  fetchInvoicePdfBlob,
  fetchResendPreview,
  sendInvoice,
  sendInvoiceReminder,
} from '../../lib/invoices';

interface SendInvoiceModalProps {
  open: boolean;
  onClose: () => void;
  invoice: Invoice;
  mode: 'send' | 'remind';
  /** Appelé après un envoi réussi (le parent recharge la facture). */
  onSent: () => void;
  /** Actualise le détail lorsqu'un envoi intégré échoue. */
  reminderUnavailable?: boolean;
  onSendFailed?: () => void;
}

function refLabel(invoice: Invoice): string {
  return invoice.reference ?? `#${invoice.number}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} Ko`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
}

function defaultSendBody(invoice: Invoice, totalCents = invoice.totalCents): string {
  return (
    `Bonjour,\n\n` +
    `Veuillez trouver ci-joint la facture ${refLabel(invoice)} ` +
    `d'un montant de ${formatCents(totalCents)}.\n\n` +
    `N'hésitez pas à nous contacter pour toute question.\n\nCordialement`
  );
}

interface Message {
  edited: boolean;
  text: string;
  totalCents: number;
  review: 'none' | 'required' | 'confirmed';
}

function updateMessageTotal(
  message: Message,
  invoice: Invoice,
  totalCents = invoice.totalCents,
): Message {
  if (message.totalCents === totalCents) return message;
  if (!message.edited) {
    return { ...message, text: defaultSendBody(invoice, totalCents), totalCents, review: 'none' };
  }
  return { ...message, totalCents, review: 'required' };
}

/** Composeur de courriel pour l'envoi (ou le rappel) d'une facture. */
export function SendInvoiceModal(props: SendInvoiceModalProps) {
  if (!props.open) return null;
  return props.mode === 'remind'
    ? <ReminderComposer key={props.invoice.id} {...props} />
    : <Composer key={props.invoice.id} {...props} />;
}

// Un chargement par ouverture. Fermer ou changer de facture invalide la requête,
// même si la même facture est rouverte avant la réponse.
function ReminderComposer(props: SendInvoiceModalProps) {
  const { data, loading, error, reload } = useApiResource(getIssuer, []);
  if (loading || error) {
    return (
      <Modal open onClose={props.onClose} title="Composer le rappel">
        {loading ? (
          <p role="status">Chargement du modèle de rappel…</p>
        ) : (
          <p role="alert">Impossible de charger le modèle de rappel.</p>
        )}
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="secondary" onClick={props.onClose}>Annuler</Button>
          {error && <Button onClick={reload}>Réessayer</Button>}
        </div>
      </Modal>
    );
  }
  return <Composer {...props} reminder={renderReminder(props.invoice, data)} />;
}

function Composer({
  open,
  onClose,
  invoice,
  mode,
  onSent,
  onSendFailed,
  reminderUnavailable,
  reminder,
}: SendInvoiceModalProps & { reminder?: ReturnType<typeof renderReminder> }) {
  const resend = useRef(invoice.status === 'ENVOYEE');
  const resendPreview = useRef<string | undefined>(undefined);
  const [firstPreview, setFirstPreview] = useState<{ version: string; dueDate: string | null }>();
  const [rejectedDraft, setRejectedDraft] = useState<Invoice>();
  const previewRequest = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  const [invalidRecipient, setInvalidRecipient] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [preview, setPreview] = useState<{
    fileName: string;
    load: () => Promise<Blob>;
    onFirstPageRendered?: () => void;
  } | null>(null);

  const options = useMemo(
    () => (mode === 'send' ? invoiceRecipientOptions(invoice) : []),
    [invoice, mode],
  );
  const suggestedRecipient =
    mode === 'remind'
      ? (invoice.billingContact?.email ?? invoice.client?.email ?? '')
      : options.length === 1
        ? options[0]
        : '';
  const noEmail =
    mode === 'send'
      ? options.length === 0
      : !invoice.billingContact?.email && !invoice.client?.email;
  const attachments = invoice.attachments ?? [];
  const invoicePdfName = `facture-${invoice.reference ?? invoice.number}.pdf`;

  // Initialiser une seule fois par ouverture. Un rechargement après échec conserve la saisie.
  const [to, setTo] = useState(suggestedRecipient ?? '');
  const [subject, setSubject] = useState(reminder?.subject ?? `Facture ${refLabel(invoice)}`);
  const [message, setMessage] = useState<Message>(() => ({
    edited: false,
    text: reminder?.body ?? defaultSendBody(invoice),
    totalCents: invoice.totalCents,
    review: 'none',
  }));
  const [selectedIds, setSelectedIds] = useState(() => attachments.map((a) => a.id));

  // Publier ensemble la révision, le montant et la demande de vérification.
  // Un effet différé pourrait annuler une confirmation faite dès le premier rendu.
  useLayoutEffect(() => {
    if (!open || mode !== 'send') return;
    // Sans aperçu, le brouillon relu après un refus fournit le montant du prochain PDF.
    // Un aperçu périmé reste soumis à la relecture du PDF (#147).
    const followDraft =
      invoice.status === 'BROUILLON' && !firstPreview && !isFirstSendPreviewStale(error);
    if (followDraft || (resend.current && isResendPreviewStale(error))) {
      setMessage((current) => {
        const next = updateMessageTotal(current, invoice);
        return isFirstSendDraftStale(error) ? { ...next, review: 'required' } : next;
      });
    }
  }, [open, mode, invoice, error, firstPreview]);

  const toggleAttachment = (id: string): void =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const selectedAttachments = attachments.filter((attachment) =>
    selectedIds.includes(attachment.id),
  );
  const isDraftSend = mode === 'send' && invoice.status === 'BROUILLON';
  const checkTickets = isDraftSend || mode === 'remind';
  const attachmentIds = checkTickets ? selectedAttachments.map((a) => a.id) : selectedIds;
  const coverage = checkTickets ? workTicketCoverage(invoice.lines, attachmentIds) : null;
  const count = coverage?.missing.length ?? 0;
  const reminderWarning =
    mode !== 'remind'
      ? null
      : invoice.reminderRequiresResend
        ? (resendWarning(null, invoice.resendFinalizationPending) ?? REMINDER_REQUIRES_RESEND)
        : reminderError({ subject, body: message.text }, 'final');
  const acceptedReminder = mode === 'remind' && isReminderTraceUnconfirmed(error);
  const checkReminder =
    mode === 'remind' && (reminderUnavailable || !!invoice.pendingReminder || reminderNeedsCheck(error));
  const reminderBlocked = mode === 'remind' && (checkReminder || count > 0 || !!reminderWarning);
  const alertRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    // Après le clic en bas du composeur, l’alerte peut être hors du cadre défilant.
    if (mode === 'remind' && error) alertRef.current?.focus();
  }, [mode, error]);
  const warning =
    count === 1 ? 'Il manque 1 bon de travail.' : `Il manque ${count} bons de travail.`;
  const missingDays =
    coverage?.missing.map(({ truck, workDate }) => `Camion ${truck} — ${workDate}`) ?? [];

  const firstDueDate = firstPreview ? firstPreview.dueDate : invoice.firstSendDueDate;
  const waitingForDraft = isFirstSendDraftStale(error) && rejectedDraft === invoice;
  const reread = isFirstSendPreviewStale(error);
  const sendWarning =
    mode === 'send'
      ? (resendWarning(error, invoice.resendFinalizationPending) ??
        invoiceSendWarning(invoice) ??
        (waitingForDraft ? 'Le brouillon a changé. Aucun courriel envoyé. Actualisation requise.' : null) ??
        (reread
          ? 'Le PDF a changé. Aucun courriel envoyé. Relisez le nouvel aperçu du PDF joint avant d’envoyer.'
          : null))
      : null;
  const openInvoicePdf = () => {
    const request = ++previewRequest.current;
    if (mode === 'send' && !resend.current) {
      // Chaque ouverture garde ses propres données jusqu’au rendu de la première page.
      let pending: Awaited<ReturnType<typeof fetchFirstSendPreview>> | undefined;
      setPreview({
        fileName: invoicePdfName,
        load: async () => {
          pending = await fetchFirstSendPreview(invoice.id);
          return pending.blob;
        },
        onFirstPageRendered: () => {
          if (!pending || request !== previewRequest.current) return;
          const { version, dueDate, totalCents } = pending;
          pending = undefined;
          setFirstPreview({ version, dueDate });
          setMessage((current) => {
            const next = updateMessageTotal(current, invoice, totalCents);
            return isFirstSendDraftStale(error) ? { ...next, review: 'required' } : next;
          });
          if (reread) setError(null);
        },
      });
      return;
    }
    setPreview({
      fileName: invoicePdfName,
      load: async () => {
        if (mode !== 'send') return fetchInvoicePdfBlob(invoice.id);
        const { blob, version, totalCents } = await fetchResendPreview(invoice.id);
        if (request === previewRequest.current) {
          resendPreview.current = version;
          setMessage((current) => updateMessageTotal(current, invoice, totalCents));
          if (isResendPreviewStale(error)) setError(null);
        }
        return blob;
      },
    });
  };
  const changeRecipient = (value: string) => {
    setTo(value);
    setInvalidRecipient(false);
  };
  const submit = async (): Promise<void> => {
    if (reminderBlocked || sendWarning || message.review === 'required') return;
    const recipient = mode === 'send' ? recipientEmail(to) : to.trim();
    if (!recipient) {
      setInvalidRecipient(true);
      return;
    }
    if (
      isDraftSend && count &&
      !window.confirm([warning, ...missingDays, 'Envoyer malgré les bons manquants ?'].join('\n'))
    )
      return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = { to: recipient, subject, body: message.text, attachmentIds };
      if (mode === 'send') {
        await sendInvoice(invoice.id, {
          ...payload,
          resend: resend.current,
          resendPreview: resendPreview.current,
          ...(isDraftSend && {
            expectedFirstSendDueDate: firstDueDate,
            ...(firstPreview
              ? { firstSendPreview: firstPreview.version }
              : { expectedFirstSendUpdatedAt: invoice.updatedAt }),
          }),
        });
      } else {
        await sendInvoiceReminder(invoice.id, {
          ...payload,
          expectedReminderTotalCents: message.totalCents,
        });
      }
      onSent();
      onClose();
    } catch (err) {
      if (isFirstSendDraftStale(err)) {
        setRejectedDraft(invoice);
        setMessage((current) => ({ ...current, review: 'required' }));
      }
      if (isFirstSendPreviewStale(err)) setFirstPreview(undefined);
      setError(err);
      if (mode === 'send' || reminderNeedsReread(err)) onSendFailed?.();
    } finally {
      setSubmitting(false);
    }
  };

  const recipientError =
    mode === 'send'
      ? 'Saisissez une adresse courriel valide pour le destinataire.'
      : 'Saisissez une adresse courriel de destinataire.';
  const alertMessage =
    reminderWarning ??
    sendWarning ??
    (invalidRecipient ? recipientError : error ? invoiceSendError(error) : '');

  return (
    <Modal
      open={open}
      onClose={() => {
        if (mode !== 'remind' || !submitting) onClose();
      }}
      size="2xl"
      title={mode === 'send' ? 'Composer le courriel' : 'Composer le rappel'}
    >
      <div className="space-y-3">
        {noEmail && (
          <p className="rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning">
            {mode === 'remind'
              ? "Ce client n'a pas d'adresse courriel. Saisissez-en une ci-dessous."
              : 'Aucune adresse courriel valide à proposer. Saisissez-en une pour cet envoi.'}
          </p>
        )}
        {alertMessage && (
          <p
            ref={alertRef}
            tabIndex={-1}
            role="alert"
            className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-sm text-danger"
          >
            {alertMessage}
          </p>
        )}

        {checkReminder && !reminderNeedsCheck(error) && (
          <p role="status">Rappel à vérifier. Consultez la facture avant toute nouvelle tentative.</p>
        )}

        {waitingForDraft && (
          <Button variant="secondary" onClick={onSendFailed}>Actualiser le brouillon</Button>
        )}

        {coverage && (
          <section
            aria-labelledby="send-summary"
            className="rounded-lg border border-border p-3 text-sm"
          >
            <h3 id="send-summary" className="mb-2 font-medium">
              {acceptedReminder ? 'Récapitulatif du rappel accepté' : 'Récapitulatif avant envoi'}
            </h3>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 [&_dt]:text-muted [&_dd]:break-words">
              <dt>Client</dt>
              <dd>{invoice.client?.companyName ?? 'Non renseigné'}</dd>
              <dt>Chantier</dt>
              <dd>{invoice.project?.name ?? 'Non renseigné'}</dd>
              <dt>Destinataire choisi</dt>
              <dd>{to.trim() || 'Non renseigné'}</dd>
              <dt>Total</dt>
              <dd>{formatCents(message.totalCents)}</dd>
              <dt>Échéance prévue à l’envoi</dt>
              <dd>
                {(firstDueDate === undefined ? invoice.dueDate : firstDueDate)?.slice(0, 10) ??
                  'Aucune'}
              </dd>
              <dt>Lignes de travail identifiées</dt>
              <dd>
                {invoice.lines.filter((line) => line.workPeriod || line.workTicket).length} sur{' '}
                {invoice.lines.length} lignes de facture
              </dd>
              <dt>Pièces sélectionnées</dt>
              <dd>{[invoicePdfName, ...selectedAttachments.map((a) => a.fileName)].join(', ')}</dd>
              <dt>Bons de travail</dt>
              <dd>
                {coverage.unverifiable
                  ? 'Nombre non vérifiable'
                  : `Attendus : ${coverage.expected} · Joints : ${coverage.attached}`}
              </dd>
            </dl>
          </section>
        )}

        {/* En-tête du courriel (façon composeur) */}
        <div className="rounded-lg border border-border">
          <div className="flex items-center gap-3 border-b border-border px-3 py-2">
            <span className="w-20 shrink-0 text-sm text-muted">De</span>
            <span className="truncate text-sm text-fg">Expéditeur configuré</span>
          </div>
          <div className="flex items-center gap-3 border-b border-border px-3 py-2">
            <label htmlFor="send-to" className="w-20 shrink-0 text-sm text-muted">
              À
            </label>
            <input
              id="send-to"
              type="email"
              value={to}
              onChange={(e) => changeRecipient(e.target.value)}
              readOnly={checkReminder}
              disabled={submitting}
              placeholder="destinataire@exemple.com"
              className="flex-1 bg-transparent text-sm text-fg placeholder:text-muted focus:outline-none disabled:opacity-50"
            />
          </div>
          {options.length > 1 && (
            <fieldset disabled={submitting} className="border-b border-border px-3 pb-2">
              <legend className="pt-2 text-sm font-medium text-fg">Adresses du chantier</legend>
              <p className="mb-1 text-xs text-muted">
                Choisissez une adresse ou saisissez-en une dans le champ « À ».
              </p>
              {options.map((email) => (
                <label
                  key={email}
                  className="flex cursor-pointer items-center gap-2 py-1 text-sm text-fg"
                >
                  <input
                    type="radio"
                    name="project-recipient"
                    value={email}
                    checked={to === email}
                    onChange={() => changeRecipient(email)}
                    className="h-4 w-4 shrink-0 accent-brand"
                  />
                  <span className="break-all">{email}</span>
                </label>
              ))}
            </fieldset>
          )}
          <div className="flex items-center gap-3 px-3 py-2">
            <label htmlFor="send-subject" className="w-20 shrink-0 text-sm text-muted">
              Objet
            </label>
            <input
              id="send-subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              readOnly={checkReminder}
              disabled={submitting}
              className="flex-1 bg-transparent text-sm font-medium text-fg focus:outline-none disabled:opacity-50"
            />
          </div>
        </div>

        {/* Corps du message */}
        <textarea
          id="send-body"
          rows={12}
          value={message.text}
          onChange={(e) =>
            setMessage({
              ...message,
              edited: isDraftSend || e.target.value !== defaultSendBody(invoice, message.totalCents),
              text: e.target.value,
              review: message.review === 'confirmed' ? 'required' : message.review,
            })
          }
          readOnly={checkReminder}
          disabled={submitting}
          className="block w-full resize-y rounded-lg border border-border bg-surface px-3 py-2.5 text-sm leading-relaxed text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
        />

        {message.review !== 'none' && !sendWarning && (
          <label className="flex items-start gap-2 rounded-lg bg-warning-soft p-3 text-sm">
            <input
              type="checkbox"
              checked={message.review === 'confirmed'}
              disabled={submitting}
              onChange={(e) =>
                setMessage({ ...message, review: e.target.checked ? 'confirmed' : 'required' })
              }
            />
            {isFirstSendDraftStale(error)
              ? 'J’ai vérifié le récapitulatif et le message pour le total de '
              : 'J’ai vérifié le message personnalisé avec le nouveau total de '}
            {formatCents(message.totalCents)}.
          </label>
        )}

        {/* Pièces jointes (pastilles à cocher) */}
        <div className="border-t border-border pt-3">
          <div className="flex items-center gap-1.5 text-sm font-medium text-fg">
            <Paperclip className="h-4 w-4 text-muted" aria-hidden="true" />
            Pièces jointes
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openInvoicePdf}
              disabled={submitting || waitingForDraft}
              aria-label={`Voir le PDF : ${invoicePdfName}`}
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-1.5 text-sm text-fg hover:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
            >
              <Eye className="h-4 w-4 text-muted" aria-hidden="true" />
              <span className="max-w-[14rem] truncate">{invoicePdfName}</span>
              <span className="text-xs text-muted">
                {isDraftSend ? 'Aperçu du brouillon · PDF toujours joint' : 'PDF · toujours joint'}
              </span>
            </button>
            {attachments.map((att) => {
              const checked = selectedIds.includes(att.id);
              return (
                <div
                  key={att.id}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                    checked
                      ? 'border-brand bg-brand-soft text-fg'
                      : 'border-border bg-surface text-muted'
                  }`}
                >
                  <input
                    type="checkbox"
                    id={`send-attachment-${att.id}`}
                    aria-label={`Joindre ${att.fileName}`}
                    checked={checked}
                    onChange={() => toggleAttachment(att.id)}
                    disabled={submitting || checkReminder}
                    className="h-4 w-4 shrink-0 rounded border-border accent-brand"
                  />
                  {supportsAttachmentPreview(att.mimeType) ? (
                    <button
                      type="button"
                      disabled={submitting}
                      title={att.fileName}
                      aria-label={`Voir la pièce jointe : ${att.fileName}`}
                      onClick={() =>
                        setPreview({
                          fileName: att.fileName,
                          load: () => fetchInvoiceAttachmentBlob(invoice.id, att.id),
                        })
                      }
                      className="inline-flex min-w-0 items-center gap-1.5 rounded text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
                    >
                      <Eye className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
                      <span className="max-w-[12rem] truncate">{att.fileName}</span>
                    </button>
                  ) : (
                    <label
                      htmlFor={`send-attachment-${att.id}`}
                      className="max-w-[12rem] cursor-pointer truncate"
                    >
                      {att.fileName}
                    </label>
                  )}
                  <span className="shrink-0 text-xs text-muted">{formatBytes(att.sizeBytes)}</span>
                </div>
              );
            })}
          </div>
        </div>

        {coverage && (count > 0 || coverage.unverifiable) && (
          <div
            role="status"
            className="rounded-lg border border-orange-400 bg-orange-50 px-3 py-2 text-sm text-orange-900"
          >
            {count > 0 && (
              <>
                <p className="font-medium">{warning}</p>
                {mode === 'remind' && <p>Associez ou cochez les bons requis pour envoyer le rappel.</p>}
                <ul>
                  {missingDays.map((day) => (
                    <li key={day}>{day}</li>
                  ))}
                </ul>
              </>
            )}
            {coverage.unverifiable && (
              <p>
                Les données de la facture ne permettent pas de vérifier tous les bons de travail.
              </p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            {checkReminder ? 'Fermer le rappel' : isDraftSend && count ? 'Revenir au brouillon' : 'Annuler'}
          </Button>
          {!sendWarning && !checkReminder && (
            <Button
              variant="primary"
              onClick={() => void submit()}
              disabled={reminderBlocked || submitting || message.review === 'required'}
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              {submitting ? 'Envoi…' : 'Envoyer'}
            </Button>
          )}
        </div>
      </div>
      {open && preview && (
        <AttachmentPreviewDialog
          fileName={preview.fileName}
          load={preview.load}
          onFirstPageRendered={preview.onFirstPageRendered}
          onClose={() => {
            previewRequest.current++;
            setPreview(null);
          }}
        />
      )}
    </Modal>
  );
}
