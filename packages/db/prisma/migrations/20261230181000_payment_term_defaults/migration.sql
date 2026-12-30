-- NULL laisse la priorité au niveau suivant lors de la création d’une facture.
ALTER TABLE "clients" ADD COLUMN "paymentTermDays" INTEGER;
ALTER TABLE "projects" ADD COLUMN "paymentTermDays" INTEGER;
