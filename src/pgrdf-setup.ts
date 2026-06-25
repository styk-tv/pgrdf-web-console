import { type Sql } from "postgres";

const PGRDF_SETUP_LOCK_KEY = 2_024_051_8;

export async function withPgrdfSetupLock<T>(
  sql: Sql,
  fn: () => Promise<T>,
): Promise<T> {
  await sql.unsafe("SELECT pg_advisory_lock($1::bigint)", [PGRDF_SETUP_LOCK_KEY]);

  try {
    return await fn();
  } finally {
    await sql.unsafe("SELECT pg_advisory_unlock($1::bigint)", [PGRDF_SETUP_LOCK_KEY]);
  }
}

export async function ensurePgrdfExtension(sql: Sql): Promise<void> {
  await sql.unsafe("CREATE EXTENSION IF NOT EXISTS pgrdf");
}
