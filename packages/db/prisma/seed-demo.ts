import { PrismaClient } from '@prisma/client';
import { demoClient, demoInvoices, demoIssuer, demoProjects, demoSequence } from './demo-fixtures';
import { DemoSeedError, resolveDemoTarget } from './demo-target';

async function main(): Promise<void> {
  const target = resolveDemoTarget(process.argv.slice(2), process.env.DEMO_DATABASE_URL);
  const prisma = new PrismaClient({ datasourceUrl: target.url });

  try {
    const createdInvoices = await prisma.$transaction(async (tx) => {
      const [identity] = await tx.$queryRaw<
        Array<{ database: string; role: string; schema: string; superuser: string }>
      >`SELECT current_database() AS database, current_user AS role,
          current_schema() AS schema, current_setting('is_superuser') AS superuser`;
      if (
        identity?.database !== target.database ||
        identity.role !== target.role ||
        identity.schema !== 'public' ||
        identity.superuser !== 'off'
      ) {
        throw new DemoSeedError(
          'La session PostgreSQL ne correspond pas à la cible de démo autorisée.',
        );
      }

      // Sérialiser deux exécutions du seed dans cette base avant toute lecture des données.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(175284, 42026)`;

      const issuer = await tx.issuerProfile.findUnique({ where: { slot: 1 } });
      if (issuer && issuer.id !== demoIssuer.id) {
        throw new DemoSeedError('Un autre profil émetteur occupe déjà la base de démo.');
      }
      if (!issuer) {
        await tx.issuerProfile.create({ data: demoIssuer });
      }

      if (!(await tx.client.findUnique({ where: { id: demoClient.id } }))) {
        await tx.client.create({ data: demoClient });
      }
      for (const project of demoProjects) {
        const existing = await tx.project.findUnique({ where: { id: project.id } });
        if (existing && existing.companyId !== demoClient.id) {
          throw new DemoSeedError(
            'Une référence de chantier de démo est déjà utilisée par un autre client.',
          );
        }
        if (!existing) {
          await tx.project.create({ data: { ...project, companyId: demoClient.id } });
        }
      }

      const existingInvoices = await tx.invoice.findMany({
        where: { id: { in: demoInvoices.map(({ id }) => id) } },
        select: { id: true },
      });
      const existingIds = new Set(existingInvoices.map(({ id }) => id));
      const missingInvoices = demoInvoices.filter(({ id }) => !existingIds.has(id));
      if (missingInvoices.some(({ reference }) => reference)) {
        const sequence = await tx.invoiceSequence.findUnique({
          where: { year: demoSequence.year },
        });
        if (sequence) {
          throw new DemoSeedError('Le compteur de factures de la période de démo existe déjà.');
        }
        await tx.invoiceSequence.create({ data: demoSequence });
      }

      for (const { lines, ...invoice } of missingInvoices) {
        await tx.invoice.create({
          data: {
            ...invoice,
            clientId: demoClient.id,
            lines: {
              create: lines.map((line, position) => ({
                ...line,
                id: `${invoice.id}-ligne-${position + 1}`,
                position,
              })),
            },
          },
        });
      }
      return missingInvoices.length;
    });
    console.log(`Démo prête : ${createdInvoices} facture(s) créée(s).`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // Les erreurs de connexion du pilote peuvent contenir des éléments de configuration.
  console.error(
    error instanceof DemoSeedError
      ? error.message
      : 'Échec du seed de démo. Vérifiez la connexion, les migrations et les conflits de données.',
  );
  process.exitCode = 1;
});
