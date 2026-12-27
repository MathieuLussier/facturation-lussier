import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal } from '@facturation/ui';
import { formatDoubleTripRate, type Project } from '@facturation/core';
import { ApiError } from '../../lib/api';
import { hourlyRateSaveError } from '../../lib/invoice-errors';
import {
  DOUBLE_TRIP_RATE_ERROR,
  getProject,
  HOURLY_RATE_ERROR,
  initializeDoubleTripRate,
  parseDoubleTripRate,
  parseHourlyRate,
  updateProject,
} from '../../lib/projects';

interface ProjectRateDialogProps {
  open: boolean;
  project: Project;
  kind: 'hourly' | 'doubleTrip';
  onCancel: () => void;
  onSaved: (project: Project, message?: string) => void;
}

export function ProjectRateDialog({
  open,
  project,
  kind,
  onCancel,
  onSaved,
}: ProjectRateDialogProps) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [writeResult, setWriteResult] = useState<'saved' | 'conflict' | null>(null);
  const double = kind === 'doubleTrip';
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const close = () => {
    if (saving) return;
    if (!writeResult) {
      setValue('');
      setError('');
    }
    onCancel();
  };

  const saveDoubleTrip = async (bps: number) => {
    // Après une réponse définitive au PATCH, une reprise doit seulement relire le chantier.
    let result = writeResult;
    if (!result) {
      try {
        await initializeDoubleTripRate(project.id, bps);
        result = 'saved';
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        result = 'conflict';
      }
      if (!active.current) return;
      setWriteResult(result);
    }
    const current = await getProject(project.id);
    if (!active.current) return;
    if (current.id !== project.id || current.companyId !== project.companyId) {
      setError('Impossible de vérifier le chantier. Réessayez.');
      return;
    }
    const rate = current.doubleTripRateBps;
    // Le statut du chantier intervient uniquement dans l’initialisation du taux.
    if (
      !current.doubleTripEnabled ||
      (rate == null && (current.archivedAt || current.status !== 'ACTIF'))
    ) {
      onSaved(current, 'Le chantier a changé. Les voyages en double ne sont plus disponibles.');
    } else if (rate == null) {
      setError('Aucun taux confirmé pour ce chantier. Vérifiez le réglage et réessayez.');
    } else {
      const message =
        result === 'conflict' || rate !== bps
          ? 'Le taux du chantier a changé. Taux enregistré'
          : 'Taux de voyage en double enregistré';
      onSaved(current, message + ' à ' + formatDoubleTripRate(rate) + '.');
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const rate = double ? parseDoubleTripRate(value) : parseHourlyRate(value);
    if (rate === null) {
      setError(double ? DOUBLE_TRIP_RATE_ERROR : HOURLY_RATE_ERROR);
      return;
    }

    setSaving(true);
    setError('');
    try {
      if (double) {
        await saveDoubleTrip(rate);
      } else {
        const updated = await updateProject(project.id, { hourlyRateCents: rate });
        if (active.current) onSaved(updated);
      }
    } catch (err) {
      setError(
        double
          ? 'Impossible de confirmer le taux de voyage en double. Réessayez.'
          : hourlyRateSaveError(err),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={double ? 'Ajouter un taux de voyage en double' : 'Ajouter un taux horaire'}
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <p className="text-sm text-muted">{project.name}</p>
        {double && (
          <p className="text-sm">
            Ce taux sera enregistré dans les réglages du chantier. Indiquez une majoration de 0 à
            100 %.
          </p>
        )}
        <Input
          id={double ? 'invoice-double-trip-rate' : 'invoice-project-hourly-rate'}
          label={double ? 'Majoration des voyages en double (%)' : 'Taux horaire ($/h)'}
          inputMode="decimal"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          error={error}
          disabled={saving || writeResult !== null}
          autoFocus
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={close} disabled={saving}>
            {writeResult ? 'Fermer' : 'Annuler'}
          </Button>
          <Button type="submit" disabled={saving} autoFocus={writeResult !== null}>
            {writeResult ? 'Relire le taux' : saving ? 'Enregistrement…' : 'Enregistrer le taux'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
