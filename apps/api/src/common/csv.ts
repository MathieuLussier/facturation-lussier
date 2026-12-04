type CsvCell = string | number | null;

function encodeCell(value: CsvCell): string {
  if (value === null) return '';
  // Les valeurs numériques sont des montants en cents. Garder la virgule décimale sans guillemets.
  if (typeof value === 'number') return (value / 100).toFixed(2).replace('.', ',');

  // Le tableur doit lire les valeurs textuelles saisies comme du texte, même après des espaces.
  const safe = /^(?:\s*[=+@＝＋－＠-]|[\t\r\n])/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function accountingCsv(headers: readonly string[], rows: readonly CsvCell[][]): string {
  const lines = [headers, ...rows].map((row) => row.map(encodeCell).join(';'));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
