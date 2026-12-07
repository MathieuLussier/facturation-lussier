# Données de démonstration

Appliquer les migrations dans une base dédiée, puis injecter `DEMO_DATABASE_URL` dans l’environnement du processus qui exécute la commande. Fournir le mot de passe via le mécanisme de secrets de l’environnement, encodé pour une URL PostgreSQL si nécessaire.

```sh
npm run -w @facturation/db db:seed:demo -- --confirm
```

Le seed d’administration `db:seed` reste la commande pour créer le compte de connexion de la démo. Utiliser un compte fictif dédié. Le seed de démonstration lit exclusivement `DEMO_DATABASE_URL` pour sa connexion, y compris avec `NODE_ENV=production`.

| Usage         | Hôte et port         | Base                    | Rôle de connexion            |
| ------------- | -------------------- | ----------------------- | ---------------------------- |
| Préproduction | `demo-postgres:5432` | `facturation_demo`      | `facturation_demo_seed`      |
| Test jetable  | `127.0.0.1:55432`    | `facturation_demo_test` | `facturation_demo_test_seed` |

L’URL doit contenir le protocole `postgresql://`, le rôle, son mot de passe, l’hôte, le port et la base indiqués. Le rôle doit être non superutilisateur, avec `CONNECT` sur la base de démo, `USAGE` sur `public`, `SELECT` et `INSERT` sur `issuer_profile`, `clients`, `projects`, `invoices`, `invoice_lines` et `invoice_sequences`, et `USAGE` sur `invoices_number_seq`. Restreindre ce rôle à l’instance de démo. L’application et les migrations utilisent leurs identifiants propres et une `DATABASE_URL` pointant vers la même base de démo. Le service qui exécute le seed a besoin de `tsx`, du client Prisma généré et des fichiers `prisma/*` du paquet DB.

## Parcours de démonstration

- Ouvrir **Chantiers de la Comète (démo)** et ses deux chantiers, **Vallon des Étoiles** et **Quai des Lucioles**.
- Ouvrir la facture brouillon de Vallon des Étoiles pour afficher le PDF ou ouvrir le composeur. Les lignes de la semaine du 3 au 7 novembre 2025 montrent où saisir la date, le camion fictif, la prestation et la quantité. Le composeur peut utiliser `facturation@example.test`.
- Comparer avec `FAC-2025-0001`, envoyée et impayée pour Quai des Lucioles, et `FAC-2025-0002`, payée par virement pour Vallon des Étoiles. Ces états sont chargés directement en base. Un essai d’envoi depuis l’interface doit utiliser une capture SMTP et un destinataire fictif.

Les camions sont représentés dans les descriptions des lignes. Pour un essai avec un bon fictif, le joindre depuis l’interface à la facture brouillon. Le mécanisme de pièces jointes enregistre le fichier dans le stockage privé de l’API, tandis que le seed écrit uniquement dans PostgreSQL.

Les identifiants fixes permettent de reconnaître les lignes déjà présentes et de conserver les modifications faites pendant une démo. La transaction est annulée si un autre profil émetteur occupe le singleton ou si un compteur de 2025 existe déjà alors qu’une facture numérotée de démo manque. Les deux références de 2025 utilisent la numérotation du modèle et le compteur historique est initialisé avec elles sur une base neuve.
