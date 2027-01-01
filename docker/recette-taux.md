# Droits applicatifs des taux (#234)

## Résultat sur bases fictives

Base de comparaison `dev` à `63c08095681a371dc8caa35e4014689763401695`.
Le chantier et le brouillon passent dans les deux profils. **La correction du carburant après émission reste bloquée** par un droit sur une autre table.

| Profil simulé          | Propriétaire des 42 migrations Prisma | Session PostgreSQL de l’API | Avant                              | Après                                                                      |
| ---------------------- | ------------------------------------- | --------------------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| Staging, port 56341    | `facturation_demo_migrate`            | `facturation_demo_app`      | 2 lectures SQL refusées, 2 GET 500 | 2 GET 200, écritures du chantier et du brouillon relues, 11 refus attendus |
| Production, port 56342 | `facturation_prod_migrate`            | `facturation_prod_app`      | 2 lectures SQL refusées, 2 GET 500 | 2 GET 200, écritures du chantier et du brouillon relues, 11 refus attendus |

Deux répertoires privés neufs avec PostgreSQL 16.16 en boucle locale. Avant connexion, contrôle #49 des deux URL identiques de `facturation_test_reset`, vérification hors ligne du processus, répertoire, port, adresse et socket du cluster créé. Le rôle et la base de test dédiés servent aux tests ordinaires. Dans chaque cluster, le script Docker `*-roles.sql` inchangé exige sa propre base de profil fictive. Le propriétaire de migration y exécute `prisma migrate deploy` puis `*-grants.sql`. La session de l’API compilée confirme `current_user = session_user`, la base et le port. Le seed `packages/db/prisma/seed.ts` prépare le compte fictif sous le rôle applicatif. Connexion par `POST /auth/login`, validations NestJS actives, transport remplacé en mémoire. Clusters et processus arrêtés et données supprimées. Aucune installation réelle testée.

## Droits vérifiés

- `invoice_fuel_rates` — `SELECT` et `INSERT` sur `invoiceId`, `workDate`, `rateBps`. Le détail lit les taux par facture et date. `InvoicesService` crée les taux et remplace ceux du brouillon par suppression puis insertion, d’où `DELETE`. Dans `correctFuel`, l’upsert modifie seulement `rateBps` et un taux nul retire la ligne. `UPDATE ("rateBps")` est vérifié en SQL, son parcours HTTP complet reste bloqué.
- `double_trip_rate_changes` — `SELECT` et `INSERT` sur `projectId`, `effectiveFrom`, `rateBps`. Lecture de la relation et du dernier taux par chantier. `rateUpdate` ajoute une ligne datée sans remplacer les précédentes. Aucun `UPDATE` ni `DELETE` direct. Les deux migrations du 27 décembre 2026 définissent des clés composées et des cascades sur les parents.
- Aucune délégation, aucun droit de schéma, de référence ou de déclencheur. Le seed de démo n’obtient aucun accès aux deux tables. Les 11 refus `42501` par session couvrent les deux clés carburant, les trois colonnes et la suppression de l’historique, deux `TRUNCATE`, deux `ALTER TABLE` et le passage au rôle de migration. Les lectures directes du seed sont aussi refusées.

## Parcours HTTP des deux profils

1. Avec les scripts d’origine, `GET /projects/:id` et `GET /invoices/:id` échouent. PostgreSQL identifie respectivement `double_trip_rate_changes` et `invoice_fuel_rates` (42501).
2. Après application du script corrigé du profil, création du chantier à 20 %, puis deux PATCH à 25 % le 17 décembre 2026 et 30 % le 18. Relecture du chantier et du détail facture avec ses trois journées du 16 au 18, majorations de 2 000, 2 500 et 3 000 cents. Taux invalide ou tarif périmé refusé (400), date répétée ou version périmée refusée (409).
3. Création de la facture avec carburant à 18 % puis 12 % sur deux jours. Modification du premier taux à 20 % par PATCH et relecture des deux montants. Sous-total de 73 500 puis 73 900 cents, total de 84 507 puis 84 967 cents. Doublon journalier refusé (400), correction réservée aux factures émises refusée sur brouillon (409).

## Limites hors périmètre

- Staging fictif, facture indépendante déjà `ENVOYEE` — `PATCH /invoices/:id/fuel` répond 500. PostgreSQL refuse `UPDATE invoice_lines SET "fuelAmountCents" = …` (42501, `InvoicesService.correctFuel`). Relecture après annulation de la transaction, sous-total inchangé à 73 900 cents et taux à 20 % et 12 %.
- Staging fictif, essai d’envoi distinct — `POST /invoices/:id/send` répond 503 après acceptation en mémoire. `InvoiceMailingService.persistAcceptance` tente aussi d’écrire `invoice_email_reservations."firstSendDueDate"` (42501). Aucun SMTP réel.
- Les deux rôles sont dépourvus de ces deux droits de colonne. Arrêt des parcours bloqués, sans les rejouer en production fictive ni modifier ces droits. Le refus distinct sur `user_invitations` lors de la création de compte reste inchangé. Les invitations et la cloche sont hors de ce lot.

## Régression SQL en CI

Depuis la racine, avec la garde #49 du README satisfaite et les outils PostgreSQL disponibles, lancer `bash scripts/test-rate-grants.sh`. Le contrôle du job `build-test` crée un cluster par profil avec socket privé et TCP désactivé. Il applique les scripts de rôles, les migrations SQL dans l’ordre sous chaque propriétaire, puis les scripts de droits. Il vérifie les privilèges effectifs et les refus dans la session applicative. Cette étape couvre SQL. La recette HTTP ci-dessus a été exécutée séparément.
