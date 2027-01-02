import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Ban,
  BadgeCheck,
  Bell,
  Download,
  Fuel,
  Pencil,
  Send,
  Settings,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import type { Invoice } from '@facturation/core';

interface InvoiceActionsMenuProps {
  invoice: Invoice;
  busy?: boolean;
  editDisabled?: boolean;
  canSend: boolean;
  emailActionsDisabled: boolean;
  reminderUnavailable?: boolean;
  onRecordPayment: () => void;
  onCancelInvoice: () => void;
  onEdit: () => void;
  onAddFuel?: () => void;
  onSend: () => void;
  onRemind: () => void;
  onDownloadPdf: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}

function MenuItem({
  children,
  onClick,
  danger,
  disabled,
  icon: Icon,
}: {
  children: ReactNode;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  icon: LucideIcon;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors enabled:hover:bg-surface-2 disabled:opacity-50 ${
        danger ? 'text-danger' : 'text-fg'
      }`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {children}
    </button>
  );
}

/** Menu d'actions (engrenage) d'une facture. */
export function InvoiceActionsMenu({
  invoice,
  busy,
  editDisabled,
  canSend,
  emailActionsDisabled,
  reminderUnavailable,
  onRecordPayment,
  onCancelInvoice,
  onEdit,
  onAddFuel,
  onSend,
  onRemind,
  onDownloadPdf,
  onToggleArchive,
  onDelete,
}: InvoiceActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = (fn: () => void) => (): void => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={ref} className="relative inline-block">
      <button
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-sm font-medium text-fg transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
      >
        <Settings className="h-4 w-4" aria-hidden="true" />
        Action
        <span aria-hidden="true" className="text-xs text-muted">
          ▾
        </span>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 z-20 mt-1 w-56 rounded-lg border border-border bg-surface p-1 shadow-lg"
        >
          {invoice.editable && (
            <MenuItem onClick={run(onEdit)} icon={Pencil} disabled={editDisabled}>
              Modifier
            </MenuItem>
          )}
          {onAddFuel &&
            invoice.editable &&
            (invoice.canCorrectFuel || (invoice.status === 'BROUILLON' && invoice.projectId)) && (
              <MenuItem onClick={run(onAddFuel)} icon={Fuel} disabled={editDisabled}>
                {invoice.canCorrectFuel
                  ? 'Corriger la surcharge carburant'
                  : 'Ajouter une surcharge carburant'}
              </MenuItem>
            )}
          {canSend && (
            <MenuItem onClick={run(onSend)} icon={Send} disabled={emailActionsDisabled}>
              Envoyer par courriel
            </MenuItem>
          )}
          {invoice.status === 'ENVOYEE' && (
            <>
              <MenuItem onClick={run(onRemind)} icon={Bell} disabled={emailActionsDisabled || reminderUnavailable || !!invoice.pendingReminder}>
                Envoyer un rappel
              </MenuItem>
              <MenuItem onClick={run(onRecordPayment)} icon={BadgeCheck}>
                Enregistrer un paiement
              </MenuItem>
              <MenuItem onClick={run(onCancelInvoice)} danger icon={Ban}>
                Annuler la facture
              </MenuItem>
            </>
          )}
          <MenuItem onClick={run(onDownloadPdf)} icon={Download}>
            Télécharger le PDF
          </MenuItem>
          <MenuItem onClick={run(onToggleArchive)} icon={invoice.archivedAt ? ArchiveRestore : Archive}>
            {invoice.archivedAt ? 'Désarchiver' : 'Archiver'}
          </MenuItem>
          {invoice.deletable && (
            <MenuItem onClick={run(onDelete)} danger icon={Trash2}>
              Supprimer
            </MenuItem>
          )}
        </div>
      )}
    </div>
  );
}
