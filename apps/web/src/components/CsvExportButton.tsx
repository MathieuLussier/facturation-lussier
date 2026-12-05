import { useState } from 'react';
import { Button } from '@facturation/ui';
import { Download } from 'lucide-react';
import { apiFetchBlob } from '../lib/api';
import { useToast } from './Toast';

export function CsvExportButton({
  path,
  fileName,
  label,
  disabled,
  'aria-describedby': describedBy,
}: {
  path: string;
  fileName: string;
  label: string;
  disabled?: boolean;
  'aria-describedby'?: string;
}) {
  const { notify } = useToast();
  const [downloading, setDownloading] = useState(false);

  const download = async (): Promise<void> => {
    setDownloading(true);
    try {
      const blob = await apiFetchBlob(path);
      if (!/^text\/csv(?:;|$)/i.test(blob.type)) throw new Error('Format CSV attendu.');

      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      notify('Le téléchargement CSV a échoué. Réessayez dans un instant.', 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Button
      type="button"
      variant="secondary"
      onClick={() => void download()}
      disabled={disabled || downloading}
      aria-describedby={describedBy}
    >
      <Download className="h-4 w-4" aria-hidden="true" />
      {downloading ? 'Téléchargement…' : label}
    </Button>
  );
}
