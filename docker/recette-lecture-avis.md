# Lecture des avis de facturation (#239)

## Environnement jetable

Compiler l’API et le web avec `npm ci` puis `npm run build` dans une copie sans fichier `.env`. Les sources applicatives sont identiques pour les quatre séries. Avant chaque série, utiliser la [garde #49](../scripts/check-test-database.cjs) avec `NODE_ENV=test` et deux URL explicites identiques dans `DATABASE_URL` et `LOCAL_TEST_DATABASE_URL` (rôle et base `facturation_test_reset`, adresse 127.0.0.1, port du profil). Les tests de refus se lancent avec `node --test scripts/test-entrypoints.test.mjs scripts/test-local-reset.test.mjs`.

Comme pour les [rappels](recette-rappels.md), créer un conteneur PostgreSQL 16 neuf par profil et par série, données en mémoire. Vérifier l’identité du conteneur, le montage temporaire, le PID, le répertoire, le socket et les ports avant connexion. Les scripts de rôles exigent les noms suivants à l’intérieur du conteneur.

| Profil fictif | Port local | Base | Session API | Fuseau |
| --- | --- | --- | --- | --- |
| Staging | 59239 | facturation_demo | facturation_demo_app | America/Toronto |
| Production | 59240 | facturation_production | facturation_prod_app | UTC |

Appliquer par socket privé le script de rôles du profil, puis les 43 migrations et son script de droits complet sous le propriétaire `*_migrate`. Donner à Prisma la source explicite du compte API local. Vérifier base, fuseau, `current_user = session_user`, propriétaire distinct et absence de CREATE sur le schéma public. Ne réutiliser aucun serveur existant. Détruire le conteneur à la sortie.

## Résultats sur les deux profils

Base de départ `dev` à `ffa9435558c832f3321f814df52f2fdb65e74f78`. Pour les deux dernières lignes uniquement, extraire la tête de la PR #253 à `b1f3d45fc9d0482cda5cbcffcee8df73d025e40d` dans une copie isolée. Appliquer le diff de #239 sur cette copie pour la dernière ligne. Aucun droit temporaire.

| Scripts versionnés | Avis admissibles | GET et PATCH avec session | Cloche après rechargement |
| --- | --- | --- | --- |
| Dev | Retard | 500 et 500, SELECT refusé avant insertion | Avis indisponibles |
| Dev + #239 | Retard | 200 et 204 | A passe de 1 à 0, B reste à 1 |
| #253 seul | Retard et envoi à vérifier | 500 et 500, même refus 42501 | Avis indisponibles |
| #253 + #239 | Retard et envoi à vérifier | 200 et 204 | A passe de 2 à 1, B reste à 2 |

### Rejouer avec Nest et Chromium

1. Intercepter le transport Nodemailer en mémoire avant de charger Nest. Conserver les gardes, les validations et les cookies de session. Préparer deux membres fictifs et un client. Sans facture admissible, `GET /invoices/notifications` répond 200 avec une liste vide même avant le correctif.
2. Par HTTP, créer une facture datée du 2 janvier 2026, échéance fixe au 1er février 2026, une ligne de 100 $ avant taxes. Charger `first-send-pdf`, transmettre sa version au POST `send` et simuler une acceptation en mémoire. Vérifier le PDF et la fiche. La facture FAC-2026-0001 est ENVOYEE, active, positive (114,98 $) et échue. En série autonome, cliquer cet avis.
3. En série combinée, conserver le retard intact et créer un autre brouillon du même jour, échéance le 1er mars 2027. Même aperçu, puis délai dépassé pendant DATA au premier envoi. Contrôler le 503, la référence réservée de la fiche et le nom du PDF intercepté. Aucun marqueur injecté. Dans deux contextes Chromium, se connecter par formulaire puis ouvrir la cloche. Avant le clic, vérifier les deux identifiants du GET et le libellé exact « Facture FAC-2026-0002 · Envoi à vérifier » du brouillon numéro 2. A clique uniquement cet avis. Vérifier le PATCH 204 et l’URL de la fiche avec le même identifiant.
4. Recharger les deux pages et rouvrir les cloches. Vérifier les compteurs du tableau et les lectures par identifiant et catégorie via l’API. En série combinée, seul VERIFY_SEND est lu par A. OVERDUE reste non lu par A et les deux restent non lus par B. La fiche porte toujours « Envoi à vérifier ». Le brouillon conserve sa réservation sans acceptation et sa trace FAILED sans succès. Deux remises mémoire en tout.
5. Répéter le PATCH, y compris avec l’identifiant B dans la requête de A. Chaque 204 laisse une seule ligne pour A et les mêmes lectures. Une catégorie absente de la facture donne 404. Sans session ou avec compte désactivé, GET et PATCH donnent 401. L’API déduit l’utilisateur de la session. Les droits SQL du rôle commun portent sur les colonnes.

## Inventaire et retrait

Comparer comme propriétaire les inventaires triés de `information_schema.table_privileges` et `column_privileges` du schéma public, avant et après #239 pour chaque paire. Seuls sept droits de colonne apparaissent sur `public.invoice_notification_reads`, tous sans délégation.

| Colonne | SELECT | INSERT | Utilisation observée avec Prisma 6.19.3 |
| --- | --- | --- | --- |
| userId | oui | oui | Filtre de session et clé |
| invoiceId | oui | oui | Rattachement à la facture et clé |
| kind | oui | oui | Catégorie et clé |
| readAt | non | oui | Valeur fournie par createMany malgré le défaut SQL |

Avec seulement les trois colonnes de clé pour les deux opérations, la liste fonctionne mais le PATCH échoue en 500 sur l’INSERT (42501). Le journal PostgreSQL montre les quatre paramètres et `ON CONFLICT DO NOTHING`.

La [suite SQL de CI](../scripts/test-rate-grants.sh) vérifie les droits effectifs et les opérations sous les deux rôles API. Conserver les 28 refus antérieurs, dont les réservations et les rappels. Les [huit refus supplémentaires](test-invoice-email-grants.sql) couvrent la lecture de readAt, les quatre UPDATE, DELETE, TRUNCATE et ALTER TABLE. Aucune délégation, aucun droit de table ou accès du seed.

Pour tester le retrait sur les seules bases jetables, révoquer ces sept droits de colonne sous le propriétaire. Vérifier le retour aux inventaires initiaux, l’échec du nouveau contrôle et la conservation de la lecture horodatée. Rejouer uniquement les anciens scripts de droits ne révoque rien.
