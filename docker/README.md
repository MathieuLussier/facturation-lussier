# Facturation dans Docker

Depuis la racine du dépôt, utiliser Docker Compose v2.22 ou ultérieur. Le démarrage historique de PostgreSQL seul reste disponible avec `docker compose up -d postgres` et son volume local habituel.

| Fichier de la pile complète | Projet par défaut        | Port web sur 127.0.0.1 | Application                   |
| --------------------------- | ------------------------ | ---------------------- | ----------------------------- |
| `compose.dev.yaml`          | `facturation-dev`        | 4000                   | Nest et Vite en développement |
| `compose.staging.yaml`      | `facturation-staging`    | 4100                   | API compilée, web statique    |
| `compose.production.yaml`   | `facturation-production` | 4200                   | API compilée, web statique    |

Les trois piles partagent les définitions de `compose.services.yaml`. Chaque projet crée son réseau, ses conteneurs et ses trois volumes nommés pour PostgreSQL, les logos et les pièces jointes. L’API et PostgreSQL sont accessibles sur le réseau du projet. Le navigateur s’adresse au web et utilise le même hôte pour `/api/*`. Un frontal HTTPS séparé pourra relayer vers le port web local de la pile choisie.

## Paramètres privés

Choisir un fichier distinct **hors du dépôt**, accessible uniquement à son propriétaire. Utiliser le préfixe `DEV_`, `STAGING_` ou `PRODUCTION_` pour chaque variable. Les noms de base et de rôle PostgreSQL sont propres à chaque pile.

| Suffixe de variable                       | Valeur                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `DB_PASSWORD`                             | Mot de passe propre au projet. Utiliser une valeur hexadécimale aléatoire pour pouvoir l’insérer directement dans l’URL PostgreSQL.        |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Deux secrets aléatoires distincts, renouvelés pour chaque environnement.                                                                   |
| `WEB_ORIGIN`                              | Origine HTTPS exacte du navigateur en préprod et production, sans chemin ni barre finale. En dev, l’origine est `http://localhost:<port>`. |
| `WEB_PORT`                                | Port hôte facultatif. Voir les valeurs par défaut ci-dessus.                                                                               |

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
    for cle in DB_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET; do
      printf '%s_%s=%s\n' "$prefixe" "$cle" "$(openssl rand -hex 32)"
    done
    printf '%s_WEB_ORIGIN=%s\n' "$prefixe" 'https://staging.example.invalid'
  } > "$fichier"
)
```

En dev et en staging, le Compose fixe `SMTP_HOST` à une chaîne vide. Le service de courriel de l’API rejette alors l’envoi avec HTTP 503. En production, SMTP reste désactivé par défaut. Une configuration explicite peut fournir `PRODUCTION_SMTP_HOST`, `PRODUCTION_SMTP_PORT`, `PRODUCTION_SMTP_SECURE`, `PRODUCTION_SMTP_FROM` et, si nécessaire, `PRODUCTION_SMTP_USER` et `PRODUCTION_SMTP_PASS`. Pour les tests, laisser l’hôte SMTP vide.

## Démarrage et arrêt manuels

Définir `pile` et `fichier` comme ci-dessus. Sur une base existante, sauvegarder PostgreSQL et les fichiers téléversés avant les migrations. Conserver les mêmes noms de projet et fichiers de secrets pour réutiliser les données.

```bash
dc() { docker compose --env-file "$fichier" -f "compose.$pile.yaml" "$@"; }
dc config --quiet
dc build
dc up -d
dc ps -a
dc logs migrate
```

Le service ponctuel `migrate` attend PostgreSQL et applique les migrations versionnées avec `db:deploy`. L’API attend sa réussite. La création des comptes relève d’une étape séparée. Pour vérifier la pile de préprod sur le port par défaut, ouvrir `http://127.0.0.1:4100/login` et interroger `curl -fsS http://127.0.0.1:4100/api/health`. La réponse attendue contient `"db":true`. Un appel anonyme à `/api/auth/me` doit rendre 401. La préprod et la production exigent un mot de passe et émettent des cookies de session sécurisés pour le frontal HTTPS.

En dev, `dc up --watch` synchronise les sources API et web. Après un changement de dépendances ou de configuration, relancer `dc up -d --build`. Le raccourci de connexion avec mot de passe vide s’applique uniquement en développement à un compte actif existant.

`dc down` arrête la pile en conservant les volumes. Pour les essais jetables, utiliser dès le départ un nom de projet unique avec `-p`, de nouveaux secrets et un port libre. Réserver toute suppression de volume aux ressources identifiées de cet essai.

## Raccord futur du jeu de démonstration

Le chantier de données fictives fournit une commande distincte. Après son intégration à `dev`, une étape manuelle dédiée pourra exécuter `npm run -w @facturation/db db:seed:demo -- --confirm` depuis un environnement qui contient ce script. Prévoir pour cette étape une base de démonstration sur le réseau privé, joignable sous `demo-postgres:5432/facturation_demo`, avec le rôle `facturation_demo_seed`. Fournir son URL via `DEMO_DATABASE_URL`, séparément de `DATABASE_URL` utilisée par l’application. La pile staging actuelle utilise `postgres:5432/facturation_staging`. Le démarrage et les migrations ne lancent aucun seed.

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
