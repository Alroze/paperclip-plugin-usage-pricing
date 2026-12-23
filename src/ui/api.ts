// Calls to Paperclip's own API with the signed-in person's browser session. Nothing here goes through the plugin worker.
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.name = 'ApiError'; this.status = status; }
}
export type Call = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;

export const call: Call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, credentials: 'include', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError(0, 'Paperclip did not answer.');
  }
  if (!res.ok) {
    let message = `Paperclip answered with status ${res.status}.`;
    try { const j = await res.json() as { error?: string }; if (typeof j.error === 'string') message = j.error.slice(0, 300); } catch { /* keep the status */ }
    throw new ApiError(res.status, message);
  }
  return res.status === 204 ? (undefined as T) : await res.json() as T;
};
