// Finds the address of the Paperclip server this worker belongs to. The worker is a child process of the server, so
// the server's listening sockets are read from /proc. Where /proc is not available the settings page offers candidates,
// which are checked in ledger/client.ts before a token is ever sent.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { isLoopbackHost } from './address.ts';

/** `own` marks a non-loopback address of this machine, which may be used over plain http. */
export interface Listener { origin: string; own: boolean }
export interface Socket { address: string; port: number; inode: string }

const LISTEN = '0A';

/** /proc/net/tcp stores an address as 32-bit words in host byte order (little endian on every platform we run on). */
function decodeAddress(hex: string): string | null {
  const bytes: number[] = [];
  for (let w = 0; w < hex.length; w += 8) for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(hex.slice(w + i, w + i + 2), 16));
  if (bytes.length === 4) return bytes.join('.');
  if (bytes.length !== 16) return null;
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255) return bytes.slice(12).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => ((bytes[2 * i]! << 8) | bytes[2 * i + 1]!).toString(16));
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1);
}

export function parseProcNet(table: string): Socket[] {
  const out: Socket[] = [];
  for (const line of table.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== LISTEN) continue;
    const [hex, port] = f[1]!.split(':');
    const address = decodeAddress(hex!);
    if (address) out.push({ address, port: parseInt(port!, 16), inode: f[9]! });
  }
  return out;
}

export function ownAddresses(): Set<string> {
  return new Set(Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address)));
}

/** Wildcard binds become loopback. A single non-loopback bind is kept only if it really is an address of this machine. */
export function toListeners(sockets: Socket[], own: Set<string> = ownAddresses()): Listener[] {
  const out = new Map<string, Listener>();
  const add = (host: string, port: number, mine: boolean) => {
    const origin = new URL(`http://${host.includes(':') ? `[${host}]` : host}:${port}`).origin;
    out.set(origin, { origin, own: mine });
  };
  for (const s of sockets) {
    if (s.address === '0.0.0.0') add('127.0.0.1', s.port, false);
    else if (s.address === '::') { add('127.0.0.1', s.port, false); add('::1', s.port, false); }
    else if (isLoopbackHost(s.address.includes(':') ? `[${s.address}]` : s.address)) add(s.address, s.port, false);
    else if (own.has(s.address)) add(s.address, s.port, true);
  }
  // loopback first: it never leaves the process's own network stack
  return [...out.values()].sort((a, b) => Number(a.own) - Number(b.own));
}

/** Listening sockets of one process, or nothing when /proc cannot be read (not Linux, or not permitted). */
export function listenersOf(pid: number, root = '/proc'): Listener[] {
  if (pid <= 1) return [];
  try {
    const inodes = new Set<string>();
    for (const fd of readdirSync(`${root}/${pid}/fd`)) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`${root}/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]!);
      } catch { /* closed while we looked */ }
    }
    const sockets: Socket[] = [];
    for (const table of ['tcp', 'tcp6']) {
      try { sockets.push(...parseProcNet(readFileSync(`${root}/${pid}/net/${table}`, 'utf8'))); } catch { /* no IPv6 */ }
    }
    return toListeners(sockets.filter((s) => inodes.has(s.inode)));
  } catch {
    return [];
  }
}
