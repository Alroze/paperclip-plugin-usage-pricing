// Everything the plugin needs from Paperclip, so services can run against a test double.
import type { Config, SecretRef } from './config.ts';
import type { Listener } from './net/self-address.ts';

export interface Db {
  namespace: string;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}
export interface Member { principalType: string; principalId: string; status: string; membershipRole: string | null }
export interface Host {
  db: Db;
  now(): number;
  uuid(): string;
  sleep(ms: number): Promise<void>;
  log: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void };
  config(companyId: string): Promise<Config>;
  resolveSecret(companyId: string, ref: SecretRef, configPath: string): Promise<string>;
  /** The Paperclip server's own listening addresses (Linux), or nothing when they cannot be read. */
  listeners(): Promise<Listener[]>;
  httpFetch(url: string, init?: RequestInit): Promise<Response>;
  members(companyId: string): Promise<Member[]>;
  activity(companyId: string, message: string, metadata?: Record<string, unknown>): Promise<void>;
  /** Runs fn outside the current request, after it returns. */
  background(fn: () => Promise<void>): void;
}
