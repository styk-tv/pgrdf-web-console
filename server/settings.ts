// What the listener is told at start. Like the core's config, it reads a plain object,
// never the process environment by itself.

import type { Posture } from '../core/index.ts';

export class SettingsError extends Error {}

export interface ServerSettings {
  host: string;
  port: number;
  allowedHosts: string[];
  shapeAutoMaxTriples: number;
}

type Env = Record<string, string | undefined>;
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1)$/i;

function wholeNumber(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new SettingsError(`${name} must be a whole number from ${min} to ${max}, got '${raw}'`);
  return n;
}

export function readServerSettings(env: Env, posture: Posture): ServerSettings {
  const host = env.HOST || '127.0.0.1';
  // This server has no sign-in. Off loopback it would hand the door to anyone who can
  // reach the port, so that is allowed only for a door that cannot write, and only on purpose.
  if (!LOOPBACK.test(host) && !(posture === 'read-only' && env.CONSOLE_ALLOW_REMOTE === '1'))
    throw new SettingsError(
      `HOST=${host} is not a loopback address. This server has no sign-in, so it listens elsewhere only `
      + 'with PGRDF_POSTURE=read-only and CONSOLE_ALLOW_REMOTE=1 both set');
  return {
    host,
    port: wholeNumber(env, 'PORT', 3301, 1, 65535),
    allowedHosts: (env.CONSOLE_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    shapeAutoMaxTriples: wholeNumber(env, 'CONSOLE_SHAPE_AUTO_MAX_TRIPLES', 2_000_000, 0, Number.MAX_SAFE_INTEGER),
  };
}
