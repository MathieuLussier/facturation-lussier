# Facturation dans Docker

Depuis la racine du dépôt, utiliser Docker Compose v2.22 ou ultérieur. Le démarrage historique de PostgreSQL seul reste disponible avec `docker compose up -d postgres` et son volume local habituel.

| Fichier de la pile complète | Projet par défaut        | Port web sur 127.0.0.1 | Application                   |
| --------------------------- | ------------------------ | ---------------------- | ----------------------------- |
| `compose.dev.yaml`          | `facturation-dev`        | 4000                   | Nest et Vite en développement |
| `compose.staging.yaml`      | `facturation-staging`    | 4100                   | API compilée, web statique    |
| `compose.production.yaml`   | `facturation-production` | 4200                   | API compilée, web statique    |

Les trois piles partagent les définitions de `compose.services.yaml`. Chaque projet crée son réseau, ses conteneurs et ses trois volumes nommés pour PostgreSQL, les logos et les pièces jointes. L’API et PostgreSQL sont accessibles sur le réseau du projet. Le navigateur s’adresse au web et utilise le même hôte pour `/api/*`. Un frontal HTTPS séparé pourra relayer vers le port web local de la pile choisie.

## Paramètres privés

Choisir un fichier distinct **hors du dépôt**, accessible uniquement à son propriétaire. Utiliser le préfixe `DEV_`, `STAGING_` ou `PRODUCTION_` pour chaque variable. Les noms de base et de rôle PostgreSQL sont propres à chaque pile. Utiliser quatre mots de passe PostgreSQL distincts en staging et trois en production, générés avec le même format hexadécimal.

| Suffixe de variable                        | Valeur                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_PASSWORD`                              | Mot de passe propre au projet. Utiliser une valeur hexadécimale aléatoire pour pouvoir l’insérer directement dans l’URL PostgreSQL.             |
| `DB_ADMIN_PASSWORD`, `DB_MIGRATE_PASSWORD` | En staging et en production, mots de passe séparés pour l’administrateur PostgreSQL et le rôle de migration. `DB_PASSWORD` est réservé à l’API. |
| `DB_SEED_PASSWORD`                         | En staging, mot de passe du rôle dédié au seed de démo. Il est lu uniquement avec la surcharge d’outillage manuel.                              |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`  | Deux secrets aléatoires distincts, renouvelés pour chaque environnement.                                                                        |
| `WEB_ORIGIN`                               | Origine HTTPS exacte du navigateur en préprod et production, sans chemin ni barre finale. En dev, l’origine est `http://localhost:<port>`.      |
| `WEB_PORT`                                 | Port hôte facultatif. Voir les valeurs par défaut ci-dessus.                                                                                    |

Exemple Bash pour créer une nouvelle configuration de préprod fictive. Remplacer l’origine réservée avant utilisation derrière un frontal. Pour les deux autres piles, adapter `pile` et `prefixe` et renseigner l’origine voulue en production.

```bash
pile=staging
prefixe=STAGING
umask 077
mkdir -p "$HOME/.config/facturation"
fichier="$HOME/.config/facturation/$pile.env"
(
  set -eC
  {
    cles=(DB_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET)
    if [[ $pile == staging || $pile == production ]]; then
      cles+=(DB_ADMIN_PASSWORD DB_MIGRATE_PASSWORD)
    fi
    if [[ $pile == staging ]]; then cles+=(DB_SEED_PASSWORD); fi
    for cle in "${cles[@]}"; do
      printf '%s_%s=%s\n' "$prefixe" "$cle" "$(openssl rand -hex 32)"
    done
    printf '%s_WEB_ORIGIN=%s\n' "$prefixe" 'https://staging.example.invalid'
  } > "$fichier"
)
```

En dev et en staging, le Compose fixe `SMTP_HOST` à une chaîne vide. Le service de courriel de l’API rejette alors l’envoi avec HTTP 503. En production, SMTP reste désactivé par défaut. Pour autoriser les destinataires habituels, définir explicitement `PRODUCTION_SMTP_DEPLOYMENT_MODE=production`. La configuration peut fournir `PRODUCTION_SMTP_HOST`, `PRODUCTION_SMTP_PORT`, `PRODUCTION_SMTP_SECURE`, `PRODUCTION_SMTP_FROM` et, si nécessaire, `PRODUCTION_SMTP_USER` et `PRODUCTION_SMTP_PASS`. Pour les tests, laisser l’hôte SMTP vide.

Pour le serveur de démonstration, utiliser la surcharge livrée avec le fichier
privé du staging. Elle fixe `SMTP_DEPLOYMENT_MODE=demo` et conserve
`NODE_ENV=production`. Garder `STAGING_SMTP_HOST` vide pour désactiver SMTP.
Pour autoriser les envois de démonstration, fournir dans le fichier privé
`STAGING_SMTP_HOST` et `STAGING_SMTP_TEST_RECIPIENT` (une seule boîte), ainsi
que les paramètres du transport si nécessaires (`STAGING_SMTP_PORT`,
`STAGING_SMTP_SECURE`, `STAGING_SMTP_USER`, `STAGING_SMTP_PASS`, `STAGING_SMTP_FROM`).
Valider la configuration sans afficher les valeurs privées avec la commande suivante.
Utiliser les mêmes options de fichiers lors du lancement de la pile.

```sh
docker compose --env-file "$fichier" -f compose.staging.yaml -f compose.staging.smtp.yaml config --quiet
```


## Démarrage et arrêt manuels

Définir `pile` et `fichier` comme ci-dessus. Sur une base existante, sauvegarder PostgreSQL et les fichiers téléversés avant les migrations. Conserver les mêmes noms de projet et fichiers de secrets pour réutiliser les données.

```bash
dc() { docker compose --env-file "$fichier" -f "compose.$pile.yaml" "$@"; }
dc config --quiet
dc build
```

**Première initialisation de staging.** Depuis la racine du dépôt, avec `pile=staging`, démarrer PostgreSQL seul et créer explicitement les trois rôles techniques sur son volume neuf. Cette transaction est à exécuter une seule fois. Un rôle déjà présent provoque son annulation avant tout changement de mot de passe. Les redémarrages ultérieurs utilisent les rôles existants.

```bash
staging_tools() {
  docker compose --env-file "$fichier" -f compose.staging.yaml -f compose.staging.tools.yaml "$@"
}
dc up -d --wait postgres
staging_tools run --rm -T db-roles < docker/staging-roles.sql
```

La base unique `facturation_demo` réside dans `demo-pgdata`. Le nom réseau privé `demo-postgres` est un alias du service PostgreSQL de staging. Si une pile issue d’une ancienne révision a déjà servi, son volume `pgdata` et sa base `facturation_staging` restent à part. Examiner et sauvegarder cette ancienne pile avant toute reprise de données. Pour une démonstration neuve, choisir un nouveau projet si les volumes de logos et de pièces jointes précédents contiennent déjà des fichiers.

**Première initialisation de production sur volume neuf.** Avec `pile=production` et son fichier privé, créer les rôles une fois avant le premier démarrage de l’API.

```bash
dc up -d --wait postgres
dc run --rm -T db-roles < docker/production-roles.sql
```

Le rôle d’initialisation `postgres` est réservé à l’administration. `facturation_prod_migrate` possède le schéma et les objets qu’il crée. `facturation_prod_app` dispose des opérations de données énumérées dans `docker/production-grants.sql`. Revérifier ces droits sur le SHA final déployé si les migrations ou les accès de l’application changent.

**Volume de production existant.** PostgreSQL conserve ses rôles, propriétaires et mots de passe lorsque le volume est réutilisé. Changer les variables Compose ne convertit pas l’ancien superutilisateur `facturation_production`. Avant de changer de version, sauvegarder la base et valider sur une restauration la création des nouveaux rôles, le transfert de propriété des objets applicatifs et de l’historique Prisma au rôle de migration, les droits de l’API et le retrait des anciens accès privilégiés. Le SQL de première initialisation cible uniquement une base neuve. Conserver le volume et la configuration en service jusqu’à validation de cette transition.

**Mise à niveau vers `20261208150000_auth_sessions`.** Vérifier la sauvegarde de la base et arrêter toutes les instances de l’ancienne API avant de lancer `migrate`. La migration modifie le schéma utilisé par cette API. Avant de démarrer la nouvelle API, vérifier que `migrate` a réussi. En cas d’échec, vérifier que la transaction a été annulée et que l’ancien schéma est intact avant de relancer l’ancienne API. Après validation de la transaction, un retour à l’ancienne API exige la restauration de la sauvegarde antérieure à la migration.

Au premier rechargement après la mise à niveau, un onglet de l’ancienne version dépourvu de preuve de continuité affiche le formulaire de connexion, même si son cookie historique est encore valide. Une connexion explicite est requise une fois pour cette transition. Aux rechargements suivants, la reprise de la nouvelle session est possible tant que le navigateur conserve son état de reprise et que l’API vérifie la preuve de continuité pour la session du cookie.

Pour démarrer l’application dans la pile choisie, utiliser les commandes suivantes.

```bash
dc up -d
dc ps -a
dc logs migrate
```

Le service ponctuel `migrate` attend PostgreSQL et applique les migrations versionnées avec `db:deploy`. L’API attend sa réussite. La création des comptes relève d’une étape séparée. Pour vérifier la pile de préprod sur le port par défaut, ouvrir `http://127.0.0.1:4100/login` et interroger `curl -fsS http://127.0.0.1:4100/api/health`. La réponse attendue contient `"db":true`. Un appel anonyme à `/api/auth/me` doit rendre 401. La préprod et la production exigent un mot de passe et émettent des cookies de session sécurisés pour le frontal HTTPS.

En dev, `dc up --watch` synchronise les sources API et web. Après un changement de dépendances ou de configuration, relancer `dc up -d --build`. Le raccourci de connexion avec mot de passe vide s’applique uniquement en développement à un compte actif existant.

`dc down` arrête la pile en conservant les volumes. Pour les essais jetables, utiliser dès le départ un nom de projet unique avec `-p`, de nouveaux secrets et un port libre. Réserver toute suppression de volume aux ressources identifiées de cet essai.

Pour rejouer le test de sauvegarde et de restauration sur deux projets séparés,
suivre la [recette sur piles jetables](essai-restauration.md).

## Rappels à vérifier et stockage privé

Chaque instance de l’API doit accéder comme utilisateur `node` au **même volume local privé** `storage` sous Linux, avec des verrous `flock` effectifs. L’image installe `util-linux`. Les fichiers vides de `storage/reminder-locks` identifient les tentatives protégées. Ils restent séparés des pièces jointes de `storage/attachments` et du contenu web. Ne pas les publier, les remplacer ni les purger à la main.

Avant une capture ou une restauration, arrêter toutes les instances qui écrivent et s’assurer qu’aucune remise ne reste active. Conserver PostgreSQL, `storage` complet et `uploads` dans **le même lot**. Restaurer ce lot hors ligne en préservant l’accès privé de `node` (répertoire des témoins `0700`, fichiers `0600`). Le verrou du noyau ne se sauvegarde pas. Contrôler les droits SQL applicatifs après une restauration sans ACL et la présence du fichier de chaque tentative ouverte avant de redémarrer. Ne jamais faire fonctionner deux copies indépendantes sur les mêmes rappels.

Une tentative ouverte reste à vérifier manuellement dans la fiche, même après restauration. Si son témoin manque, la reprise reste bloquée. Rétablir le volume d’origine cohérent avec la base. Si ce lot est perdu ou si des remises ont pu avoir lieu après la capture, maintenir les rappels suspendus jusqu’à vérification humaine de ces écarts. Restaurer un état antérieur ne permet pas de déduire ce qu’a accepté le relais.

**Retour à une ancienne API.** Avant de la démarrer, arrêter les instances qui remettent des courriels, vérifier la fin des transports et bloquer effectivement les sorties SMTP sur toutes les instances. Une ancienne version ignore les protections ouvertes. Conserver la table et les témoins correspondants. Reprendre les rappels uniquement avec une version qui applique le blocage, après contrôle des [droits et de la reprise manuelle](recette-rappels.md). Rejouer d’anciens scripts de droits ne révoque pas les autorisations ajoutées.

## Charger la démonstration dans l’application de staging

Après intégration des PR #51 et #52, démarrer la pile staging puis exécuter les commandes suivantes dans la même copie du dépôt, avec le même fichier privé et le même projet Compose. Si un nom de projet est précisé avec `-p`, utiliser cette option dans **les deux** fonctions `dc` et `staging_tools`.

```bash
staging_tools build demo-seed
staging_tools run --rm --no-deps demo-seed --confirm
```

La commande lance `db:seed:demo` du paquet DB. Le rôle `facturation_demo_seed` utilise exclusivement `DEMO_DATABASE_URL` et dispose de la lecture et de l’insertion sur les six tables de la démo, ainsi que de l’usage du compteur des numéros internes. L’API lit ces mêmes lignes via `DATABASE_URL` avec `facturation_demo_app`. Le rôle `facturation_demo_migrate` détient les tables et applique les migrations. L’image du seed requiert les sources de la PR #51. Sa construction et son exécution restent manuelles.

Sur une base de démo neuve, le premier passage annonce trois factures créées et le deuxième, zéro. Pour ouvrir l’interface, utiliser un compte de test déjà provisionné. Si un compte fictif doit être créé, définir `ADMIN_EMAIL` et `ADMIN_PASSWORD` dans l’environnement privé de l’opérateur puis appeler explicitement le script d’administration existant.

```bash
dc exec -T -e ADMIN_EMAIL -e ADMIN_PASSWORD api /app/node_modules/.bin/tsx - < packages/db/prisma/seed.ts
```

Après connexion dans le web staging, ouvrir le client **Chantiers de la Comète (démo)** et ses deux chantiers, puis retrouver le brouillon, la facture envoyée `FAC-2025-0001` et la facture payée `FAC-2025-0002`. Le démarrage ordinaire crée zéro compte applicatif et ne lance aucune commande de seed.

## Construction derrière un proxy TLS

Si npm signale `SELF_SIGNED_CERT_IN_CHAIN` sur Codex Cloud, fournir le certificat de session comme secret BuildKit. Enregistrer cette surcharge hors du dépôt et ajouter son chemin comme second `-f` à la commande Compose. Le certificat est monté pendant l’installation npm et la compilation.

```yaml
services:
  migrate:
    build: { secrets: [build_ca] }
  api:
    build: { secrets: [build_ca] }
  web:
    build: { secrets: [build_ca] }
secrets:
  build_ca:
    file: ${CODEX_PROXY_CERT:?certificat de session requis}
```

## Adresse client et quotas HTTP

En staging et en production, Caddy rejoint l’API par le réseau Compose `proxy`. L’API accepte l’adresse transmise uniquement depuis l’IPv4 réservée à Caddy sur ce réseau. Caddy remplace `X-Forwarded-For` par l’adresse du client qu’il a établie. Les quotas de connexion, de renouvellement et d’envoi restent ceux des routes Nest.

Par défaut, Caddy utilise l’adresse du pair TCP. Pour raccorder un frontal TLS séparé, définir `STAGING_INGRESS_IPV4` ou `PRODUCTION_INGRESS_IPV4` à **l’adresse source exclusive de ce frontal telle que Caddy la voit**. Le frontal doit remplacer les en-têtes transmis par le navigateur avec les informations de la connexion qu’il a acceptée. Caddy vérifie ce pair exact et lit la chaîne depuis la droite. Si le NAT donne la même adresse à plusieurs sources, conserver l’option vide jusqu’à ce que le frontal ait son propre chemin réseau. Les clients derrière une même adresse visible partagent alors son quota.

Le réseau de staging utilise `172.30.52.0/29` et l’adresse Caddy `172.30.52.6`. La production utilise `172.30.53.0/29` et `172.30.53.6`. En cas de chevauchement ou pour une deuxième pile sur le même hôte, choisir un sous-réseau libre et une adresse disponible dans ce sous-réseau via les deux variables préfixées `PROXY_SUBNET` et `CADDY_IPV4`.

Le test Caddy utilise une réponse témoin et deux adresses de documentation dans un conteneur sans réseau externe. Le test Jest exerce le garde de débit en mémoire.

```bash
docker run --rm --network none -i -v "$PWD/docker/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine sh -s < docker/test-caddy-client-ip.sh
npm run -w @facturation/api test -- --runInBand src/config/trusted-proxy.spec.ts
```
