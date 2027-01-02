import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge, Button } from '@facturation/ui';
import { Archive, ArchiveRestore, BadgeCheck, Ban, Bell } from 'lucide-react';
import { formatCents, quebecCivilDay, type Invoice } from '@facturation/core';
import { INVOICE_STATUS_LABEL, INVOICE_STATUS_TONE } from '../../lib/invoice-status';
import {
  formatInvoiceRef,
  groupInvoices,
  relativeDueLabel,
  type InvoiceGroupBy,
} from '../../lib/invoice-view';

interface PaymentSelection {
  selected: ReadonlySet<Invoice>;
  toggle: (invoice: Invoice) => void;
}

interface InvoiceTableProps {
  items: Invoice[];
  groupBy: InvoiceGroupBy;
  selection: PaymentSelection;
  onRecordPayment: (inv: Invoice) => void;
  onCancelInvoice: (inv: Invoice) => void;
  onSendReminder: (inv: Invoice) => void;
  onToggleArchive: (inv: Invoice) => void;
}

export function InvoiceTable({
  items,
  groupBy,
  selection,
  onRecordPayment,
  onCancelInvoice,
  onSendReminder,
  onToggleArchive,
}: InvoiceTableProps) {
  const navigate = useNavigate();
  const now = new Date();
  const civilDay = quebecCivilDay(now);
  const browserDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const groups = groupInvoices(items, groupBy);

  const totalSubtotal = items.reduce((s, inv) => s + inv.subtotalCents, 0);
  const totalTotal = items.reduce((s, inv) => s + inv.totalCents, 0);

  function toggleCollapse(key: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm xl:[&_th]:px-2 xl:[&_td]:px-2">
        <thead>
          <tr className="border-b border-border text-left text-xs font-medium text-muted">
            <th className="px-4 py-2.5 whitespace-nowrap">N°</th>
            <th className="px-4 py-2.5 xl:min-w-76">Client</th>
            <th className="px-4 py-2.5 whitespace-nowrap">Date de facturation</th>
            <th className="px-4 py-2.5 whitespace-nowrap">Échéance</th>
            <th className="px-4 py-2.5 text-right whitespace-nowrap">Taxes exclues</th>
            <th className="px-4 py-2.5 text-right whitespace-nowrap">Total</th>
            <th className="px-4 py-2.5">Statut</th>
            <th className="px-4 py-2.5">Action</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const isCollapsed = collapsed.has(group.key);

            return (
              <GroupRows
                key={group.key}
                group={group}
                showHeader={groupBy !== 'none'}
                isCollapsed={isCollapsed}
                onToggleCollapse={() => toggleCollapse(group.key)}
                civilDay={civilDay}
                browserDay={browserDay}
                selection={selection}
                onRecordPayment={onRecordPayment}
                onCancelInvoice={onCancelInvoice}
                onSendReminder={onSendReminder}
                onToggleArchive={onToggleArchive}
                onRowClick={(id) => navigate(`/invoices/${id}`)}
              />
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-border font-semibold text-fg">
            <td className="px-4 py-2.5" colSpan={4}>
              Total
            </td>
            <td className="px-4 py-2.5 text-right tabular-nums">{formatCents(totalSubtotal)}</td>
            <td className="px-4 py-2.5 text-right tabular-nums">{formatCents(totalTotal)}</td>
            <td colSpan={2} />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// GroupRows — renders one group header (optional) + its invoice rows
// ---------------------------------------------------------------------------

interface GroupRowsProps {
  group: ReturnType<typeof groupInvoices>[number];
  showHeader: boolean;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  civilDay: Date;
  browserDay: number;
  selection: PaymentSelection;
  onRecordPayment: (inv: Invoice) => void;
  onCancelInvoice: (inv: Invoice) => void;
  onSendReminder: (inv: Invoice) => void;
  onToggleArchive: (inv: Invoice) => void;
  onRowClick: (id: string) => void;
}

function GroupRows({
  group,
  showHeader,
  isCollapsed,
  onToggleCollapse,
  civilDay,
  browserDay,
  selection,
  onRecordPayment,
  onCancelInvoice,
  onSendReminder,
  onToggleArchive,
  onRowClick,
}: GroupRowsProps) {
  return (
    <>
      {showHeader && (
        <tr
          className="cursor-pointer select-none bg-surface-2 hover:brightness-[0.97]"
          onClick={onToggleCollapse}
        >
          <td className="px-4 py-2 font-medium text-fg" colSpan={4}>
            <span className="mr-2 text-xs">{isCollapsed ? '▸' : '▾'}</span>
            {group.label}
            <span className="ml-2 font-normal text-muted">({group.invoices.length})</span>
          </td>
          <td className="px-4 py-2 text-right tabular-nums font-medium text-fg">
            {formatCents(group.subtotalCents)}
          </td>
          <td className="px-4 py-2 text-right tabular-nums font-medium text-fg">
            {formatCents(group.totalCents)}
          </td>
          <td colSpan={2} />
        </tr>
      )}

      {!isCollapsed &&
        group.invoices.map((inv) => (
          <InvoiceRow
            key={inv.id}
            inv={inv}
            civilDay={civilDay}
            browserDay={browserDay}
            selection={selection}
            onRecordPayment={onRecordPayment}
            onCancelInvoice={onCancelInvoice}
            onSendReminder={onSendReminder}
            onToggleArchive={onToggleArchive}
            onRowClick={onRowClick}
          />
        ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// InvoiceRow — single invoice table row
// ---------------------------------------------------------------------------

interface InvoiceRowProps {
  inv: Invoice;
  civilDay: Date;
  browserDay: number;
  selection: PaymentSelection;
  onRecordPayment: (inv: Invoice) => void;
  onCancelInvoice: (inv: Invoice) => void;
  onSendReminder: (inv: Invoice) => void;
  onToggleArchive: (inv: Invoice) => void;
  onRowClick: (id: string) => void;
}

function InvoiceRow({
  inv,
  civilDay,
  browserDay,
  selection,
  onRecordPayment,
  onCancelInvoice,
  onSendReminder,
  onToggleArchive,
  onRowClick,
}: InvoiceRowProps) {
  const dueLabel = relativeDueLabel(inv, civilDay);
  // L'action Rappel conserve ses critères d'affichage et le jour local du navigateur.
  const showReminder =
    inv.status === 'ENVOYEE' &&
    inv.dueDate !== null &&
    Date.parse(inv.dueDate.slice(0, 10)) < browserDay;

  return (
    <tr
      className="cursor-pointer border-b border-border transition-colors hover:bg-surface-2"
      onClick={() => onRowClick(inv.id)}
    >
      <td className="px-4 py-2.5 whitespace-nowrap font-medium" aria-label={formatInvoiceRef(inv)}>
        <span className="flex items-center gap-2">
          {inv.status === 'ENVOYEE' && !inv.paidAt && !inv.paymentMethod && (
            <input
              type="checkbox"
              aria-label={`Sélectionner ${formatInvoiceRef(inv)}`}
              className="h-4 w-4 cursor-pointer accent-brand"
              checked={selection.selected.has(inv)}
              onClick={(event) => event.stopPropagation()}
              onChange={() => selection.toggle(inv)}
            />
          )}
          <span className={inv.reference ? 'text-fg' : 'italic text-muted'}>
            {formatInvoiceRef(inv)}
          </span>
          {inv.archivedAt && <Badge tone="warning">Archivé</Badge>}
        </span>
      </td>

      <td className="px-4 py-2.5 text-fg">{inv.client?.companyName ?? '—'}</td>

      <td className="px-4 py-2.5 text-muted tabular-nums">{inv.issueDate.slice(0, 10)}</td>

      <td
        className={`px-4 py-2.5 tabular-nums whitespace-nowrap ${
          dueLabel.overdue ? 'font-medium text-danger' : 'text-muted'
        }`}
        title={inv.dueDate ? inv.dueDate.slice(0, 10) : undefined}
      >
        {dueLabel.text}
      </td>

      <td className="px-4 py-2.5 text-right tabular-nums text-fg">
        {formatCents(inv.subtotalCents)}
      </td>

      <td className="px-4 py-2.5 text-right tabular-nums font-medium text-fg">
        {formatCents(inv.totalCents)}
      </td>

      <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-col items-start gap-1">
          <Badge tone={INVOICE_STATUS_TONE[inv.status]}>{INVOICE_STATUS_LABEL[inv.status]}</Badge>
          {dueLabel.overdue && <Badge tone="danger">En retard</Badge>}
        </div>
      </td>

      <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-col items-start gap-1">
          <Button variant="secondary" size="sm" onClick={() => onToggleArchive(inv)}>
            {inv.archivedAt ? (
              <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Archive className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {inv.archivedAt ? 'Désarchiver' : 'Archiver'}
          </Button>
          {inv.status === 'ENVOYEE' && (
            <>
              <Button variant="secondary" size="sm" onClick={() => onRecordPayment(inv)}>
                <BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />
                Enregistrer un paiement
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onCancelInvoice(inv)}>
                <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                Annuler la facture
              </Button>
            </>
          )}
          {inv.pendingReminder ? (
            <Button variant="secondary" size="sm" onClick={() => onRowClick(inv.id)}>
              Rappel à vérifier
            </Button>
          ) : showReminder && (
            <Button variant="secondary" size="sm" onClick={() => onSendReminder(inv)}>
              <Bell className="h-3.5 w-3.5" aria-hidden="true" />
              Rappel
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
}
