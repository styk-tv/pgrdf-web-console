import { runPostgresJsSmoke } from "./postgresjs-smoke.ts";

async function main() {
  const result = await runPostgresJsSmoke();

  console.log(`pgrdf version: ${result.version}`);
  console.log(`loaded triples: ${result.loaded}`);
  console.log(`parsed triples: ${result.parsed}`);
  console.log(`all triples via sparql: ${result.totalTriples}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
