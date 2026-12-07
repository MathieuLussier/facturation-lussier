# Roadmap fonctionnelle

## Phase 1 — Premier parcours hebdomadaire utilisable

Priorité : terminer un parcours de bout en bout avec un client et des chantiers fictifs, du regroupement hebdomadaire et des justificatifs jusqu’au PDF vérifiable. Valider l’échéance initiale (facture, projet, client, puis 30 jours calendaires à compter de l’envoi réussi, sans décalage pour un jour non ouvrable) et les lignes par date, camion et heures. Réutiliser l’existant. L’envoi peut rester manuel pour ce premier essai et toute vérification d’envoi utilise un transport simulé.

Après le premier parcours, compléter les fonctionnalités suivantes :

- conditions de paiement par client et projet;
- date d'échéance;
- [surcharge carburant V1](30-facturation/surcharge-carburant.md) saisie volontairement par chantier et journée, avec une sous-ligne et un montant par camion;
- historique des tarifs appliqués;
- impression du dossier client;
- composeur FR/EN et envoi explicite du courriel;
- historique des envois;
- tableau des factures échues;
- brouillons de relance avec validation humaine.

### Reprise Odoo avant la bascule

Priorité secondaire, après le premier parcours : concevoir l’import des factures Odoo existantes et le valider avant de remplacer Odoo. Prévisualiser sans écrire, préserver références et dates, rapprocher montants, statuts et soldes, et empêcher les doublons à la réimportation. Confirmer le format et la portée avant de figer la reprise. Commencer avec des exports fictifs.

## Phase 2 — Dossiers et numérisation

- dossier de facturation hebdomadaire;
- [parcours V1 des bons](30-facturation/workflow.md#création-du-brouillon-et-ajout-des-bons) avec choix manuel du client puis du chantier, création du brouillon, ajout individuel des scans et rattachement manuel aux interventions;
- rattachement des billets de carrière;
- validation de la numérisation native Windows depuis le brouillon, distincte de l'ajout de fichiers par navigateur;
- checklist de complétude;
- PDF combiné;
- regroupement par semaine, entreprise cliente et chantier;
- traçabilité ligne de facture vers justificatifs.

## Phase 3 — Calls et partage de SMS

- partage du texte depuis l'application SMS;
- extraction des champs;
- conservation du message original;
- validation des champs critiques;
- boîte de réception des calls;
- affectation des chauffeurs et camions;
- statut opérationnel du call.

## Phase 4 — Bons numériques terrain

- interface mobile;
- saisie du début, pause et fin;
- calcul des heures;
- voyages et tonnage;
- signature;
- photos et billets;
- transmission immédiate;
- mode papier de secours.

## Phase 5 — Automatisation avancée

- détection d'anomalies;
- OCR amélioré pour une évolution après le parcours V1 des bons;
- reconnaissance des formats de SMS;
- tarifs hebdomadaires proposés;
- paiements partiels;
- rapprochement bancaire;
- portail client;
- tableaux de rentabilité.

## Stratégie de livraison

Chaque phase doit suivre :

1. documentation de la règle;
2. maquette;
3. validation avec la responsable et les chauffeurs;
4. modèle de données;
5. API;
6. interface;
7. tests métier;
8. essai sur un vrai dossier;
9. ajustements;
10. déploiement graduel.
