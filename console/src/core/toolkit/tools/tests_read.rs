//! The read tools: what they send, what they answer, how it reads.

use std::sync::Arc;

use serde_json::json;

use super::super::Toolkit;
use super::testkit::*;
use crate::core::testing::{FakeBackend, sql_error, value};

const G: &str = "urn:g";

fn identity_ok() -> serde_json::Value {
    json!({"version": "0.6.44", "build_id": "v0.6.44", "extversion": "0.6.44", "backend": 4242, "postmaster_start": "2026-11-30T10:00:00+00:00"})
}

// ── status ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn status_reports_the_triple_the_surface_the_guards_and_the_create_capability() {
    let lcs = json!({"load": null, "filter_clauses_dropped": 0, "path_depth_truncations": 0});
    let stats = json!({"shmem_ready": true, "path_depth_truncations": 0});
    let (k, b) = kit(vec![
        v(identity_ok()),
        v(json!([
            "sparql",
            "can_create_graphs",
            "can_drop_graphs",
            "sparql"
        ])),
        v(stats.clone()),
        v(lcs.clone()),
        v(json!({"temp_file_limit": "4GB", "source": "user"})),
        v(json!({"create": true, "drop": true})),
    ]);
    let o = call(&k, "status", json!({})).await;
    sent_in_order(
        &b,
        &[
            "select json_build_object('version', pgrdf.version(), 'build_id', pgrdf.build_id(),\n    'extversion'",
            "select coalesce(json_agg(name), '[]'::json) from pgrdf.surface() where class = 'stable';",
            "select pgrdf.stats();",
            "select pgrdf.last_call_stats();",
            "current_setting('temp_file_limit')",
            "select json_build_object('create', pgrdf.can_create_graphs(), 'drop', pgrdf.can_drop_graphs());",
        ],
    );
    assert_eq!(
        data(&o),
        json!({
            "version": "0.6.44", "build_id": "v0.6.44", "extversion": "0.6.44", "citable": true,
            "connection": {"backend": 4242, "postmaster_start": "2026-11-30T10:00:00+00:00"},
            "server": "0.4.0-test", "door": "bench.door", "posture": "full",
            "bench": {"named": "pgrdf_mcp__bench", "expected": "pgrdf_mcp__bench", "verdict": "confirmed",
                      "reading": "authenticated as this bench's own role — the credential is the assertion"},
            "guard": {"evaluated": true, "live_siblings": [], "verdict": "one database per server process: this door cannot face two"},
            "stable_surface": {"rows": 4, "names": 3, "unit": "(proname, identity_args) — overloads are distinct rows (PL-1)"},
            "guards": {
                "budget": {"read_s": 90, "long_s": 600, "arg": "timeout_s (0 = no budget of ours)",
                           "enforced_by": "the database — SET LOCAL statement_timeout on every statement of a call",
                           "session_statement_timeout_s": 0},
                "temp": {"temp_file_limit": "4GB", "source": "user", "verdict": "guarded"},
                "dead_client_check": "10s",
                "cancel": "out of band: a caller that cancels or goes away signals the running backend"
            },
            "can_create_graphs": {"can": "yes", "by": "the engine's own predicate can_create_graphs()", "can_drop": "yes"},
            "stats": stats, "last_call_stats": lcs, "_door": "bench.door"
        })
    );
    assert_eq!(
        text(&o),
        "STATUS        pgRDF 0.6.44 · build v0.6.44 · ext 0.6.44 · server 0.4.0-test
identity      triple EQUAL — measurements citable · read live on backend 4242
bench         pgrdf_mcp__bench · confirmed · posture full
guard         one database per server process: this door cannot face two
surface       4 stable rows · 3 names (asked, not probed)
budget        90 s reads · 600 s graph-moving verbs · timeout_s raises (database-enforced)
temp          guarded — temp_file_limit 4GB (user)
create        yes — the engine's own predicate can_create_graphs()
last call     truncations 0 · filters 0 (per-call, session-local)
global        truncations 0 · shmem ready (instance health, never a verdict)
door          bench.door

next          pgrdf_graphs — the graph table with engine freshness

"
    );
}

#[tokio::test]
async fn status_on_a_tenant_role_with_a_dirty_build_says_so_and_still_answers() {
    // The role's own statement timeout is 300 s.
    let b = FakeBackend::new(vec![
        value("\"pgrdf_mcp__bench\""),
        value("true"),
        value("300000"),
        v(
            json!({"version": "0.6.36", "build_id": "v0.6.35-dirty", "extversion": "0.6.36", "backend": 1, "postmaster_start": "t"}),
        ),
        v(json!(["sparql"])),
        sql_error("42501", "permission denied for function stats"),
        v(json!({})),
        v(json!({"temp_file_limit": "-1", "source": "default"})),
        v(json!({"owner": "postgres", "is_owner": false})),
    ]);
    let k = Toolkit::new(Arc::new(b.clone()), full(), super::all());
    let o = call(&k, "status", json!({})).await;
    assert!(
        statements(&b)[5]
            .contains("from pg_class c where c.oid = to_regclass('pgrdf._pgrdf_quads');")
    );
    let d = data(&o);
    assert_eq!(d["citable"], json!(false));
    assert_eq!(
        d["not_citable"],
        json!("workstation build (build_id self-confesses)")
    );
    assert_eq!(
        d["stats"],
        json!({"not_granted": true, "reading": "pgrdf.stats() not granted — instance-wide metadata, correctly withheld from a tenant role"})
    );
    assert_eq!(
        d["can_create_graphs"],
        json!({"can": "no", "by": "not the owner of the quad storage (owner postgres) — add_graph will refuse 42501; writes into EXISTING graphs are unaffected",
               "note": "the engine states no capability predicate yet — a grant it does not state would not show here"})
    );
    assert_eq!(
        d["guards"]["temp"],
        json!({"temp_file_limit": "-1", "source": "default", "verdict": "UNGUARDED",
               "cure": "a runaway can fill the disk: ALTER ROLE <this role> SET temp_file_limit = '<size>' (superuser — SUSET), then reconnect"})
    );
    assert_eq!(
        d["guards"]["budget"]["session_statement_timeout_s"],
        json!(300)
    );
    assert_eq!(
        d["guards"]["budget"]["note"],
        json!(
            "the session default (300 s, role/database/server) caps the DEFAULT budgets per statement; an explicit timeout_s overrides it"
        )
    );
    let t = text(&o);
    for line in [
        "identity      NOT CITABLE — workstation build (build_id self-confesses) · read live on backend 1",
        "budget        90 s reads · 600 s graph-moving verbs · timeout_s raises (database-enforced) · session default 300 s caps the defaults",
        "temp          UNGUARDED — temp_file_limit -1: a runaway can fill the disk (set it on this role; superuser)",
        "create        NO — not the owner of the quad storage (owner postgres)",
        "last call     truncations — · filters — (per-call, session-local)",
        "global        not granted — instance-wide counters are withheld from this role (correct for a tenant)",
    ] {
        assert!(t.contains(line), "missing {line:?} in:\n{t}");
    }
}

#[tokio::test]
async fn status_reports_a_failed_capability_read_instead_of_failing() {
    let (k, _) = kit(vec![
        v(identity_ok()),
        v(json!(["can_create_graphs"])),
        v(json!({})),
        v(json!({})),
        v(json!({"temp_file_limit": "1GB", "source": "user"})),
        sql_error(
            "42501",
            "permission denied for function can_create_graphs\nsecond line",
        ),
    ]);
    let d = data(&call(&k, "status", json!({})).await);
    assert_eq!(
        d["can_create_graphs"],
        json!({"can": "unknown", "by": "capability read failed: permission denied for function can_create_graphs"})
    );
}

#[tokio::test]
async fn status_refuses_what_stats_refuses_other_than_a_privilege() {
    let (k, _) = kit(vec![
        v(identity_ok()),
        v(json!([])),
        sql_error("XX000", "internal error"),
    ]);
    let f = faulted(call(&k, "status", json!({})).await);
    assert_eq!(f.sqlstate.as_deref(), Some("XX000"));
}

#[tokio::test]
async fn the_surface_is_read_once_for_the_same_connection_and_engine() {
    let (k, b) = kit(vec![
        v(identity_ok()),
        v(json!(["sparql"])),
        v(json!({})),
        v(json!({})),
        v(json!({})),
        v(json!({"owner": "x", "is_owner": true})),
        v(identity_ok()),
        v(json!({})),
        v(json!({})),
        v(json!({})),
        v(json!({"owner": "x", "is_owner": true})),
    ]);
    let first = data(&call(&k, "status", json!({})).await);
    assert_eq!(
        first["can_create_graphs"],
        json!({"can": "yes", "by": "owns the quad storage (owner x)"})
    );
    call(&k, "status", json!({})).await;
    assert_eq!(
        b.sent()
            .iter()
            .filter(|s| s.contains("pgrdf.surface()"))
            .count(),
        1
    );
}

// ── graphs ───────────────────────────────────────────────────────────────────

fn inventory_rows() -> serde_json::Value {
    json!([
        {"graph_id": 1, "iri": "urn:B", "asserted": 0, "inferred": 0, "locked": false, "materialization": "never", "source_loads": 1},
        {"graph_id": 2, "iri": "urn:z", "asserted": 10, "inferred": "2", "locked": false, "materialization": "current", "source_loads": 3},
        {"graph_id": 3, "iri": "urn:a", "asserted": 0, "inferred": 0, "locked": true, "materialization": "never", "source_loads": 0}
    ])
}

#[tokio::test]
async fn graphs_merges_the_inventory_with_the_ledger_largest_first_ties_in_locale_order() {
    let (k, b) = kit(vec![
        ledger_seen(),
        v(inventory_rows()),
        v(json!({"urn:z": {"state": "materialized"}})),
        v(json!([])),
    ]);
    let o = call(&k, "graphs", json!({})).await;
    sent_in_order(
        &b,
        &[
            "'table',  to_regclass('pgrdf_mcp.ledger') is not null);",
            "select coalesce(json_agg(row_to_json(t) order by t.graph_id), '[]'::json) from pgrdf.graph_inventory() t;",
            "select coalesce(json_object_agg(graph_iri, row_to_json(l)), '{}'::json) from pgrdf_mcp.ledger l;",
            "select coalesce(json_agg(x), '[]'::json) from pgrdf.orphan_partitions() x;",
        ],
    );
    let d = data(&o);
    assert_eq!(
        d["graphs"],
        json!([
            {"graph_id": 2, "iri": "urn:z", "asserted": 10, "inferred": 2, "locked": false, "materialization": "current", "source_loads": 3,
             "source_sha256_covers": "the last of 3 loads only, not the whole graph", "state": "materialized"},
            {"graph_id": 3, "iri": "urn:a", "asserted": 0, "inferred": 0, "locked": true, "materialization": "never", "source_loads": 0, "state": "untracked"},
            {"graph_id": 1, "iri": "urn:B", "asserted": 0, "inferred": 0, "locked": false, "materialization": "never", "source_loads": 1, "state": "untracked"}
        ])
    );
    assert_eq!(d["orphan_partitions"], json!([]));
    assert_eq!(
        text(&o),
        "GRAPHS        3 total · 1 with data
orphans       0 partitions, unreachable by SPARQL and by backup
note          sizes are triples · MAT is the ENGINE's materialization freshness

ID  GRAPH  ASSERT  INFER  STATE         MAT      BACKUP
2   z          10      2  materialized  current       —
door          bench.door

next          pgrdf_backup list — same table, plus what is saved and how long ago

"
    );
}

#[tokio::test]
async fn graphs_on_a_read_only_door_never_touches_the_ledger() {
    let (k, b) = kit_on(read_only(), vec![v(inventory_rows()), v(json!([]))]);
    let d = data(&call(&k, "graphs", json!({})).await);
    assert!(!statements(&b).iter().any(|s| s.contains("pgrdf_mcp")));
    assert_eq!(d["graphs"][0]["state"], json!("read-only"));
}

#[tokio::test]
async fn graphs_never_creates_a_missing_ledger() {
    let (k, b) = kit(vec![
        v(json!({"schema": false, "table": false})),
        v(inventory_rows()),
        v(json!([])),
    ]);
    let d = data(&call(&k, "graphs", json!({})).await);
    assert!(
        !statements(&b)
            .iter()
            .any(|s| s.contains("create") || s.contains("from pgrdf_mcp.ledger"))
    );
    assert_eq!(d["graphs"][0]["state"], json!("untracked"));
}

// ── profile ──────────────────────────────────────────────────────────────────

fn profile_steps() -> Vec<crate::core::testing::Step> {
    vec![
        v(json!(7)),
        v(json!([{"quads": "18", "subjects": "3", "predicates": "3", "objects": "5"}])),
        v(json!([{"graph_id": 7, "iri": G, "asserted": 16, "inferred": 2}])),
        v(json!({"clean": true})),
        v(
            json!([{"p": "http://x/b", "n": "5"}, {"p": "http://x/a", "n": "5"}, {"p": "http://y/c", "n": "8"}]),
        ),
        v(json!([{"c": "http://x/T", "n": "3"}])),
    ]
}

#[tokio::test]
async fn profile_counts_the_graph_and_windows_whole_histograms() {
    let (k, b) = kit(profile_steps());
    let o = call(&k, "profile", json!({"iri": G, "top": 2})).await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.graph_id('urn:g'));",
            "\n     select coalesce(json_agg(r.sparql),'[]'::json) from (select * from pgrdf.sparql('SELECT (COUNT(*) AS ?quads) (COUNT(DISTINCT ?s) AS ?subjects) (COUNT(DISTINCT ?p) AS ?predicates) (COUNT(DISTINCT ?o) AS ?objects) WHERE { GRAPH <urn:g> { ?s ?p ?o } }') limit 1) r;",
            "pgrdf.graph_inventory() t;",
            "select pgrdf.graph_integrity('7'::bigint);",
            "pgrdf.sparql('SELECT ?p (COUNT(*) AS ?n) WHERE { GRAPH <urn:g> { ?s ?p ?o } } GROUP BY ?p') limit 100000) r;",
            "pgrdf.sparql('SELECT ?c (COUNT(*) AS ?n) WHERE { GRAPH <urn:g> { ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ?c } } GROUP BY ?c') limit 100000) r;",
        ],
    );
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({
            "iri": G, "graph_id": 7,
            "cardinality": {"quads": 18, "asserted": 16, "inferred": 2, "subjects": 3, "predicates": 3, "objects": 5},
            "integrity": {"clean": true},
            "predicates": [{"predicate": "http://y/c", "n": 8}, {"predicate": "http://x/a", "n": 5}],
            "predicates_window": {"offset": 0, "top": 2, "shown": 2, "of": 3, "ranks": "1–2"},
            "predicates_truncated": true,
            "predicates_note": "ranks 1–2 of 3 (3 distinct in the graph) — page with offset",
            "types": [{"class": "http://x/T", "n": 3}],
            "types_window": {"offset": 0, "top": 2, "shown": 1, "of": 1, "ranks": "1–1"},
            "types_distinct": 1,
            "types_truncated": false,
            "_door": "bench.door"
        })
    );
}

#[tokio::test]
async fn profile_pages_within_a_namespace() {
    let (k, _) = kit(profile_steps());
    let d = data(
        &call(
            &k,
            "profile",
            json!({"iri": G, "top": "1", "offset": "1", "namespace": "http://x/"}),
        )
        .await,
    );
    assert_eq!(
        d["predicates"],
        json!([{"predicate": "http://x/b", "n": 5}])
    );
    assert_eq!(
        d["predicates_window"],
        json!({"offset": 1, "top": 1, "shown": 1, "of": 2, "namespace": "http://x/", "ranks": "2–2"})
    );
    assert_eq!(
        d["predicates_note"],
        json!("ranks 2–2 of 2 matching http://x/ (3 distinct in the graph) — page with offset")
    );
    assert_eq!(d["types"], json!([]));
    assert_eq!(
        d["types_window"],
        json!({"offset": 1, "top": 1, "shown": 0, "of": 1, "namespace": "http://x/", "ranks": "none"})
    );
}

#[tokio::test]
async fn profile_refuses_a_bad_window_before_sending_anything_and_an_unknown_graph_by_name() {
    let (k, b) = kit(vec![]);
    let r = refused(call(&k, "profile", json!({"iri": G, "top": 0})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("invalid argument"),
            "top must be an integer 1–1000, got '0'"
        )
    );
    let r = refused(call(&k, "profile", json!({"iri": G, "offset": "-1"})).await);
    assert_eq!(r.message, "offset must be an integer ≥ 0, got '-1'");
    assert!(
        statements(&b).iter().all(|s| s == "rollback"),
        "nothing but the toolkit's rollback: {:?}",
        statements(&b)
    );

    let (k, _) = kit(vec![value("null")]);
    let r = refused(call(&k, "profile", json!({"iri": "urn:nope"})).await);
    assert_eq!(r.policy.as_deref(), Some("unknown graph"));
    assert_eq!(
        r.message,
        "unknown graph <urn:nope> — graph_id() returned NULL, and feeding NULL onward is the silent-refusal bypass (PL-2)"
    );
    assert_eq!(
        r.cure.as_deref(),
        Some(
            "create it with pgrdf_graph_create, or check the IRI for typos and case — two IRIs differing only in case are two graphs"
        )
    );
}

// ── shapes ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn shapes_lists_node_shapes_their_targets_and_the_sh_in_risk() {
    let sh = "http://www.w3.org/ns/shacl#";
    let (k, b) = kit(vec![
        v(json!(9)),
        v(json!([{"s": "urn:s2"}, {"s": "urn:s1"}, {"s": "urn:s3"}])),
        v(json!([{"s": "urn:s1", "o": "urn:C1"}, {"s": "urn:s1", "o": "urn:C9"}])),
        v(json!([{"s": "urn:s2"}])),
        v(json!([])),
        v(json!([])),
        v(json!([{"s": "urn:s1", "n": "4"}])),
        v(json!([{"head": "_:l", "iri_members": 2, "literal_members": 0}])),
    ]);
    let o = call(&k, "shapes", json!({"iri": "urn:shapes"})).await;
    let nodeshape = format!(
        "pgrdf.sparql('SELECT ?s WHERE {{ GRAPH <urn:shapes> {{ ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <{sh}NodeShape> }} }}') limit 500) r;"
    );
    let tc = format!(
        "pgrdf.sparql('SELECT ?s ?o WHERE {{ GRAPH <urn:shapes> {{ ?s <{sh}targetClass> ?o }} }}') limit 1000) r;"
    );
    let tn = format!("{sh}targetNode> ?o }} }}') limit 1000) r;");
    let ts = format!("{sh}targetSubjectsOf> ?o }} }}') limit 1000) r;");
    let to = format!("{sh}targetObjectsOf> ?o }} }}') limit 1000) r;");
    let props = format!(
        "pgrdf.sparql('SELECT ?s (COUNT(*) AS ?n) WHERE {{ GRAPH <urn:shapes> {{ ?s <{sh}property> ?ps }} }} GROUP BY ?s') limit 500) r;"
    );
    sent_in_order(
        &b,
        &[
            "pgrdf.graph_id('urn:shapes')",
            &nodeshape,
            &tc,
            &tn,
            &ts,
            &to,
            &props,
            "\n  with t as (select s.lexical_value s, p.lexical_value p, o.lexical_value o, o.term_type ot\n    from pgrdf._pgrdf_quads x",
        ],
    );
    assert!(statements(&b)[7].contains("where x.graph_id = pgrdf.graph_id('urn:shapes')),"));
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({
            "iri": "urn:shapes",
            "node_shapes": [
                {"shape": "urn:s1", "target_class": "urn:C1", "targeted": true, "property_shapes": 4},
                {"shape": "urn:s2", "target_class": null, "targeted": true, "property_shapes": 0},
                {"shape": "urn:s3", "target_class": null, "targeted": false, "property_shapes": 0}
            ],
            "untargeted": 1, "sh_in_lists": 1, "sh_in_iri_members_total": 2, "pgrdf_102_risk": true,
            "_door": "bench.door"
        })
    );
}

// ── query ────────────────────────────────────────────────────────────────────

const LCS0: &str = r#"{"load": null, "filter_clauses_dropped": 0, "path_depth_truncations": 0}"#;

#[tokio::test]
async fn query_parses_first_runs_the_select_and_reports_per_call_completeness() {
    let q = "SELECT ?s WHERE { GRAPH <urn:g> { ?s ?p ?o } } LIMIT 2";
    let (k, b) = kit(vec![
        v(json!({"form": "SELECT"})),
        v(json!([{"s": "a"}, {"s": "b"}])),
        value(LCS0),
    ]);
    let o = call(&k, "query", json!({"query": q, "limit_rows": 2})).await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.sparql_parse('SELECT ?s WHERE { GRAPH <urn:g> { ?s ?p ?o } } LIMIT 2'));",
            "\n     select coalesce(json_agg(r.sparql),'[]'::json) from (select * from pgrdf.sparql('SELECT ?s WHERE { GRAPH <urn:g> { ?s ?p ?o } } LIMIT 2') limit 2) r;",
            "select pgrdf.last_call_stats();",
        ],
    );
    assert_eq!(
        data(&o),
        json!({"rows": [{"s": "a"}, {"s": "b"}], "row_count": 2, "capped": true,
               "last_call_stats": {"load": null, "filter_clauses_dropped": 0, "path_depth_truncations": 0},
               "_door": "bench.door"})
    );
    assert_eq!(
        text(&o),
        "QUERY         2 rows · CAPPED at limit_rows
first         {\"s\":\"a\"}
complete      last_call_stats 0/0 — the whole answer for THIS call
door          bench.door

"
    );
}

#[tokio::test]
async fn query_with_complete_fails_closed_and_a_truncated_answer_says_it_is_short() {
    let long = "x".repeat(100);
    let (k, b) = kit(vec![
        v(json!({"form": "CONSTRUCT"})),
        v(json!([{"s": long}])),
        v(json!({"filter_clauses_dropped": 1, "path_depth_truncations": 3})),
    ]);
    let o = call(
        &k,
        "query",
        json!({"query": "CONSTRUCT {}", "form": "construct", "complete": true}),
    )
    .await;
    assert_eq!(
        statements(&b)[1],
        "select set_config('pgrdf.on_path_truncation','error', true);\n     select coalesce(json_agg(r.construct),'[]'::json) from (select * from pgrdf.construct('CONSTRUCT {}') limit 500) r;"
    );
    let d = data(&o);
    assert_eq!(d["capped"], json!(false));
    assert_eq!(
        d["WARNING"],
        json!(
            "path truncation ×3 in THIS call — the answer is silently short; re-run with complete=true to refuse partials"
        )
    );
    let first: String = serde_json::to_string(&json!({"s": long}))
        .unwrap()
        .chars()
        .take(60)
        .collect();
    assert_eq!(
        text(&o),
        format!(
            "QUERY         1 rows
first         {first}
INCOMPLETE    THIS call: truncations 3 · filters 1 — the answer is short
door          bench.door

next          pgrdf_query complete=true — turn silent truncation into a typed 54000 refusal

"
        )
    );
}

#[tokio::test]
async fn query_without_per_call_figures_is_never_called_complete() {
    let (k, _) = kit(vec![
        v(json!({"form": "SELECT"})),
        v(json!([])),
        value("null"),
    ]);
    let o = call(&k, "query", json!({"query": "SELECT * {}"})).await;
    assert!(
        text(&o).contains(
            "first         —\nUNKNOWN       per-call figures unavailable — never reported as complete"
        ),
        "{}",
        text(&o)
    );
}

#[tokio::test]
async fn query_refuses_an_update_and_an_unknown_form() {
    let (k, b) = kit(vec![v(json!({"form": "UPDATE"}))]);
    let r = refused(call(&k, "query", json!({"query": "INSERT DATA {}"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("wrong verb"),
            "this is an UPDATE — use pgrdf_update (it tracks lifecycle state)"
        )
    );
    assert_eq!(statements(&b)[1..], ["rollback"]);
    let (k, _) = kit(vec![v(json!({"form": "SELECT"}))]);
    let r = refused(call(&k, "query", json!({"query": "SELECT *", "form": "graph"})).await);
    assert_eq!(r.message, "unknown form 'graph'");
    assert_eq!(r.cure.as_deref(), Some("select | construct | describe"));
}

// ── explain ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn explain_returns_the_parse_and_the_sql_or_why_the_sql_is_unavailable() {
    let (k, b) = kit(vec![v(json!({"form": "SELECT"})), v(json!("SELECT 1"))]);
    let o = call(&k, "explain", json!({"query": "SELECT ?s {}"})).await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.sparql_parse('SELECT ?s {}'));",
            "select to_json(pgrdf.sparql_sql('SELECT ?s {}'));",
        ],
    );
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({"parse": {"form": "SELECT"}, "sql": "SELECT 1",
               "caveat": "a clean dry-run is evidence, not proof — execution refusals are typed and final", "_door": "bench.door"})
    );
    let (k, _) = kit(vec![
        v(json!({"form": "SELECT"})),
        sql_error("0A000", "not translatable\nmore"),
    ]);
    let d = data(&call(&k, "explain", json!({"query": "SELECT ?s {}"})).await);
    assert_eq!(d["sql"], json!("unavailable: not translatable"));
}

// ── fingerprint ──────────────────────────────────────────────────────────────

fn manifest(bytes: &str, identity: &str, structure: &str) -> serde_json::Value {
    json!({"counts": {"asserted": 16838, "inferred": 0},
           "digests": {"bytes": {"value": bytes, "method": "sha256-bytes"},
                       "identity": {"value": identity, "method": "rdfc-1.0-sha256"},
                       "structure": {"value": structure, "method": "pgrdf-fd1-sha256"}}})
}

#[tokio::test]
async fn fingerprint_gives_the_three_digests_of_one_graph() {
    let m = manifest("aaaa", "bbbb", "cccc");
    let (k, b) = kit(vec![v(json!(5)), v(m.clone())]);
    let o = call(&k, "fingerprint", json!({"iri": "urn:x"})).await;
    sent_in_order(
        &b,
        &[
            "pgrdf.graph_id('urn:x')",
            "select pgrdf.graph_manifest('5'::bigint);",
        ],
    );
    assert_eq!(
        data(&o),
        json!({"iri": "urn:x", "graph_id": 5, "counts": m["counts"], "digests": m["digests"],
               "note": "three digests, three questions: bytes = this copy · identity (rdfc-1.0) = the graph, conclusive both ways · structure (fd1) = the fleet pin, DIFFERENT conclusive / SAME evidence",
               "_door": "bench.door"})
    );
    assert_eq!(
        text(&o),
        "FINGERPRINT   x · 16,838 asserted
bytes         aaaa  (sha256-bytes — this copy)
identity      bbbb  (rdfc-1.0-sha256 — conclusive both ways)
structure     cccc  (pgrdf-fd1-sha256 — fleet pin; SAME is evidence)
door          bench.door

"
    );
}

#[tokio::test]
async fn fingerprint_compare_gives_a_verdict_and_the_fleet_pin() {
    let a = manifest("a1", "same-identity-0123456789", "s1");
    let bm = manifest("a2", "same-identity-0123456789", "s2");
    let (k, _) = kit(vec![v(json!(5)), v(a), v(json!(6)), v(bm)]);
    let o = call(
        &k,
        "fingerprint",
        json!({"iri": "urn:x", "compare": "urn:y"}),
    )
    .await;
    let d = data(&o);
    assert_eq!(d["verdict"], json!("ISOMORPHIC"));
    assert_eq!(
        d["means"],
        json!(
            "same graph, different blank-node labels — PROVEN by rdfc-1.0-sha256 (equal is proof under this method)"
        )
    );
    assert_eq!(
        d["fleet_pin"],
        json!({"method": "pgrdf-fd1-sha256", "equal": false, "note": "fd1 DIFFERENT — independently conclusive"})
    );
    assert_eq!(d["a"]["graph_id"], json!(5));
    assert_eq!(d["b"]["iri"], json!("urn:y"));
    assert_eq!(
        text(&o),
        "FINGERPRINT   ISOMORPHIC
means         same graph, different blank-node labels — PROVEN by rdfc-1.0-sha256 (equal is proof under this method)
fleet pin     fd1 DIFFERENT (conclusive)

GRAPH  IDENTITY (rdfc-1.0)  STRUCTURE (fd1)
x      same-identity-01…    s1…
y      same-identity-01…    s2…
door          bench.door

"
    );
}

#[tokio::test]
async fn on_an_old_engine_a_graph_above_the_memory_bound_is_refused_before_its_manifest() {
    let mut e = full();
    e.digest_max = 100;
    let (k, b) = kit_on(e, vec![v(json!(5)), v(json!("0.6.40")), value("1200")]);
    let r = refused(call(&k, "fingerprint", json!({"iri": "urn:x"})).await);
    assert_eq!(r.policy.as_deref(), Some("engine memory bound"));
    assert!(
        r.message.starts_with(
            "graph 5 holds 1,200 asserted triples, above 100 — graph_manifest was not sent."
        ),
        "{}",
        r.message
    );
    sent_in_order(
        &b,
        &[
            "graph_id",
            "select to_json((select extversion from pg_extension where extname = 'pgrdf'));",
            "select coalesce(max(t.asserted), 0) from pgrdf.graph_inventory() t where t.graph_id = '5'::bigint;",
            "rollback",
        ],
    );
    // A streaming engine needs no guard: the count is never read.
    let mut e = full();
    e.digest_max = 100;
    let (k, b) = kit_on(
        e,
        vec![v(json!(5)), v(json!("0.6.44")), v(manifest("a", "b", "c"))],
    );
    assert!(
        call(&k, "fingerprint", json!({"iri": "urn:x"}))
            .await
            .is_result()
    );
    assert!(!statements(&b).iter().any(|s| s.contains("max(t.asserted)")));
}

#[test]
fn shapes_says_sparql_walks_a_list_but_loses_its_order() {
    let d = super::all()
        .into_iter()
        .find(|t| t.name == "pgrdf_shapes")
        .expect("pgrdf_shapes is a tool")
        .desc;
    assert!(!d.contains("refuses"), "{d}");
    assert!(d.contains("rdf:rest*/rdf:first"), "{d}");
    assert!(d.contains("not their order"), "{d}");
}

#[test]
fn validate_offers_validating_as_loaded_as_the_owners_choice() {
    let t = super::all()
        .into_iter()
        .find(|t| t.name == "pgrdf_validate")
        .expect("pgrdf_validate is a tool");
    assert!(
        t.args.iter().any(|(n, _)| *n == "as_loaded"),
        "{:?}",
        t.args
    );
    assert!(!t.req.contains(&"as_loaded"));
    assert!(t.desc.contains("as_loaded=true"), "{}", t.desc);
}
