import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Input } from '@facturation/ui';
import type { BillingContactOption } from '@facturation/core';
import { listBillingContactOptions } from '../../lib/contacts';

interface Props {
  companyId: string;
  selected: BillingContactOption[];
  onToggle: (contact: BillingContactOption) => void;
  disabled: boolean;
}

export function ProjectBillingContacts(props: Props) {
  const { selected, onToggle, disabled } = props;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const menuId = useId();
  const query = search.trim();

  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend className="mb-2 text-sm font-medium text-fg">Contacts de facturation</legend>
      {selected.length > 0 && (
        <ul aria-label="Contacts sélectionnés" className="flex flex-wrap gap-2">
          {selected.map((contact) => (
            <li key={contact.id}>
              <button
                type="button"
                aria-label={`Retirer ${contact.name}`}
                onClick={() => onToggle(contact)}
                className="rounded-md border border-border bg-surface-2 px-2 py-1 text-sm text-fg focus-visible:ring-2 focus-visible:ring-brand"
              >
                {contact.name} <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          setOpen(!open);
          setSearch('');
        }}
      >
        Choisir les contacts
      </Button>
      {open && (
        <div id={menuId} className="space-y-2 rounded-lg border border-border p-2">
          <Input
            id={`${menuId}-search`}
            label="Rechercher un contact"
            type="search"
            value={search}
            maxLength={255}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault();
            }}
          />
          <BillingContactResults
            key={JSON.stringify([props.companyId, query])}
            {...props}
            query={query}
          />
        </div>
      )}
    </fieldset>
  );
}

function BillingContactResults({
  companyId,
  selected,
  onToggle,
  query,
}: Props & { query: string }) {
  const [items, setItems] = useState<BillingContactOption[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const request = useRef<AbortController | null>(null);

  const load = useCallback(
    async (cursor: string | null) => {
      if (request.current) return;
      const controller = new AbortController();
      request.current = controller;
      setStatus('loading');
      try {
        const page = await listBillingContactOptions(companyId, query, cursor, controller.signal);
        if (controller.signal.aborted) return;
        setItems((previous) => {
          const contacts = new Map(previous.map((contact) => [contact.id, contact]));
          for (const contact of page.items) contacts.set(contact.id, contact);
          return [...contacts.values()];
        });
        setNextCursor(page.nextCursor);
        setStatus('ready');
      } catch {
        if (!controller.signal.aborted) setStatus('error');
      } finally {
        if (request.current === controller) request.current = null;
      }
    },
    [companyId, query],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void load(null), query ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [load, query]);

  return (
    <>
      {items.length > 0 && (
        <ul
          aria-label="Résultats de recherche"
          className="max-h-40 overflow-y-auto overscroll-contain"
          onScroll={(event) => {
            const list = event.currentTarget;
            if (
              status === 'ready' &&
              nextCursor &&
              list.scrollHeight - list.scrollTop - list.clientHeight <= 8
            ) {
              void load(nextCursor);
            }
          }}
        >
          {items.map((contact) => (
            <li key={contact.id}>
              <label className="flex min-h-9 cursor-pointer items-center gap-2 px-1 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={selected.some(({ id }) => id === contact.id)}
                  onChange={() => onToggle(contact)}
                  className="h-4 w-4 shrink-0 rounded border-border accent-brand"
                />
                <span className="min-w-0 break-words">
                  {contact.name}
                  {contact.title && <span className="ml-1 text-muted">— {contact.title}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {status === 'loading' && (
        <p role="status" className="text-sm text-muted">
          Chargement des contacts…
        </p>
      )}
      {status === 'error' && (
        <div className="space-y-1">
          <p role="alert" className="text-sm text-danger">
            Impossible de charger les contacts.
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={() => void load(nextCursor)}>
            Réessayer
          </Button>
        </div>
      )}
      {status === 'ready' && items.length === 0 && (
        <p role="status" className="text-sm text-muted">
          Aucun contact de facturation trouvé.
        </p>
      )}
      {status === 'ready' && nextCursor && (
        <Button type="button" variant="secondary" size="sm" onClick={() => void load(nextCursor)}>
          Afficher plus de contacts
        </Button>
      )}
    </>
  );
}
