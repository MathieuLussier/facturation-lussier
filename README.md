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

## Scripts

```bash
npm run build         # build tous les workspaces (turbo)
npm run lint          # eslint
npm run type-check    # tsc --noEmit
npm test              # tests unitaires + intégration (turbo)
npm run test:local:reset # reset DB de test jetable + seed + tests
npm run test:e2e      # tests E2E Playwright (app + DB requises — voir e2e/)
npm run format        # prettier --write
```

## Tests

- **Unitaires / intégration** : `npm test` (Jest côté API, Vitest côté web/core/ui).
  Les tests e2e de l'API (`auth.e2e.spec.ts`) tournent contre un vrai PostgreSQL —
  lancer avec l'environnement chargé, ex. `npx dotenv-cli -e .env -- npm test`.
- **Local reproductible** : `npm run test:local:reset` réinitialise une base jetable,
  applique les migrations, crée l’utilisateur admin de test, puis lance `npm test`.
  Créer d’abord une base et un rôle dédiés, tous deux nommés
  `facturation_test_reset`. Le rôle doit être non administrateur, propriétaire
  de cette base de test seulement. Ne jamais utiliser un serveur ou un rôle qui
  héberge des données à conserver. Il n’y a pas de cible implicite : fournir
  `LOCAL_TEST_DATABASE_URL` avec une adresse de boucle locale littérale et un
  port explicite. Par exemple, avec des identifiants fictifs :
  `postgresql://facturation_test_reset:mot-de-passe-de-test@127.0.0.1:55432/facturation_test_reset?schema=public`.
  Autres réglages de test : `LOCAL_TEST_ADMIN_EMAIL`, `LOCAL_TEST_ADMIN_PASSWORD`,
  `LOCAL_TEST_JWT_ACCESS_SECRET`, `LOCAL_TEST_JWT_REFRESH_SECRET`.
  Vérifier le garde-fou sans connexion à PostgreSQL :
  `node --test scripts/test-local-reset.test.mjs`.
- **E2E navigateur** : `npm run test:e2e` (Playwright, Chromium embarqué). Requiert
  l'app démarrée + DB seedée ; identifiants via `E2E_EMAIL` / `E2E_PASSWORD`.

La **CI** (`.github/workflows/ci.yml`) exécute build + lint + type-check + tests +
e2e contre un PostgreSQL de service.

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
