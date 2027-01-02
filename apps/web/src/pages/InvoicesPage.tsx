import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, Modal, buttonClasses } from '@facturation/ui';
import { Layers, Plus } from 'lucide-react';
import type { Invoice, InvoiceStatus, RecordInvoicePaymentRequest } from '@facturation/core';
import {
  archiveInvoice,
  buildInvoicesQuery,
  cancelInvoice,
  getInvoice,
  listInvoices,
  unarchiveInvoice,
  recordInvoicePayment,
} from '../lib/invoices';
import { CsvExportButton } from '../components/CsvExportButton';
import { useApiResource } from '../lib/useApiResource';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { GroupPaymentModal } from './invoices/GroupPaymentModal';
import { InvoiceTable } from './invoices/InvoiceTable';
import { PaymentModal } from '../components/PaymentModal';
import { SendInvoiceModal } from './invoices/SendInvoiceModal';
import type { InvoiceGroupBy } from '../lib/invoice-view';

type FilterChip = InvoiceStatus | 'overdue' | 'all';

type Reminder =
  | { state: 'loading' }
  | { state: 'error'; id: string; message: string }
  | { state: 'ready'; invoice: Invoice };

const FILTER_CHIPS: Array<{ id: FilterChip; label: string }> = [
  { id: 'all', label: 'Toutes' },
  { id: 'BROUILLON', label: 'Brouillon' },
  { id: 'ENVOYEE', label: 'Envoyée' },
  { id: 'PAYEE', label: 'Payée' },
  { id: 'ANNULEE', label: 'Annulée' },
  { id: 'overdue', label: 'En retard' },
];

export function InvoicesPage() {
  const { notify } = useToast();
  const confirm = useConfirm();
  const [showArchived, setShowArchived] = useState(false);
  const [activeFilter, setActiveFilter] = useState<FilterChip>('all');
  const [groupBy, setGroupBy] = useState<InvoiceGroupBy>('none');
  const [paymentInvoice, setPaymentInvoice] = useState<Invoice | null>(null);
  const [selected, setSelected] = useState<Set<Invoice>>(new Set());
  const [groupPayment, setGroupPayment] = useState<Invoice[] | null>(null);
  const [paying, setPaying] = useState(false);
  const [reminder, setReminder] = useState<Reminder | null>(null);

  const filters = {
    status: activeFilter !== 'all' && activeFilter !== 'overdue' ? activeFilter : undefined,
    overdue: activeFilter === 'overdue',
    archivedOnly: showArchived,
  };

  // Le composeur conserve son brouillon. Seule une liste relue après l’erreur
  // peut confirmer que le rappel est à nouveau disponible.
  const [reminderRevision, setReminderRevision] = useState(0);
  const { data, loading, error, reload: refresh } = useApiResource(async () => {
    const result = await listInvoices({ ...filters, pageSize: 500 });
    return { ...result, reminderRevision };
  }, [activeFilter, showArchived, reminderRevision]);

  const items = data?.items ?? [];
  const hitLimit = items.length === 500;

  // On conserve les versions cochées et on repart sans sélection à chaque nouvelle liste.
  function toggle(invoice: Invoice) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (!next.delete(invoice)) next.add(invoice);
      return next;
    });
  }

  function reload() {
    setSelected(new Set());
    refresh();
  }

  const handleFilterClick = (chip: FilterChip): void => {
    if (chip !== activeFilter) setSelected(new Set());
    setActiveFilter(chip);
  };

  const openReminder = async (id: string) => {
    // Chaque clic crée une requête distincte, y compris après A → B → A.
    const request: Reminder = { state: 'loading' };
    setReminder(request);
    const finish = (result: Reminder) =>
      setReminder((current) => (current === request ? result : current));

    try {
      const invoice = await getInvoice(id, { cache: 'no-store', requireComplete: true });
      if (invoice.pendingReminder) {
        finish({ state: 'error', id, message: 'Rappel à vérifier. Ouvrez la fiche de la facture.' });
      } else if (invoice.status === 'PAYEE' || invoice.paidAt || invoice.paymentMethod) {
        finish({ state: 'error', id, message: 'Cette facture est déjà payée.' });
      } else if (invoice.status !== 'ENVOYEE' || invoice.totalCents <= 0) {
        finish({ state: 'error', id, message: 'Cette facture ne peut plus faire l’objet d’un rappel.' });
      } else {
        finish({ state: 'ready', invoice });
      }
    } catch {
      finish({ state: 'error', id, message: 'Impossible de charger la facture et ses pièces jointes.' });
    }
  };

  const closeReminder = () => setReminder((current) => (current === reminder ? null : current));

  const handlePaymentConfirm = async (payment: RecordInvoicePaymentRequest): Promise<void> => {
    if (!paymentInvoice) return;
    setPaying(true);
    try {
      await recordInvoicePayment(paymentInvoice.id, payment);
      notify('Paiement enregistré', 'success');
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Erreur lors de l’enregistrement du paiement.',
        'error',
      );
    } finally {
      setPaymentInvoice(null);
      setPaying(false);
      reload();
    }
  };

  const handleCancel = async (invoice: Invoice): Promise<void> => {
    if (
      !(await confirm({
        title: 'Annuler la facture',
        message: 'Confirmez-vous l’annulation de cette facture ?',
        confirmLabel: 'Confirmer l’annulation',
        tone: 'danger',
      }))
    )
      return;
    try {
      await cancelInvoice(invoice.id);
      notify('Facture annulée', 'success');
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Erreur lors de l’annulation de la facture.',
        'error',
      );
    } finally {
      reload();
    }
  };

  const toggleArchive = async (inv: Invoice): Promise<void> => {
    try {
      if (inv.archivedAt) {
        await unarchiveInvoice(inv.id);
      } else {
        await archiveInvoice(inv.id);
      }
      reload();
      notify(inv.archivedAt ? 'Facture désarchivée' : 'Facture archivée', 'success');
    } catch (err) {
      notify(
        err instanceof Error ? err.message : "Erreur lors de l'archivage.",
        'error',
      );
    }
  };

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-fg">Factures</h1>
          <p className="text-sm text-muted">Facturation B2B (TPS/TVQ)</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            disabled={loading || !selected.size}
            onClick={() => setGroupPayment([...selected])}
          >
            Marquer comme payées{selected.size > 0 && ` (${selected.size})`}
          </Button>
          <CsvExportButton
            path={`/invoices/export.csv${buildInvoicesQuery(filters)}`}
            fileName="factures.csv"
            label="Exporter les factures (CSV)"
          />
          <Link to="/invoices/new" className={buttonClasses('primary')}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Nouvelle facture
          </Link>
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger"
        >
          {error}
          {data?.reminderRevision !== reminderRevision && reminderRevision > 0 && (
            <div>Rappel à vérifier. <Button onClick={refresh}>Actualiser la liste</Button></div>
          )}
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Filter chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTER_CHIPS.map((chip) => {
            const isActive = activeFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => handleFilterClick(chip.id)}
                className={[
                  'rounded-full px-3 py-1 text-xs font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand',
                  isActive
                    ? 'bg-brand text-brand-fg shadow-sm'
                    : 'border border-border bg-surface text-muted hover:bg-surface-2 hover:text-fg',
                ].join(' ')}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        {/* Separator */}
        <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />

        {/* Group-by select */}
        <label className="flex items-center gap-2 text-sm text-muted">
          <Layers className="h-4 w-4" aria-hidden="true" />
          Regrouper par
          <select
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as InvoiceGroupBy)}
            className="rounded-md border border-border bg-surface px-2 py-1 text-xs text-fg
                       focus:outline-none focus:ring-2 focus:ring-brand"
          >
            <option value="none">Aucun</option>
            <option value="client">Client</option>
            <option value="status">Statut</option>
            <optgroup label="Date de facturation">
              <option value="issueYear">Année</option>
              <option value="issueQuarter">Trimestre</option>
              <option value="issueMonth">Mois</option>
            </optgroup>
            <optgroup label="Date d'échéance">
              <option value="dueYear">Année</option>
              <option value="dueQuarter">Trimestre</option>
              <option value="dueMonth">Mois</option>
            </optgroup>
          </select>
        </label>

        {/* Show archived */}
        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted select-none">
          <input
            id="show-archived"
            type="checkbox"
            className="h-4 w-4 rounded border-border accent-brand"
            checked={showArchived}
            onChange={(e) => {
              setSelected(new Set());
              setShowArchived(e.target.checked);
            }}
          />
          Archivées seulement
        </label>
      </div>

      {/* Limit notice */}
      {hitLimit && (
        <p className="text-xs text-muted">
          Affichage limité aux 500 plus récentes — affinez les filtres.
        </p>
      )}

      {/* Main card */}
      <Card>
        {loading && <p className="p-4 text-sm text-muted">Chargement…</p>}

        {!loading && !error && items.length === 0 && (
          <div className="py-12 text-center">
            {activeFilter === 'overdue' ? (
              <p className="text-sm text-muted">Aucune facture en retard.</p>
            ) : (
              <>
                <p className="mb-4 text-sm text-muted">Aucune facture pour le moment.</p>
                <Link to="/invoices/new" className={buttonClasses('primary')}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Créer la première facture
                </Link>
              </>
            )}
          </div>
        )}

        {!loading && !error && items.length > 0 && (
          <InvoiceTable
            items={items}
            groupBy={groupBy}
            selection={{ selected, toggle }}
            onRecordPayment={setPaymentInvoice}
            onCancelInvoice={(invoice) => void handleCancel(invoice)}
            onSendReminder={(inv) => void openReminder(inv.id)}
            onToggleArchive={(inv) => void toggleArchive(inv)}
          />
        )}
      </Card>

      {groupPayment && (
        <GroupPaymentModal
          invoices={groupPayment}
          onClose={() => setGroupPayment(null)}
          onSubmitted={reload}
        />
      )}
      {paymentInvoice && (
        <PaymentModal
          open
          onClose={() => setPaymentInvoice(null)}
          totalCents={paymentInvoice.totalCents}
          onConfirm={(payment) => void handlePaymentConfirm(payment)}
          busy={paying}
        />
      )}
      {reminder?.state === 'ready' ? (
        <SendInvoiceModal
          open
          mode="remind"
          invoice={reminder.invoice}
          onClose={closeReminder}
          reminderUnavailable={
            loading || !!error || data?.reminderRevision !== reminderRevision ||
            !items.some((row) => row.id === reminder.invoice.id && !row.pendingReminder)
          }
          onSendFailed={() => setReminderRevision((revision) => revision + 1)}
          onSent={() => notify('Rappel envoyé', 'success')}
        />
      ) : reminder && (
        <Modal open onClose={closeReminder} title="Composer le rappel">
          {reminder.state === 'loading' ? (
            <p role="status">Chargement de la facture et des pièces jointes…</p>
          ) : (
            <p role="alert">{reminder.message}</p>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={closeReminder}>
              Annuler
            </Button>
            {reminder.state === 'error' && (
              <Button onClick={() => void openReminder(reminder.id)}>Réessayer</Button>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
