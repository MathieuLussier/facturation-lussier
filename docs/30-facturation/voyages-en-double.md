# Majoration des voyages en double par date de travaux

## Changer le taux d’un chantier

Dans le projet, le réglage indique le taux applicable aujourd’hui au Québec, le taux de départ et les changements datés. Le champ modifiable contient le dernier pourcentage enregistré, qui peut être futur. Pour le modifier, saisir la première date de travaux au nouveau taux. La date est incluse. Les deux camions d’un chantier suivent le même calendrier.

Chaque intervention utilise la date civile de son bon, y compris quand le travail se termine le lendemain. La date d’émission et l’heure d’envoi n’interviennent jamais dans le choix du taux. Avec un changement au jeudi 17 décembre 2026 et un tarif de 125 $/h, voici le résultat attendu avant taxes.

| Travaux | Camion | 9 h ordinaires | 2 h 30 en double incluses | Supplément |
| --- | --- | ---: | ---: | ---: |
| Mercredi 16 | A | 1 125,00 $ | 20 % | 62,50 $ |
| Jeudi 17 | B | 1 125,00 $ | 25 % | 78,13 $ |

Le sous-total est de **2 390,63 $**. Le calcul utilise le tarif effectif de chaque ligne et arrondit uniquement le montant final de la majoration. Une durée en double se saisit par quarts d’heure.

## Compatibilité et limites

- La migration crée uniquement la table des changements. Le champ existant `Project.doubleTripRateBps` conserve sa valeur de départ sans date connue. Avant le premier changement explicite, ce taux reste celui proposé aux brouillons. Il ne prouve aucun tarif historique. Les lignes émises conservent leurs propres valeurs. La migration ne lit ni ne modifie les factures ou les PDF.
- Une valeur absente permet la saisie initiale habituelle. Zéro est un taux connu. On ne peut pas effacer un taux connu pour le réinitialiser.
- Le premier changement peut viser une date de travaux passée. Les suivants doivent être strictement postérieurs au dernier changement enregistré. La correction d’une date existante et l’insertion entre deux changements demandent une décision distincte.
- La case d’admissibilité reste globale. La décocher conserve les pourcentages et interdit la majoration dans les brouillons. Aucune période de désactivation ou de réactivation n’est déduite. Réactiver séparément avant de modifier un taux connu.
- Aucun recalcul automatique à l’envoi. Un brouillon déjà enregistré doit être ouvert en modification pour vérifier et accepter les écarts. Il n’y a pas d’actualisation en direct dans un assistant ouvert.

## Contrat de sauvegarde

Le PATCH du projet transmet le nouveau `doubleTripRateBps` (0 à 10 000), `doubleTripEffectiveFrom` (AAAA-MM-JJ) et la version `expectedUpdatedAt` relue. La transaction verrouille le chantier avant la vérification, puis ajoute une entrée unique par chantier et date. Une version dépassée entraîne un refus 409. Rouvrir le réglage après relecture. Les lectures exposent `doubleTripRateChanges` dans l’ordre chronologique.

En création et en modification, le serveur verrouille le chantier en lecture et compare `doubleTrip.expectedRateBps` au dernier taux applicable à chaque bon. En cas d’écart, le refus 400 `DOUBLE_TRIP_RATE_CHANGED` déclenche la relecture du seul chantier. Le formulaire conserve ses journées, les bons et la version de facture. Vérifier chaque ligne signalée et accepter son nouveau taux avant d’enregistrer. Pour changer un taux déjà sauvegardé, la ligne doit aussi confirmer l’ancien taux via `confirmedPreviousRateBps`. Les restrictions de correction après émission restent en vigueur.
