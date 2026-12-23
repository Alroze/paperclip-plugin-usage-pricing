/** Errors carry a stable code. Messages are short, safe to show and never contain secrets or response bodies. */
export class PluginError extends Error {
  code: string;
  constructor(code: string, message: string) {
    // the code travels inside the message because the plugin bridge only forwards messages
    super(`[${code}] ${message}`);
    this.code = code;
  }
}
export function errorCode(e: unknown): string {
  if (e instanceof PluginError) return e.code;
  const m = /^\[([a-z_0-9]+)\]/.exec(e instanceof Error ? e.message : '');
  return m?.[1] ?? 'unexpected';
}
