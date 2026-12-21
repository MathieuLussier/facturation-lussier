// NSIS signe aussi le setup et le désinstalleur si un certificat est fourni.
if (process.env.CSC_LINK || process.env.WIN_CSC_LINK) {
  throw new Error(
    'Profil local non signé : utiliser un environnement sans certificat de signature.',
  );
}

module.exports = {
  appId: 'com.lussier.facturation.local',
  productName: 'Facturation Lussier Local',
  extraMetadata: { localTest: true, productName: 'Facturation Lussier Local' },
  directories: { output: 'release/local' },
  files: ['dist/**/*', '!**/*.map'],
  extraResources: [{ from: 'src/scan/wia.ps1', to: 'scan/wia.ps1' }],
  publish: null,
  win: { target: 'nsis', signAndEditExecutable: false },
  nsis: {
    script: 'release/local/local.nsi',
    oneClick: true,
    perMachine: false,
    runAfterFinish: false,
    artifactName: 'Facturation-Local-Setup-${version}-${arch}.${ext}',
  },
};
