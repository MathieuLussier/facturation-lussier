# Droits applicatifs des taux (#234)

**#234 peut être relu séparément. La candidate de production reste bloquée par #243 et #244.** Les scripts de #245 suffisent au chantier et au brouillon. Le premier envoi et la correction après émission ont abouti ensemble uniquement avec deux droits temporaires hors de ce lot. Voir la [comparaison sur les deux profils](#comparaison-sur-les-deux-profils).

## Première recette sur bases fictives

Base de comparaison `dev` à `63c08095681a371dc8caa35e4014689763401695`.

| Profil simulé          | Propriétaire des 42 migrations Prisma | Session PostgreSQL de l’API | Avant                              | Après                                                                      |
| ---------------------- | ------------------------------------- | --------------------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| Staging, port 56341    | `facturation_demo_migrate`            | `facturation_demo_app`      | 2 lectures SQL refusées, 2 GET 500 | 2 GET 200, écritures du chantier et du brouillon relues, 11 refus attendus |
| Production, port 56342 | `facturation_prod_migrate`            | `facturation_prod_app`      | 2 lectures SQL refusées, 2 GET 500 | 2 GET 200, écritures du chantier et du brouillon relues, 11 refus attendus |

Deux répertoires privés neufs avec PostgreSQL 16.16 en boucle locale. Avant connexion, contrôle #49 des deux URL identiques de `facturation_test_reset`, vérification hors ligne du processus, répertoire, port, adresse et socket du cluster créé. Le rôle et la base de test dédiés servent aux tests ordinaires. Dans chaque cluster, le script Docker `*-roles.sql` inchangé exige sa propre base de profil fictive. Le propriétaire de migration y exécute `prisma migrate deploy` puis `*-grants.sql`. La session de l’API compilée confirme `current_user = session_user`, la base et le port. Le seed `packages/db/prisma/seed.ts` prépare le compte fictif sous le rôle applicatif. Connexion par `POST /auth/login`, validations NestJS actives, transport remplacé en mémoire. Clusters et processus arrêtés et données supprimées. Aucune installation réelle testée.

## Droits vérifiés

- `invoice_fuel_rates` — `SELECT` et `INSERT` sur `invoiceId`, `workDate`, `rateBps`. Le détail lit les taux par facture et date. `InvoicesService` crée les taux et remplace ceux du brouillon par suppression puis insertion, d’où `DELETE`. Dans `correctFuel`, l’upsert modifie seulement `rateBps` et un taux nul retire la ligne. `UPDATE ("rateBps")` est vérifié en SQL et observé dans le parcours HTTP de l’étape C ci-dessous.
- `double_trip_rate_changes` — `SELECT` et `INSERT` sur `projectId`, `effectiveFrom`, `rateBps`. Lecture de la relation et du dernier taux par chantier. `rateUpdate` ajoute une ligne datée sans remplacer les précédentes. Aucun `UPDATE` ni `DELETE` direct. Les deux migrations du 27 décembre 2026 définissent des clés composées et des cascades sur les parents.
- Aucune délégation, aucun droit de schéma, de référence ou de déclencheur. Le seed de démo n’obtient aucun accès aux deux tables. Les 11 refus `42501` par session couvrent les deux clés carburant, les trois colonnes et la suppression de l’historique, deux `TRUNCATE`, deux `ALTER TABLE` et le passage au rôle de migration. Les lectures directes du seed sont aussi refusées.

## Parcours HTTP des deux profils

1. Avec les scripts d’origine, `GET /projects/:id` et `GET /invoices/:id` échouent. PostgreSQL identifie respectivement `double_trip_rate_changes` et `invoice_fuel_rates` (42501).
2. Après application du script corrigé du profil, création du chantier à 20 %, puis deux PATCH à 25 % le 17 décembre 2026 et 30 % le 18. Relecture du chantier et du détail facture avec ses trois journées du 16 au 18, majorations de 2 000, 2 500 et 3 000 cents. Taux invalide ou tarif périmé refusé (400), date répétée ou version périmée refusée (409).
3. Création de la facture avec carburant à 18 % puis 12 % sur deux jours. Modification du premier taux à 20 % par PATCH et relecture des deux montants. Sous-total de 73 500 puis 73 900 cents, total de 84 507 puis 84 967 cents. Doublon journalier refusé (400), correction réservée aux factures émises refusée sur brouillon (409).

## Limites constatées lors de la première recette

- Staging fictif, facture indépendante déjà `ENVOYEE` — `PATCH /invoices/:id/fuel` répond 500. PostgreSQL refuse `UPDATE invoice_lines SET "fuelAmountCents" = …` (42501, `InvoicesService.correctFuel`). Relecture après annulation de la transaction, sous-total inchangé à 73 900 cents et taux à 20 % et 12 %.
- Staging fictif, essai d’envoi distinct — `POST /invoices/:id/send` répond 503 après acceptation en mémoire. `InvoiceMailingService.persistAcceptance` tente aussi d’écrire `invoice_email_reservations."firstSendDueDate"` (42501). Aucun SMTP réel.
- Les deux rôles sont dépourvus de ces deux droits de colonne. Arrêt des parcours bloqués, sans les rejouer en production fictive ni modifier ces droits. Le refus distinct sur `user_invitations` lors de la création de compte reste inchangé. Les invitations et la cloche sont hors de ce lot.

## Comparaison sur les deux profils

La seconde recette porte sur le code et les scripts exacts de `0832027aa339f5688b0da3b75a182764fbfe5d99`. Deux nouveaux clusters PostgreSQL 16.16 ont été attestés hors ligne avant connexion (garde #49, répertoire privé, PID, socket, adresse de boucle locale et port). Chaque propriétaire dédié a appliqué les 42 migrations Prisma et le script de droits du profil. Les sessions HTTP de l’API compilée utilisent directement `facturation_demo_app` (56431) et `facturation_prod_app` (56432), avec contrôle de la base, du port et de l’égalité de `session_user` et `current_user`. Authentification par `POST /auth/login`. Seul le transport Nodemailer est intercepté en mémoire, sans compte SMTP.

Pour chaque étape et chaque rôle, recréer le chantier et le brouillon décrits plus haut, fixer la date de facture au 19 décembre 2026 et l’échéance initiale au 18 janvier 2027 (Net 30), joindre un PDF fictif, ouvrir l’aperçu du premier envoi et transmettre sa version et son échéance à `POST /invoices/:id/send`. Sur la facture émise et impayée, appeler `PATCH /invoices/:id/fuel` avec la version relue et le premier taux ramené de 20 % à 15 %. En A et D, l’envoi ne finalise pas le brouillon. La correction utilise donc une facture fictive distincte, préparée au statut `ENVOYEE` par le compte API. La réservation en échec reste intacte.

| Étape | Droits temporaires en plus de #245 | Staging fictif, envoi / correction | Production fictive, envoi / correction |
| ----- | ---------------------------------- | ---------------------------------- | -------------------------------------- |
| A     | Aucun                              | 503 / 500                          | 503 / 500                              |
| B     | #243 seul                          | 201 / 500                          | 201 / 500                              |
| C     | #243 et #244                       | 201 / 200                          | 201 / 200                              |
| D     | Les deux droits retirés            | 503 / 500                          | 503 / 500                              |

Le propriétaire de chaque profil a ajouté temporairement `UPDATE` sur `invoice_email_reservations."firstSendDueDate"` en B puis sur `invoice_lines."fuelAmountCents"` en C, uniquement pour son rôle API. Comparaison des privilèges de colonne du schéma public avec A aux quatre étapes (0, 1, 2, 0 écarts). Aucun UPDATE de table ni droit de délégation sur ces deux objets. Chaque 503 correspond au refus PostgreSQL 42501 sur la réservation après une remise en mémoire. Chaque 500 correspond au refus 42501 sur la ligne, avec relecture inchangée après annulation de la transaction. Aucune nouvelle remise pour ces échecs.

### Observations sous les deux rôles

- En B et C, le PDF accepté et la facture relue portent la même référence (respectivement `FAC-2026-0002` et `FAC-2026-0003`) et la même échéance (30 janvier 2027). Une remise en mémoire par premier envoi, trace `SUCCEEDED` à 84 967 cents, une transition vers `ENVOYEE`, réservation supprimée.
- En C, la facture refusée en B accepte la même correction. Une nouvelle facture suit aussi tout le parcours. PostgreSQL journalise la modification du montant de ligne puis `UPDATE` de la seule colonne `invoice_fuel_rates."rateBps"`. Le retrait par taux zéro produit un DELETE et la ressaisie un INSERT. Les taux du second jour (12 %) et des voyages en double restent inchangés.
- Les totaux relus, taxes comprises, passent de 84 967 à 83 817 cents après correction, puis à 80 368 après retrait et 84 047 après ressaisie à 16 %. Statut, référence, échéance, historique, trace et pièce téléchargée restent identiques. Taux négatif refusé (400), version périmée refusée (409), rappel bloqué (400) et ancien aperçu de renvoi refusé (409), sans nouvelle remise.
- Les 11 refus SQL de #234 passent à chaque étape pour chaque rôle. En C, quatre UPDATE supplémentaires restent refusés (42501) sur `invoice_lines` (`amountCents`, `workDate`) et `invoice_email_reservations` (`invoiceId`, `token`). Aucun droit de mise à jour ajouté au seed.

### Ordre proposé

1. Relire #234 sur ses deux tables. A et D isolent les lectures et écritures du brouillon et du chantier. C confirme l’usage du seul champ modifiable du taux carburant.
2. Traiter #243 séparément. B isole la finalisation du premier envoi. La reprise après panne de finalisation reste à vérifier dans ce ticket.
3. Traiter #244 séparément. Le passage de B à C isole la correction de ligne sur une même facture. Refaire la recette combinée sur les scripts versionnés des trois lots, sans droits temporaires, avant toute candidate de production.

Les deux droits de comparaison ne sont pas livrés dans #245. Les clusters et les fichiers fictifs ont été supprimés. Aucun serveur réel, renvoi effectif ou déploiement n’a été testé.

## Régression SQL en CI

Depuis la racine, avec la garde #49 du README satisfaite et les outils PostgreSQL disponibles, lancer `bash scripts/test-rate-grants.sh`. Le contrôle du job `build-test` crée un cluster par profil avec socket privé et TCP désactivé. Il applique les scripts de rôles, les migrations SQL dans l’ordre sous chaque propriétaire, puis les scripts de droits. Il vérifie les privilèges effectifs et les refus dans la session applicative. Cette étape couvre SQL. La recette HTTP ci-dessus a été exécutée séparément.
