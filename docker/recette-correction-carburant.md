# Correction du carburant après envoi (#244)

Sur `dev` à `04114ce8d10c21333baffc7ce08734f18ec54a4c`, les [taux (#234)](recette-taux.md) et [l’échéance du premier envoi (#243)](recette-echeance-reservation.md) fonctionnent ensemble. [InvoicesService.correctFuel](../apps/api/src/invoices/invoices.service.ts) met ensuite à jour les totaux, la surcharge de chaque ligne du jour et le taux journalier dans une transaction. Seul le droit de modifier `public.invoice_lines."fuelAmountCents"` manquait aux deux rôles API.

## Comparaison sur bases jetables

Deux conteneurs PostgreSQL 16.16 distincts avec volumes temporaires en mémoire. Avant connexion, garde [#49](../README.md#tester-lapplication-avec-postgresql) sur les deux URL identiques du rôle et de la base `facturation_test_reset`, contrôle de l’identifiant du conteneur, de sa publication sur 127.0.0.1, du PID, du répertoire, du port et du socket PostgreSQL. Les suites ordinaires utilisent la base de test dédiée. Pour la recette Docker, chaque script de rôles impose sa propre base dans le conteneur. Les 42 migrations SQL puis les droits du profil ont été appliqués par le propriétaire des tables.

| Profil fictif | Base / port                    | Propriétaire             | Session API directe  | Fuseau SQL      |
| ------------- | ------------------------------ | ------------------------ | -------------------- | --------------- |
| Staging       | facturation_demo / 56641       | facturation_demo_migrate | facturation_demo_app | America/Toronto |
| Production    | facturation_production / 56642 | facturation_prod_migrate | facturation_prod_app | UTC             |

Contrôle par Prisma de la base, du port interne, du fuseau, du propriétaire de `invoice_lines` et de `current_user = session_user`. Comparaison triée des lignes de `information_schema.column_privileges` du schéma public sous chaque propriétaire. Seul écart après application du script versionné complet, sans ajout temporaire, pour le rôle API correspondant : `invoice_lines | fuelAmountCents | UPDATE | is_grantable = NO`.

| Droits et parcours                 | Référence sur chaque profil | Premier envoi | Correction / retrait / ressaisie |
| ---------------------------------- | --------------------------- | ------------- | -------------------------------- |
| Dev avant modification             | FAC-2026-0001               | 201           | 500                              |
| Script corrigé, interface Chromium | FAC-2026-0002               | 201           | 200 / 200 / 200                  |
| Script corrigé, API directe        | FAC-2026-0004               | 201           | 200 / 200 / 200                  |
| Après retrait du seul droit ajouté | FAC-2026-0005               | 201           | 500                              |

Dans les deux cas de 500, PostgreSQL refuse `UPDATE "public"."invoice_lines" SET "fuelAmountCents" = $1 … RETURNING … "id"` (42501). Après annulation, la fiche relue est identique à celle du premier envoi. Pour le retour arrière fictif, chaque propriétaire a révoqué uniquement UPDATE de cette colonne pour son rôle API. Rejouer l’ancien script seul laisserait le droit en place. Zéro écart avec l’inventaire initial après retrait, factures corrigées toujours lisibles à 84 047 cents.

## Parcours combiné sans droits temporaires

1. API Nest compilée, validations et gardes actives, compte administrateur fictif et connexion par `POST /auth/login`. Remplacer le transport Nodemailer en mémoire avant le chargement de l’application. Créer un client et un chantier à 100 $/h, voyage en double à 20 %, puis enregistrer les changements à 25 % le 17 et 30 % le 18 décembre 2026.
2. Créer le brouillon du 19 décembre, échéance du 18 janvier 2027, Net 30. Du 16 au 18 décembre, un camion différent par jour, deux heures de service et une heure de voyage en double par ligne. Carburant à 18 % puis 12 % les deux premiers jours, total de 84 507 cents. Téléverser trois bons PDF distincts et les associer aux lignes dans le brouillon en passant le premier taux à 20 %.
3. Le 1er janvier, lire `GET /invoices/:id/first-send-pdf`, transmettre version, échéance, date de modification et identifiants des pièces à `POST /invoices/:id/send`. Contrôler le PDF accepté en mémoire et les trois bons. L’aperçu, le PDF remis et la fiche indiquent le **31 janvier 2027**.
4. Dans la fiche, choisir **Action → Corriger la surcharge carburant**, sélectionner le 16 décembre, vérifier le sous-total proposé, enregistrer et recharger à chaque étape. Vérifier les requêtes `PATCH /invoices/:id/fuel` du navigateur puis refaire le parcours par HTTP sur une autre facture avec la version relue à chaque étape.

| Taux du 16 | Surcharge du 16 en cents | Sous-total |   TPS |   TVQ | Total en cents |
| ---------- | -----------------------: | ---------: | ----: | ----: | -------------: |
| 20 %       |                    4 000 |     73 900 | 3 695 | 7 372 |         84 967 |
| 15 %       |                    3 000 |     72 900 | 3 645 | 7 272 |         83 817 |
| 0 %        |                  retirée |     69 900 | 3 495 | 6 973 |         80 368 |
| 16 %       |                    3 200 |     73 100 | 3 655 | 7 292 |         84 047 |

Après chaque relecture, seul le carburant du 16 change sur les lignes. Le 17 reste à 12 % et les voyages restent à 2 000, 2 500 et 3 000 cents. Contrôle du PDF courant avec `pdftotext`, des trois bons téléchargés octet pour octet et de leurs associations. Référence, dates, statut `ENVOYEE`, absence de paiement, unique transition depuis `BROUILLON` et trace SQL complète inchangés. La réservation du premier envoi est supprimée. La trace `SUCCEEDED` conserve instant, rang, destinataire, objet et dernier total accepté de 84 967 cents. Une seule remise par facture du tableau.

## Refus et limites

- Correction sur brouillon ou version périmée refusée (409), taux négatif refusé (400). Après chaque modification, rappel refusé (400, `INVOICE_REMINDER_INELIGIBLE`). Dans Chromium le bouton d’envoi du rappel est désactivé et le message exige le renvoi corrigé. Ancien aperçu de renvoi refusé (409, `INVOICE_RESEND_PREVIEW_STALE`), nouvel aperçu à 84 047 cents. Aucune remise automatique.
- **Incident distinct, non corrigé ici.** Sur une facture indépendante (0003), le renvoi explicite avec aperçu à jour après correction à 15 % est accepté en mémoire puis retourne 503 (`INVOICE_RESEND_ACCEPTANCE_NOT_SAVED`) sur les deux profils. Refus 42501 sur la réservation. La trace reste celle du premier envoi. Aucun nouvel essai, aucune extension de droits. Le renvoi corrigé complet reste à qualifier séparément.
- Aucun scénario de récupération d’un rappel accepté sans trace (#169), de PDF modifié à montant identique (#220) ou de rattachement après émission (#247). Aucun SMTP réel, serveur existant ou déploiement.

## Contrôle continu

Le job `build-test` exécute déjà `bash scripts/test-rate-grants.sh` avec la garde #49 et les binaires PostgreSQL dans le PATH. Le [test SQL des taux](../scripts/test-rate-grants.sql) échoue sur les anciens droits et après retrait. Il vérifie le propriétaire, l’absence d’UPDATE global et de délégation, les droits du seed et le droit effectif sur chaque colonne de ligne. L’écriture ciblée sans ligne passe. Les cinq refus 42501 supplémentaires couvrent `workAttachmentId`, `amountCents`, `workDate`, TRUNCATE et ALTER TABLE. Avec les onze refus des taux et les cinq des réservations, on obtient 21 refus par rôle.

La recette HTTP et Chromium ci-dessus est distincte du contrôle SQL. Les suites existantes [périodes de travail](../apps/api/src/invoices/invoice-work-period.e2e.spec.ts), [envoi](../apps/api/src/invoices/invoice-mailing.e2e.spec.ts), [fiche](../apps/web/src/pages/InvoiceDetailPage.test.tsx) et [correction du jeudi](../e2e/tests/invoice-work-tickets.e2e.ts) complètent la couverture sur leurs fixtures habituelles.
