// Display helpers. Money arrives as cents with 7 decimals; it is formatted with integers, never floats.
const units = (cents: string | null | undefined): bigint => {
  const m = /^(-?)(\d+)(?:\.(\d{0,7}))?$/.exec(cents ?? '0');
  if (!m) return 0n;
  const v = BigInt(m[2]!) * 10_000_000n + BigInt((m[3] ?? '').padEnd(7, '0'));
  return m[1] ? -v : v;
};
const grouped = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** 2 decimals; below one cent is "<$0.01". */
export function money(cents: string | null | undefined): string {
  if (cents === null || cents === undefined) return 'Unpriced';
  const u = units(cents);
  const abs = u < 0n ? -u : u;
  if (abs > 0n && abs < 10_000_000n) return '<$0.01';
  const c = (abs + 5_000_000n) / 10_000_000n;
  return `${u < 0n ? '-' : ''}$${grouped(c / 100n)}.${String(c % 100n).padStart(2, '0')}`;
}
export function exact(cents: string | null | undefined): string {
  const u = units(cents);
  const frac = String(u % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '').padEnd(2, '0');
  return `$${grouped(u / 1_000_000_000n)}.${frac}`;
}
export const isZero = (cents: string | null | undefined) => units(cents) === 0n;
export const addMoney = (...values: (string | null)[]): string => {
  const u = values.reduce((s, v) => s + units(v), 0n);
  return `${u / 10_000_000n}.${String(u % 10_000_000n).padStart(7, '0')}`;
};
/** A rate in cents per 1M tokens, shown as USD per 1M tokens. */
export const rate = (cents: string | null | undefined): string => (cents === null || cents === undefined ? 'unknown' : exact(cents));
/** The same as a plain number for an input box. */
export const rateInput = (cents: string | null | undefined): string => (cents === null || cents === undefined ? '' : exact(cents).replace(/[$,]/g, ''));
export const int = (n: number) => n.toLocaleString('en-US');
/** "1 event", "2 events". */
export const count = (n: number, word: string) => `${int(n)} ${n === 1 ? word : word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`}`;
export const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : 'never');
export const dateTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export type PeriodId = 'month' | 'last-month' | '7d' | '30d' | 'custom';
export const PERIODS: [PeriodId, string][] = [['month', 'This month'], ['last-month', 'Last month'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['custom', 'Custom']];
/** UTC, like Paperclip's budgets. `to` is exclusive. */
export function periodRange(id: PeriodId, custom: { from: string; to: string }, now = new Date()): { from?: string; to?: string } {
  const month = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (id === 'month') return { from: month(0), to: month(1) };
  if (id === 'last-month') return { from: month(-1), to: month(0) };
  if (id === '7d' || id === '30d') return { from: new Date(midnight - (id === '7d' ? 6 : 29) * 86_400_000).toISOString() };
  return {
    ...(custom.from ? { from: `${custom.from}T00:00:00.000Z` } : {}),
    ...(custom.to ? { to: new Date(Date.parse(`${custom.to}T00:00:00.000Z`) + 86_400_000).toISOString() } : {}),
  };
}

export const REASON: Record<string, string> = {
  model_not_found: 'No price found for this model',
  no_price_in_catalog: 'The catalog has no complete price (a price of 0 needs confirmation)',
  combo_auto: 'Automatic combo: the model is chosen per request',
  mixed_models: 'Several models in one record',
  cumulative_usage: 'Token counts may cover earlier runs',
  invalid_tokens: 'Token counts do not add up',
  route_not_configured: 'How this route is billed is not set',
  not_priced_by_choice: 'You chose not to price gateway usage',
};
export const CONFIDENCE: Record<string, string> = { reported: 'Reported by Claude Code', list: 'List price', combo: 'Combo estimate', manual: 'Manual', upper: 'Upper estimate' };
export const SOURCE: Record<string, string> = { 'claude-code': 'Reported by Claude Code', litellm: 'LiteLLM', omniroute: 'OmniRoute', manual: 'Manual', none: 'No price' };
export const KIND: Record<string, string> = { notional: 'API-equivalent', billed: 'Billed estimate' };
export const STATUS: Record<string, string> = {
  recorded: 'Added', not_recorded: 'Not added', partly: 'Partly added', attention: 'Needs attention', writing: 'Adding', uncertain: 'Waiting for confirmation',
  reversing: 'Reversing', reversed: 'Reversed', superseded: 'Changed elsewhere', failed: 'Refused', unpriced: 'Unpriced', ignored: 'Ignored', external: 'Priced by Paperclip', overage: 'Billed overage', not_covered: 'Not covered',
};
export const API_EQUIVALENT_TIP = 'What this subscription usage would have cost at API prices. You were not charged this.';

/** The bridge only forwards a message; the worker puts "[code]" in front of it. Never shows a stack. */
export function errorText(e: unknown): { code: string; message: string } {
  const raw = e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e);
  // Written for people by the settings page itself, or Paperclip's own answer to a request.
  const name = (e as { name?: unknown } | null)?.name;
  if (name === 'SetupError' || name === 'ApiError') return { code: '', message: raw };
  // Paperclip does not let a company viewer call plugins at all.
  if (/viewer access is read-only/i.test(raw)) return { code: '', message: 'Your role in this company is viewer. Paperclip does not let viewers open plugin data. Ask a company admin for more access.' };
  const m = /\[([a-z_0-9]+)\]\s*([^\n]*)/.exec(raw);
  return m ? { code: m[1]!, message: m[2]! } : { code: (e as { code?: string })?.code ?? 'unexpected', message: 'Something went wrong.' };
}

/** The host reads an unknown first segment as a company prefix, so plugin page links must carry it. */
export function pluginPagePath(companyPrefix: string | null | undefined, hash = ''): string {
  return `${companyPrefix ? `/${companyPrefix}` : ''}/usage-pricing${hash}`;
}

/**
 * Some host surfaces (the dashboard widget slot) pass no companyPrefix. Company pages live at
 * `/:companyPrefix/...`, so the first path segment is the prefix there.
 */
export function prefixFromPath(pathname: string | null | undefined): string | null {
  const first = (pathname ?? '').split('/').filter(Boolean)[0];
  if (!first || first === 'usage-pricing' || !/^[A-Za-z0-9_-]{1,32}$/.test(first)) return null;
  return first;
}
