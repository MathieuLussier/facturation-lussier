BEGIN;

-- Stabiliser la source avant la copie et jusqu’à la validation des contraintes.
LOCK TABLE "refresh_tokens" IN ACCESS EXCLUSIVE MODE;

CREATE TABLE "auth_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "auth_sessions_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "auth_sessions_userId_idx" ON "auth_sessions"("userId");

-- Chaque ancien renouvellement actif peut continuer dans sa propre session.
-- Les anciens jetons révoqués restent invalides, leur filiation étant inconnue.
INSERT INTO "auth_sessions" ("id", "userId", "expiresAt", "revokedAt")
SELECT "id", "userId", "expiresAt", "revokedAt" FROM "refresh_tokens";

ALTER TABLE "refresh_tokens" ADD COLUMN "sessionId" TEXT;
UPDATE "refresh_tokens" SET "sessionId" = "id";
ALTER TABLE "refresh_tokens"
    ALTER COLUMN "sessionId" SET NOT NULL,
    ADD CONSTRAINT "refresh_tokens_sessionId_fkey" FOREIGN KEY ("sessionId")
        REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "refresh_tokens_sessionId_idx" ON "refresh_tokens"("sessionId");

ALTER TABLE "refresh_tokens" RENAME COLUMN "revokedAt" TO "consumedAt";
ALTER TABLE "refresh_tokens" DROP COLUMN "userId";

COMMIT;
