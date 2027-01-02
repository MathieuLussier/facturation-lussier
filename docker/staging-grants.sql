-- Les tables sont détenues par le rôle de migration. L’API ne modifie pas le schéma.
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  users, refresh_tokens, clients, contacts, projects, invoices, invoice_attachments, products
  TO facturation_demo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_sessions TO facturation_demo_app;
-- Prisma lit et insère les six champs. Le renvoi conserve l’identité et le rôle.
GRANT SELECT (id, email, role, "tokenHash", confirmed, "expiresAt"),
      INSERT (id, email, role, "tokenHash", confirmed, "expiresAt"),
      UPDATE ("tokenHash", confirmed, "expiresAt"), DELETE
  ON public.user_invitations TO facturation_demo_app;
GRANT SELECT, INSERT, UPDATE ON issuer_profile, invoice_sequences TO facturation_demo_app;
GRANT SELECT, INSERT, UPDATE ON public.purchases TO facturation_demo_app;
GRANT SELECT, INSERT, DELETE ON invoice_lines, "_ProjectBillingContacts" TO facturation_demo_app;
GRANT UPDATE ("fuelAmountCents", "workAttachmentId") ON public.invoice_lines TO facturation_demo_app;
GRANT SELECT, INSERT, UPDATE ON invoice_email_traces TO facturation_demo_app;
-- Le brouillon remplace ses taux. Après envoi, seul le pourcentage est modifiable.
GRANT SELECT ("invoiceId", "workDate", "rateBps"),
      INSERT ("invoiceId", "workDate", "rateBps"), UPDATE ("rateBps"), DELETE
  ON public.invoice_fuel_rates TO facturation_demo_app;
-- Un changement daté s’ajoute à l’historique du chantier.
GRANT SELECT ("projectId", "effectiveFrom", "rateBps"),
      INSERT ("projectId", "effectiveFrom", "rateBps")
  ON public.double_trip_rate_changes TO facturation_demo_app;
GRANT SELECT, INSERT ON public.invoice_status_history TO facturation_demo_app;
GRANT SELECT, INSERT, DELETE ON invoice_email_reservations TO facturation_demo_app;
GRANT UPDATE (
  reference, "sequenceYear", "sequenceNo", "needsVerification",
  "acceptedAttemptOrder", "acceptedAt", "acceptedRecipients", "acceptedSubject", "firstSendDueDate",
  "resendTotalCents", "resendPreviousDueDate", "resendTermDays", "resendDueDate"
) ON public.invoice_email_reservations TO facturation_demo_app;
-- Le serveur date le début. Seule la vérification peut être renseignée ensuite.
GRANT SELECT, DELETE, INSERT (id, "invoiceId"), UPDATE ("verifiedAt", "verifiedById")
  ON public.invoice_reminder_checks TO facturation_demo_app;
-- Prisma lit la clé et fournit aussi readAt lors du marquage.
GRANT SELECT ("userId", "invoiceId", kind), INSERT ("userId", "invoiceId", kind, "readAt")
  ON public.invoice_notification_reads TO facturation_demo_app;
GRANT USAGE ON SEQUENCE invoice_email_attempt_order_seq TO facturation_demo_app;

GRANT SELECT, INSERT ON issuer_profile, clients, projects, invoices, invoice_lines, invoice_sequences
  TO facturation_demo_seed;
GRANT USAGE ON SEQUENCE invoices_number_seq TO facturation_demo_app, facturation_demo_seed;
COMMIT;
