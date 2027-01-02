# Invitations sous les rôles API (#238)

Base `dev` vérifiée à `ec4364fbf68f963eb863a18a6df76326332d2f64`. Seul le provisionnement de `public.user_invitations` change. Aucun droit à appliquer sur un système réel dans cette recette.

## Reproduire en environnement isolé

1. Lancer `npm ci`, puis `node --test scripts/test-local-reset.test.mjs scripts/test-entrypoints.test.mjs` avant toute connexion (52 refus et contrôles réussis). Suivre les [protections #49](../README.md#vérifier-les-refus-sans-base). Réserver une instance jetable distincte à Jest avec la base et le rôle `facturation_test_reset`. Compiler avec `npm run build`. Sur cette instance préparée, lancer `npm run -w @facturation/api test -- --runInBand invitations.e2e.spec.ts` (11 tests réussis).
2. Pour les profils Docker, créer deux conteneurs PostgreSQL 16 neufs avec données en mémoire et ports distincts publiés uniquement sur 127.0.0.1. Vérifier l’identifiant, le montage, le port, le PID, le répertoire de données et le socket avant connexion. Conserver `NODE_ENV=test` et les deux URL explicites identiques de test avec le port concerné pour `node scripts/check-test-database.cjs`. Les scripts de rôles exigent les noms fictifs ci-dessous. Par socket privé, créer la base et exécuter le script de rôles du profil, puis les 43 migrations dans l’ordre et son script de droits complet de la base Git sous le rôle de migration.
3. Dans un banc local, injecter dans Nest un `PrismaService` avec un client Prisma ouvert explicitement sous le compte API du conteneur vérifié. Contrôler la base, le fuseau, `current_user = session_user`, le propriétaire distinct et l’absence de CREATE sur public. Intercepter Nodemailer en mémoire avant chargement de Nest. Préparer deux utilisateurs fictifs ADMIN et MEMBER directement avec ce client. Exercer les routes HTTP avec validation et gardes actives. Relever les requêtes Prisma sans paramètres et les erreurs PostgreSQL avec leur SQLSTATE.
4. Après le constat initial, réappliquer le **script de droits complet** corrigé sous le propriétaire, sans droit temporaire. Rejouer les parcours sur les mêmes bases avec les comptes API. Reprendre aussi les 11 scénarios de la [suite invitations](../apps/api/src/users/invitations.e2e.spec.ts) dans le banc local avec ce client et le transport simulé de la suite. Détruire les instances jetables après les contrôles.

| Profil | Base fictive | Session API | Propriétaire | Fuseau | Tests de la suite | Refus SQL attendus |
| --- | --- | --- | --- | --- | --- | --- |
| staging | facturation_demo | facturation_demo_app | facturation_demo_migrate | America/Toronto | 11/11 | 57/57 |
| production | facturation_production | facturation_prod_app | facturation_prod_migrate | UTC | 11/11 | 57/57 |

## Requêtes observées et droits

- [Liste, recherche et réservation](../apps/api/src/users/invitations.service.ts) — Prisma sélectionne les six champs et les fournit tous à INSERT ON CONFLICT DO NOTHING, y compris l’identifiant et la confirmation. SELECT et INSERT sont nommés colonne par colonne pour exclure toute colonne future.
- Renvoi explicite — UPDATE de `confirmed`, `tokenHash` et `expiresAt` ensemble. Confirmation du transport — UPDATE de `confirmed` seul. Refus simulé — UPDATE de `tokenHash` seul pour invalider le lien.
- Acceptation — DELETE conditionnel dans la transaction de création. Un conflit de compte ou [l’attribution directe de l’adresse](../apps/api/src/auth/account-email.ts) supprime aussi l’invitation par adresse.

Comparer avant et après les inventaires triés de `information_schema.table_privileges`, `column_privileges` et des ACL de séquences du schéma public. Par profil, exactement 16 ajouts non délégables pour le seul compte API sur les invitations (6 SELECT, 6 INSERT, 3 UPDATE et 1 DELETE). Aucun retrait, aucun écart sur les autres objets ni sur le seed. Rejouer les anciens GRANT seuls ne retirerait pas les ajouts.

Avec les outils PostgreSQL dans PATH, `bash scripts/test-rate-grants.sh` crée ses propres instances privées pour la CI. Le [test des invitations](test-invitation-grants.sql) échoue sur les droits initiaux. Après correction, vérifier les refus 42501 sur UPDATE de id, email et role, TRUNCATE et ALTER TABLE. Les 52 refus existants et les contrôles positifs des taux, lignes, historique, réservations, rappels et avis restent valides (#234, #243, #244, #249, #169, #239, #252, #247). Vérifier aussi [les sessions](test-auth-session-grants.sql).

## Résultats API et Chromium sur les deux profils

- Avant, connexion 200 puis cinq HTTP 500 avec 42501 sur les invitations. GET de la liste, POST de création, de renvoi par identifiant fictif, d’acceptation par jeton fictif bien formé et de création directe. Aucun compte créé et aucun transport.
- Après, liste 200. Sans session 401, MEMBER 403 pour liste, création et renvoi. Dans **Utilisateurs**, inviter un MEMBER (204), constater « En attente », placer son échéance dans le passé avec le client de test, recharger et constater « Expirée ». Lien expiré 410, aucun compte ni renvoi automatique. Cliquer sur **Renvoyer l’invitation** (204), recharger et retrouver « En attente ». Ancien lien 410, nouveau lien 204 puis 410 au rejeu. Après réouverture, un seul MEMBER, aucune invitation pour cette adresse, deux messages interceptés en tout.
- À une autre adresse, inviter un ADMIN (204), puis utiliser **Nouvel utilisateur** et choisir MEMBER (201). Recharger et vérifier le seul compte MEMBER et la disparition de l’invitation. Lien initial 410 avant et après suppression du compte par API (204). Aucun compte recréé, un seul message intercepté.
- En HTTP séparément, vérifier aussi le renvoi d’une invitation ADMIN, le rôle conservé à l’acceptation, le refus de renvoi après consommation (409) et le rejet simulé du transport (503 puis lien refusé 410).
