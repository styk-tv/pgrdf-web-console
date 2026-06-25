# Changelog

## 2026-06-25 — relocated into its own repository

- moved out of the experimental harness into the standalone `pgRDF.Web.Console`
  repo, sibling to `../pgRDF`
- repinned the bundled extension from `0.5.0` to the current **v0.6.14** release
  (compose mounts, `pgrdf.control` `default_version`, the `postgres.js` version
  smoke assertion)
- the extension binaries are no longer vendored — the compose stack expects the
  operator to drop the v0.6.14 `.so` / `.sql` into `compose/extensions/` from the
  attested OCI bundle or a sibling `../pgRDF` build (see `NOTES.md`)
- removed harness-local scaffolding (node_modules, Postgres data dirs, test
  artifacts, session/eval notes)

## 2026-05-17 — initial workbench

- imported the reference console UI shell into `src/ui/`
- added a local Node server entry point and npm start scripts
- added a pgRDF console service for bootstrap, graph inventory, graph detail, and SPARQL query execution
- patched the UI to use local APIs, named-graph selection, and quick query actions
- added helper tests for SPARQL row normalization and graph query generation
- verified the page renders locally and captured a Playwright screenshot artifact during verification
