// Le builder exécute normalement un premier .exe pour extraire et signer le
// désinstalleur. Pour le profil non signé, utiliser WriteUninstaller à
// l'installation. Réutiliser les modèles de la version verrouillée du builder.
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const templates = path.join(
  path.dirname(require.resolve('app-builder-lib/package.json')),
  'templates/nsis',
);
const read = (file) => readFileSync(path.join(templates, file), 'utf8');

function replaceOnce(source, token, replacement) {
  const parts = source.split(token);
  if (parts.length !== 2) throw new Error('Modèle NSIS incompatible : ' + token);
  return parts.join(replacement);
}

const files = replaceOnce(
  read('include/installer.nsh'),
  'File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"',
  'WriteUninstaller "$INSTDIR\\${UNINSTALL_FILENAME}"',
);
// runAfterFinish=false laisse normalement passer --force-run.
const section = replaceOnce(
  replaceOnce(read('installSection.nsh'), '!include installer.nsh', files),
  '!insertmacro StartApp',
  '; No local launch',
);
const installer = replaceOnce(read('installer.nsi'), '!include "installSection.nsh"', section);
const script = replaceOnce(
  installer,
  '!insertmacro addLangs',
  '!insertmacro MUI_UNPAGE_INSTFILES\n!insertmacro addLangs',
);

mkdirSync('release/local', { recursive: true });
writeFileSync(
  'release/local/local.nsi',
  script +
    `
!define BUILD_UNINSTALLER
Function un._GetProcessInfo
  !insertmacro FUNC_GETPROCESSINFO
FunctionEnd
!include "uninstaller.nsh"
`,
);
