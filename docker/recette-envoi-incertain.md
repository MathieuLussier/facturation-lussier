# Premier envoi à vérifier sous les deux comptes API (#252)

## Reproduire sur une base jetable

Partir de `dev` à `ffa9435558c832f3321f814df52f2fdb65e74f78`, qui inclut [la garde des rappels #169](recette-rappels.md). Compiler l’API et le client web dans une copie sans `.env`. Comme pour [#249](recette-renvoi-corrige.md), isoler chaque profil avant et après le correctif. Ici, les clusters PostgreSQL 16.16 ont été créés par `initdb` sans Docker, sur boucle locale avec un socket privé.

- Avant chaque série, appliquer la [garde #49](../scripts/check-test-database.cjs) avec `NODE_ENV=test`, deux URL explicites identiques, rôle et base `facturation_test_reset`. Vérifier le processus créé, son répertoire neuf, le port et le socket dans `postmaster.pid`. Réserver des clusters distincts aux suites ordinaires.
- Les scripts de rôles imposent les noms ci-dessous. Dans chaque cluster attesté, vérifier base et session, appliquer les rôles, puis les 43 migrations et le script de droits complet du profil sous le propriétaire. Aucune permission temporaire. Fournir à Prisma la source explicite du compte API local. Vérifier le port, la base, `current_user = session_user`, le propriétaire distinct et l’absence de CREATE sur le schéma public.

| Profil     | Base fictive           | Propriétaire             | Session API          | Fuseau SQL      |
| ---------- | ---------------------- | ------------------------ | -------------------- | --------------- |
| Staging    | facturation_demo       | facturation_demo_migrate | facturation_demo_app | America/Toronto |
| Production | facturation_production | facturation_prod_migrate | facturation_prod_app | UTC             |

## Droit effectif et non-régression

Le journal PostgreSQL confirme le refus 42501 de l’UPDATE de [markForVerification](../apps/api/src/invoices/invoice-mailing.service.ts) après la tentative indéterminée. Le [contrôle SQL](test-invoice-email-grants.sql) mis à jour échoue aussi sur les douze colonnes initiales. Comparer sous chaque propriétaire les inventaires triés de `information_schema.table_privileges` et `column_privileges` du schéma public. Seul ajout par compte API, `UPDATE ("needsVerification")` sur `public.invoice_email_reservations`, avec `is_grantable = NO`.

Lancer `bash scripts/test-rate-grants.sh` avec la garde active et les binaires PostgreSQL dans PATH. Le test exige exactement treize colonnes modifiables et exerce le marquage sans toucher de ligne. Les 28 refus 42501 par profil restent exigés, dont cinq sur les réservations et sept sur les rappels. Aucun UPDATE global, aucune délégation ou extension au seed. Sur les deux bases jetables, le retrait de ce seul droit colonne sous le propriétaire rétablit les inventaires initiaux et le refus 42501. Le marqueur enregistré reste vrai. Rejouer les anciens GRANT seuls ne le retire pas.

## Parcours réel et transport mémoire

Intercepter Nodemailer en mémoire avant de charger Nest. Activer les gardes et validations HTTP. Par API, préparer trois brouillons indépendants datés du 19 décembre 2026, échéance le 18 janvier 2027, Net 30. Sur chacun, deux heures à 100 $ le 16 décembre, carburant à 20 %, total de 275,94 $, un bon PDF lié à la ligne et une annexe PDF. Dans Chromium, se connecter, ouvrir la fiche puis **Envoyer par courriel**, sélectionner les deux pièces, consulter le PDF et cliquer sur **Envoyer**. Vérifier la version de l’aperçu transmise, les octets des deux pièces et le PDF remis en mémoire.

| Cas sur chaque profil                                     | HTTP         | Référence du PDF | Remises mémoire |
| --------------------------------------------------------- | ------------ | ---------------- | --------------: |
| Délai dépassé pendant DATA puis rejeu du POST             | 503 puis 503 | FAC-2026-0001    |               1 |
| Refus certain 550, EENVELOPE                              | 503          | FAC-2026-0002    |               1 |
| Acceptation puis panne de finalisation, reprise explicite | 503 puis 201 | FAC-2026-0002    |               1 |

1. **Résultat indéterminé.** Fermer le composeur, revenir à la liste, rouvrir la fiche puis se reconnecter dans un nouveau contexte Chromium. Avant, seul « Vérification requise, aucun nouvel envoi possible » persiste. Après, « Envoi à vérifier » reste visible et demande une vérification manuelle. La référence est réservée, sans publication ni preuve d’acceptation. Aucun bouton de nouvel envoi. Le rejeu répond « Envoi déjà en cours ». Relire le brouillon, l’échéance initiale, les montants, les lignes, le bon associé, les pièces téléchargées et l’historique vide. La trace FAILED sans succès et la réservation restent identiques après rejeu et après les deux témoins.
2. **Refus certain.** La fiche signale l’échec sans alerte incertaine. La réservation disparaît et le compteur revient à 1. Seul le numéro libéré est repris par le témoin suivant.
3. **Acceptation durable.** Comme dans [le témoin de reprise](../apps/api/src/invoices/invoice-mailing.e2e.spec.ts), une extension Prisma lève une exception après la création de l’historique dans la transaction de finalisation. Relire avec une seconde connexion la preuve, le rang, la trace SUCCEEDED et le brouillon sans transition. Redémarrer l’API et se reconnecter. Une action explicite dans le composeur finalise la facture avec la référence et l’échéance du PDF accepté (31 janvier 2027). Une seule transition vers ENVOYEE, trace inchangée, réservation supprimée.

## Limite de la cloche (#239)

Après correction, le filtre des factures actives avec `emailReservation.needsVerification = true` retrouve uniquement le brouillon 0001. La fiche renvoie `emailNeedsVerification = true` et sa référence réservée. C’est la source de `VERIFY_SEND` dans [InvoicesService.notifications](../apps/api/src/invoices/invoices.service.ts). Sur les deux comptes, `GET /invoices/notifications` passe de 200 avec liste vide à 500 sur la lecture de `invoice_notification_reads` (42501). La cloche reste à traiter dans #239. Aucun droit ajouté à cette table, aucun clic ni marquage de lecture.
