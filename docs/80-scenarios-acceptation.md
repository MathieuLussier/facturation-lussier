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

Deux camions ont des bons signés et numérisés pour un même client et chantier pendant une même semaine. Une seule facture est proposée pour ce chantier, avec les dates et les heures par camion et les bons correspondants.

## SC-005 — Séparer deux chantiers d'un même client

Si un des camions travaille aussi sur un second chantier pendant la même semaine, le second chantier a sa propre facture. Aucun bon signé ne passe d'une facture à l'autre.

## SC-006 — Appliquer une surcharge carburant hebdomadaire

**Étant donné** un tarif de base de 140,00 $/h, une surcharge de 6 % et 9,50 heures,

**quand** la responsable saisit la surcharge sur la facture,

**alors** :

```text
tarif effectif = 140,00 × 1,06 = 148,40 $/h
montant avant taxes = 148,40 × 9,50 = 1 409,80 $
```

Le PDF doit rendre visibles le tarif de base, le pourcentage et le tarif effectif. Les taxes s'appliquent au montant de 1 409,80 $.

## SC-007 — Facturer sans surcharge

**Étant donné** qu'aucune surcharge ne s'applique pour la semaine,

**quand** la valeur est absente ou égale à zéro,

**alors** le tarif effectif est égal au tarif de base et aucune mention de surcharge n'est affichée sur la facture.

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

## SC-012 — Numériser un bon papier

**Étant donné** un bon papier rapporté au bureau,

**quand** la responsable le numérise depuis l'application de bureau,

**alors** le fichier est rattaché au bon de travail et l'application peut proposer des valeurs extraites.

Les valeurs incertaines doivent être validées avant de marquer le bon comme vérifié.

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
