# Répétition de restauration sur deux piles jetables

Cette recette couvre le [ticket #73](https://github.com/MathieuLussier/facturation-lussier/issues/73)
et la répétition demandée au [#17](https://github.com/MathieuLussier/facturation-lussier/issues/17).
Elle capture PostgreSQL, les pièces jointes dans `storage` et le logo dans `uploads`
au même point de reprise. Exécuter les commandes depuis la racine du dépôt dans
une seule session Bash avec Docker Compose, deux ports loopback libres et
uniquement des données inventées.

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

dc source stop web api
test -z "$(dc source ps --status running -q web api migrate)"
pg source pg_dump -Fc --no-owner --no-acl > "$essai/db.dump"
for volume in storage uploads; do
  fichiers source "tar -czf - -C /app/apps/api/$volume ." > "$essai/$volume.tar.gz"
done
(
  cd "$essai"
  sha256sum db.dump storage.tar.gz uploads.tar.gz > SHA256SUMS
  sha256sum -c SHA256SUMS
)

dc cible up -d --wait postgres
test "$(pg cible psql -X -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0
fichiers cible 'for volume in storage uploads; do test -z "$(ls -A "/app/apps/api/$volume")"; done'
pg cible pg_restore --exit-on-error --single-transaction --no-owner --no-acl < "$essai/db.dump"
for volume in storage uploads; do
  fichiers cible "tar --no-same-owner --no-same-permissions -xzf - -C /app/apps/api/$volume" \
    < "$essai/$volume.tar.gz"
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

## Résultat et limites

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
