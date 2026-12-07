# Scénarios métier et critères d'acceptation

Ces scénarios serviront à concevoir les maquettes, les tests d'intégration et les tests E2E. Les données sont volontairement génériques.

## SC-001 — Importer un call partagé depuis un SMS

**Étant donné** qu'un chauffeur reçoit un SMS contenant une date, une heure, un projet, des lieux, un contact et un nombre de camions,

**quand** il partage le texte vers Facturation Lussier,

**alors** l'application :

- conserve le texte original;
- propose les champs extraits;
- signale les champs manquants ou incertains;
- exige une confirmation avant de créer le call validé;
- permet le copier-coller comme solution de repli.

## SC-002 — Affecter deux camions au même call

**Étant donné** qu'un call demande deux camions,

**quand** les deux chauffeurs et véhicules sont sélectionnés,

**alors** deux affectations distinctes sont créées sous le même call.

Chaque affectation doit pouvoir évoluer indépendamment : acceptée, en cours, terminée, annulée ou incomplète.

## SC-003 — Produire un bon distinct par camion

**Étant donné** que deux camions travaillent le même jour sur le même chantier,

**quand** le travail se termine,

**alors** chaque camion possède son propre bon avec :

- sa référence composée du camion et du numéro de bon;
- ses heures ou quantités;
- sa signature;
- ses pièces justificatives;
- son statut de vérification.

## SC-004 — Regrouper deux camions sur une facture hebdomadaire

Dans ce scénario cible V1, deux camions fictifs travaillent le lundi sur le même chantier; seul le camion A travaille le mardi. La responsable choisit manuellement le client puis le chantier, crée le brouillon, joint les bons signés un à un et saisit les interventions. Sur chaque ligne, elle saisit le numéro du bon et choisit le scan correspondant.

Une seule facture regroupe les trois interventions de la semaine locale du lundi au dimanche, avec les heures et le bon de chaque camion et journée travaillée. Aucune intervention n'est créée pour le camion B le mardi. Vérifier que la date de remise ou de numérisation ne déplace pas une intervention dans une autre semaine et qu'une seconde préparation du même groupe ne crée aucun doublon. Voir [#26](https://github.com/MathieuLussier/facturation-lussier/issues/26) et [#39](https://github.com/MathieuLussier/facturation-lussier/issues/39).

## SC-005 — Séparer deux chantiers d'un même client

Si un des camions travaille aussi sur un second chantier pendant la même semaine, le second chantier a sa propre facture. Aucun bon signé ne passe d'une facture à l'autre.

## SC-006 — Appliquer une surcharge carburant par chantier et journée

Dans l'[exemple fictif du guide carburant](30-facturation/surcharge-carburant.md#calcul-par-camion-et-journée), la responsable saisit volontairement 18 % depuis le camion A. Le PDF cible montre le taux de 18 % sur chaque sous-ligne de cette journée, avec un montant de 202,50 $ pour A (1 125,00 $ × 18 %) et de 157,50 $ pour B (875,00 $ × 18 %), chacune sous le bon camion. La ligne de voyage en double de 75,00 $ du camion A reste distincte. Les 3 h en double sont comprises dans ses 9 h de service au taux normal, et la majoration de 75,00 $ est exclue de la base du carburant.

En passant à 20 % depuis B, les deux sous-lignes existantes sont actualisées à 225,00 $ et 175,00 $, sans doublon. Vérifier qu'une autre journée, un autre chantier, une facture close et un camion absent ne sont pas touchés.

## SC-007 — Facturer sans surcharge

Pour un chantier et une journée donnés, vérifier le brouillon avant toute saisie, puis avec le champ laissé vide et avec 0 %. Dans les trois cas, la ligne de service reste au taux horaire normal effectif et le PDF cible n'affiche aucune sous-ligne carburant.

## SC-008 — Utiliser un profil de facturation propre au projet

**Étant donné** qu'un projet possède un nom légal, une adresse ou un contact de facturation différent de ceux du client principal,

**quand** une facture est créée pour ce projet,

**alors** le profil du projet est utilisé.

En l'absence de profil de projet, les valeurs du client sont utilisées.

## SC-009 — Imprimer un dossier client

**Étant donné** une facture finalisée avec deux bons signés et des billets,

**quand** la responsable clique sur **Imprimer le dossier client**,

**alors** elle obtient un document ou une série de documents dans l'ordre suivant :

1. facture;
2. bons signés;
3. billets de carrière;
4. autres justificatifs sélectionnés.

## SC-010 — Préparer un courriel de facture

Sélectionner une langue (français ou anglais) : le premier modèle disponible correspond au chantier, au client ou aux réglages généraux, dans cet ordre. Modifier le sujet ou le message ne change que le courriel courant. Le PDF et les scans du bon chantier sont visibles avant l'envoi. Préparer ne déclenche pas l'envoi. Un échec d'envoi simulé ne marque pas la facture comme envoyée et ne démarre pas le délai.

## SC-011 — Préparer une relance

**Étant donné** une facture non payée dont l'échéance est dépassée,

**quand** la règle de relance devient applicable,

**alors** l'application crée un brouillon que la responsable peut modifier, envoyer, reporter, ignorer ou remplacer par une note d'appel téléphonique.

## SC-012 — Numériser des bons papier dans le brouillon

**Étant donné** un brouillon déjà créé pour un client et un chantier fictifs et deux bons papier signés,

**quand** la responsable numérise les bons un à un depuis ce brouillon dans l'application Windows,

**alors** elle obtient deux pièces jointes distinctes sur la facture. Elle saisit les interventions, indique le numéro de chaque bon et sélectionne elle-même le scan qui correspond au camion et à la journée de la ligne. Vérifier que les scans ne déclenchent ni reconnaissance automatique ni création de lignes.

Pour l'essai navigateur, joindre séparément les deux fichiers fictifs déjà numérisés via le sélecteur de fichiers. Vérifier le même rattachement manuel. La numérisation directe se valide séparément sous Windows ([#26](https://github.com/MathieuLussier/facturation-lussier/issues/26)).

## SC-013 — Facturer au voyage ou à la tonne

**Étant donné** un travail qui n'est pas payé à l'heure,

**quand** des billets de carrière justifient les voyages ou le tonnage,

**alors** la ligne de facture utilise l'unité appropriée et reste traçable jusqu'aux billets concernés.

## SC-014 — Remettre les bons de la semaine

**Étant donné** qu'un chauffeur a conservé ses bons et billets papier pendant la semaine,

**quand** il les remet à la responsable le vendredi,

**alors** le système doit pouvoir enregistrer :

- le chauffeur et le camion;
- la semaine concernée;
- la date de remise;
- les bons et billets reçus;
- les documents encore manquants;
- la personne ayant confirmé la réception.

La date de remise ne doit pas remplacer la date réelle du travail.

## SC-015 — Envoyer une première facture avec les instructions bancaires

**Étant donné** qu'aucun envoi d'instructions bancaires n'est enregistré pour le profil de facturation,

**quand** la responsable prépare la première facture,

**alors** l'application propose le spécimen de chèque comme pièce jointe sensible sans l'envoyer automatiquement.

La responsable doit le sélectionner explicitement. Après l'envoi, l'historique conserve le destinataire, la date, l'utilisateur et la version du document, sans exposer les coordonnées bancaires dans les journaux.

## SC-016 — Enregistrer un paiement annoncé par courriel

**Étant donné** qu'un avis de dépôt reçu par courriel mentionne le numéro d'une facture,

**quand** la responsable ouvre cette facture et clique sur **Marquer comme payée**,

**alors** elle peut saisir la date réelle de réception et confirmer le mode `DEPOT_DIRECT`.

Après confirmation, l'application :

- passe la facture au statut `PAYEE`;
- conserve l'utilisateur et l'horodatage;
- permet d'ajouter une référence ou une note;
- arrête les relances prévues;
- n'effectue aucune modification automatique uniquement parce qu'un courriel a été reçu.

Le format détaillé des scénarios de paiements partiels ou de dépôts couvrant plusieurs factures demeure à compléter pendant la découverte.

## SC-ÉCH-01 — Résoudre l'échéance initiale

Avec des factures fictives envoyées à la même date :

| Facture | Chantier | Client | Délai attendu |
| --- | --- | --- | --- |
| 45 jours | 15 jours | 60 jours | 45 jours |
| Hérité | 15 jours | 60 jours | 15 jours |
| Hérité | Aucun | 60 jours | 60 jours |
| Hérité | Aucun | Aucun | 30 jours |

Un brouillon n'active pas le délai; l'exception n'affecte que sa facture. Les dates manuelles existantes sont préservées lors de la transition.

## SC-ÉCH-02 — Ne pas décaler un jour non ouvrable

- Facture sans réglage particulier, envoyée avec succès le 3 décembre 2026 : un délai de 30 jours donne le samedi 2 janvier 2027, pas le lundi suivant.
- Facture sans réglage particulier, envoyée avec succès le 25 novembre 2026 : un délai de 30 jours donne le vendredi 25 décembre 2026, même si c'est un jour férié.
- Une exception de 45 jours sur une facture envoyée le 18 novembre 2026 donne aussi le samedi 2 janvier 2027. Le réglage de l'autre facture ne change pas.
- Ni la création d'un brouillon ni un échec d'envoi ne déclenche le calcul.

## SC-IMP-01 — Prévisualiser et réimporter un export fictif

L'aperçu ne modifie rien. Après un import d'essai, les références, dates, montants, statuts et soldes correspondent à la source. Une deuxième importation de la même source ne crée pas de doublons.
