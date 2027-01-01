# Rappels à vérifier sous les deux comptes API (#169)

## Isoler les essais

Recette avec données fictives, sans SMTP ni accès à un serveur existant. Installer avec `npm ci` et compiler avec `npm run build` avant de créer les bases. Utiliser un répertoire sans `.env` et la [garde de cible](../scripts/check-test-database.cjs) à chaque exécution. Fournir à chaque enfant `NODE_ENV=test` et les deux URL explicites identiques `DATABASE_URL` et `LOCAL_TEST_DATABASE_URL` avec rôle et base `facturation_test_reset` sur boucle locale. Réserver un troisième cluster aux suites ordinaires.

Pour chaque profil, créer un conteneur PostgreSQL 16 neuf avec un répertoire de données temporaire en mémoire. Contrôler hors connexion l’identité du conteneur, le montage, le PID, le répertoire, le socket et les ports avant tout accès. Comme pour la [recette du renvoi corrigé](recette-renvoi-corrige.md), les scripts de rôles exigent les noms du tableau. Dans le conteneur attesté, utiliser le socket privé pour appliquer le script des rôles, puis les 43 migrations et les droits du profil sous le propriétaire. Pour l’API compilée, fournir explicitement à Prisma la source locale du compte applicatif, y compris sur la session dédiée au verrou. Vérifier que `current_user = session_user` et que ce compte ne possède ni la table ni CREATE sur le schéma.

| Profil fictif | Port sur 127.0.0.1 | Base | Compte API | Fuseau |
| --- | --- | --- | --- | --- |
| Staging | 57170 | facturation_demo | facturation_demo_app | America/Toronto |
| Production | 57171 | facturation_production | facturation_prod_app | UTC |

## Contrôler les droits

1. Avec le schéma de la PR et le script de droits de `dev` à `971b6bb`, la lecture de `invoice_reminder_checks` échoue (42501). La fiche renvoie 500. Le POST de rappel renvoie 503 `INVOICE_REMINDER_NOT_ATTEMPTED`, sans remise.
2. Appliquer le [script staging](staging-grants.sql) ou le [script production](production-grants.sql) complet, sans ajout temporaire. Comparer sous le propriétaire les inventaires triés de `information_schema.table_privileges` et `column_privileges` du schéma public. Seule cette table change pour le compte API. Deux entrées de table (SELECT et DELETE), cinq entrées de lecture des colonnes, deux INSERT (`id`, `invoiceId`) et deux UPDATE (`verifiedAt`, `verifiedById`). Toutes portent `is_grantable = NO`. Aucun accès du seed.
3. Exécuter les [contrôles cumulatifs de CI](../scripts/test-rate-grants.sh). Le [contrôle des courriels](test-invoice-email-grants.sql) vérifie les opérations autorisées et refuse toute extension des colonnes d’écriture. Les 21 refus précédents restent exigés. Les 7 nouveaux refus 42501 couvrent l’insertion des trois champs de suivi, la modification de l’identité, du rattachement et du début de la tentative, ainsi que TRUNCATE.

## Rejouer le parcours

Utiliser l’API Nest avec authentification active et intercepter Nodemailer en mémoire. Compter chaque appel au transport. Relire la facture et la tentative avec un second client sous le même rôle. Sur chaque profil, ouvrir une facture envoyée liée à un chantier et conserver sa référence, son échéance, son montant et sa trace d’envoi initiale.

1. Dans Chromium, envoyer T1 et vérifier la date persistée. Faire accepter T2 puis provoquer le rollback ciblé de l’instruction qui écrit `lastReminderSentAt` et supprime la protection. La protection créée avant remise reste ouverte. Fermer le composeur, redémarrer l’API et se reconnecter dans une nouvelle session. La fiche affiche « Rappel à vérifier », le menu est désactivé et le POST renvoie 409. Deux transports au total, T1 intact.
2. Après vérification humaine, confirmer la reprise depuis la fiche avec le compte administrateur. Vérifier la réponse 204, l’identité et l’instant de vérification, sans nouvelle remise ni modification de la facture. Ouvrir un nouveau composeur et cliquer sur Envoyer pour T3. Seule cette action ajoute une remise.
3. Refaire le contrôle après une réponse HTTP perdue, une relecture indisponible et un refus SMTP 550 suivi d’un rollback de la libération. Le 550 reste un refus certain. Lorsque la libération réussit, la relecture autorise un autre essai. Sur une autre facture, conserver ouverte une confirmation de T2 pendant qu’une deuxième session vérifie T2 puis termine un T3 incertain. L’ancienne confirmation reçoit 409 et laisse T3 protégé.
4. Suspendre T2 dans le transport, arrêter uniquement le backend PostgreSQL qui détient le verrou de cette facture et contrôler la santé de l’API A. Dans B, vérification et envoi doivent tous deux donner 409. Terminer T2 avec succès puis, sur deux autres factures, avec échec d’écriture et avec arrêt brutal de A. Le succès écrit la date. Les deux interruptions exigent une vérification explicite sans effet sur T1 avant toute nouvelle remise.
5. Vérifier qu’une garde non persistée, un paiement intervenu avant transport, un solde nul ou un montant corrigé non renvoyé excluent la remise. Un succès avec horloge antérieure conserve la date la plus récente avec `GREATEST`.

## Image et retour arrière

Construire la cible Docker `api` et exécuter deux conteneurs sans réseau sur le même volume privé `storage`. Sous `node`, prendre le verrou par `lockReminderWitness` et garder le descripteur ouvert. Après la sortie de `/usr/bin/flock`, contrôler le verrou dans `/proc` et le même inode dans les deux conteneurs. La seconde acquisition non bloquante échoue jusqu’à la libération par le premier processus. Un fichier absent ne permet aucune reprise.

Suivre les [précautions de restauration et de retour arrière](README.md#rappels-à-vérifier-et-stockage-privé). Un verrou du noyau ne survit pas au processus. La protection de la tentative en base n’expire pas. Ni le redémarrage ni la vérification manuelle ne prouvent une réception par le client.
