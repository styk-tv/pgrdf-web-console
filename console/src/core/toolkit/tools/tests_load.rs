//! The loading tools on a fake database: import (content, file, url), carve, admit.

use serde_json::{Value, json};

use super::super::call::ToolEnv;
use super::common::sha_hex;
use super::testkit::*;
use crate::core::testing::{Step, value};

fn row(iri: &str, state: &str) -> Step {
    v(json!({"graph_iri": iri, "state": state}))
}

fn inv(iri: &str, materialization: &str) -> Step {
    v(
        json!([{"graph_id": 5, "iri": iri, "asserted": 3, "inferred": 0, "materialization": materialization}]),
    )
}

/// A door that may read files under `dir`.
fn env_reading(dir: &std::path::Path) -> ToolEnv {
    let mut e = full();
    e.file_roots = vec![dir.to_path_buf()];
    e
}

fn without_elapsed(mut d: Value) -> Value {
    assert!(d["elapsed_ms"].is_u64(), "elapsed_ms is a whole number");
    d.as_object_mut().unwrap().remove("elapsed_ms");
    d
}

// ── import ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn import_content_as_ntriples_goes_to_the_nquads_parser_and_is_recorded_with_its_digest() {
    let nt = "<urn:a> <urn:b> <urn:c> .\n";
    let sha = sha_hex(nt.as_bytes());
    let report = json!({"triples": 1});
    let (k, b) = kit(vec![
        v(json!(5)),
        v(report.clone()),
        ledger_seen(),
        inv("urn:i", "never"),
        row("urn:i", "ingested"),
    ]);
    let o = call(
        &k,
        "import",
        json!({"iri": "urn:i", "content": nt, "format": "ntriples"}),
    )
    .await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.add_graph('urn:i'));",
            "select to_json(pgrdf.parse_nquads('<urn:a> <urn:b> <urn:c> .\n', '5'::bigint, true));",
            "to_regclass",
            "pgrdf.graph_inventory()",
            &format!("nullif('{sha}','')"),
        ],
    );
    no_text(&o);
    assert_eq!(
        without_elapsed(data(&o)),
        json!({"report": report, "source_digest": sha, "source_bytes": 26, "format": "ntriples",
               "parser": "parse_nquads", "state": "ingested", "next": "pgrdf_materialize", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn import_turtle_with_a_base_and_replace_clears_first_and_trig_may_be_lenient() {
    let (k, b) = kit(vec![
        v(json!(5)),
        v(json!(3)),
        v(json!({})),
        ledger_seen(),
        inv("urn:i", "never"),
        row("urn:i", "ingested"),
    ]);
    let d = data(
        &call(
            &k,
            "import",
            json!({"iri": "urn:i", "content": "<a> <b> 'it''s' .", "base_iri": "http://base/", "replace": "true"}),
        )
        .await,
    );
    let st = statements(&b);
    assert_eq!(st[1], "select to_json(pgrdf.clear_graph('urn:i'::text));");
    assert_eq!(
        st[2],
        "select to_json(pgrdf.parse_turtle_verbose('<a> <b> ''it''''s'' .', '5'::bigint, nullif('http://base/','')));"
    );
    assert_eq!(
        (&d["parser"], &d["format"]),
        (&json!("parse_turtle_verbose"), &json!("turtle"))
    );

    let (k, b) = kit(vec![
        v(json!(5)),
        v(json!({})),
        ledger_seen(),
        inv("urn:i", "never"),
        row("urn:i", "ingested"),
    ]);
    let d = data(
        &call(
            &k,
            "import",
            json!({"iri": "urn:i", "content": "x", "format": "trig", "strict": false}),
        )
        .await,
    );
    assert_eq!(
        statements(&b)[1],
        "select to_json(pgrdf.parse_trig('x', '5'::bigint, false));"
    );
    assert_eq!(d["parser"], json!("parse_trig"));
}

#[tokio::test]
async fn import_from_a_file_admits_the_exact_bytes_bom_and_all() {
    let dir = temp_dir("import-file");
    let file = dir.join("x.ttl");
    let bytes = "\u{feff}<a> <b> <c> .\n".as_bytes().to_vec();
    std::fs::write(&file, &bytes).unwrap();
    let sha = sha_hex(&bytes);
    let (k, b) = kit_on(
        env_reading(&dir),
        vec![
            v(json!(5)),
            v(json!({})),
            ledger_seen(),
            inv("urn:i", "never"),
            row("urn:i", "ingested"),
        ],
    );
    let d = data(
        &call(
            &k,
            "import",
            json!({"iri": "urn:i", "file": file.to_str().unwrap(), "expect_sha256": format!("  {}  ", sha.to_uppercase())}),
        )
        .await,
    );
    assert!(statements(&b)[1].contains("parse_turtle_verbose('\u{feff}<a> <b> <c> .\n'"));
    assert_eq!(d["source_digest"], json!(sha));
    assert_eq!(d["source_bytes"], json!(bytes.len()));
}

#[tokio::test]
async fn import_refuses_before_anything_is_written() {
    let dir = temp_dir("import-refusals");
    let bad = dir.join("bad.ttl");
    std::fs::write(&bad, [0x3c, 0xff, 0xfe, 0x3e]).unwrap();
    let empty = dir.join("empty.ttl");
    std::fs::write(&empty, b"").unwrap();
    let (k, b) = kit_on(env_reading(&dir), vec![]);
    let cases = [
        (
            json!({"iri": "urn:i", "content": "x", "expect_sha256": "00"}),
            "content-addressed admission",
            format!(
                "content digest mismatch — nothing was imported.\n  expected 00\n  actual   {}",
                sha_hex(b"x")
            ),
        ),
        (
            json!({"iri": "urn:i", "file": bad.to_str().unwrap()}),
            "invalid UTF-8",
            format!(
                "source is not valid UTF-8 — nothing was imported. Decoding it would substitute U+FFFD, and the graph would no longer be the bytes that were admitted (sha256 {}).",
                sha_hex(&[0x3c, 0xff, 0xfe, 0x3e])
            ),
        ),
        (
            json!({"iri": "urn:i", "content": "<a> <b> \"x\" .\n<a> <b> \"\\u0000\" ."}),
            "U+0000 term (pgRDF N1)",
            "source holds the escape \\u0000 at line 2 — nothing was imported. PostgreSQL text cannot hold U+0000: pgRDF stores it raw on some routes and every later read of that term fails 22P05 (pgRDF N1).".to_string(),
        ),
        (
            json!({"iri": "urn:i", "content": "x", "format": "rdfxml"}),
            "invalid argument",
            "unknown format 'rdfxml'".to_string(),
        ),
        (
            json!({"iri": "urn:i"}),
            "missing source",
            "pgrdf_import needs one of: content, file, url".to_string(),
        ),
        (
            json!({"iri": "urn:i", "file": empty.to_str().unwrap()}),
            "missing source",
            "pgrdf_import needs one of: content, file, url".to_string(),
        ),
    ];
    for (a, policy, message) in cases {
        let r = refused(call(&k, "import", a).await);
        assert_eq!(
            (r.policy.as_deref(), r.message.as_str()),
            (Some(policy), message.as_str())
        );
    }
    assert!(statements(&b).iter().all(|s| s == "rollback"));
}

#[tokio::test]
async fn import_of_a_missing_file_or_an_unreachable_url_is_a_fault() {
    let dir = temp_dir("import-faults");
    let missing = dir.join("nope.ttl");
    let (k, _) = kit_on(env_reading(&dir), vec![]);
    let f = faulted(
        call(
            &k,
            "import",
            json!({"iri": "urn:i", "file": missing.to_str().unwrap()}),
        )
        .await,
    );
    assert_eq!(
        f.message,
        format!(
            "ENOENT: no such file or directory, open '{}'",
            missing.display()
        )
    );
    let f = faulted(
        call(
            &k,
            "import",
            json!({"iri": "urn:i", "url": "https://127.0.0.1:1/x.ttl"}),
        )
        .await,
    );
    assert_eq!(f.message, "fetch failed");
}

// ── carve ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn carve_by_predicate_or_by_seeds() {
    let (k, b) = kit(vec![
        v(json!(1)),
        v(json!(2)),
        v(json!(40)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
    ]);
    let d = data(
        &call(
            &k,
            "carve",
            json!({"src": "urn:s", "dst": "urn:d", "predicate": "urn:p"}),
        )
        .await,
    );
    assert_eq!(
        statements(&b)[2],
        "select to_json(pgrdf.carve_graph('1'::bigint, 'urn:p', '2'::bigint));"
    );
    assert_eq!(
        d,
        json!({"carved": 40, "src": "urn:s", "dst": "urn:d", "state": "ingested", "next": "pgrdf_materialize", "_door": "bench.door"})
    );

    let (k, b) = kit(vec![
        v(json!(1)),
        v(json!(2)),
        v(json!(9)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
    ]);
    call(
        &k,
        "carve",
        json!({"src": "urn:s", "dst": "urn:d", "seeds": " urn:a, urn:b ,,", "max_hops": 3}),
    )
    .await;
    assert_eq!(
        statements(&b)[2],
        "select to_json(pgrdf.carve_graph('1'::bigint, string_to_array('urn:a\u{1f}urn:b', chr(31)), '2'::bigint, '3'::int));"
    );
}

#[tokio::test]
async fn carve_without_a_form_is_refused_after_the_clear_it_was_asked_for() {
    let (k, b) = kit(vec![v(json!(1)), v(json!(2)), v(json!(0))]);
    let r = refused(
        call(
            &k,
            "carve",
            json!({"src": "urn:s", "dst": "urn:d", "replace": true}),
        )
        .await,
    );
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("missing argument"),
            "pgrdf_carve needs predicate or seeds"
        )
    );
    assert_eq!(
        statements(&b)[2],
        "select to_json(pgrdf.clear_graph('urn:d'::text));"
    );
}

// ── admit ────────────────────────────────────────────────────────────────────

/// A repository folder with an ontology file in it.
fn repo_with_file(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = temp_dir(name);
    let repo = dir.join("myrepo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(repo.join("onto")).unwrap();
    let file = repo.join("onto").join("x.ttl");
    std::fs::write(&file, "<urn:a> a <urn:C> .\n").unwrap();
    (dir, file)
}

const IRI: &str = "urn:src:myrepo:x.ttl";

/// graph_create, import, materialize and validate up to the engine's report.
fn admit_until_validate(report: Value) -> Vec<Step> {
    vec![
        // graph_create
        v(json!(5)),
        ledger_seen(),
        value("null"),
        inv(IRI, "never"),
        row(IRI, "ingested"),
        // import
        v(json!(5)),
        v(json!(true)),
        v(json!({"triples": 1})),
        inv(IRI, "never"),
        row(IRI, "ingested"),
        // materialize
        v(json!(5)),
        v(json!({"inferred": 0})),
        inv(IRI, "current"),
        row(IRI, "materialized"),
        // validate
        v(json!({"state": "materialized"})),
        inv(IRI, "current"),
        v(json!(5)),
        v(json!(6)),
        v(report),
        v(json!([{"focus": "1"}])),
        v(json!([{"n": "1"}])),
        v(json!([{"n": "0"}])),
        v(json!([{"n": "0"}])),
        v(json!([{"n": "0"}])),
    ]
}

#[tokio::test]
async fn admit_runs_every_stage_and_locks_a_conforming_source() {
    let (dir, file) = repo_with_file("admit-ok");
    let mut steps = admit_until_validate(json!({"conforms": true}));
    let validation =
        json!({"shapes": "urn:ckp:core/v3.11", "verdict": "conforms", "focus": 1, "at": "t"});
    let man = json!({"digests": {"bytes": {"value": "abc"}}});
    steps.extend([
        inv(IRI, "current"),
        row(IRI, "validated"),
        // checkpoint
        v(json!({"state": "validated", "validation": validation})),
        inv(IRI, "current"),
        v(json!(5)),
        v(man.clone()),
        v(json!(true)),
        inv(IRI, "current"),
        row(IRI, "locked"),
    ]);
    let (k, b) = kit_on(env_reading(&dir), steps);
    let o = call(&k, "admit", json!({"file": file.to_str().unwrap()})).await;
    let st = statements(&b);
    assert_eq!(st.len(), 33, "{}", st.join("\n---\n"));
    assert_eq!(
        st[0],
        "select to_json(pgrdf.add_graph('urn:src:myrepo:x.ttl'));"
    );
    assert_eq!(
        st[6],
        "select to_json(pgrdf.clear_graph('urn:src:myrepo:x.ttl'::text));"
    );
    assert!(st[7].starts_with("select to_json(pgrdf.parse_turtle_verbose('<urn:a> a <urn:C> .\n'"));
    assert!(st[30].contains("lock_graph('5'::bigint, 'checkpoint')"));
    // Each stage runs under its own long budget, as pgrdf-mcp's nested calls did.
    let raw = b.sent();
    let budget = |s: &str| -> u64 {
        s.strip_prefix("set local statement_timeout = ")
            .and_then(|r| r.split(';').next())
            .and_then(|n| n.parse().ok())
            .unwrap_or(0)
    };
    assert!(budget(&raw[3]) > 590_000, "{}", raw[3]);
    assert!(budget(&raw[3 + 29]) > 590_000, "{}", raw[3 + 29]);
    let d = data(&o);
    assert_eq!(
        (&d["admitted"], &d["locked"], &d["iri"], &d["shapes"]),
        (
            &json!(true),
            &json!(true),
            &json!(IRI),
            &json!("urn:ckp:core/v3.11")
        )
    );
    assert_eq!(d["stages"]["import"]["_door"], json!("bench.door"));
    assert_eq!(d["stages"]["import"]["state"], json!("ingested"));
    assert_eq!(d["stages"]["materialize"], json!({"inferred": 0}));
    assert_eq!(
        d["stages"]["validate"],
        json!({"verdict": "conforms", "focus_node_count": 1})
    );
    assert_eq!(d["checkpoint"]["manifest"], man);
    assert_eq!(d["checkpoint"]["validation"], validation);
    assert_eq!(
        d.as_object().unwrap().keys().collect::<Vec<_>>(),
        [
            "admitted",
            "locked",
            "iri",
            "shapes",
            "stages",
            "checkpoint",
            "_door"
        ]
    );
}

#[tokio::test]
async fn admit_stops_at_violations_and_checkpoint_false_stops_before_the_lock() {
    let (dir, file) = repo_with_file("admit-stop");
    let (k, b) = kit_on(
        env_reading(&dir),
        admit_until_validate(json!({"conforms": false, "results": [{"path": "urn:p"}]})),
    );
    let d = data(
        &call(
            &k,
            "admit",
            json!({"file": file.to_str().unwrap(), "iri": "urn:src:myrepo:x.ttl", "shapes": "urn:sh"}),
        )
        .await,
    );
    assert_eq!(statements(&b).len(), 24);
    assert_eq!(
        (&d["admitted"], &d["stopped_at"], &d["shapes"]),
        (&json!(false), &json!("validate"), &json!("urn:sh"))
    );
    assert_eq!(
        d["stages"]["validate"],
        json!({"verdict": "violations", "focus_node_count": 1, "violations": [{"path": "urn:p"}]})
    );
    assert_eq!(
        d["reason"],
        json!("violations — fix the data (each result names the missing path) and re-admit")
    );

    let mut steps = admit_until_validate(json!({"conforms": true}));
    steps.extend([inv(IRI, "current"), row(IRI, "validated")]);
    let (k, b) = kit_on(env_reading(&dir), steps);
    let d = data(
        &call(
            &k,
            "admit",
            json!({"file": file.to_str().unwrap(), "checkpoint": false}),
        )
        .await,
    );
    assert_eq!(statements(&b).len(), 26);
    assert_eq!(
        (&d["admitted"], &d["locked"]),
        (&json!(true), &json!(false))
    );
    assert!(d.get("checkpoint").is_none());
}

#[tokio::test]
async fn admit_needs_a_source_and_names_a_url_source_by_host_and_path() {
    let (k, _) = kit(vec![]);
    let r = refused(call(&k, "admit", json!({"shapes": "urn:sh"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (Some("missing source"), "pgrdf_admit needs file or url")
    );
    assert_eq!(
        super::load::admit_iri(None, Some("https://Example.ORG:8443/onto/a%20b.ttl?x=1")).unwrap(),
        "urn:src:example.org:/onto/a%20b.ttl"
    );
    assert_eq!(
        super::load::admit_iri(None, Some("https://example.org")).unwrap(),
        "urn:src:example.org:/"
    );
}
