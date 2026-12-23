import { usdToUnits } from '@paperclipai/shared';
export { compareCents } from './money.ts';

/** USD from run usage (number or decimal string) as money units, or null when unusable. */
export function usdToUnitsSafe(value: unknown): bigint | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  try { return usdToUnits(value); } catch { return null; }
}
