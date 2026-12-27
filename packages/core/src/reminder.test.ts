import { describe, expect, it } from 'vitest';
import { formatCents, type Invoice } from './invoice';
import { reminderError, reminderTemplate, renderReminder } from './reminder';

const invoice = {
  number: 42,
  reference: 'FAC-42',
  dueDate: '2026-01-12T00:00:00.000Z',
  totalCents: 123456,
  client: { companyName: 'Nom <&> $&' } as Invoice['client'],
};

describe('Modèle de rappel', () => {
  it('préserve le texte historique avec ou sans échéance ni profil', () => {
    const { subject, body } = renderReminder(invoice, null);
    expect(subject).toBe('Rappel — Facture FAC-42');
    expect(body).toContain("d'un montant de " + formatCents(123456));
    expect(body).toContain(' (échéance : 2026-01-12).');
    const legacy = renderReminder({ ...invoice, reference: null, dueDate: null });
    expect(legacy.subject).toBe('Rappel — Facture #42');
    expect(legacy.body).toContain('règlement.');
    expect(reminderError(legacy, 'final')).toBeNull();
  });

  it('remplace toutes les occurrences en texte simple sans interpréter les valeurs', () => {
    const template = {
      reminderSubject: '{{nom_client}} {{numero_facture}} {{numero_facture}}',
      reminderBody: '{{date_echeance}} · {{solde_restant}}',
    };
    expect(reminderError(reminderTemplate(template), 'template')).toBeNull();
    expect(renderReminder(invoice, template)).toEqual({
      subject: 'Nom <&> $& FAC-42 FAC-42',
      body: '2026-01-12 · ' + formatCents(123456),
    });
    const nested = renderReminder(
      {
        ...invoice,
        client: { ...invoice.client!, companyName: '{{numero_facture}}' },
      },
      template,
    );
    expect(nested.subject).toBe('{{numero_facture}} FAC-42 FAC-42');
    expect(reminderError(nested, 'final')).toMatch(/Variable/);
  });

  it.each([
    '{{constructor}}',
    '{{ nom_client }}',
    '{{NOM_CLIENT}}',
    '{{x',
    'x}}',
    '{{{nom_client}}}',
    '{{1+1}}',
  ])('refuse le jeton %s dans le modèle comme dans le message final', (text) => {
    for (const stage of ['template', 'final'] as const) {
      expect(reminderError({ subject: text, body: 'ok' }, stage)).toMatch(/Variable/);
      expect(reminderError({ subject: 'ok', body: text }, stage)).toMatch(/Variable/);
    }
  });

  it('bloque les valeurs manquantes utilisées jusqu’à correction du message', () => {
    const message = renderReminder(
      { ...invoice, client: undefined, dueDate: null },
      {
        reminderSubject: 'Objet',
        reminderBody: '{{nom_client}} {{date_echeance}}',
      },
    );
    expect(reminderError(message, 'final')).toMatch(/manquante/);
    expect(reminderError({ ...message, body: 'Texte relu' }, 'final')).toBeNull();
  });

  it('revérifie les longueurs après substitution et bloque les champs vides et objets multilignes', () => {
    const message = renderReminder(invoice, {
      reminderSubject: 'x'.repeat(250) + '{{nom_client}}',
    });
    expect(reminderError(message, 'final')).toMatch(/255/);
    expect(reminderError({ subject: 'x\ny', body: 'ok' }, 'template')).toMatch(/ligne/);
    expect(reminderError({ subject: 'ok', body: ' ' }, 'final')).toMatch(/Renseignez/);
  });
});
