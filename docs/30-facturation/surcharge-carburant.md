# Surcharge carburant

## Périmètre du brouillon (#178 et #182)

Dans le menu **Action** du brouillon, choisir **Ajouter une surcharge carburant**. Le pourcentage est vide à l’ajout. La même commande est accessible dans le formulaire de saisie.

- **Une journée** propose uniquement les dates travaillées de la facture. Depuis une ligne, la date est présélectionnée. Modifier le taux d’une journée recalcule tous ses camions.
- **Tous les camions, toute la semaine** affiche le nombre de jours et de services concernés dans ce seul brouillon. Vérifier les montants puis cocher la confirmation si des taux différents sont remplacés ou retirés. Même un taux dont le montant arrondi vaut zéro est pris en compte. Chaque journée reste modifiable séparément. Une journée ajoutée plus tard n’hérite d’aucun taux.
- Si la facture couvre plusieurs semaines, utiliser **Une journée**. Si une intervention horaire est incomplète ou ambiguë, corriger la saisie avant d’appliquer un taux positif à la semaine. Aucune application partielle.

**Annuler** laisse le brouillon intact. Le champ vide empêche la confirmation. Pour retirer la surcharge, saisir 0 %. Après **Confirmer**, choisir **Enregistrer** dans le formulaire pour sauvegarder ensemble les changements.

La date est celle du début des travaux, y compris pour une fin le lendemain. La facture détermine le chantier. Le taux est stocké une seule fois par facture et date, en centièmes de pourcentage (deux décimales, sans plafond métier de 100 %). Le montant en cents est conservé sur chaque intervention. Le PDF et la fiche lisent ces valeurs. Chaque intervention conserve son propre bon.

- Le serveur recalcule les montants à chaque sauvegarde du brouillon. Une date omise dans les changements de taux garde son taux tant qu’il reste une intervention horaire identifiée ce jour-là.
- Retirer la dernière intervention retire le taux du jour. Si on recrée ensuite cette journée, il faut réappliquer la surcharge explicitement. Aucun taux n’est proposé pour une autre journée.
- Deux interventions horaires du même camion le même jour rendent la base ambiguë. Pour les facturer, laisser la journée sans surcharge ou retirer explicitement son taux. La règle d’agrégation reste à confirmer.
- Après émission, la saisie du carburant est fermée et la base des suppléments émis reste figée. La correction des autres lignes reste possible selon les règles existantes. Le carburant oublié après envoi relève de la suite de #26 et #7.

Le reste du document décrit la [cible V1](workflow.md#état-livré-et-cible-v1).

## Saisie volontaire et taux partagé en V1

Dans une facture modifiable, la responsable choisit **Ajouter une surcharge** depuis une ligne de service et saisit elle-même le pourcentage. Le champ s'ouvre vide, sans valeur suggérée. Une valeur vide ou de 0 % ne produit aucune surcharge facturée ou visible au PDF.

Le pourcentage est commun aux camions facturés pour le même chantier et la même date travaillée. L'ajouter ou le modifier depuis un camion actualise les montants de tous les camions ayant travaillé sur ce chantier ce jour-là. Chaque camion garde son propre montant et au maximum une sous-ligne par journée. Les autres dates, les autres chantiers et les factures closes sont hors de la portée de ce taux ([#26](https://github.com/MathieuLussier/facturation-lussier/issues/26)).

## Calcul par camion et journée

```text
montant du service avant taxes = heures facturables × taux horaire normal effectif
montant carburant = montant du service avant taxes × (pourcentage carburant / 100)
montant du voyage en double = heures en double × taux horaire normal effectif × (pourcentage contractuel / 100)
```

Le taux horaire normal effectif est celui appliqué à la ligne, prérempli depuis le chantier ou corrigé sur la ligne ([#29](https://github.com/MathieuLussier/facturation-lussier/issues/29)). Les heures facturables sont calculées à partir du début, de la fin et du lunch en minutes entières ([#39](https://github.com/MathieuLussier/facturation-lussier/issues/39)). Elles comprennent déjà les heures en double. La base du carburant exclut les taxes et la majoration de [voyage en double](https://github.com/MathieuLussier/facturation-lussier/issues/30). Chaque supplément se calcule indépendamment.

Exemple fictif pour deux camions sur le même chantier et la même journée, avec un taux de carburant saisi de 18 %.

| Camion | Service au taux normal effectif | Carburant à 18 % | Majoration de voyage en double |
| --- | ---: | ---: | ---: |
| A | 9 h × 125,00 $/h = 1 125,00 $ | 202,50 $ | 3 h × 125,00 $/h × 20 % = 75,00 $ |
| B | 7 h × 125,00 $/h = 875,00 $ | 157,50 $ | Aucune |

Pour le camion A, le total avant taxes est de 1 402,50 $. Si la responsable passe le taux de carburant à 20 % depuis le camion B, les montants de carburant deviennent 225,00 $ pour A et 175,00 $ pour B, chacun sur sa sous-ligne existante. La TPS et la TVQ sont calculées sur le montant incluant la surcharge ([RM-020](../40-regles-metier.md)).

## Présentation et historique

Le [PDF cible](https://github.com/MathieuLussier/facturation-lussier/issues/28) garde les heures facturables, le tarif normal effectif et le montant sur la ligne de service. La sous-ligne carburant indique le pourcentage et le montant du camion pour la journée. Lorsqu'un voyage en double est facturé, sa sous-ligne indique les heures en double, le pourcentage contractuel et le montant de la majoration. L’arrondi de #178 s’effectue sur le service déjà arrondi au cent. Ainsi, 7 h 03 à 132,73 $/h donnent 935,75 $ de service et 168,44 $ de carburant à 18 %. La validation de la présentation complète reste suivie dans #28.

À la finalisation, conserver le taux horaire normal effectif appliqué et le détail du supplément par camion et journée, avec le pourcentage et le montant avant taxes. La traçabilité prévue comprend l'utilisateur, la date et l'heure de saisie et une note facultative sur la période ou la source. Une modification future du tarif du chantier ne modifie pas une facture finalisée.

## Point ouvert

La source officielle et la méthode contractuelle de détermination du pourcentage restent à documenter après consultation d'autres chauffeurs, contrats ou clients.
