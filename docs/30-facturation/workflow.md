# Workflow de facturation

## État livré et cible V1

Sur `dev`, la facture peut déjà être enregistrée en brouillon. Le formulaire permet de choisir un projet (dont il reprend le client) ou de choisir directement un client. La vue de facture permet de joindre un fichier, d'utiliser le scanner dans l'application Windows et de consulter l'aperçu PDF. Les lignes reposent sur une quantité et un tarif saisis.

Le regroupement, l'ordre de sélection client puis chantier, la saisie structurée des interventions, le lien du bon à la ligne et les suppléments décrits ci-dessous constituent la cible V1.

## Fréquence

Les chauffeurs remettent normalement les bons et billets de la semaine le vendredi. Cette remise alimente la vérification et la préparation des factures hebdomadaires.

## Destinataire

La facture peut être adressée :

- à l'entreprise cliente;
- ou à un profil de facturation propre au projet.

Le projet peut donc définir son propre nom légal, son adresse, son contact, son courriel et ses conditions de paiement. En l'absence de valeurs propres au projet, celles du client sont utilisées.

## Regroupement V1

Une facture regroupe les interventions d'un même client et d'un même chantier du lundi au dimanche inclus, selon la date locale du travail. La date du scan et celle de la remise du bon ne déterminent pas la semaine. Deux chantiers d'un client restent séparés. Voir l'[exception de clôture de trimestre](#exception-de-clôture-de-trimestre).

Les interventions des deux camions peuvent figurer sur la même facture. Ajouter une ligne seulement pour une intervention réellement travaillée, avec le camion, la date et les heures correspondantes.

### Exception de clôture de trimestre

Lorsqu'une date de clôture de trimestre validée par l'entreprise tombe pendant la semaine de facturation, répartir les travaux du même client et du même chantier selon leur date locale. Les travaux jusqu'à la date de clôture inclusivement appartiennent à la période qui se termine. Ceux effectués après cette date appartiennent à la période suivante. Produire deux factures seulement si les deux périodes contiennent des travaux. Si une seule période contient des travaux, produire une seule facture. Voir la [règle confirmée dans le #26](https://github.com/MathieuLussier/facturation-lussier/issues/26).

Exemple fictif du #26. Si la clôture validée est le 30 novembre et que le chantier a des travaux les 30 novembre et 1er décembre dans la même semaine, les bons du 30 novembre vont sur la facture de la période qui se termine et ceux du 1er décembre sur la facture de la période suivante.

## Création du brouillon et ajout des bons

1. Dans **Nouvelle facture**, choisir manuellement le client, puis son chantier, et créer le brouillon. La présence de scans ne déclenche pas la création d'une facture.
2. Depuis ce brouillon, numériser les bons signés un à un avec **Numériser** dans l'application Windows et joindre chaque résultat à la facture. Dans le navigateur, joindre un fichier déjà numérisé depuis le sélecteur de fichiers. L'essai web et la validation de la numérisation directe Windows sont distincts.
3. Ajouter manuellement les interventions. Pour chacune, choisir le camion et la date travaillée, saisir le début, la fin et la durée du lunch non payable en minutes. Le temps facturable est la fin moins le début moins le lunch, calculé en minutes entières sans arrondi commercial ajouté ([#39](https://github.com/MathieuLussier/facturation-lussier/issues/39)). Le taux horaire est prérempli d'après le chantier et reste modifiable sur la ligne ([#29](https://github.com/MathieuLussier/facturation-lussier/issues/29)).
4. Sur chaque ligne de travail, saisir le numéro du bon signé et sélectionner manuellement le scan correspondant. Le camion, la journée et le chantier sont déjà déterminés par la ligne et la facture. Le système ne lit ni ne vérifie automatiquement le bon et ne crée aucune intervention à partir du scan ([#26](https://github.com/MathieuLussier/facturation-lussier/issues/26)).

## Traçabilité et suppléments

La facture affiche sur la ligne de service le numéro du bon que le client retrouve sur sa copie papier. Les autres travaux restent traçables jusqu'à leurs justificatifs. Les suppléments carburant et voyage en double suivent le camion et la journée de cette intervention et ne demandent pas de bon supplémentaire.

La ligne de service conserve toutes les heures au taux horaire normal effectif. Le [guide carburant](surcharge-carburant.md) décrit le taux partagé par chantier et journée et le montant propre à chaque camion. Le [voyage en double](https://github.com/MathieuLussier/facturation-lussier/issues/30) facture seulement sa majoration. Le [PDF cible](https://github.com/MathieuLussier/facturation-lussier/issues/28) affiche chaque supplément sur sa propre sous-ligne, dans le bloc du bon camion et de la bonne journée.

## Conditions de paiement de la facture initiale

Retenir le premier délai défini : **facture → chantier (projet) → entreprise cliente → 30 jours**. Le sélecteur de la facture permet de garder le délai hérité ou de le remplacer pour cette facture seulement. Par exemple, choisir 45 jours ne modifie ni le chantier, ni le client, ni les autres factures.

Le délai commence à la date d'envoi de la facture, jamais à la création du brouillon. Un échec d'envoi intégré ne déclenche pas le délai. La méthode de confirmation d'un envoi manuel reste à valider. Préserver les échéances manuelles des factures existantes pendant la transition.

L'échéance initiale est la date d'envoi réussi plus le nombre de jours calendaires retenu. Par défaut : 30 jours pile. Aucun décalage si la date tombe un samedi, un dimanche, un jour férié ou une fermeture interne. Un délai configuré change le nombre de jours, pas le calcul. Seuls les choix exacts du sélecteur et le traitement des renvois restent à confirmer. Le [report après paiement partiel](report-echeance-apres-paiement-partiel.md) est un parcours distinct et hors de cette première passe.

## Finalisation

Avant finalisation, vérifier :

- au moins une ligne;
- les bons signés associés aux interventions travaillées;
- tarifs et quantités;
- surcharge;
- taxes;
- destinataire;
- délai, ainsi que l’échéance si l’envoi a été confirmé;
- pièces obligatoires.

À la finalisation :

- attribuer la référence officielle;
- figer les tarifs et calculs;
- générer le PDF;
- marquer les bons comme facturés;
- conserver un instantané des informations de facturation.

## Impression

Le bouton **Imprimer le dossier client** génère, dans l'ordre :

1. facture;
2. bons signés;
3. billets de carrière;
4. autres justificatifs.

Options :

- PDF combiné;
- documents séparés;
- sélection des pièces;
- copie interne;
- copie client.

## Courriel (cible après le premier essai interne)

L'envoi peut rester manuel pendant le premier essai. À terme, **Préparer le courriel** ouvre le composeur sans envoyer. La responsable choisit le français ou l'anglais; le sujet et le message proviennent du premier modèle disponible dans cette langue : chantier, entreprise cliente, réglages généraux. La responsable peut les modifier pour cette facture sans changer le modèle enregistré. La langue du courriel ne détermine pas la langue du PDF.

Avant l'envoi, le composeur affiche le destinataire, le PDF de la facture et les scans des bons signés correspondant aux interventions facturées. Ne jamais joindre un bon de l'autre chantier. Le format des scans (séparés ou combinés) reste à confirmer. La politique du spécimen de chèque demeure distincte.

Au premier envoi, si un bon attendu manque, le composeur cible affiche un avertissement orange avec le nombre de bons manquants. Il précise le camion et la date lorsque le rattachement permet de les déterminer. La responsable peut revenir joindre le bon ou confirmer explicitement l'envoi. Voir le [#26](https://github.com/MathieuLussier/facturation-lussier/issues/26).

Seule l'action explicite **Envoyer la facturation** expédie le courriel depuis l'application. Un échec ne laisse pas une nouvelle facture marquée envoyée et ne démarre pas le délai. Valider le parcours avec un transport simulé.

## Spécimen de chèque

Le spécimen permet au destinataire de configurer le dépôt direct. Il contient des renseignements sensibles et doit être conservé dans un stockage privé.

Le système doit proposer une politique configurable :

- premier envoi seulement;
- chaque courriel de facture;
- jamais automatiquement.

Ordre de résolution proposé :

1. choix effectué pour le courriel en cours;
2. politique du profil de facturation du projet;
3. politique du client;
4. politique par défaut de l'entreprise.

Même lorsqu'une politique ajoute automatiquement le spécimen :

- sa présence est clairement affichée dans le composeur;
- la responsable peut le retirer avant l'envoi;
- l'historique conserve la version transmise;
- les coordonnées bancaires ne sont pas recopiées dans les journaux;
- le document n'est pas ajouté automatiquement aux relances.

La recommandation actuelle, à confirmer, est de le cocher par défaut pour chaque courriel de facture et de le laisser décoché pour les relances.

## Historique des envois

Conserver :

- date et heure;
- utilisateur;
- destinataires;
- objet;
- pièces jointes;
- canal;
- statut de remise disponible;
- erreur éventuelle;
- indication qu'un spécimen de chèque a été transmis;
- version du document bancaire transmis, sans exposer son contenu dans les journaux.

## Paiement par dépôt direct

Le mode de paiement observé est le dépôt direct.

Un seul dépôt peut régler plusieurs factures. Dans le format réel analysé, l'avis reçu par courriel contient :

- le montant total du dépôt;
- plusieurs numéros et dates de facture;
- un montant par facture;
- une retenue;
- un escompte;
- un montant payé par facture.

L'avis précise aussi que les fonds peuvent prendre jusqu'à 48 heures ouvrables pour être reçus. La date de l'avis et la date réelle d'encaissement doivent rester distinctes.

### Paiement d'une seule facture

Le bouton existant **Marquer comme payée** reste disponible :

1. la responsable ouvre la facture;
2. elle clique sur **Marquer comme payée**;
3. elle inscrit ou confirme la date réelle de réception;
4. elle confirme le mode `DEPOT_DIRECT`;
5. la facture passe à `PAYEE` lorsque son solde est nul.

### Dépôt couvrant plusieurs factures

Un parcours **Enregistrer un dépôt** doit permettre :

1. d'importer le PDF de l'avis ou de sélectionner un avis reçu;
2. d'extraire le numéro, la date et le montant total de l'avis;
3. d'extraire les références, dates, montants, retenues, escomptes et montants payés par facture;
4. de retrouver et sélectionner les factures correspondantes;
5. d'afficher leur montant et leur solde;
6. de comparer chaque ligne aux données internes;
7. de comparer la somme des montants payés au total annoncé;
8. de confirmer la date réelle de réception du paiement;
9. d'affecter le paiement à chaque facture;
10. de confirmer l'ensemble en une seule action.

Le système enregistre une seule opération de paiement et plusieurs affectations, une par facture. Il ne doit pas fabriquer plusieurs dépôts indépendants pour représenter la même transaction bancaire.

Une retenue, un escompte, une référence inconnue ou un écart de montant bloque la confirmation ordinaire et exige une révision humaine.

Lorsqu'une facture est entièrement réglée, l'application doit :

- enregistrer la date de paiement;
- conserver le paiement, la ligne d'avis et son affectation;
- passer la facture au statut `PAYEE`;
- arrêter ou annuler les brouillons de relance encore prévus;
- conserver l'utilisateur et l'horodatage de l'action.

Dans le MVP, la réception d'un courriel ne modifie pas automatiquement le statut d'une facture. L'extraction propose les données et la responsable confirme le rapprochement.

Voir [`paiements.md`](paiements.md) et [`avis-depot.md`](avis-depot.md) pour les exigences détaillées.

## Relances

Les factures échues génèrent des brouillons de relance. La responsable peut les modifier, envoyer, reporter, ignorer ou noter un appel téléphonique. Aucune relance automatique sans validation dans le MVP.
