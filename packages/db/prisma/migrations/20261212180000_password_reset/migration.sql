BEGIN;
ALTER TABLE "users" ADD COLUMN "resetTokenHash" TEXT, ADD COLUMN "resetExpiresAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "users_resetTokenHash_key" ON "users"("resetTokenHash");
COMMIT;
