export function workWeekDates(base: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return [];
  // Une journée de travaux est une date civile, même si le fuseau a sauté ce jour.
  const day = new Date(base + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    const year = day.getUTCFullYear();
    // La validation ISO stricte de workDate dans l’API accepte les années 0100 à 9999.
    if (!Number.isFinite(year) || year < 100 || year > 9999) return [];
    dates.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return dates;
}
