# Surcharge carburant

Le fonctionnement décrit ici constitue la [cible V1](workflow.md#état-livré-et-cible-v1).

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

Le [PDF cible](https://github.com/MathieuLussier/facturation-lussier/issues/28) garde les heures facturables, le tarif normal effectif et le montant sur la ligne de service. La sous-ligne carburant indique le pourcentage et le montant du camion pour la journée. Lorsqu'un voyage en double est facturé, sa sous-ligne indique les heures en double, le pourcentage contractuel et le montant de la majoration. L'arrondi des lignes de surcharge reste à valider selon le #28.

À la finalisation, conserver le taux horaire normal effectif appliqué et le détail du supplément par camion et journée, avec le pourcentage et le montant avant taxes. La traçabilité prévue comprend l'utilisateur, la date et l'heure de saisie et une note facultative sur la période ou la source. Une modification future du tarif du chantier ne modifie pas une facture finalisée.

## Point ouvert

La source officielle et la méthode contractuelle de détermination du pourcentage restent à documenter après consultation d'autres chauffeurs, contrats ou clients.
