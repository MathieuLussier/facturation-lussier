import { type FormEvent, useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import type { Project } from '@facturation/core';
import { hourlyRateSaveError } from '../../lib/invoice-errors';
import { HOURLY_RATE_ERROR, parseHourlyRate, updateProject } from '../../lib/projects';

interface ProjectHourlyRateDialogProps {
  project: Project;
  onCancel: () => void;
  onSaved: (project: Project) => void;
}

export function ProjectHourlyRateDialog({ project, onCancel, onSaved }: ProjectHourlyRateDialogProps) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const close = () => {
    if (!saving) onCancel();
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const hourlyRateCents = parseHourlyRate(value);
    if (hourlyRateCents === null) {
      setError(HOURLY_RATE_ERROR);
      return;
    }

    setSaving(true);
    setError('');
    try {
      onSaved(await updateProject(project.id, { hourlyRateCents }));
    } catch (err) {
      setError(hourlyRateSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={close} title="Ajouter un taux horaire">
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <p className="text-sm text-muted">{project.name}</p>
        <Input
          id="invoice-project-hourly-rate"
          label="Taux horaire ($/h)"
          inputMode="decimal"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          error={error}
          disabled={saving}
          autoFocus
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={close} disabled={saving}>
            Annuler
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? 'Enregistrement…' : 'Enregistrer le taux'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
