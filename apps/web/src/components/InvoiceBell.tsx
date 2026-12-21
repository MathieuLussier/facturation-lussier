import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bell, Clock, TriangleAlert } from 'lucide-react';
import type { InvoiceNotification } from '@facturation/core';
import { apiFetch } from '../lib/api';
import { useApiResource } from '../lib/useApiResource';

const alerts = {
  VERIFY_SEND: { icon: TriangleAlert, label: 'Envoi à vérifier' },
  OVERDUE: { icon: Clock, label: 'En retard' },
};

export function InvoiceBell() {
  const { key } = useLocation();
  const navigate = useNavigate();
  const trigger = useRef<HTMLButtonElement>(null);
  const visitActive = useRef(false);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { data, loading, error, reload } = useApiResource(
    (signal) => apiFetch<InvoiceNotification[]>('/invoices/notifications', { signal }),
    [key],
  );
  const items = loading || error ? null : data;
  const unread = items?.filter((item) => !item.read).length;

  // Une navigation (même un aller-retour) ou un démontage annule seulement la redirection.
  useLayoutEffect(() => {
    return () => {
      visitActive.current = false;
    };
  }, [key]);

  async function visit({ invoiceId, kind }: InvoiceNotification) {
    if (saving) return;
    visitActive.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await apiFetch<void>(`/invoices/${invoiceId}/notifications/${kind}/read`, {
        method: 'PATCH',
      });
      if (!visitActive.current) {
        reload();
        return;
      }
      setOpen(false);
      trigger.current?.focus();
      void navigate(`/invoices/${invoiceId}`);
    } catch {
      setFailed(true);
      reload();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? 'invoice-notifications' : undefined}
        aria-label={unread === undefined ? 'Notifications' : `Notifications · ${unread} non lues`}
        className="flex h-9 min-w-9 items-center justify-center gap-1 rounded-lg hover:bg-surface-2"
        onClick={() => {
          if (!open) {
            setFailed(false);
            reload();
          }
          setOpen(!open);
        }}
      >
        <Bell className="h-5 w-5" aria-hidden="true" />
        {!!unread && (
          <span className="rounded-full bg-brand px-1.5 text-xs text-brand-fg">{unread}</span>
        )}
      </button>
      {open && (
        <section
          id="invoice-notifications"
          aria-label="Avis de facturation"
          className="absolute -right-11 top-full mt-2 max-h-[60vh] w-96 max-w-[calc(100vw-2rem)] overflow-auto rounded-lg border border-border bg-surface p-2 text-sm shadow-lg"
        >
          <h2 className="p-2 font-semibold">Notifications</h2>
          {loading && <p role="status">Chargement…</p>}
          {error && <p role="alert">Avis indisponibles.</p>}
          {failed && !error && <p role="alert">Impossible d’ouvrir cet avis. Réessayez.</p>}
          {items?.length === 0 && <p className="p-2 text-muted">Aucun avis en cours.</p>}
          {items?.map((item) => {
            const { icon: Icon, label } = alerts[item.kind];
            return (
              <button
                key={`${item.invoiceId}:${item.kind}`}
                type="button"
                aria-disabled={saving}
                className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-surface-2"
                onClick={() => void visit(item)}
              >
                <Icon className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  Facture {item.reference} · {label}
                  <span className="block text-xs text-muted">{item.read ? 'Lu' : 'Non lu'}</span>
                </span>
              </button>
            );
          })}
        </section>
      )}
    </div>
  );
}
