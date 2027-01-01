# Premier envoi sous les rôles Docker (#243)

Base `dev` à `20e44f250db141a86548f9e75b7806fd8ef96c57`, après [#234 et sa comparaison des droits](recette-taux.md#comparaison-sur-les-deux-profils). Le premier envoi aboutit sur les deux profils avec les seuls scripts de ce lot. La correction du carburant après émission reste bloquée par #244.

## Droit et contrôle continu

[InvoiceMailingService.persistAcceptance](../apps/api/src/invoices/invoice-mailing.service.ts) écrit dans le même UPDATE le rang, l’échéance du PDF, l’instant, les destinataires et l’objet acceptés. Il manquait uniquement `UPDATE ("firstSendDueDate")` sur `public.invoice_email_reservations`. Comparaison triée de `information_schema.column_privileges` du schéma public sous chaque propriétaire avant et après application du script du profil, puis après retrait. Une ligne ajoutée par profil, avec `is_grantable = NO`, puis zéro écart.

Depuis la racine avec [la garde #49](../README.md#tester-lapplication-avec-postgresql) satisfaite et les binaires PostgreSQL dans le PATH, lancer `bash scripts/test-rate-grants.sh`. Le job `build-test` de #234 lance déjà cette commande. Sur chaque cluster neuf sans TCP, la session API conserve les 11 refus des taux puis exécute [le contrôle des réservations](test-invoice-email-grants.sql).

- L’ancienne liste de sept colonnes échoue au contrôle mis à jour sur chaque profil. La liste exacte attendue reprend ces sept colonnes et ajoute l’échéance. L’écriture de la preuve avec RETURNING est exécutée sans ligne cible.
- Cinq refus SQLSTATE 42501 supplémentaires par rôle couvrent UPDATE de `invoiceId`, `token` et `resendDueDate`, TRUNCATE et ALTER TABLE. Le contrôle vérifie le propriétaire distinct, l’absence d’UPDATE global, de délégation, de REFERENCES, de TRIGGER et de tout accès du seed de démo. Aucun changement de rôle, schéma ou migration.

## Recette HTTP distincte de la CI SQL

Deux conteneurs PostgreSQL 16.16 neufs, données en mémoire temporaire. Avant connexion, validation par `scripts/check-test-database.cjs` des deux URL identiques visant la base et le rôle `facturation_test_reset` sur boucle locale. Attestation hors ligne de l’identifiant du conteneur créé, du port publié sur 127.0.0.1, du processus PostgreSQL, du répertoire privé, du port et du socket dans `postmaster.pid`. Les tests Jest utilisent la base dédiée. Pour le parcours Docker, préparer dans chaque conteneur la base distincte imposée par `*-roles.sql`, puis exécuter les 42 migrations SQL dans l’ordre et les droits du profil sous son propriétaire de tables.

| Profil fictif | Base / port                    | Propriétaire des tables  | Session API vérifiée | Fuseau SQL      |
| ------------- | ------------------------------ | ------------------------ | -------------------- | --------------- |
| Staging       | facturation_demo / 56541       | facturation_demo_migrate | facturation_demo_app | America/Toronto |
| Production    | facturation_production / 56542 | facturation_prod_migrate | facturation_prod_app | UTC             |

API Nest compilée, Node en UTC, Prisma connecté directement sous le rôle applicatif, contrôle de `current_user = session_user`, de la base, du port, du propriétaire et du fuseau. Compte administrateur fictif créé par la fixture sous ce même rôle SQL. Connexion par `POST /auth/login`, validations et gardes actives. Le transport Nodemailer est remplacé en mémoire avant de charger l’application.

1. Créer par HTTP un client, son chantier à 100 $/h et un brouillon indépendant par scénario. Deux heures le 16 décembre 2026, carburant à 20 %, total de 27 594 cents. Émission le 19 décembre, échéance initiale le 18 janvier 2027, Net 30. Téléverser un bon PDF fictif.
2. Fixer l’horloge Node au 1er janvier 2027 à 04 h 59 UTC (31 décembre à 23 h 59 à Montréal). Lire `GET /invoices/:id/first-send-pdf`, transmettre sa version et son échéance avec le bon à `POST /invoices/:id/send`. Le transport capture la facture et le bon puis confirme à 05 h 01 UTC, après minuit local.
3. Lire les octets PDF avec `pdftotext`. L’aperçu et la facture remise annoncent le **30 janvier 2027**. Après finalisation, rouvrir la fiche et télécharger la facture et le bon. Vérifier la référence du PDF remis, la même échéance, les lignes, le montant et le bon octet pour octet.

| Étape sur chaque profil                              | Référence du PDF | Staging      | Production   | Remises par facture |
| ---------------------------------------------------- | ---------------- | ------------ | ------------ | ------------------- |
| Droits de la base Dev                                | FAC-2026-0001    | 503          | 503          | 1                   |
| Script `*-grants.sql` corrigé, sans ajout temporaire | FAC-2026-0002    | 201          | 201          | 1                   |
| Même script, interruption puis reprise explicite     | FAC-2026-0003    | 503 puis 201 | 503 puis 201 | 1                   |
| Retrait du droit ajouté sur un nouveau brouillon     | FAC-2026-0004    | 503          | 503          | 1                   |

### Distinguer les deux 503

**Preuve absente, 0001 et 0004.** PostgreSQL refuse l’UPDATE de la réservation (42501) après la remise. La référence reste réservée. Rang, instant, échéance de réservation et trace sont absents. La fiche reste au statut `BROUILLON`, sans référence publiée, avec `emailSendBlocked = true`. La relecture ne remet rien au transport. Aucune tentative de reprise sur ces factures.

**Preuve durable, 0003.** Comme dans [le témoin de #149](../apps/api/src/invoices/invoice-mailing.e2e.spec.ts), une extension Prisma de la fixture lève une exception sur la première création d’historique de statut après la remise. La transaction de finalisation est annulée. Le brouillon conserve le 18 janvier et zéro transition. La réservation conserve la référence, le 30 janvier, l’instant d’acceptation, l’objet, le destinataire et le rang 2. La trace est déjà `SUCCEEDED`.

Le 4 janvier simulé, se reconnecter, relire la fiche et rouvrir l’aperçu. Le 30 janvier est conservé et le compteur de transport reste à un. Une demande explicite sur le même endpoint d’envoi finalise avec la preuve existante. La trace SQL relue est identique et l’unique transition porte la note « Finalisation après reprise d’un envoi accepté. ». Aucune remise supplémentaire.

Pour 0002 et 0003, une seule transition `BROUILLON` vers `ENVOYEE`, réservation supprimée et trace `SUCCEEDED` à 27 594 cents. Les rangs de tentative et de succès concordent (1 pour 0002, 2 pour 0003). L’instant de succès reste le 1er janvier à 05 h 01 UTC.

## Retour arrière et limites

- Sur 0002, `PATCH /invoices/:id/fuel` de 20 % à 15 % retourne encore 500 sur les deux profils. Refus 42501 sur `invoice_lines."fuelAmountCents"` (#244). Après annulation, fiche, trace et bon inchangés. Aucun droit ajouté pour ce parcours.
- Le retour arrière fictif a retiré uniquement UPDATE de la colonne ajoutée, sous chaque propriétaire. Rejouer les anciens GRANT seuls laisserait le nouveau droit en place. Les deux succès ont été relus après retrait. Conteneurs jetables et pièces fictives supprimés.
- Cette recette couvre l’API, les PDF et les sessions SQL. Aucune interaction graphique manuelle, messagerie réelle, installation réelle ou mise en service. Refaire le parcours combiné après #244 avant toute candidate de production. #169 / PR #233 reste séparé.
