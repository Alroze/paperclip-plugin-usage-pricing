// Money is BigInt "units": 10^7 units per cent (the scale of numeric(24,7) cents). No floats in any calculation.
export { centsToUnits, unitsToCents, MONEY_SCALE, addCents, compareCents, subtractCents } from '@paperclipai/shared';
import { centsToUnits, unitsToCents } from '@paperclipai/shared';

/** A decimal number (possibly in exponent notation) times 10^places, as a cents string rounded to 7 places. */
export function shiftToCents(value: unknown, places: number): string | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!m) return null;
  try { return unitsToCents(centsToUnits(`${m[1]}e${Number(m[2] ?? 0) + places}`)); } catch { return null; }
}

export function sumCents(values: Iterable<string | null | undefined>): string {
  let total = 0n;
  for (const v of values) if (v) total += centsToUnits(v);
  return unitsToCents(total);
}
