# Répétition de restauration sur deux piles jetables

Cette recette couvre le [ticket #73](https://github.com/MathieuLussier/facturation-lussier/issues/73)
et la répétition demandée au [#17](https://github.com/MathieuLussier/facturation-lussier/issues/17).
Elle capture PostgreSQL, les pièces jointes dans `storage` et le logo dans `uploads`
au même point de reprise. Exécuter les commandes depuis la racine du dépôt dans
une seule session Bash avec Docker Compose, deux ports loopback libres et
uniquement des données inventées. Le contrôle des lots requiert Linux avec
`/proc`, Node.js (version du dépôt), OpenSSL et `sha256sum`.

Pour la recette ciblée [#179](https://github.com/MathieuLussier/facturation-lussier/issues/179),
suivre [les préconditions spécifiques](#essai-ciblé-179) avant toute opération.
Les commandes Compose de l'essai historique #73 utilisent un autre rôle et un
autre réseau que les bases de test autorisées par la garde #49.

## Préparer deux projets neufs

Créer un répertoire temporaire et deux configurations avec des valeurs générées
pour l’essai. Les services et les images reprennent les définitions Compose et
le Dockerfile du dépôt. Le réseau de la base et de l’API est interne. Seul le web
rejoint aussi un réseau d’accès propre au projet et publie un port loopback.

```bash
set -euo pipefail
umask 077
essai=$(mktemp -d)
prefixe="facturation73$(openssl rand -hex 5)"
depot=$PWD

cat > "$essai/compose.yaml" <<'YAML'
services:
  postgres:
    extends: {file: "${REHEARSAL_REPO}/compose.services.yaml", service: postgres}
    environment:
      POSTGRES_USER: restore_demo
      POSTGRES_DB: restore_demo
      POSTGRES_PASSWORD: "${REHEARSAL_DB_PASSWORD:?}"
  migrate:
    extends: {file: "${REHEARSAL_REPO}/compose.services.yaml", service: migrate}
    image: "${REHEARSAL_IMAGE_PREFIX}-migrate"
    environment:
      DATABASE_URL: &db "postgresql://restore_demo:${REHEARSAL_DB_PASSWORD:?}@postgres:5432/restore_demo"
  api:
    extends: {file: "${REHEARSAL_REPO}/compose.services.yaml", service: api}
    image: "${REHEARSAL_IMAGE_PREFIX}-api"
    environment:
      NODE_ENV: production
      DATABASE_URL: *db
      JWT_ACCESS_SECRET: "${REHEARSAL_JWT_ACCESS:?}"
      JWT_REFRESH_SECRET: "${REHEARSAL_JWT_REFRESH:?}"
      COOKIE_SECURE: "false"
      WEB_ORIGIN: "http://127.0.0.1:${REHEARSAL_WEB_PORT:?}"
      SMTP_HOST: ""
      HTTP_PROXY: ""
      HTTPS_PROXY: ""
      ALL_PROXY: ""
      http_proxy: ""
      https_proxy: ""
      all_proxy: ""
  web:
    extends: {file: "${REHEARSAL_REPO}/compose.services.yaml", service: web}
    image: "${REHEARSAL_IMAGE_PREFIX}-web"
    networks: [default, access]
    ports:
      - "127.0.0.1:${REHEARSAL_WEB_PORT:?}:8080"
volumes:
  pgdata:
  uploads:
  storage:
networks:
  default:
    internal: true
  access: {}
YAML

for entree in source:42731 cible:42732; do
  cote=${entree%:*}
  printf 'REHEARSAL_REPO=%s\nREHEARSAL_IMAGE_PREFIX=%s\nREHEARSAL_WEB_PORT=%s\n' \
    "$depot" "$prefixe" "${entree#*:}" > "$essai/$cote.env"
  for cle in DB_PASSWORD JWT_ACCESS JWT_REFRESH; do
    printf 'REHEARSAL_%s=%s\n' "$cle" "$(openssl rand -hex 32)"
  done >> "$essai/$cote.env"
done

dc() {
  local cote=$1
  shift
  docker compose --project-directory "$depot" --env-file "$essai/$cote.env" \
    -f "$essai/compose.yaml" -p "$prefixe-$cote" "$@"
}
for cote in source cible; do
  filtre="label=com.docker.compose.project=$prefixe-$cote"
  test -z "$(docker ps -aq --filter "$filtre")"
  test -z "$(docker network ls -q --filter "$filtre")"
  test -z "$(docker volume ls -q --filter "$filtre")"
  dc "$cote" config --quiet
done

dc source build
dc source up -d --wait --no-build
curl -fsS --noproxy '*' http://127.0.0.1:42731/api/health
```

Sur Codex Cloud, utiliser le socket Docker géré et, si nécessaire, ajouter à
`dc` le second fichier `-f` décrit dans la
[construction derrière un proxy TLS](README.md#construction-derrière-un-proxy-tls).

## Créer et relever la facture témoin

Utiliser le [script d’administration existant](../packages/db/prisma/seed.ts)
pour provisionner un compte fictif dans la source, puis se connecter sur
`http://127.0.0.1:42731/login`.

```bash
export ADMIN_EMAIL=recette73@example.test
export ADMIN_PASSWORD="$(openssl rand -hex 24)"
dc source exec -T -e ADMIN_EMAIL -e ADMIN_PASSWORD api \
  /app/node_modules/.bin/tsx - < packages/db/prisma/seed.ts
```

Reprendre le client, le premier chantier, l’émetteur et le brouillon des
[données de démo de la PR #51](../packages/db/prisma/demo-fixtures.ts). Pour ce
brouillon, saisir les trois lignes de 6,5 × 125,00 $, 4 × 145,00 $ et
1 × 90,00 $. Garder la facture en brouillon. Conserver son identifiant
(l’URL de la fiche) et relever ses montants.

Depuis **Pièces jointes**, téléverser un PDF créé pour l’essai et nommé
`bon-fictif-73.pdf`. Depuis **Entreprise**, téléverser un logo PNG
distinctif créé pour l’essai. Conserver les deux originaux dans le répertoire
temporaire. Ouvrir le bon, le télécharger, puis ouvrir le PDF de la facture
pour vérifier que le logo personnalisé apparaît.

## Capturer puis restaurer

Arrêter le web et l’API de la source afin de suspendre les écritures pendant
les trois captures. Garder PostgreSQL actif. La cible démarre avec PostgreSQL
seul et sans tables applicatives. Le conteneur ponctuel `api` sert à lire ou à
écrire les volumes comme l’utilisateur de l’application. Il démarre avec
`sh` et sans ses dépendances.

```bash
pg() {
  local cote=$1
  shift
  dc "$cote" exec -T postgres "$@" -U restore_demo -d restore_demo
}
fichiers() {
  local cote=$1
  shift
  dc "$cote" run --rm --no-deps --pull never -T --entrypoint sh api -ec "$@"
}

capturer() (
  set -euo pipefail
  set -C
  local id=$1 volume somme nom
  [[ "$id" =~ ^[0-9a-f]{32}$ ]] || exit 1
  mkdir -- "$essai/$id" || exit 1
  cd -- "$essai/$id" || exit 1
  pg source pg_dump -Fc --no-owner --no-acl > db.dump || exit 1
  for volume in storage uploads; do
    fichiers source "tar -czf - -C /app/apps/api/$volume ." > "$volume.tar.gz" || exit 1
  done
  {
    printf 'facturation-v1 %s\n' "$id"
    for volume in dump storage uploads; do
      case "$volume" in
        dump) nom=db.dump ;;
        *) nom="$volume.tar.gz" ;;
      esac
      test -s "$nom" || exit 1
      somme=$(sha256sum -- "$nom") || exit 1
      printf '%s %s %s\n' "$volume" "$nom" "${somme%% *}"
    done
  } > MANIFEST
  somme=$(sha256sum -- MANIFEST) || exit 1
  printf '%s\n' "${somme%% *}"
)
verifier() (
  cd -- "$essai" || exit 1
  node "$depot/docker/verify-restore.mjs" "$1" "$2"
)

dc source stop web api
producteurs=$(dc source ps --status running -q web api migrate)
test -z "$producteurs"
lot=$(openssl rand -hex 16)
empreinte=$(capturer "$lot")
printf 'Référence de capture à conserver séparément %s %s\n' "$lot" "$empreinte"
```

**Ne laisser aucun autre producteur écrire** jusqu'à la fin de `capturer`.
Lancer cette fonction seule sous `set -e`. Elle crée un dossier privé neuf,
puis le dump, les deux archives et enfin `MANIFEST`. En cas d'échec, écarter
tout le dossier et recommencer avec un identifiant neuf. Ne jamais compléter
un lot après coup ni générer un manifeste à partir de fichiers choisis.
Un ancien lot sans cette preuve reste à vérifier séparément.

Le dossier doit contenir exactement quatre fichiers ordinaires sans lien.
Le manifeste a quatre lignes ASCII terminées par LF. L'en-tête
`facturation-v1 <id>` précède les triplets rôle, nom fixe et SHA-256 en
hexadécimal minuscule, dans l'ordre du code. Conserver **l’identifiant et le SHA-256 du manifeste**
indépendamment du lot dès la capture. Cela détecte aussi le transfert simultané
d’un composant et de sa ligne valide depuis un autre lot. Passer ces deux
valeurs d’origine au vérificateur depuis le répertoire parent de confiance.
Il ne prend aucun chemin du manifeste.

Garder le parent et le lot **immuables** jusqu'à la fin de la restauration
(accès exclusif ou montage en lecture seule). Le contrôle fixe le répertoire
par descripteur, refuse les liens et compare les métadonnées avant et après
lecture. Il ne peut empêcher un remplacement après son retour. Vérifier
avant toute opération cible, puis de nouveau juste avant `pg_restore`.
Tout refus interrompt la suite, sans essai de réparation ni extraction.
Utiliser le même dossier vérifié pour les trois entrées.

```bash
verifier "$lot" "$empreinte" || exit 1
dc cible up -d --wait postgres
test "$(pg cible psql -X -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0
fichiers cible 'for volume in storage uploads; do test -z "$(ls -A "/app/apps/api/$volume")"; done'
verifier "$lot" "$empreinte" || exit 1
pg cible pg_restore --exit-on-error --single-transaction --no-owner --no-acl < "$essai/$lot/db.dump"
for volume in storage uploads; do
  fichiers cible "tar --no-same-owner --no-same-permissions -xzf - -C /app/apps/api/$volume" \
    < "$essai/$lot/$volume.tar.gz"
done
dc cible up -d --wait --no-build
curl -fsS --noproxy '*' http://127.0.0.1:42732/api/health
```

Dans une nouvelle session Chromium, ouvrir `http://127.0.0.1:42732/login`,
se connecter avec le même compte fictif et retrouver la facture depuis
**Factures**. Vérifier le même identifiant et les quatre montants. Dans
**Pièces jointes**, ouvrir puis télécharger le bon sous son nom d’origine.
Comparer les octets, par exemple avec
`cmp "$essai/bon-fictif-73.pdf" /chemin/du/telechargement/bon-fictif-73.pdf`.
Dans **Voir le PDF**, vérifier que le logo fictif apparaît dans l’en-tête.

Vérifier les noms des deux projets avant `dc source down --volumes` et
`dc cible down --volumes`. Ces commandes ciblent seulement les projets
générés ci-dessus. Supprimer ensuite le répertoire temporaire de l’essai et
les téléchargements fictifs.

## Résultat historique #73 et limites

Essai exécuté le 9 décembre 2026 sur le SHA
`1737577295e468eac413aedc6b977810e7bc6193`, avec Docker Compose 2.40.3,
PostgreSQL 16.16 et Chromium 156 piloté par Playwright. Le client, le chantier,
l’émetteur et le brouillon ont été créés via l’API applicative à partir des
données de démo. Le bon et le logo ont été téléversés dans le navigateur.

| Contrôle             | Résultat observé                                                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Séparation des piles | Deux projets distincts avec leurs propres réseaux et volumes `pgdata`, `storage` et `uploads`. La cible comptait zéro table applicative et ses deux volumes de fichiers étaient vides avant la restauration.                                             |
| Point de reprise     | Web et API source arrêtés. Dump PostgreSQL et deux archives locales contrôlés par `sha256sum -c`. Restauration PostgreSQL en une transaction, puis extraction des deux archives avant de démarrer l’application cible.                                   |
| Facture              | Connexion normale, puis ouverture du même brouillon depuis la liste sur les deux piles. Sous-total 1 482,50 $, TPS 74,13 $, TVQ 147,88 $, total 1 704,51 $.                                                                                              |
| Bon                  | Aperçu PDF rendu dans Chromium. Téléchargement sous le nom `bon-fictif-73.pdf` et comparaison octet par octet avec l’original. 16 759 octets et le même SHA-256 sur les deux piles (`025dd80694d1fa3ec0fcb040bef48932591bd504e3b1981dc73c0709e1d9d980`). |
| Logo                 | Même PNG servi sur les deux piles. Le logo magenta « DÉMO 73 » apparaît dans l’en-tête du PDF réellement rendu dans Chromium. Les captures des deux aperçus de facture sont identiques.                                                                  |
| Courriel             | `SMTP_HOST` vide et zéro trace de courriel dans chacune des deux bases.                                                                                                                                                                                  |

La répétition porte sur un brouillon fictif et une restauration à la même
révision. Elle utilise un rôle PostgreSQL jetable et ne vérifie pas la
reconstitution des rôles, des droits, des secrets ou du frontal TLS de
production. Le stockage, la rétention et l’automatisation des sauvegardes
réelles relèvent du [#18](https://github.com/MathieuLussier/facturation-lussier/issues/18).

## Essai ciblé 179

Le contrôle porte sur l’intégrité accidentelle et l’association des trois
composants. Une personne pouvant refaire le lot et sa référence peut les
falsifier. Le vérificateur ne signe rien, n’interprète ni SQL ni tar et
ne garantit ni l’innocuité des archives ni l’arrêt effectif des écritures.
Réserver la restauration à une source de confiance. Deux fichiers strictement
identiques restent indiscernables. Un contrôle de santé ne prouve pas la
cohérence des données.

### Contrôle hors connexion

Depuis la racine, exécuter sur Linux la partie de `npm test` dédiée au lot.

```bash
node --test --test-name-pattern='restore preflight' scripts/test-entrypoints.test.mjs
```

Le test fabrique deux jeux A/B distincts et altère uniquement des fichiers
fictifs jetables. Chaque vérification démarre dans un processus sans
variables d’environnement, avec lecture seule imposée par Node et sans droit
de créer des processus. La sonde intercepte connexions, écoute, moteur Prisma
et commandes externes. Chaque cas exige zéro appel, le code de sortie et le
motif attendus. Les deux jeux passent séparément. Mélanges dans les deux sens,
échange de rôles, ligne et fichier copiés ensemble, référence incorrecte,
absences, ajouts, corruption, chemins et liens sont refusés.

### Répétition avec l’API

Reprendre [l’isolation du #175](https://github.com/MathieuLussier/facturation-lussier/issues/175)
et les fonctions de capture ci-dessus, avec les adaptations suivantes.

1. Sur une nouvelle instance et un arbre sans `.env`, examiner le cache npm,
   exécuter `npm ci`, `npm run build`, `npm run type-check` et `npm run lint`.
   Arrêter sur échec. Prévoir deux clusters 16 jetables sans réseau Docker
   (`--network none`), sans port publié, avec chacun un volume neuf, un
   répertoire PGDATA et des dossiers privés `storage` et `uploads` distincts.
   Réserver deux ports loopback libres, hors du service par défaut.
2. Contrôler hors connexion les métadonnées de provisioning (conteneur,
   volume, dossiers vides, réseau, port, base et rôle) avant initialisation
   de chaque pile. Garder la cible non créée jusqu’à la fin des refus.
   Dans un environnement enfant explicite par pile, définir `NODE_ENV=test`,
   `SMTP_HOST` vide et les deux variables `DATABASE_URL` et
   `LOCAL_TEST_DATABASE_URL` identiques, avec `127.0.0.1`, le port prévu,
   le rôle et la base `facturation_test_reset`. Utiliser uniquement des
   secrets jetables. Exécuter `node scripts/check-test-database.cjs` dans ce
   même environnement avant **chaque** préparation, connexion, migration,
   seed, démarrage, capture et restauration. Aucun repli. Arrêter au moindre doute.
3. Initialiser la source avec `initdb`, créer la base en mode mono-utilisateur,
   relever l’identifiant par `pg_controldata` avant connexion et confirmer
   ensuite l’identité complète et l’absence de tables publiques par SQL.
   Adapter `pg` à un `docker exec` sur l’identifiant vérifié avec hôte, port,
   rôle et base explicites. Pour l’API et Prisma, relayer le seul port local
   vers `nc 127.0.0.1 <port>` dans ce conteneur. Adapter `fichiers` pour
   archiver les dossiers de travail locaux de l’API. Déployer les migrations
   et lancer `packages/db/prisma/seed.ts` seulement sur la source.
4. Se connecter à l’API, créer un achat fictif de 11 498 cents. Envoyer
   `R1.png` par `PUT /purchases/{id}/receipt` (champ `file`). Placer un
   témoin A dans `uploads`. Arrêter l’API et tout autre producteur, confirmer
   l’absence d’autres sessions puis capturer A et conserver sa référence.
   Relancer la source, remplacer R1 par R2 via le même PUT avec
   `?replaces={idR1}`, modifier le témoin en B, comparer le téléchargement à
   l’original, arrêter les écritures et capturer B avec une nouvelle référence.
5. Vérifier A et B séparément. Dans des parents temporaires distincts,
   copier les lots en conservant les noms et références d’origine. Substituer
   le stockage dans les deux sens, puis, séparément, les uploads ou le dump
   de A dans B. Tester aussi le stockage de A accompagné de sa ligne de
   manifeste dans B. Exiger cinq refus avant de poursuivre.
6. Vérifier à nouveau B seul. Préparer la cible selon les étapes 2 et 3 sans
   migrations ni seed. Confirmer un identifiant système différent, zéro table
   et deux dossiers vides. Revérifier B, restaurer en une transaction puis
   extraire ses deux archives comme ci-dessus. Démarrer la même API avec
   de nouveaux secrets de session. Après connexion, vérifier l’achat,
   le témoin B et `GET /purchases/{id}/receipt/{idReçu}` pour R2 et R1.
   Arrêter les processus et supprimer seulement les conteneurs, volumes et
   répertoires créés pour l’essai. Vérifier leur absence.

### Résultats du #179

Base applicative `c2009a0434f1f6e27718d3610b258753d08b7598`, Node 24.22.3,
npm 11.19.1, PostgreSQL 16.16. Les prérequis ont passé avant préparation
des bases. Les deux scripts de test Node ont passé (52 tests).

| Pile   | Ports PostgreSQL / API | Préfixes conteneur / volume     | Identifiant système   |
| ------ | ---------------------- | ------------------------------- | --------------------- |
| Source | 55791 / 45791          | `f4066c759b73` / `c6c77fbc800b` | `7724140325747519514` |
| Cible  | 55792 / 45792          | `45d5238dceab` / `e1be351df647` | `7724140395247894554` |

Les deux identités ont été confirmées, avec uniquement `lo` dans chaque
conteneur et zéro table publique à la première connexion. 40 migrations
appliquées sur la source. A (`5f4a521d0d08d2a7e0f4539f9938da59`) et B
(`4d842b2677750eb8771b54e4c1e086da`) acceptés séparément, cinq mélanges
refusés avant création de la cible. Seul B a été restauré.

Même achat de 114,98 $, témoin B, nom `R2.png` et 259 octets identiques à
l’original sur les deux API (SHA-256
`3ae290ec0588192d5fa5fd0197c3686ec97dd65c825eb0d7a07c366d78d9bbeb`).
R1 a renvoyé HTTP 404 et ses octets étaient absents du stockage restauré.
Transport SMTP désactivé. Suppression des deux conteneurs, volumes et
dossiers d’essai vérifiée. Aucune sauvegarde réelle inspectée.
