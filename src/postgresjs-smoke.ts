import postgres from "postgres";

import { ensurePgrdfExtension, withPgrdfSetupLock } from "./pgrdf-setup.ts";

export type PostgresJsSmokeResult = {
  version: string;
  loaded: number;
  parsed: number;
  totalTriples: number;
};

const FOAF_GRAPH_ID = 9100;
const PARSED_GRAPH_ID = 9310;

export async function runPostgresJsSmoke(): Promise<PostgresJsSmokeResult> {
  const sql = postgres({
    host: process.env.PGRDF_HOST ?? "127.0.0.1",
    port: Number(process.env.PGRDF_PORT ?? "55432"),
    user: process.env.PGRDF_USER ?? "pgrdf",
    password: process.env.PGRDF_PASSWORD ?? "pgrdf",
    database: process.env.PGRDF_DATABASE ?? "pgrdf",
    max: 1,
  });

  try {
    return await withPgrdfSetupLock(sql, async () => {
      await ensurePgrdfExtension(sql);

      try {
        await sql.unsafe("SELECT pgrdf.add_graph($1::bigint, $2::text)", [
          FOAF_GRAPH_ID,
          "urn:codex:smoke:foaf",
        ]);
      } catch {
        // Graph already exists in this shared local database.
      }

      try {
        await sql.unsafe("SELECT pgrdf.add_graph($1::bigint, $2::text)", [
          PARSED_GRAPH_ID,
          "urn:codex:smoke:parsed",
        ]);
      } catch {
        // Graph already exists in this shared local database.
      }

      await sql.unsafe("SELECT pgrdf.clear_graph($1::bigint)", [FOAF_GRAPH_ID]);
      await sql.unsafe("SELECT pgrdf.clear_graph($1::bigint)", [PARSED_GRAPH_ID]);

      const [{ version }] = await sql<{ version: string }[]>`
        SELECT pgrdf.version() AS version
      `;

      const [{ load_turtle }] = await sql<{ load_turtle: number | string }[]>`
        SELECT pgrdf.load_turtle('/fixtures/foaf.ttl', ${FOAF_GRAPH_ID})
      `;

      const [{ parse_turtle }] = await sql<{ parse_turtle: number | string }[]>`
        SELECT pgrdf.parse_turtle(
          ${`@prefix ex: <http://example.com/> .
             @prefix foaf: <http://xmlns.com/foaf/0.1/> .
             ex:alice a foaf:Person ; foaf:name "Alice" .
             ex:bob a foaf:Person ; foaf:name "Bob" .
             ex:carol a foaf:Person ; foaf:name "Carol" .
             ex:office a foaf:Organization .`},
          ${PARSED_GRAPH_ID}
        )
      `;

      const [{ total_triples }] = await sql<{ total_triples: number | string }[]>`
        SELECT (
          pgrdf.count_quads(${FOAF_GRAPH_ID}) +
          pgrdf.count_quads(${PARSED_GRAPH_ID})
        )::int AS total_triples
      `;

      const result = {
        version,
        loaded: Number(load_turtle),
        parsed: Number(parse_turtle),
        totalTriples: Number(total_triples),
      };

      await sql.unsafe("SELECT pgrdf.drop_graph($1::bigint, true)", [FOAF_GRAPH_ID]);
      await sql.unsafe("SELECT pgrdf.drop_graph($1::bigint, true)", [PARSED_GRAPH_ID]);

      return result;
    });
  } finally {
    await sql.end();
  }
}
