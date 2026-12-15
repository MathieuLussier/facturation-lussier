// Avant les imports des specs, de Prisma et du ConfigModule qui lit .env.
import '../../../scripts/check-test-database.cjs';

process.env.SMTP_HOST = '';
process.env.NODE_ENV ??= 'test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-not-for-prod';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-not-for-prod';

export {};
