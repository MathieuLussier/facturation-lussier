import { type FormEvent, useState } from 'react';
import { Badge, Button, Card, Input, Modal, type BadgeTone } from '@facturation/ui';
import type {
  BillingContactOption,
  CreateProjectRequest,
  Project,
  ProjectStatus,
} from '@facturation/core';
import { doubleTripRateOn, formatDoubleTripRate, quebecCivilDay } from '@facturation/core';
import { ApiError } from '../../lib/api';
import {
  DOUBLE_TRIP_RATE_ERROR,
  HOURLY_RATE_ERROR,
  parseDoubleTripRate,
  archiveProject,
  createProject,
  deleteProject,
  parseHourlyRate,
  unarchiveProject,
  updateProject,
} from '../../lib/projects';
import { centsToInput } from '../../lib/invoices';
import { PaymentTermField } from './PaymentTermField';
import { useToast } from '../../components/Toast';
import { useConfirm } from '../../components/Confirm';
import { ProjectBillingContacts } from './ProjectBillingContacts';

interface ProjectFields {
  name: string;
  status: ProjectStatus;
  notes: string;
  paymentTermDays: number | null;
  hourlyRate: string;
  doubleTripEnabled: boolean;
  doubleTripRate: string;
  effectiveFrom: string;
  billingContacts: BillingContactOption[];
}

const EMPTY_PROJECT: ProjectFields = {
  name: '',
  status: 'ACTIF',
  notes: '',
  paymentTermDays: null,
  hourlyRate: '',
  doubleTripEnabled: false,
  doubleTripRate: '',
  effectiveFrom: '',
  billingContacts: [],
};

function latestRate(project: Project) {
  return project.doubleTripRateChanges?.at(-1)?.rateBps ?? project.doubleTripRateBps;
}

function RateHistory({ project }: { project: Project }) {
  if (project.doubleTripRateBps == null) return null;
  const today = quebecCivilDay(new Date()).toISOString().slice(0, 10);
  const current = doubleTripRateOn(project, today);
  return (
    <div className="space-y-1 text-sm">
      {current != null && (
        <p>Majoration de {formatDoubleTripRate(current)} aujourd’hui au Québec</p>
      )}
      <p>Taux de départ de {formatDoubleTripRate(project.doubleTripRateBps)} sans date connue</p>
      {project.doubleTripRateChanges?.map(({ effectiveFrom, rateBps }) => (
        <p key={effectiveFrom}>
          {formatDoubleTripRate(rateBps)} dès le {effectiveFrom}
        </p>
      ))}
    </div>
  );
}

const STATUS_LABEL: Record<ProjectStatus, string> = { ACTIF: 'Actif', TERMINE: 'Terminé' };
const statusTone = (s: ProjectStatus): BadgeTone => (s === 'ACTIF' ? 'brand' : 'neutral');

interface ProjectsTabProps {
  companyId: string;
  projects: Project[];
  showArchived: boolean;
  onToggleArchived: () => void;
  onRefresh: () => void;
}

export function ProjectsTab({
  companyId,
  projects,
  showArchived,
  onToggleArchived,
  onRefresh,
}: ProjectsTabProps) {
  const { notify } = useToast();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [fields, setFields] = useState<ProjectFields>(EMPTY_PROJECT);
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const refreshed = projects.find((p) => p.id === editingProject?.id);
  const stale = refreshed && refreshed.updatedAt !== editingProject?.updatedAt;
  const knownRate = editingProject ? latestRate(editingProject) : null;
  const changingRate =
    fields.doubleTripEnabled &&
    knownRate != null &&
    parseDoubleTripRate(fields.doubleTripRate) !== knownRate;

  const openCreate = () => {
    setEditingProject(null);
    setFields(EMPTY_PROJECT);
    setFormError('');
    setOpen(true);
  };

  const openEdit = (p: Project) => {
    setEditingProject(p);
    const rate = latestRate(p);
    setFields({
      name: p.name,
      status: p.status,
      notes: p.notes ?? '',
      paymentTermDays: p.paymentTermDays ?? null,
      hourlyRate: p.hourlyRateCents === null ? '' : centsToInput(p.hourlyRateCents),
      doubleTripEnabled: p.doubleTripEnabled,
      doubleTripRate: rate == null ? '' : String(rate / 100).replace('.', ','),
      effectiveFrom: '',
      billingContacts: p.billingContacts,
    });
    setFormError('');
    setOpen(true);
  };

  const toggleContact = (contact: BillingContactOption) =>
    setFields((prev) => ({
      ...prev,
      billingContacts: prev.billingContacts.some(({ id }) => id === contact.id)
        ? prev.billingContacts.filter(({ id }) => id !== contact.id)
        : [...prev.billingContacts, contact],
    }));

  const submit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (stale) return;
    if (!fields.name.trim()) {
      setFormError('Le nom du projet est requis.');
      return;
    }
    const hourlyRateCents = parseHourlyRate(fields.hourlyRate);
    if (fields.hourlyRate.trim() && hourlyRateCents === null) {
      setFormError(HOURLY_RATE_ERROR);
      return;
    }
    const rate = fields.doubleTripEnabled ? fields.doubleTripRate.trim() : '';
    const doubleTripRateBps = parseDoubleTripRate(rate);
    if (rate && doubleTripRateBps === null) {
      setFormError(DOUBLE_TRIP_RATE_ERROR);
      return;
    }
    if (changingRate && (doubleTripRateBps === null || !fields.effectiveFrom)) {
      setFormError('Indiquez le nouveau pourcentage et sa date d’effet.');
      return;
    }
    setSubmitting(true);
    setFormError('');
    try {
      const trim = (v: string): string | null => (v.trim() ? v.trim() : null);
      const payload: CreateProjectRequest = {
        companyId,
        name: fields.name.trim(),
        status: fields.status,
        notes: trim(fields.notes),
        ...(fields.paymentTermDays !== (editingProject?.paymentTermDays ?? null) && {
          paymentTermDays: fields.paymentTermDays,
        }),
        ...(hourlyRateCents !== editingProject?.hourlyRateCents ? { hourlyRateCents } : {}),
        ...(fields.doubleTripEnabled !== editingProject?.doubleTripEnabled && {
          doubleTripEnabled: fields.doubleTripEnabled,
        }),
        ...(fields.doubleTripEnabled &&
          doubleTripRateBps !== knownRate && {
            doubleTripRateBps,
          }),
        billingContactIds: fields.billingContacts.map(({ id }) => id),
      };
      if (editingProject) {
        const { companyId: _cid, billingContactIds, name, status, notes, ...updatePayload } = payload;
        const originalIds = editingProject.billingContacts.map(({ id }) => id);
        const contactsChanged =
          originalIds.length !== billingContactIds.length ||
          originalIds.some((id) => !billingContactIds.includes(id));
        await updateProject(editingProject.id, {
          ...updatePayload,
          ...(fields.name !== editingProject.name && { name }),
          ...(status !== editingProject.status && { status }),
          ...(fields.notes !== (editingProject.notes ?? '') && { notes }),
          ...(changingRate && { doubleTripEffectiveFrom: fields.effectiveFrom }),
          ...((updatePayload.doubleTripEnabled !== undefined ||
            updatePayload.doubleTripRateBps !== undefined) && {
            expectedUpdatedAt: editingProject.updatedAt,
          }),
          ...(contactsChanged ? { billingContactIds } : {}),
        });
      } else {
        await createProject(payload);
      }
      setOpen(false);
      onRefresh();
      notify(editingProject ? 'Projet mis à jour' : 'Projet créé', 'success');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) onRefresh();
      setFormError(err instanceof ApiError ? err.message : "Erreur lors de l'enregistrement.");
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (p: Project): Promise<void> => {
    const ok = await confirm({
      message: `Supprimer le projet « ${p.name} » ?`,
      tone: 'danger',
      confirmLabel: 'Supprimer',
    });
    if (!ok) return;
    try {
      await deleteProject(p.id);
      onRefresh();
      notify('Projet supprimé', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur lors de la suppression.', 'error');
    }
  };

  const archive = async (p: Project): Promise<void> => {
    try {
      await archiveProject(p.id);
      onRefresh();
      notify('Projet archivé', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : "Erreur lors de l'archivage.", 'error');
    }
  };

  const unarchive = async (p: Project): Promise<void> => {
    try {
      await unarchiveProject(p.id);
      onRefresh();
      notify('Projet désarchivé', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur lors du désarchivage.', 'error');
    }
  };

  return (
    <>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <p className="text-sm text-muted">{projects.length} projet(s)</p>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-muted select-none">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={onToggleArchived}
              className="h-4 w-4 rounded border-border accent-brand"
            />
            Afficher les archivés
          </label>
        </div>
        <Button size="sm" onClick={openCreate}>
          Nouveau projet
        </Button>
      </div>

      <Card className="mt-3">
        {projects.length === 0 ? (
          <div className="py-12 text-center">
            <p className="mb-4 text-sm text-muted">Aucun projet pour cette entreprise.</p>
            <Button onClick={openCreate}>Ajouter le premier projet</Button>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {projects.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-fg">{p.name}</span>
                    <Badge tone={statusTone(p.status)}>{STATUS_LABEL[p.status]}</Badge>
                    {p.archivedAt && <Badge tone="warning">Archivé</Badge>}
                  </div>
                  <p className="text-muted">
                    {p.paymentTermDays ? `Net ${p.paymentTermDays} jours` : 'Délai du client'}
                  </p>
                  {p.billingContacts.length > 0 && (
                    <p className="truncate text-muted">
                      {p.billingContacts.map((c) => c.name).join(', ')}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => openEdit(p)}>
                    Modifier
                  </Button>
                  {p.archivedAt ? (
                    <Button variant="secondary" size="sm" onClick={() => void unarchive(p)}>
                      Désarchiver
                    </Button>
                  ) : (
                    <Button variant="secondary" size="sm" onClick={() => void archive(p)}>
                      Archiver
                    </Button>
                  )}
                  {p.deletable === true && (
                    <Button variant="danger" size="sm" onClick={() => void remove(p)}>
                      Supprimer
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal
        open={open}
        onClose={() => !submitting && setOpen(false)}
        title={editingProject ? 'Modifier le projet' : 'Nouveau projet'}
      >
        {formError && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger"
          >
            {formError}
          </div>
        )}
        <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          <Input
            id="project-name"
            label="Nom *"
            value={fields.name}
            onChange={(e) => setFields((prev) => ({ ...prev, name: e.target.value }))}
            disabled={submitting}
          />
          <Input
            id="project-hourly-rate"
            label="Taux horaire ($/h)"
            inputMode="decimal"
            value={fields.hourlyRate}
            onChange={(e) => setFields((prev) => ({ ...prev, hourlyRate: e.target.value }))}
            disabled={submitting}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={fields.doubleTripEnabled}
              disabled={submitting}
              onChange={(e) => setFields({ ...fields, doubleTripEnabled: e.target.checked })}
            />
            Le chantier paie les voyages en double
          </label>
          {stale && (
            <p role="status">
              Le chantier a changé. Annulez puis rouvrez le projet pour modifier le réglage relu.
            </p>
          )}
          {fields.doubleTripEnabled && editingProject && (
            <RateHistory project={refreshed ?? editingProject} />
          )}
          {fields.doubleTripEnabled && (
            <Input
              id="project-double-trip-rate"
              label="Majoration pour voyage en double (%)"
              inputMode="decimal"
              placeholder="Taux inconnu"
              value={fields.doubleTripRate}
              onChange={(e) => setFields({ ...fields, doubleTripRate: e.target.value })}
              disabled={submitting}
            />
          )}
          {changingRate && (
            <Input
              id="project-double-trip-effective-from"
              label="Date d’effet du nouveau taux (travaux dès ce jour) *"
              type="date"
              required
              value={fields.effectiveFrom}
              onChange={(e) => setFields({ ...fields, effectiveFrom: e.target.value })}
              disabled={submitting}
            />
          )}
          <PaymentTermField
            value={fields.paymentTermDays}
            onChange={(paymentTermDays) => setFields({ ...fields, paymentTermDays })}
            fallback="Utiliser le délai du client"
            disabled={submitting}
          />
          <div className="flex flex-col gap-1">
            <label htmlFor="project-status" className="text-sm font-medium text-fg">
              Statut
            </label>
            <select
              id="project-status"
              value={fields.status}
              onChange={(e) =>
                setFields((prev) => ({ ...prev, status: e.target.value as ProjectStatus }))
              }
              disabled={submitting}
              className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
            >
              <option value="ACTIF">Actif</option>
              <option value="TERMINE">Terminé</option>
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="project-notes" className="text-sm font-medium text-fg">
              Notes
            </label>
            <textarea
              id="project-notes"
              value={fields.notes}
              onChange={(e) => setFields((prev) => ({ ...prev, notes: e.target.value }))}
              disabled={submitting}
              rows={3}
              className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
            />
          </div>
          <ProjectBillingContacts
            companyId={companyId}
            selected={fields.billingContacts}
            onToggle={toggleContact}
            disabled={submitting}
          />
          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setOpen(false)}
              disabled={submitting}
            >
              Annuler
            </Button>
            <Button type="submit" disabled={submitting || stale}>
              {submitting ? 'Enregistrement…' : 'Enregistrer'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
