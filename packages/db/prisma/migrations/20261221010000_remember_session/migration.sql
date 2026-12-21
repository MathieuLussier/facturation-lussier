-- Les sessions antérieures conservent leur échéance glissante.
ALTER TABLE "auth_sessions" ADD COLUMN "remembered" BOOLEAN NOT NULL DEFAULT false;
