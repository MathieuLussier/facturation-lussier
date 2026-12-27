-- Le taux existant reste le point de départ, sans date d'origine connue.
-- Aucun changement déduit des factures, aucune réécriture des lignes.
CREATE TABLE "double_trip_rate_changes" (
  "projectId" TEXT NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "effectiveFrom" DATE NOT NULL,
  "rateBps" INTEGER NOT NULL CHECK ("rateBps" BETWEEN 0 AND 10000),
  PRIMARY KEY ("projectId", "effectiveFrom")
);
