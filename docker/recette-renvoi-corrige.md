# Renvoi corrigé après acceptation du transport (#249)

Sur `dev` à `03ce4a561b1264d816ac4a07f80de590381e9e4e`, reproduire [l’incident de la correction carburant](recette-correction-carburant.md#refus-et-limites). Pour un renvoi Net 30 avec changement de montant, [InvoiceMailingService](../apps/api/src/invoices/invoice-mailing.service.ts) enregistre l’acceptation avant de classer la tentative. PostgreSQL refuse l’UPDATE de cette réservation (42501) bien que le transport ait déjà accepté le PDF.

## Isolation et droits effectifs

- Répertoire sans `.env`, `npm ci` et `npm run build` avant les bases. PostgreSQL 16.16 Docker, un conteneur neuf par profil, données en mémoire. Avant connexion, contrôler hors ligne l’identifiant, le montage temporaire, la publication sur 127.0.0.1, le PID, le répertoire, le port interne 5432 et le socket. Appliquer [la garde #49](../scripts/check-test-database.cjs) avec `NODE_ENV=test` et deux URL explicites identiques (`DATABASE_URL` et `LOCAL_TEST_DATABASE_URL`, rôle et base `facturation_test_reset`) dans l’environnement de chaque exécution.
- Les scripts de rôles exigent les noms ci-dessous. Dans chaque conteneur attesté, créer la base fictive du profil, appliquer les rôles puis exécuter les 42 migrations SQL et les droits sous le propriétaire. Utiliser le socket du conteneur pour psql et une source Prisma explicite pour l’API sur le même port publié. Vérifier la base, le fuseau, le propriétaire de la réservation et `current_user = session_user` sous le rôle API. Les suites ordinaires ont leur propre cluster jetable.

| Profil fictif | Base / port                    | Propriétaire             | Session API          | Fuseau          |
| ------------- | ------------------------------ | ------------------------ | -------------------- | --------------- |
| Staging       | facturation_demo / 56719       | facturation_demo_migrate | facturation_demo_app | America/Toronto |
| Production    | facturation_production / 56729 | facturation_prod_migrate | facturation_prod_app | UTC             |

Sous chaque propriétaire, comparer les inventaires triés de `information_schema.table_privileges` et `column_privileges` pour le schéma public, avant et après application du script de droits complet du profil. Aucun ajout temporaire. **Quatre lignes ajoutées par rôle API**, toutes `UPDATE`, `is_grantable = NO`, sur `invoice_email_reservations` uniquement. Chacune des quatre écritures isolées avec `WHERE false` échouait avec 42501.

| Colonne                 | Valeur relue dans la preuve avant classement |
| ----------------------- | -------------------------------------------- |
| `resendTotalCents`      | 83 817                                       |
| `resendPreviousDueDate` | 30 janvier 2027                              |
| `resendTermDays`        | 30                                           |
| `resendDueDate`         | 31 janvier 2027                              |

Le [contrôle SQL des réservations](test-invoice-email-grants.sql) exécuté par [le test des droits](../scripts/test-rate-grants.sh) exige exactement 12 colonnes modifiables au lieu de 8. Il exerce les deux écritures de preuve sans toucher de ligne. Aucun UPDATE global, droit de délégation ou accès du seed aux réservations. **21 refus 42501 par profil** avec les [contrôles des taux](../scripts/test-rate-grants.sql), dont cinq sur les réservations (UPDATE de `invoiceId`, `token`, `createdAt`, TRUNCATE et ALTER TABLE).

## Parcours cumulé #234, #243, #244 et #249

Recette locale distincte du contrôle SQL en CI. Utiliser l’API Nest et le client web compilés, avec authentification et validations actives. Intercepter Nodemailer en mémoire avant de charger l’application. Compter chaque remise, conserver les PDF et relire la preuve avec un second client Prisma sous le même rôle.

1. Reprendre [le chantier et les trois journées du 16 au 18 décembre](recette-correction-carburant.md#parcours-combiné-sans-droits-temporaires). Vérifier les voyages à 2 000, 2 500 et 3 000 cents, le brouillon à 84 507 cents puis le taux du 16 à 20 % et les trois bons PDF associés.
2. Le 31 décembre 2026 simulé, lire `first-send-pdf` et soumettre version, échéance, horodatage et pièces à `POST /invoices/:id/send`. Résultat 201, une remise, 84 967 cents, échéance du 30 janvier et réservation libérée.
3. Le 1er janvier 2027, conserver la version de `resend-pdf`, corriger le taux du 16 à 15 % par `PATCH /invoices/:id/fuel` (200). Rappel refusé (400, `INVOICE_REMINDER_INELIGIBLE`). Renvoi avec l’ancien aperçu refusé (409, `INVOICE_RESEND_PREVIEW_STALE`). Zéro remise supplémentaire, trace initiale inchangée et aucune réservation.
4. Dans Chromium, se connecter, ouvrir la fiche, choisir **Envoyer par courriel**, sélectionner les trois bons, ouvrir le PDF joint puis cliquer **Envoyer**. Contrôler `resend: true` et la version du nouvel aperçu dans le POST. Vérifier avec `pdftotext` l’aperçu et le PDF accepté à 838,17 $ et l’échéance du 31 janvier. Une seule remise du renvoi.

| Témoin par profil         | Référence     | Renvoi à jour       | Finalisation explicite | Remises du renvoi |
| ------------------------- | ------------- | ------------------- | ---------------------- | ----------------: |
| Dev, HTTP                 | FAC-2026-0002 | 503, preuve absente | 409                    |                 1 |
| Droits corrigés, Chromium | FAC-2026-0003 | 201                 | 409, déjà finalisé     |                 1 |
| Interruption, Chromium    | FAC-2026-0005 | 503, preuve durable | 204 puis 409           |                 1 |
| Retrait, HTTP             | FAC-2026-0006 | 503, preuve absente | 409                    |                 1 |

**Interruption après persistance.** Sur 0005, une extension Prisma de la fixture interrompt une seule fois la requête de classement (`SET "acceptedAttemptOrder" = COALESCE(...)`) après relecture indépendante de l’acceptation. Réponse `INVOICE_RESEND_FINALIZATION_PENDING`, trace initiale intacte et preuve durable sans rang. Recharger la fiche et cliquer **Finaliser sans renvoyer** (`POST /invoices/:id/finalize-resend`). Le compteur reste à deux, premier envoi compris, même après la seconde demande de finalisation.

Sur les deux profils, 0003 et 0005 conservent leur référence, leurs trois bons téléchargés à l’identique, leurs associations et l’unique transition de BROUILLON à ENVOYEE. Réservation supprimée. La trace SUCCEEDED reprend instant, objet et destinataire de la preuve, avec 83 817 cents et rang de succès identique au rang de tentative (4 et 8 respectivement). La fiche reprend l’échéance du PDF. Le blocage du rappel lié au montant disparaît. Sur 0003 seulement, demander ensuite un rappel explicite au total corrigé (201, une remise distincte).

## Retrait et limites

Sur chaque base jetable, révoquer sous le propriétaire uniquement UPDATE des quatre colonnes du tableau pour le rôle API. Rejouer les anciens GRANT ne retirerait rien. Zéro différence avec les inventaires initiaux, quatre écritures isolées à nouveau refusées (42501), contrôle SQL en échec comme avant le correctif. Les succès restent lisibles. Refaire le parcours sur une nouvelle facture (0006).

Pour 0002 et 0006, `INVOICE_RESEND_ACCEPTANCE_NOT_SAVED` après acceptation en mémoire. Réservation conservée sans instant d’acceptation ni preuve de renvoi, dernière trace à 84 967 cents et échéance inchangée. La finalisation seule refuse la reprise. Conserver l’incertitude et vérifier manuellement, sans retransmission.

Constat distinct du renvoi corrigé, l’UPDATE de `needsVerification` utilisé par `markForVerification` pour une acceptation initiale incertaine reste refusé (42501 sur une écriture sans ligne). Aucun droit ajouté pour ce cas. Aucun SMTP réel, serveur existant ou déploiement.
