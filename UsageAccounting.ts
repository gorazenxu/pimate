// Timestamp, provider, model, input, output, cache read, cache write, total,
// cost, and (when available) the Pi session entry ID.
export type PiUsageRecord = [
  number, string, string, number, number, number, number, number, number, string?,
];

export function isNewPiUsageRecord(record: PiUsageRecord, seen: Set<string>): boolean {
  // Legacy records without an ID cannot be safely matched to a copied entry.
  if (!record[9] || !(record[0] > 0)) return true;
  const key = JSON.stringify(record);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function computeHitRate(input: number, cacheRead: number, cacheWrite = 0): number | null {
  const totalInput = input + cacheRead + cacheWrite;
  return totalInput > 0 ? cacheRead / totalInput : null;
}
