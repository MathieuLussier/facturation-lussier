/** Une date seule, même à 30 jours de l’émission, ne constitue pas un délai Net. */
export function firstSendDueDate(
  draftDueDate: string | null,
  paymentTermDays: number | null,
  civilDay: Date,
): string | null {
  if (!draftDueDate || paymentTermDays == null) return draftDueDate;
  const due = new Date(civilDay);
  due.setUTCDate(due.getUTCDate() + paymentTermDays);
  return due.toISOString();
}
