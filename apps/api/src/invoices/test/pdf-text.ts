import { inflateSync } from 'node:zlib';

// Les coordonnées PDF partent du bas. Trier par position vérifie l'alignement
// visible, indépendamment de l'ordre dans lequel les cellules ont été dessinées.
export function pageTextRows(pdf: Buffer) {
  const source = pdf.toString('latin1');
  return Array.from(source.matchAll(/^\/Contents (\d+) 0 R$/gm), ([, contentsId]) => {
    const streamHeader = new RegExp(
      `^${contentsId} 0 obj\\n<<\\n/Length (\\d+)\\n/Filter /FlateDecode\\n>>\\nstream\\n`,
      'm',
    ).exec(source);
    if (!streamHeader) throw new Error('Flux de page introuvable');
    const start = streamHeader.index + streamHeader[0].length;
    const content = inflateSync(pdf.subarray(start, start + Number(streamHeader[1]))).toString(
      'latin1',
    );
    const rows = new Map<number, { x: number; text: string }[]>();
    for (const [, x, y, array] of content.matchAll(
      /^1 0 0 1 ([\d.]+) ([\d.]+) Tm\n\/F\d+ [\d.]+ Tf\n\[(.*)\] TJ$/gm,
    )) {
      const text = [...array!.matchAll(/<([\da-f]+)>/gi)]
        .map((part) => Buffer.from(part[1]!, 'hex').toString('latin1'))
        .join('')
        // Tirets WinAnsi utilisés par les polices Helvetica de PDFKit.
        .replaceAll('\x96', '–')
        .replaceAll('\x97', '—')
        .replaceAll('\u00a0', ' ');
      const baseline = Number(y);
      const cells = rows.get(baseline) ?? [];
      cells.push({ x: Number(x), text });
      rows.set(baseline, cells);
    }
    return [...rows]
      .sort(([a], [b]) => b - a)
      .map(([baseline, cells]) => ({
        baseline,
        cells: cells.sort((a, b) => a.x - b.x).map(({ text }) => text),
      }));
  });
}

export function firstPageTextRows(pdf: Buffer): string[][] {
  return pageTextRows(pdf)[0]!.map(({ cells }) => cells);
}
