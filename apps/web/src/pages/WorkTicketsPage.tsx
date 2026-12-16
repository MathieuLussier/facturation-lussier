import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { formatInvoiceRef, type WorkTicketResult } from '@facturation/core';
import { Button, Input } from '@facturation/ui';
import { AttachmentPreviewDialog } from '../components/AttachmentPreviewDialog';
import { apiFetch } from '../lib/api';
import { fetchInvoiceAttachmentBlob } from '../lib/invoices';

export function WorkTicketsPage() {
  const [mode, setMode] = useState('number');
  const [value, setValue] = useState('');
  const [rows, setRows] = useState<WorkTicketResult[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ fileName: string; load: () => Promise<Blob> }>();

  async function search(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setRows(undefined);
    setError('');
    try {
      const params = new URLSearchParams({ [mode]: value.trim() });
      setRows(await apiFetch<WorkTicketResult[]>('/invoices/work-tickets?' + params));
    } catch {
      setError('Impossible de charger les bons de travail. Réessayez.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="space-y-5">
      <h1 className="text-2xl font-semibold">Bons de travail</h1>
      <form onSubmit={search} className="flex flex-wrap items-end gap-3">
        <label>
          Rechercher par
          <select
            className="block rounded border border-border bg-surface p-2"
            value={mode}
            disabled={loading}
            onChange={(e) => {
              setMode(e.target.value);
              setValue('');
              setRows(undefined);
              setError('');
            }}
          >
            <option value="number">Numéro du bon</option>
            <option value="workDate">Date des travaux</option>
          </select>
        </label>
        <Input
          id="work-ticket-search"
          label={mode === 'number' ? 'Numéro exact' : 'Date des travaux'}
          required
          maxLength={100}
          type={mode === 'number' ? 'text' : 'date'}
          value={value}
          disabled={loading}
          onChange={(e) => {
            setValue(e.target.value);
            setRows(undefined);
            setError('');
          }}
        />
        <Button type="submit" disabled={loading || !value.trim()}>
          Rechercher
        </Button>
      </form>
      {loading && <p role="status">Recherche en cours…</p>}
      {error && <p role="alert">{error}</p>}
      {rows?.length === 0 && <p role="status">Aucun bon trouvé.</p>}
      {!!rows?.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                {[
                  'Numéro',
                  'Camion ou plaque',
                  'Chantier',
                  'Date des travaux',
                  'Facture',
                  'Scan',
                ].map((h) => (
                  <th scope="col" className="p-2" key={h}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const attachment = row.attachment;
                return (
                  <tr key={row.id} className="border-t border-border">
                    <td className="p-2">{row.number ?? 'Numéro non renseigné'}</td>
                    <td className="p-2">{row.truck}</td>
                    <td className="p-2">{row.project ?? '—'}</td>
                    <td className="p-2">
                      <time dateTime={row.workDate}>{row.workDate}</time>
                    </td>
                    <td className="p-2">
                      <Link className="text-brand underline" to={'/invoices/' + row.invoiceId}>
                        {formatInvoiceRef(row)}
                      </Link>
                    </td>
                    <td className="p-2">
                      {attachment ? (
                        <Button
                          onClick={() =>
                            setPreview({
                              fileName: attachment.fileName,
                              load: () => fetchInvoiceAttachmentBlob(row.invoiceId, attachment.id),
                            })
                          }
                        >
                          Ouvrir le scan
                        </Button>
                      ) : (
                        'Scan manquant'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {preview && <AttachmentPreviewDialog {...preview} onClose={() => setPreview(undefined)} />}
    </section>
  );
}
