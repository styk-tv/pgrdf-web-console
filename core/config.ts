// What the core is told at start. Nothing here reads the process environment by itself:
// the caller passes it in, so a test or another host can build a core from plain values.

export class ConfigError extends Error {}

export type Posture = 'full' | 'read-only';

export interface CoreConfig {
  instance: string;
  /** The role this door must be connected as. A role exists only in its own database. */
  expectedRole: string;
  /** The name carried on every reply and shown on every screen. */
  door: string;
  posture: Posture;
  poolReads: number;
  pg: { host: string; port: number; database: string; user: string; password: string | undefined };
}

type Env = Record<string, string | undefined>;

function wholeNumber(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`${name} must be a whole number of at least ${min}, got '${raw}'`);
  return n;
}

export function readConfig(env: Env): CoreConfig {
  const instance = env.PGRDF_INSTANCE;
  if (!instance)
    throw new ConfigError('PGRDF_INSTANCE is required: it names the door and the role the server must connect as (pgrdf_mcp__<instance>)');
  const expectedRole = `pgrdf_mcp__${instance.replace(/-/g, '_')}`;

  const posture = (env.PGRDF_POSTURE || 'full').toLowerCase();
  if (posture !== 'full' && posture !== 'read-only')
    throw new ConfigError(`PGRDF_POSTURE must be 'full' or 'read-only', got '${env.PGRDF_POSTURE}'`);

  return {
    instance,
    expectedRole,
    door: env.PGRDF_DOOR || instance,
    posture,
    poolReads: wholeNumber(env, 'CONSOLE_POOL_READS', 4, 1),
    pg: {
      host: env.PGRDF_HOST || '127.0.0.1',
      port: wholeNumber(env, 'PGRDF_PORT', 5432, 1),
      database: env.PGRDF_DB || 'postgres',
      user: env.PGRDF_USER || expectedRole,
      password: env.PGRDF_PASSWORD || undefined,
    },
  };
}
