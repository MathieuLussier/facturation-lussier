# Facturation Lussier

Application de facturation **B2B** pour le Québec (TPS 5 % + TVQ 9,975 %),
multi-utilisateurs. Monorepo npm workspaces + Turbo.

| Workspace | Rôle |
|-----------|------|
| `apps/api` | API NestJS + Prisma/PostgreSQL |
| `apps/web` | Frontend Vite + React 19 + Tailwind 4 |
| `desktop` | Coquille Electron (charge l'app web + numérisation WIA/eSCL) |
| `packages/core` | Logique métier partagée (calcul TPS/TVQ, types) |
| `packages/db` | Schéma Prisma, migrations, seed |
| `packages/ui` | Composants React + thème Tailwind partagés |
| `packages/config` | Configs TypeScript partagées |

## Prérequis

- **Node 24** (voir `.nvmrc`)
- **Docker** (pour PostgreSQL en local)
- **`flock` d’util-linux** pour les téléversements de reçus si l’API tourne hors de son conteneur Debian.

## Démarrage

```bash
# 1. Dépendances
npm install

# 2. Variables d'environnement (copier puis compléter)
cp .env.example .env
#    Requis : JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, DATABASE_URL,
#             ADMIN_EMAIL, ADMIN_PASSWORD. En production : NODE_ENV=production.

# 3. PostgreSQL
docker compose up -d

# 4. Base : migrations + utilisateur admin
npm run db:migrate
npm run -w @facturation/db db:seed

# 5. Lancer l'API (:4001) et le web (:4000)
npm run dev
```

> ⚠️ `npm run db:migrate` (prisma migrate dev) peut réinitialiser la base de dev ;
> relancer `db:seed` ensuite (sinon le login admin échoue).

L'app est servie sur http://localhost:4000 (le web proxifie `/api` vers `:4001`).

## Durée de connexion

La case **Rester connecté** est décochée par défaut. Le choix peut encore
être modifié à l’écran du second facteur. Seule une connexion complète
avec la case cochée fixe une échéance de 30 jours (30 × 24 h, arrondie
à la seconde inférieure). Le raccourci local sans mot de passe en est exclu.

Sur le même profil de navigateur, la reprise après fermeture utilise le
cookie HttpOnly et la preuve de la même session, avec les verrous entre
onglets habituels. L’application ne conserve ni mot de passe ni code.
Chaque rotation garde la même échéance. Un accès reste limité à
`ACCESS_TTL` et au temps restant. Déconnexion, révocation et réinitialisation
du mot de passe invalident la session. Un autre profil ou une session expirée
exige une nouvelle connexion avec le second facteur si le compte l’utilise.

La migration additive `20261221010000_remember_session` ajoute
`auth_sessions.remembered` avec la valeur par défaut `false`. Les sessions
existantes et les connexions sans la case conservent le renouvellement
glissant (`REFRESH_TTL`, sept jours par défaut), y compris après fermeture.
Appliquer la migration avant la nouvelle API et remplacer toutes les anciennes
instances avant d’activer la case. Avant de revenir à une ancienne API,
révoquer les sessions mémorisées car elle ignorerait leur échéance fixe.

## Scripts

```bash
npm run build         # build tous les workspaces (turbo)
npm run lint          # eslint
npm run type-check    # tsc --noEmit
npm test              # tests unitaires + intégration (turbo)
npm run test:local:reset # reset DB de test jetable + seed + tests
npm run test:e2e      # tests Chromium (API compilée + base jetable préparée)
npm run format        # prettier --write
```

## Tests

### Vérifier les refus sans base

Depuis la racine, après `npm ci`, lancer
`node --test scripts/test-local-reset.test.mjs scripts/test-entrypoints.test.mjs`.
Les tests emploient des paramètres fictifs et interceptent les connexions et les
sous-processus. Ils couvrent le reset, le contrôle CI, Jest et Playwright.

### Tester l’application avec PostgreSQL

Utiliser une instance PostgreSQL **jetable et isolée**. La base et le rôle doivent
tous deux s’appeler `facturation_test_reset`. En local, réserver au test un rôle
non administrateur propriétaire de cette seule base. Ne jamais utiliser un tunnel,
un serveur partagé ou une base contenant des données à conserver.

Dans un terminal dédié, fournir explicitement `LOCAL_TEST_DATABASE_URL` avec
`127.0.0.1` ou `[::1]`, un port et, au besoin, le seul paramètre `?schema=public`.
Jest et Playwright exigent la même valeur dans `DATABASE_URL`. Ni `.env`, ni
`NODE_ENV=test`, ni la boucle locale seule n’autorisent une cible.

```bash
# Adapter le port et le mot de passe fictifs à l’instance jetable.
export LOCAL_TEST_DATABASE_URL='postgresql://facturation_test_reset:mot-de-passe-de-test@127.0.0.1:55432/facturation_test_reset'
export DATABASE_URL="$LOCAL_TEST_DATABASE_URL" NODE_ENV=test
export ADMIN_EMAIL=admin@facturation.local ADMIN_PASSWORD=local-admin-password-not-for-prod
export JWT_ACCESS_SECRET=local-test-access-secret-not-for-prod
export JWT_REFRESH_SECRET=local-test-refresh-secret-not-for-prod
export E2E_EMAIL="$ADMIN_EMAIL" E2E_PASSWORD="$ADMIN_PASSWORD"

npm run build
npm run test:local:reset  # efface la base dédiée, applique les migrations, seed puis npm test
# Sur cette base préparée, pour relancer uniquement la suite API
npm run -w @facturation/api test -- --runInBand

npx playwright install chromium
npm run test:e2e -- smoke.e2e.ts
```

Le reset ignore la cible ambiante `DATABASE_URL` et utilise exclusivement
`LOCAL_TEST_DATABASE_URL`. Ses valeurs par défaut ci-dessus sont personnalisables
avec `LOCAL_TEST_ADMIN_EMAIL`, `LOCAL_TEST_ADMIN_PASSWORD`,
`LOCAL_TEST_JWT_ACCESS_SECRET` et `LOCAL_TEST_JWT_REFRESH_SECRET`. Dans ce cas,
aligner aussi les variables de relance et les identifiants Chromium.

Laisser les ports 4000 et 4001 libres. Playwright démarre puis arrête son propre
serveur web et son API sur la base contrôlée. Il refuse une autre `E2E_BASE_URL`.
Pour exécuter tous les scénarios avec les mêmes limites de connexion que la CI,
lancer les quatre lots sur une base préparée dans le même terminal.

```bash
(
  set -e
  achats='(purchase-receipts|purchases)\.e2e\.ts'
  for lot in 1/3 2/3 3/3; do
    npm run test:e2e -- --shard="$lot" --grep-invert "$achats"
  done
  npm run test:e2e -- --grep "$achats"
)
```

Après les essais, supprimer l’instance jetable et son stockage pour éliminer
aussi les comptes et données fictifs restants. Fermer le terminal de test.
La CI fournit un service PostgreSQL éphémère par job et contrôle sa cible
avant les migrations et le seed.

En production, limiter la vérification de disponibilité à une lecture de
`GET /health` de l’API. Ne jamais y lancer les suites, le reset ou le seed de test.

## Déploiement (aperçu)

- API : `npm run build` puis `node apps/api/dist/main.js` (définir `NODE_ENV=production`,
  les secrets JWT, `DATABASE_URL`, `COOKIE_SECURE=true`, `WEB_ORIGIN`).
- Migrations en production : `npm run -w @facturation/db db:deploy` (prisma migrate deploy).
  Pour les migrations des rangs et des réservations SMTP, suspendre les nouveaux
  envois, attendre la fin des envois et écritures en cours, puis arrêter toutes les anciennes
  instances API. Appliquer les migrations avant de démarrer les nouvelles instances.
  L’heure de succès déjà enregistrée est conservée. Si le dernier essai était
  un succès, son rang sert de rang initial du succès. Après un échec, un succès
  historique reçoit le rang initial 0. La séquence ordonne les réservations sur
  une même base PostgreSQL, entre workers et après redémarrage de l'API.
  L’envoi réserve la facture dans `invoice_email_reservations` avant sa lecture
  et garde la réservation jusqu’au résultat du transport, à son rang et à la fin
  d’une éventuelle compensation. La réservation survit à une coupure de connexion
  ou à l’arrêt de l’API. Une demande qui trouve la facture réservée reçoit
  immédiatement HTTP 503 « Envoi déjà en cours ».
  Si une réservation subsiste après un incident, suspendre les envois de la facture,
  confirmer l’arrêt du processus propriétaire, vérifier le résultat auprès du
  transport et rapprocher la trace avant de libérer manuellement cette réservation.
- Web : `npm run -w @facturation/web build` → servir `apps/web/dist` derrière un reverse
  proxy qui route `/api` vers l'API.
- Desktop : `npm --prefix desktop run build:win` (voir `desktop/README`).

### Courriels de facture et rappels

- Sur le serveur de développement déployé, garder `NODE_ENV=production` et injecter
  `SMTP_DEPLOYMENT_MODE=demo` ainsi que `SMTP_TEST_RECIPIENT` dans l'environnement
  privé du processus API. `SMTP_TEST_RECIPIENT` doit contenir une seule adresse
  simple, sans nom affiché, espaces ni liste. La boîte de test reçoit seule le
  message et figure seule dans le champ `To`.
- En production, définir explicitement `SMTP_DEPLOYMENT_MODE=production` pour
  envoyer aux destinataires saisis. Ajouter cette variable aux déploiements SMTP
  existants avant d'adopter ce changement.
- Si le mode est absent ou inconnu, ou si l'adresse de test est absente ou invalide
  en mode démo, l'API renvoie une erreur 503 avant toute livraison SMTP. Pour
  désactiver SMTP, laisser `SMTP_HOST` vide.

Pour Docker, suivre la [configuration SMTP et la surcharge de démonstration](docker/README.md). Le formulaire affiche le destinataire
prévu. Après un envoi de test, l’interface affiche une confirmation générique. La trace de
l’envoi de facture indique la boîte de test, y compris en cas de refus du transport.
Un rappel utilise le même routage et préserve la trace du dernier envoi de facture.

#### Résultat de `POST /invoices/:id/remind`

- **201** `{"sent":true}` — Le relais a accepté le rappel et la mise à jour de
  `lastReminderSentAt` est confirmée. La date reste celle du rappel accepté le plus récent.
- **503** `INVOICE_REMINDER_TRACE_UNCONFIRMED` — Le relais a accepté le rappel,
  mais la mise à jour a levé une erreur ou n’a pas confirmé une ligne. Ne pas
  répéter le POST. Vérifier les journaux du relais et relire la fiche avant
  tout nouvel envoi. La date précédente peut subsister même après acceptation.
- **503** `INVOICE_REMINDER_REJECTED` — Refus explicite du relais avant acceptation.
  La date reste inchangée.
- **503** `INVOICE_REMINDER_ACCEPTANCE_UNCONFIRMED` — Le transport ne confirme
  ni acceptation ni refus. Aucun changement de date. Un 503 sans code métier ou
  une réponse perdue ne prouve pas un refus.

Le champ `code` distingue les résultats. L’acceptation ne prouve pas la
livraison au destinataire. Aucun renvoi ni nouvelle écriture automatique. Si la trace
est incertaine, le composeur garde le destinataire saisi, l’objet, le message et la
sélection des pièces en lecture seule jusqu’à sa fermeture. Après fermeture,
actualisation ou reconnexion, seule la date enregistrée en base est disponible.
Sans écriture, il n’existe aucune preuve durable de cette tentative dans la fiche,
ni de blocage entre sessions.
