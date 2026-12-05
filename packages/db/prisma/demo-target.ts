export class DemoSeedError extends Error {}

const DEMO_TARGETS = [
  {
    host: 'demo-postgres:5432',
    database: 'facturation_demo',
    role: 'facturation_demo_seed',
  },
  {
    host: '127.0.0.1:55432',
    database: 'facturation_demo_test',
    role: 'facturation_demo_test_seed',
  },
] as const;

export function resolveDemoTarget(args: string[], rawUrl: string | undefined) {
  if (args.length !== 1 || args[0] !== '--confirm') {
    throw new DemoSeedError('Ajoutez --confirm pour charger les données fictives.');
  }
  if (!rawUrl) {
    throw new DemoSeedError('DEMO_DATABASE_URL est requise.');
  }

  const refused = new DemoSeedError(
    'DEMO_DATABASE_URL ne correspond à aucune cible de démo autorisée.',
  );
  let url: URL;
  let password: string;
  try {
    url = new URL(rawUrl);
    password = decodeURIComponent(url.password);
  } catch {
    throw refused;
  }
  if (
    url.protocol !== 'postgresql:' ||
    !password ||
    /[\s?#]/.test(rawUrl) ||
    password.includes('\0')
  ) {
    throw refused;
  }

  const target = DEMO_TARGETS.find(
    ({ host, database, role }) =>
      url.host === host && url.pathname === `/${database}` && url.username === role,
  );
  if (!target) {
    throw refused;
  }

  // Reconstruire l’URL avec les composantes autorisées et aucun paramètre de connexion.
  return {
    ...target,
    url: `postgresql://${target.role}:${encodeURIComponent(password)}@${target.host}/${target.database}`,
  };
}
