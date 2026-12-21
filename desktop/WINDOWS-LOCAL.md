# Windows x64 — essai local non signé (#19)

## Générer uniquement le setup

Sur Windows x64 avec Git et Node.js 24, partir d’un nouveau clone de la branche.
Utiliser PowerShell sans certificat ni jeton de publication et sans fichier
`electron-builder.env`. Remplacer le texte entre chevrons par le SHA complet
du commit communiqué avec la PR. Arrêter à la première erreur.

```powershell
$sha = '<SHA du commit à tester>'
git clone --single-branch --branch feature/19-windows-local https://github.com/MathieuLussier/facturation-lussier.git facturation-test-19
if ($LASTEXITCODE) { throw 'Clone impossible' }
Set-Location facturation-test-19
if ((git rev-parse HEAD) -ne $sha) { throw 'Révision inattendue' }
Set-Location desktop
node --version
npm.cmd --version
npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Dépendances' }
npm.cmd run typecheck
if ($LASTEXITCODE) { throw 'TypeScript' }
npm.cmd test
if ($LASTEXITCODE) { throw 'Tests' }
npm.cmd run build:win:local
if ($LASTEXITCODE) { throw 'Build ou contrôle statique' }
$exe = Get-Item .\release\local\Facturation-Local-Setup-1.0.0-x64.exe -ErrorAction Stop
$exe | Select-Object Name, Length
Get-FileHash -Algorithm SHA256 -LiteralPath $exe.FullName
```

**S’arrêter ici sur le PC réel.** Conserver SHA Git, versions Windows/Node/npm,
résultat des tests et du build, nom, taille et SHA-256. Ne pas ouvrir le setup
ni le dossier exécutable décompressé. Ne rien publier. L’empreinte identifie ce
fichier précis et peut varier entre builds.

Le builder télécharge lui-même Electron et les outils NSIS. Le script local
réutilise les modèles verrouillés par package-lock.json et fait écrire le
désinstalleur lors de l’installation. Cela évite d’exécuter un binaire
intermédiaire pendant la compilation. Revalider les modèles après tout changement
de builder. Le contrôle final lit le PE et le paquet ASAR sans les lancer.

Le profil a son propre identifiant et une installation par utilisateur.
`--publish never` interdit la publication. Le marqueur embarqué `localTest`
court-circuite l’import de l’updater et impose `http://127.0.0.1:49119`, même
avec une surcharge d’URL. Les tests simulent Electron et le scanner.
Les autres commandes du README sont hors de cet essai.

## Installation et mise à jour manuelles — uniquement en VM jetable isolée

Procédure à valider séparément, jamais sur le PC de compilation.

1. Prendre un instantané, bloquer le réseau externe et servir une page fictive
   de confiance sur la boucle locale au port 49119. Vérifier la provenance et
   l’empreinte du setup. En cas d’alerte de sécurité, arrêter sans la contourner.
2. Installer le profil Local et confirmer que la fenêtre ne s’ouvre pas à la fin.
   Lancer ensuite manuellement Facturation Lussier Local. Contrôler la page
   fictive et l’absence de tentative de connexion au canal de mise à jour.
3. Pour remplacer la version, fermer l’application, vérifier le nouveau setup
   local et son empreinte, puis l’installer sous le même compte. Contrôler à
   nouveau le démarrage manuel. Restaurer l’instantané en cas d’échec.

## Diagnostic sans données réelles

- Page vide ou connexion refusée — vérifier la page fictive et le port de la VM.
  Aucune bascule vers le serveur réel. La coquille ne garantit pas un journal
  des échecs de chargement.
- Liste vide ou erreur de numérisation — relever le message existant et l’heure.
  Les avertissements WIA et le repli eSCL éventuel se trouvent dans
  `%APPDATA%\Facturation Lussier Local\logs\main.log` si ce journal existe.
  Ne pas solliciter de périphérique. Masquer noms, chemins, adresses et données
  de facture avant de partager un extrait.
