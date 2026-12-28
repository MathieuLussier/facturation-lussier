import type { FuelRate, InvoiceWorkTicket } from './invoice';

export const MAX_INVOICE_INT = 2_147_483_647;
export const INVOICE_OVERFLOW = 'Le montant dépasse la capacité de la facture.';
export const ISSUED_FUEL_ERROR =
  'Après envoi, le service reste inchangé. Pour le carburant, utilisez « Corriger la surcharge carburant » dans le menu Action de la fiche.';

export function parseFuelRate(input: string): number | null {
  const value = input.trim();
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split(/[.,]/);
  const rate = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return rate <= MAX_INVOICE_INT ? rate : null;
}

export function formatFuelRate(rateBps: number): string {
  return (rateBps / 100).toLocaleString('fr-CA') + ' %';
}

export function fuelDescription(ticket: InvoiceWorkTicket): string {
  return `Surcharge carburant · ${ticket.truck} · ${ticket.workDate}`;
}

export interface FuelService {
  workDate: string;
  truck: string;
  amountCents: number | null;
}

/** Une entrée par ligne horaire identifiée. Les indices restent ceux de la facture. */
export function priceFuel(
  services: readonly (FuelService | null)[],
  rates: readonly FuelRate[],
): { amounts: (number | null)[] } | { error: string } {
  const days = new Map<string, number[]>();
  services.forEach((service, i) => {
    if (!service) return;
    const indices = days.get(service.workDate) ?? [];
    indices.push(i);
    days.set(service.workDate, indices);
  });
  const amounts = services.map((): number | null => null);
  const seen = new Set<string>();
  for (const { workDate, rateBps } of rates) {
    const indices = days.get(workDate);
    if (!indices || seen.has(workDate))
      return { error: 'Journée de carburant répétée ou sans intervention horaire.' };
    seen.add(workDate);
    if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > MAX_INVOICE_INT)
      return { error: 'Pourcentage de carburant invalide.' };
    if (!rateBps) continue;
    const trucks = new Set<string>();
    for (const i of indices) {
      const { truck, amountCents } = services[i]!;
      const key = truck.trim().toUpperCase();
      if (!key || amountCents == null || !Number.isInteger(amountCents) || amountCents < 0)
        return { error: `Vérifiez le camion, la durée et le tarif du ${workDate}.` };
      if (trucks.has(key))
        return {
          error: `Plusieurs interventions pour ${truck} le ${workDate}. Le calcul du carburant est indisponible. Laissez la journée sans surcharge (0 %) pour facturer les services.`,
        };
      trucks.add(key);
      if (amountCents > MAX_INVOICE_INT) return { error: INVOICE_OVERFLOW };
      // La base normale est déjà arrondie au cent. Le produit peut dépasser 2^53.
      const cents = (BigInt(amountCents) * BigInt(rateBps) + 5000n) / 10000n;
      if (cents > MAX_INVOICE_INT) return { error: INVOICE_OVERFLOW };
      amounts[i] = Number(cents);
    }
  }
  return { amounts };
}

export function savedFuel(
  line: { workTicket?: InvoiceWorkTicket | null; fuelAmountCents?: number | null },
  rates?: FuelRate[],
) {
  const { workTicket, fuelAmountCents } = line;
  if (!workTicket || !fuelAmountCents) return null;
  const rate = rates?.find((r) => r.workDate === workTicket.workDate);
  return (
    rate && {
      description: fuelDescription(workTicket),
      rate: formatFuelRate(rate.rateBps),
      amountCents: fuelAmountCents,
    }
  );
}
