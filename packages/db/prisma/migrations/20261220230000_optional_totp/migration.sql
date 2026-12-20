ALTER TABLE "users"
    ADD COLUMN "totpSecret" TEXT,
    ADD COLUMN "totpLastCounter" INTEGER,
    ADD COLUMN "recoveryHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
