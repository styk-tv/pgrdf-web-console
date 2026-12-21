//! The 22 tools, ported from pgrdf-mcp 0.3.9 (by way of v0.3's `core/tools.js`). `all()` is
//! the catalog in pgrdf-mcp's order. Names, descriptions, arguments, statements, replies and
//! plain text are pgrdf-mcp's; the toolkit adds `timeout_s`, the budget and the guards.

pub(crate) mod common;
pub(crate) mod files;
pub(crate) mod ledger;
pub(crate) mod load;
pub(crate) mod modules;
pub(crate) mod read;
pub(crate) mod reload;
pub(crate) mod render;
pub(crate) mod write;

#[cfg(test)]
mod testkit;
#[cfg(test)]
mod tests_files;
#[cfg(test)]
mod tests_load;
#[cfg(test)]
mod tests_read;
#[cfg(test)]
mod tests_write;

use super::call::Args;
use super::{ToolDef, Writes, no_next, no_render};

fn load_true(a: &Args) -> bool {
    a.get("load").map(String::as_str) == Some("true")
}
fn import_true(a: &Args) -> bool {
    a.get("import").map(String::as_str) == Some("true")
}
fn action_restore(a: &Args) -> bool {
    a.get("action").map(String::as_str) == Some("restore")
}

pub fn all() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "pgrdf_status",
            desc: "Engine identity (the triple: version/build_id/extversion — three equal values or the bench is not citable), stable surface count, global stats, and the last query call's per-call completeness figures.",
            args: &[],
            req: &[],
            writes: Writes::No,
            long: false,
            run: read::status,
            render: render::status,
            next: render::next_status,
        },
        ToolDef {
            name: "pgrdf_graphs",
            desc: "All graphs from the engine's graph_inventory(): asserted/inferred, engine lock state + reason, materialization freshness (current/stale/never/unknown — the engine's fact, recorded at materialize time), plus this server's lifecycle state. Orphan partitions from orphan_partitions() — storage invisible to SPARQL.",
            args: &[],
            req: &[],
            writes: Writes::No,
            long: false,
            run: read::graphs,
            render: render::graphs,
            next: render::next_graphs,
        },
        ToolDef {
            name: "pgrdf_profile",
            desc: "Census of one graph through the supported surface: cardinality (SPARQL COUNT DISTINCT), term-position integrity (engine graph_integrity()), predicate and rdf:type histograms (SPARQL GROUP BY over the WHOLE graph, then windowed here: top/offset page through ranks, namespace keeps only IRIs with that prefix — counts are exact, ties order by IRI, and every window states its true totals).",
            args: &[
                ("iri", "graph IRI (required)"),
                ("top", "rows per histogram (default 25, max 1000)"),
                (
                    "offset",
                    "skip this many ranks first (default 0) — ranks 26–50 = offset 25",
                ),
                (
                    "namespace",
                    "keep only predicates/classes whose IRI starts with this (e.g. http://www.w3.org/2000/01/rdf-schema#); ranks are within the filtered set",
                ),
            ],
            req: &["iri"],
            writes: Writes::No,
            long: false,
            run: read::profile,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_shapes",
            desc: "SHACL surface of a shapes graph via SPARQL: NodeShapes, targets, property-shape counts; flags untargeted shapes (they judge nothing). sh:in enumerations come from the ONE licensed private reach (RESIDUAL-1), which keeps their order; SPARQL walks a list (rdf:rest*/rdf:first) and returns its members, but not their order.",
            args: &[("iri", "shapes graph IRI (required)")],
            req: &["iri"],
            writes: Writes::No,
            long: false,
            run: read::shapes,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_graph_create",
            desc: "Create a graph by IRI (idempotent; creates the backing partition). The synthetic-id form of add_graph is internal per the engine surface and deliberately not exposed.",
            args: &[("iri", "graph IRI (required)")],
            req: &["iri"],
            writes: Writes::Yes,
            long: true,
            run: write::graph_create,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_import",
            desc: "Import RDF into a graph. Sources: 'content' (string), 'file' (local path, read by THIS process), or 'url' (https, fetched by THIS process) — the database never fetches and its host filesystem is never read (I4). expect_sha256 = content-addressed admission over the source's exact BYTES (equals `sha256sum` of a file): refuses anything not hashing to the signed-off digest. format=ntriples routes to the N-Quads parser (N-Triples is a subset). The source travels as ONE statement — it does not stream; size and elapsed time are reported. replace=true clears first. Locked graphs refuse typed (55P03) from the engine. Lands 'ingested' — materialize next.",
            args: &[
                ("iri", "destination graph IRI (required)"),
                ("content", "RDF text"),
                ("file", "local file path"),
                ("url", "https URL to fetch"),
                (
                    "expect_sha256",
                    "refuse unless the source bytes hash to exactly this",
                ),
                ("format", "turtle|ntriples|nquads|trig (default turtle)"),
                ("base_iri", "base IRI for turtle"),
                ("strict", "default true"),
                ("replace", "clear graph first (default false)"),
            ],
            req: &["iri"],
            writes: Writes::Yes,
            long: true,
            run: load::import,
            render: no_render,
            next: render::next_import,
        },
        ToolDef {
            name: "pgrdf_export",
            desc: "Export a graph as canonical N-Triples via the engine's export_graph() — byte-sorted, ASSERTED ONLY by construction (inferred rows never export; they re-derive). Returns the engine's method-labelled digests alongside, and verifies the bytes against the manifest's bytes digest.",
            args: &[
                ("iri", "graph IRI (required)"),
                (
                    "include_inferred",
                    "RETIRED — the engine exports asserted-only; inferred re-derive via materialize",
                ),
                ("max_quads", "refuse above this (default 100000)"),
            ],
            req: &["iri"],
            writes: Writes::No,
            long: true,
            run: files::export,
            render: render::export,
            next: render::next_export,
        },
        ToolDef {
            name: "pgrdf_carve",
            desc: "Carve a subgraph: predicate form (predicated copy) or seeds+max_hops form (neighbourhood). Destination must exist; a locked destination refuses typed from the engine. Lands 'ingested'.",
            args: &[
                ("src", "source graph IRI (required)"),
                ("dst", "destination graph IRI (required)"),
                ("predicate", "predicate IRI (form 1)"),
                ("seeds", "comma-separated seed IRIs (form 2)"),
                ("max_hops", "hops for form 2 (default 2)"),
                ("replace", "clear destination first (default false)"),
            ],
            req: &["src", "dst"],
            writes: Writes::Yes,
            long: true,
            run: load::carve,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_graph_op",
            desc: "Whole-graph ops: copy (replace-first by default — copy_graph APPENDS and carries inferred rows), move (destination must be EMPTY — 55000), clear, drop (2BP01 over inferred without cascade), unlock (the engine's unlock_graph, reason required — the cure the lock refusal names). Locked graphs refuse every write typed (55P03).",
            args: &[
                ("op", "copy|move|clear|drop|unlock (required)"),
                ("iri", "target graph IRI (clear/drop/unlock)"),
                ("src", "source IRI (copy/move)"),
                ("dst", "destination IRI (copy/move)"),
                ("append", "copy only: skip the clear-first (default false)"),
                ("cascade", "drop only (default false)"),
                ("reason", "unlock only (required there)"),
            ],
            req: &["op"],
            writes: Writes::Yes,
            long: true,
            run: write::graph_op,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_query",
            desc: "Read-only SPARQL: SELECT/ASK (form 'select'), CONSTRUCT, DESCRIBE. Rejects UPDATE strings — use pgrdf_update. Completeness is PER-CALL via the engine's last_call_stats() (session-local, race-free) plus any truncation WARNING captured off the wire. complete=true turns truncation into a typed 54000 refusal. No GRAPH clause = union of ALL graphs.",
            args: &[
                ("query", "SPARQL text (required)"),
                ("form", "select|construct|describe (default select)"),
                ("complete", "refuse on path truncation (default false)"),
                ("limit_rows", "cap returned rows (default 500)"),
            ],
            req: &["query"],
            writes: Writes::No,
            long: false,
            run: read::query,
            render: render::query,
            next: render::next_query,
        },
        ToolDef {
            name: "pgrdf_update",
            desc: "SPARQL UPDATE via the engine's sparql(): INSERT DATA / DELETE WHERE / DELETE-INSERT-WHERE / INSERT-WHERE. The engine's lock fence covers UPDATE since 0.6.34 (55P03, typed) — no client-side pre-check. Every graph touched drops to 'ingested' — re-materialize before validating.",
            args: &[("update", "SPARQL UPDATE text (required)")],
            req: &["update"],
            writes: Writes::Yes,
            long: true,
            run: write::update,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_explain",
            desc: "Dry-run: sparql_parse (algebra) and sparql_sql (the SQL it would execute). CAVEAT, measured 2026-08-27: the dry-run has a blind spot — rdf:rest*/rdf:first parsed as runnable ([] unsupported_algebra) yet REFUSES at execution ('blank-node object in query not supported'). A clean parse is evidence, not proof; the executed refusal is typed and is the truth.",
            args: &[("query", "SPARQL text (required)")],
            req: &["query"],
            writes: Writes::No,
            long: false,
            run: read::explain,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_derive",
            desc: "Derive-and-store: run a CONSTRUCT, write its rows into a destination graph. Uses put_construct_rows — classed internal, licensed by stable construct()'s own note ('the round-trip partner') — RESIDUAL-2, promotion ask filed. Destination is explicit and lands 'ingested'.",
            args: &[
                ("construct", "CONSTRUCT query (required)"),
                ("dst", "destination graph IRI (required)"),
                ("replace", "clear destination first (default false)"),
            ],
            req: &["construct", "dst"],
            writes: Writes::Yes,
            long: true,
            run: write::derive,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_materialize",
            desc: "Forward-chaining entailment into the same graph (profile 'owl-rl' default, or 'rdfs'; unknown profile refuses 22023). The engine records materialization freshness at this moment — the fact pgrdf_validate gates on. Locked graphs refuse typed. Advances lifecycle to 'materialized'.",
            args: &[
                ("iri", "graph IRI (required)"),
                ("profile", "owl-rl (default) | rdfs"),
            ],
            req: &["iri"],
            writes: Writes::Yes,
            long: true,
            run: write::materialize,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_validate",
            desc: "SHACL validation, mode 'pgrdf' + strict. Gated on the ENGINE's materialization freshness ('current' — E4's fact, not a client ledger) plus lifecycle order. Computes the focus-node count via one cross-graph SPARQL query: verdict 'conforms' | 'violations' | 'VACUOUS' — vacuous (zero focus nodes) is NOT a pass. The engine's report payload is frozen and passed through verbatim. The owner may instead validate as loaded (as_loaded=true): no order or freshness gate, the answer carries the engine's materialization state and says whether the derived facts were worked out, and the lifecycle never advances.",
            args: &[
                ("data", "data graph IRI (required)"),
                ("shapes", "shapes graph IRI (required)"),
                (
                    "as_loaded",
                    "\"true\" to validate the data as loaded, without the materialize step — the owner's choice (default false)",
                ),
            ],
            req: &["data", "shapes"],
            writes: Writes::Yes,
            long: true,
            run: write::validate,
            render: render::validate,
            next: render::next_validate,
        },
        ToolDef {
            name: "pgrdf_checkpoint",
            desc: "Freeze a validated graph: the ENGINE's graph_manifest (three method-labelled digests, counts, engine identity, not_carried) becomes the record, then the ENGINE's lock_graph write-fences it — every write path refuses 55P03, the refusal names the cure. This record is what a pgCK seal references; this server never seals.",
            args: &[("iri", "graph IRI (required)")],
            req: &["iri"],
            writes: Writes::Yes,
            long: true,
            run: write::checkpoint,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_admit",
            desc: "ONE CALL, ONE SOURCE: local .ttl (file) or https URL — fetch/read → optional sha256 admission → import (replace, strict) → materialize → validate → checkpoint. Stops at the first refusal with that stage's evidence. Default shapes: urn:ckp:core/v3.11 (load it first via pgrdf_modules). checkpoint=false stops after a conforming validation without locking.",
            args: &[
                ("file", "local .ttl path (this or url)"),
                ("url", "https URL to fetch (this or file)"),
                ("expect_sha256", "content-addressed admission"),
                (
                    "iri",
                    "graph IRI (default urn:src:<repo>:<file> or urn:src:<host>:<path>)",
                ),
                ("shapes", "shapes graph IRI (default 'urn:ckp:core/v3.11')"),
                ("checkpoint", "lock on conforms (default true)"),
            ],
            req: &[],
            writes: Writes::Yes,
            long: true,
            run: load::admit,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_modules",
            desc: "Index of CKP ontology modules from the local CK-org publishing folder (PGRDF_CKORG) or remote fallback. THREE DIGEST PLANES, never interchanged (I23): file plane = source sha256 (change detection; a sidecar match is a transport check, its ABSENCE is a state, not a fault); copy plane = the loaded bytes (moves on reload); LAW plane = the engine's structural_digest (fleet fd1 — survives reload, comparable fleet-wide). load=true imports+materializes missing/stale modules and reports their law digests.",
            args: &[
                ("version", "ontology version dir (default 'v3.11')"),
                (
                    "load",
                    "import + materialize missing/stale modules (default false — report only)",
                ),
            ],
            req: &[],
            writes: Writes::When(load_true),
            long: true,
            run: modules::modules,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_backup",
            desc: "Durable client-side backup of graph CONTENT via the engine's export_graph + graph_manifest. action=list (graph table with BACKUP ages) · run (export+manifest+verify per graph, smallest first) · versions (every stamp of one IRI, across every graph_id it has had — the graph may be ABSENT) · restore (import a stamp BESIDE the original into urn:bak:<space>:..., never over it, also after the original was dropped; verifies bytes on admission AND rdfc-1.0 identity after). Files: ~/.cache/pgrdf-mcp/<instance>/. tier=db and action=snapshot are RETIRED in v0.2.1 — they read private guts and CK substrate, and this bench is disposable by contract (I18/I22).",
            args: &[
                ("action", "list|run|versions|restore (default list)"),
                (
                    "iri",
                    "graph IRI (versions/restore; optional comma filter for run)",
                ),
                ("stamp", "backup stamp (restore)"),
                ("space", "restore namespace segment (restore)"),
                (
                    "graph_id",
                    "restore: which incarnation, only when one stamp exists under two graph_ids",
                ),
                (
                    "tier",
                    "run: all (default) | kernel | instances | both — CK-shaped tiers kept for compatibility",
                ),
            ],
            req: &[],
            writes: Writes::When(action_restore),
            long: true,
            run: files::backup,
            render: render::backup,
            next: render::next_backup,
        },
        ToolDef {
            name: "pgrdf_fingerprint",
            desc: "Graph identity through the ENGINE's digests, each carrying its method (I19). Single graph: the manifest's three digests. compare=<iri>: verdict IDENTICAL (equal bytes — same copy) | ISOMORPHIC (equal rdfc-1.0 — PROOF of same graph, lawful since 0.6.34) | DIFFERENT (unequal rdfc-1.0 — conclusive). The fd1 structural digest is reported as the fleet interop pin: unequal proves difference, equal is evidence only, and values are NEVER compared across methods.",
            args: &[
                ("iri", "graph IRI (required)"),
                (
                    "compare",
                    "second graph IRI — returns a verdict instead of one fingerprint",
                ),
            ],
            req: &["iri"],
            writes: Writes::No,
            long: false,
            run: read::fingerprint,
            render: render::fingerprint,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_reload",
            // pgrdf-mcp's text describes its Node hot-swap; a compiled binary cannot do that,
            // so this says what it does here. Its last sentence is pgrdf-mcp's, verbatim.
            desc: "Hot-swap this server's code in place — which a compiled binary cannot do: this answers a typed refusal (policy 'reload check') naming the running version and whether the binary on disk changed after the process started; nothing is loaded. To run a new build, restart the server under its supervisor. tools/list is sent once at initialize, so NEW tool names still need a real /mcp reconnect.",
            args: &[],
            req: &[],
            writes: Writes::No,
            long: false,
            run: reload::reload,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_sync",
            desc: "Ontology collection across repos: scan local roots for .ttl files, sha256 each (file plane), compare against the ledger's source digests (graphs urn:src:<root>:<relpath>), report new/changed/unchanged. import=true re-imports new+changed (replace, strict). Locked graphs are reported, never touched.",
            args: &[
                ("roots", "colon-separated local directories (required)"),
                (
                    "import",
                    "actually (re)import new+changed (default false — report only)",
                ),
                ("max_files", "default 200"),
            ],
            req: &["roots"],
            writes: Writes::When(import_true),
            long: true,
            run: files::sync,
            render: no_render,
            next: no_next,
        },
    ]
}
