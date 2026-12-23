//! The write tools, on a fake database only: what they send, in what order, and what they
//! answer. None of these ever runs against a bench from a test.

use serde_json::{Value, json};

use super::testkit::*;
use crate::core::testing::{Step, sql_error, value};

/// The ledger row a write returns.
fn row(iri: &str, state: &str) -> Step {
    v(json!({"graph_iri": iri, "state": state}))
}

fn inv(iri: &str, materialization: &str) -> Step {
    v(
        json!([{"graph_id": 7, "iri": iri, "asserted": 12, "inferred": 3, "materialization": materialization}]),
    )
}

const LEDGER_GET: &str = "select coalesce(row_to_json(l)::json, 'null'::json)\n            from (select * from pgrdf_mcp.ledger where graph_iri = ";
const INSERT: &str = "\n    insert into pgrdf_mcp.ledger as l\n";
const INVENTORY: &str = "from pgrdf.graph_inventory() t;";

// ── graph_create ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn graph_create_adds_the_graph_and_records_it_once_in_the_ledger() {
    let (k, b) = kit(vec![
        v(json!(42)),
        ledger_seen(),
        value("null"),
        v(json!([{"graph_id": 42, "iri": "urn:new", "asserted": 0, "inferred": 0}])),
        row("urn:new", "ingested"),
    ]);
    let o = call(&k, "graph_create", json!({"iri": "urn:new"})).await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.add_graph('urn:new'));",
            "to_regclass('pgrdf_mcp.ledger')",
            LEDGER_GET,
            INVENTORY,
            INSERT,
        ],
    );
    assert!(statements(&b)[4].contains(
        "values ('urn:new', 'ingested', '0'::bigint, '0'::bigint,
            nullif('',''), nullif('',''), nullif('','')::jsonb,
            nullif('',''), case when 'ingested'='locked' then now() end, now())"
    ));
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({"graph_id": 42, "iri": "urn:new", "state": "ingested", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn graph_create_keeps_a_tracked_graphs_state_and_creates_a_missing_ledger_first() {
    let (k, b) = kit(vec![
        v(json!(42)),
        ledger_seen(),
        v(json!({"graph_iri": "urn:g", "state": "validated"})),
    ]);
    let d = data(&call(&k, "graph_create", json!({"iri": "urn:g"})).await);
    assert_eq!(d["state"], json!("validated"));
    assert_eq!(statements(&b).len(), 3);

    let (k, b) = kit(vec![
        v(json!(1)),
        v(json!({"schema": false, "table": false})),
        v(json!({"ok": true})),
        value("null"),
        v(json!([])),
        row("urn:g", "ingested"),
    ]);
    call(&k, "graph_create", json!({"iri": "urn:g"})).await;
    let create = &statements(&b)[2];
    assert!(
        create.starts_with("\n    create schema if not exists pgrdf_mcp;\n    create table if not exists pgrdf_mcp.ledger(\n      graph_iri      text primary key,"),
        "{create}"
    );
    assert!(create.ends_with("updated_at     timestamptz not null default now());\n    select json_build_object('ok', true);"));
}

#[tokio::test]
async fn a_write_tool_on_a_read_only_door_is_refused_before_it_sends_anything() {
    let (k, b) = kit_on(read_only(), vec![]);
    for (name, a) in [
        ("graph_create", json!({"iri": "urn:g"})),
        ("graph_op", json!({"op": "clear", "iri": "urn:g"})),
        ("update", json!({"update": "INSERT DATA {}"})),
        (
            "derive",
            json!({"construct": "CONSTRUCT {}", "dst": "urn:g"}),
        ),
        ("materialize", json!({"iri": "urn:g"})),
        ("validate", json!({"data": "urn:g", "shapes": "urn:s"})),
        ("checkpoint", json!({"iri": "urn:g"})),
    ] {
        let r = refused(call(&k, name, a).await);
        assert_eq!(r.policy.as_deref(), Some("read-only posture"), "{name}");
        assert!(
            r.message.starts_with(&format!(
                "pgrdf_{name} refused: bench.door is a read-only door."
            )),
            "{}",
            r.message
        );
    }
    assert!(statements(&b).iter().all(|s| s == "rollback"));
}

/// The refusal must be true on any database, also one where pgRDF is the only extension:
/// it says what this console is and how to write, and names pgCK only as a case.
#[tokio::test]
async fn the_read_only_refusal_fits_a_database_with_no_other_application() {
    let (k, _) = kit_on(read_only(), vec![]);
    let r = refused(call(&k, "graph_create", json!({"iri": "urn:g"})).await);
    for wrong in ["another application", "kernel", "I22", "substrate"] {
        assert!(
            !r.message.contains(wrong),
            "claims '{wrong}' about a database it has not looked at: {}",
            r.message
        );
    }
    assert!(
        r.message.contains("PGRDF_POSTURE=read-only"),
        "{}",
        r.message
    );
    assert!(r.message.contains("Nothing was changed"), "{}", r.message);
    let cure = r.cure.as_deref().unwrap_or_default();
    assert!(cure.contains("full posture"), "{cure}");
    assert!(
        cure.contains("Where pgCK governs"),
        "pgCK only as a case: {cure}"
    );
}

// ── graph_op ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn copy_clears_the_destination_first_unless_appending() {
    let (k, b) = kit(vec![
        v(json!(3)),
        v(json!(12)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
    ]);
    let o = call(
        &k,
        "graph_op",
        json!({"op": "copy", "src": "urn:s", "dst": "urn:d"}),
    )
    .await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.clear_graph('urn:d'::text));",
            "select to_json(pgrdf.copy_graph('urn:s'::text, 'urn:d'::text));",
            "to_regclass('pgrdf_mcp.ledger')",
            INVENTORY,
            "values ('urn:d', 'ingested', '12'::bigint, '3'::bigint,",
        ],
    );
    assert_eq!(
        data(&o),
        json!({"copied": 12, "note": "copy carries inferred triples; destination dirtied — re-materialize", "state": "ingested", "_door": "bench.door"})
    );
    let (k, b) = kit(vec![
        v(json!(12)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
    ]);
    call(
        &k,
        "graph_op",
        json!({"op": "copy", "src": "urn:s", "dst": "urn:d", "append": true}),
    )
    .await;
    assert!(statements(&b)[0].contains("copy_graph"));
}

#[tokio::test]
async fn move_records_the_destination_and_forgets_the_source() {
    let (k, b) = kit(vec![
        v(json!(12)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
        v(json!({"ok": true})),
    ]);
    let d = data(
        &call(
            &k,
            "graph_op",
            json!({"op": "move", "src": "urn:s", "dst": "urn:d"}),
        )
        .await,
    );
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.move_graph('urn:s'::text, 'urn:d'::text));",
            "to_regclass",
            INVENTORY,
            INSERT,
            "delete from pgrdf_mcp.ledger where graph_iri = 'urn:s'; select json_build_object('ok',true);",
        ],
    );
    assert_eq!(d, json!({"moved": 12, "_door": "bench.door"}));
}

#[tokio::test]
async fn clear_drop_and_unlock() {
    let (k, b) = kit(vec![
        v(json!(5)),
        ledger_seen(),
        inv("urn:g", "never"),
        row("urn:g", "ingested"),
    ]);
    let d = data(&call(&k, "graph_op", json!({"op": "clear", "iri": "urn:g"})).await);
    assert_eq!(d, json!({"cleared": 5, "_door": "bench.door"}));
    assert!(statements(&b)[0].contains("pgrdf.clear_graph('urn:g'::text)"));

    let (k, b) = kit(vec![v(json!(true)), v(json!({"ok": true}))]);
    let d = data(
        &call(
            &k,
            "graph_op",
            json!({"op": "drop", "iri": "urn:g", "cascade": "true"}),
        )
        .await,
    );
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.drop_graph('urn:g'::text, true));",
            "delete from pgrdf_mcp.ledger where graph_iri = 'urn:g';",
        ],
    );
    assert_eq!(d, json!({"dropped": true, "_door": "bench.door"}));

    let (k, b) = kit(vec![
        v(json!(7)),
        v(json!(true)),
        ledger_seen(),
        inv("urn:g", "current"),
        row("urn:g", "ingested"),
    ]);
    let d = data(
        &call(
            &k,
            "graph_op",
            json!({"op": "unlock", "iri": "urn:g", "reason": "fix a typo"}),
        )
        .await,
    );
    sent_in_order(
        &b,
        &[
            "pgrdf.graph_id('urn:g')",
            "select to_json(pgrdf.unlock_graph('7'::bigint, 'fix a typo'));",
            "to_regclass",
            INVENTORY,
            "nullif('unlocked: fix a typo','')",
        ],
    );
    assert_eq!(
        d,
        json!({"unlocked": "urn:g", "reason": "fix a typo", "state": "ingested", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn graph_op_refusals_name_the_rule_and_a_missing_target_is_sent_as_js_sent_it() {
    let (k, _) = kit(vec![]);
    let r = refused(call(&k, "graph_op", json!({"op": "unlock", "iri": "urn:g"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("missing argument"),
            "unlock requires a reason — it is recorded by the engine"
        )
    );
    let r = refused(call(&k, "graph_op", json!({"op": "rename"})).await);
    assert_eq!(r.message, "unknown op 'rename'");
    assert_eq!(
        r.cure.as_deref(),
        Some("copy | move | clear | drop | unlock")
    );
    // pgrdf-mcp interpolated an absent IRI as the text 'undefined'; the engine judges it.
    let (k, b) = kit(vec![sql_error("42704", "graph not found: undefined")]);
    let r = refused(call(&k, "graph_op", json!({"op": "clear"})).await);
    assert_eq!(r.sqlstate.as_deref(), Some("42704"));
    assert!(statements(&b)[0].contains("pgrdf.clear_graph('undefined'::text)"));
}

// ── update ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn update_runs_the_update_and_drops_every_touched_graph_to_ingested() {
    let report = json!({"graphs_touched": ["urn:a", "urn:b"], "inserted": 2});
    let (k, b) = kit(vec![
        v(json!({"form": "UPDATE"})),
        v(json!([{"_update": report}])),
        ledger_seen(),
        inv("urn:a", "current"),
        row("urn:a", "ingested"),
        inv("urn:a", "current"),
        row("urn:b", "ingested"),
    ]);
    let o = call(&k, "update", json!({"update": "INSERT DATA { }"})).await;
    sent_in_order(
        &b,
        &[
            "select to_json(pgrdf.sparql_parse('INSERT DATA { }'));",
            "select coalesce(json_agg(x),'[]'::json) from pgrdf.sparql('INSERT DATA { }') x;",
            "to_regclass",
            INVENTORY,
            "values ('urn:a', 'ingested'",
            INVENTORY,
            "values ('urn:b', 'ingested', '0'::bigint",
        ],
    );
    assert_eq!(
        data(&o),
        json!({"report": report, "dirtied": ["urn:a", "urn:b"], "next": "pgrdf_materialize", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn update_refuses_what_is_not_an_update() {
    let (k, _) = kit(vec![v(json!({"form": "SELECT"}))]);
    let r = refused(call(&k, "update", json!({"update": "SELECT * {}"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("wrong verb"),
            "not an UPDATE (parsed form: SELECT) — use pgrdf_query"
        )
    );
}

// ── derive, materialize ──────────────────────────────────────────────────────

#[tokio::test]
async fn derive_writes_the_construct_into_the_destination() {
    let (k, b) = kit(vec![
        v(json!(8)),
        v(json!(0)),
        v(json!(4)),
        ledger_seen(),
        inv("urn:d", "never"),
        row("urn:d", "ingested"),
    ]);
    let d = data(
        &call(
            &k,
            "derive",
            json!({"construct": "CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }", "dst": "urn:d", "replace": true}),
        )
        .await,
    );
    sent_in_order(
        &b,
        &[
            "pgrdf.graph_id('urn:d')",
            "pgrdf.clear_graph('urn:d'::text)",
            "select to_json(coalesce((select pgrdf.put_construct_rows(array_agg(r), '8'::bigint)\n       from pgrdf.construct('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }') r), 0));",
            "to_regclass",
            INVENTORY,
            INSERT,
        ],
    );
    assert_eq!(
        d,
        json!({"written": 4, "dst": "urn:d", "state": "ingested", "next": "pgrdf_materialize", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn materialize_runs_the_profile_and_advances_the_lifecycle() {
    let report = json!({"inferred": 3});
    let (k, b) = kit(vec![
        v(json!(7)),
        v(report.clone()),
        ledger_seen(),
        inv("urn:g", "current"),
        row("urn:g", "materialized"),
    ]);
    let d = data(
        &call(
            &k,
            "materialize",
            json!({"iri": "urn:g", "profile": "rdfs"}),
        )
        .await,
    );
    assert!(statements(&b)[1].contains("select to_json(pgrdf.materialize('7'::bigint, 'rdfs'));"));
    assert!(statements(&b)[4].contains("values ('urn:g', 'materialized'"));
    assert_eq!(
        d,
        json!({"report": report, "state": "materialized", "next": "pgrdf_validate", "_door": "bench.door"})
    );
    let (k, b) = kit(vec![
        v(json!(7)),
        v(report),
        ledger_seen(),
        inv("urn:g", "current"),
        row("urn:g", "materialized"),
    ]);
    call(&k, "materialize", json!({"iri": "urn:g"})).await;
    assert!(statements(&b)[1].contains("pgrdf.materialize('7'::bigint, 'owl-rl')"));
}

// ── validate ─────────────────────────────────────────────────────────────────

const SH: &str = "http://www.w3.org/ns/shacl#";
// The focus-node count's parts, as pgrdf_validate sends them for data <urn:d>, shapes <urn:sh>.
const TYPED: &str = "GRAPH <urn:d> { ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ?c }";
const NAMED: &str = "GRAPH <urn:sh> { ?ns <http://www.w3.org/ns/shacl#targetClass> ?c }";
const IMPLICIT: &str = "GRAPH <urn:sh> { ?c <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/2000/01/rdf-schema#Class> . ?c <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/ns/shacl#NodeShape> }";

fn validate_steps(report: Value, focus: &str, others: [&str; 3]) -> Vec<Step> {
    vec![
        ledger_seen(),
        v(json!({"graph_iri": "urn:d", "state": "materialized"})),
        inv("urn:d", "current"),
        v(json!(7)),
        v(json!(9)),
        v(report),
        v(json!([{"focus": focus}])),
        v(json!([{"n": "1"}])),
        v(json!([{"n": others[0]}])),
        v(json!([{"n": others[1]}])),
        v(json!([{"n": others[2]}])),
    ]
}

#[tokio::test]
async fn validate_conforming_with_focus_nodes_is_recorded_as_validated() {
    let report = json!({"conforms": true, "results": []});
    let mut steps = validate_steps(report.clone(), "3", ["0", "0", "0"]);
    steps.extend([inv("urn:d", "current"), row("urn:d", "validated")]);
    let (k, b) = kit(steps);
    let o = call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await;
    let focus = format!(
        "pgrdf.sparql('SELECT (COUNT(DISTINCT ?s) AS ?focus) WHERE {{ {{ {TYPED} {NAMED} }} UNION {{ {TYPED} {IMPLICIT} }} }}') limit 1) r;"
    );
    let tc = format!(
        "pgrdf.sparql('SELECT (COUNT(DISTINCT ?c) AS ?n) WHERE {{ {{ {NAMED} }} UNION {{ {IMPLICIT} }} }}') limit 1) r;"
    );
    let tn = format!(
        "pgrdf.sparql('SELECT (COUNT(*) AS ?n) WHERE {{ GRAPH <urn:sh> {{ ?a <{SH}targetNode> ?x }} }}') limit 1) r;"
    );
    sent_in_order(
        &b,
        &[
            "to_regclass",
            LEDGER_GET,
            INVENTORY,
            "pgrdf.graph_id('urn:d')",
            "pgrdf.graph_id('urn:sh')",
            "select to_json(pgrdf.validate('7'::bigint, '9'::bigint, 'pgrdf', true));",
            &focus,
            &tc,
            &tn,
            "targetSubjectsOf",
            "targetObjectsOf",
            INVENTORY,
            "nullif('{\"shapes\":\"urn:sh\",\"verdict\":\"conforms\",\"focus\":3,\"at\":\"",
        ],
    );
    assert!(
        statements(&b)[12].contains("values ('urn:d', 'validated', '12'::bigint, '3'::bigint,")
    );
    assert_eq!(
        data(&o),
        json!({"verdict": "conforms", "focus_node_count": 3, "target_classes": 1, "other_target_kinds": 0,
               "report": report, "next": "pgrdf_checkpoint", "_door": "bench.door"})
    );
    assert_eq!(
        text(&o),
        "VALIDATE      CONFORMS
focus         3 focus nodes · 1 target classes
next          pgrdf_checkpoint — freeze and lock
door          bench.door

"
    );
}

#[tokio::test]
async fn validate_with_zero_focus_nodes_is_vacuous_and_not_recorded() {
    let (k, b) = kit(validate_steps(
        json!({"conforms": "true"}),
        "0",
        ["0", "0", "0"],
    ));
    let o = call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await;
    assert_eq!(statements(&b).len(), 11, "no ledger write");
    let d = data(&o);
    assert_eq!(d["verdict"], json!("VACUOUS"));
    assert_eq!(
        d["WARNING"],
        json!(
            "conforms:true with ZERO focus nodes — nothing was checked. Not advanced to validated."
        )
    );
    assert!(d.get("next").is_none());
    assert_eq!(
        text(&o),
        "VALIDATE      VACUOUS
focus         0 focus nodes · 1 target classes
note          zero focus nodes — nothing was checked; NOT a pass
door          bench.door

next          pgrdf_profile iri=<graph> — nothing was targeted; check term positions

"
    );
    // A target of another kind is not vacuous.
    let (k, _) = kit(validate_steps(
        json!({"conforms": true}),
        "0",
        ["0", "2", "0"],
    ));
    let d = data(&call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    assert_eq!(
        (&d["verdict"], &d["other_target_kinds"]),
        (&json!("conforms"), &json!(2))
    );
}

/// A shape that is itself an rdfs:Class and a sh:NodeShape targets the class's instances
/// (SHACL 2.1.3.3). Measured on pgRDF 0.6.44: the engine checked such an instance, while the
/// count looked at sh:targetClass only, found none, and called a real pass VACUOUS.
#[tokio::test]
async fn validate_counts_an_implicit_class_target_as_a_focus_node() {
    let mut steps = validate_steps(
        json!({"conforms": true, "results": []}),
        "1",
        ["0", "0", "0"],
    );
    steps.extend([inv("urn:d", "current"), row("urn:d", "validated")]);
    let (k, b) = kit(steps);
    let d = data(&call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    let sent = statements(&b);
    assert!(
        sent[6].contains(&format!("UNION {{ {TYPED} {IMPLICIT} }}")),
        "the focus count asks for implicit class targets: {}",
        sent[6]
    );
    assert!(
        sent[7].contains(&format!("UNION {{ {IMPLICIT} }}")),
        "so does the target-class count: {}",
        sent[7]
    );
    assert_eq!(
        (&d["verdict"], &d["focus_node_count"]),
        (&json!("conforms"), &json!(1))
    );
    assert!(d.get("WARNING").is_none());
}

#[tokio::test]
async fn validate_with_violations_names_how_many() {
    let (k, _) = kit(validate_steps(
        json!({"conforms": false, "results": [{}, {}]}),
        "4",
        ["0", "0", "0"],
    ));
    let o = call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await;
    assert_eq!(data(&o)["verdict"], json!("violations"));
    assert!(text(&o).contains("note          2 result(s) — each names the failing path"));
}

#[tokio::test]
async fn validate_is_refused_out_of_order_or_on_a_stale_materialization() {
    let (k, _) = kit(vec![
        ledger_seen(),
        v(json!({"graph_iri": "urn:d", "state": "ingested"})),
    ]);
    let r = refused(call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("lifecycle ordering"),
            "validate requires lifecycle state [materialized,validated] but <urn:d> is 'ingested'"
        )
    );
    assert_eq!(
        r.cure.as_deref(),
        Some(
            "order: import → materialize → validate → checkpoint — or, the owner's choice, validate as loaded (as_loaded=true): its verdict says the derived facts were not worked out"
        )
    );
    let (k, _) = kit(vec![ledger_seen(), value("null")]);
    let r = refused(call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    assert!(r.message.ends_with("is 'untracked'"), "{}", r.message);
    let (k, _) = kit(vec![
        ledger_seen(),
        v(json!({"state": "materialized"})),
        inv("urn:d", "stale"),
    ]);
    let r = refused(call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("stale materialization"),
            "validate needs a current materialization but the engine reports 'stale' for <urn:d>"
        )
    );
    assert_eq!(
        r.cure.as_deref(),
        Some(
            "run pgrdf_materialize iri=urn:d — the engine records freshness at materialize time — or, the owner's choice, validate as loaded (as_loaded=true): its verdict says the derived facts were not worked out"
        )
    );
    let (k, _) = kit(vec![
        ledger_seen(),
        v(json!({"state": "materialized"})),
        v(json!([])),
    ]);
    let r = refused(call(&k, "validate", json!({"data": "urn:d", "shapes": "urn:sh"})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (Some("unknown graph"), "unknown graph <urn:d>")
    );
}

/// What `as_loaded` reads: the engine's inventory row, then the same validate and counts.
fn as_loaded_steps(materialization: &str, report: Value) -> Vec<Step> {
    vec![
        inv("urn:d", materialization),
        v(json!(7)),
        v(json!(9)),
        v(report),
        v(json!([{"focus": "3"}])),
        v(json!([{"n": "1"}])),
        v(json!([{"n": "0"}])),
        v(json!([{"n": "0"}])),
        v(json!([{"n": "0"}])),
    ]
}

#[tokio::test]
async fn validate_as_loaded_skips_the_order_and_says_the_derived_facts_were_not_worked_out() {
    let report = json!({"conforms": true, "results": []});
    let (k, b) = kit(as_loaded_steps("never", report.clone()));
    let o = call(
        &k,
        "validate",
        json!({"data": "urn:d", "shapes": "urn:sh", "as_loaded": "true"}),
    )
    .await;
    // The owner's choice judges the data as it is: no ledger read, and the lifecycle never moves.
    assert!(
        statements(&b)
            .iter()
            .all(|s| !s.contains("pgrdf_mcp.ledger")),
        "{:?}",
        statements(&b)
    );
    assert_eq!(
        data(&o),
        json!({"verdict": "conforms", "focus_node_count": 3, "target_classes": 1, "other_target_kinds": 0,
               "as_loaded": true, "materialization": "never",
               "scope": "validated as loaded: the engine reports materialization 'never', so the derived facts were not worked out; a rule that depends on them may pass without checking anything. Not advanced to validated.",
               "report": report, "_door": "bench.door"})
    );
    assert_eq!(
        text(&o),
        "VALIDATE      CONFORMS
focus         3 focus nodes · 1 target classes
scope         as loaded — derived facts not worked out (materialization 'never'); not advanced
door          bench.door

"
    );
}

#[tokio::test]
async fn validate_as_loaded_on_a_current_materialization_says_the_derived_facts_are_current() {
    let report = json!({"conforms": false, "results": [{"path": "p"}]});
    let (k, _) = kit(as_loaded_steps("current", report));
    let o = call(
        &k,
        "validate",
        json!({"data": "urn:d", "shapes": "urn:sh", "as_loaded": "true"}),
    )
    .await;
    assert_eq!(
        data(&o)["scope"],
        json!(
            "validated as loaded: the engine reports materialization 'current', so the derived facts are worked out and current. Not advanced to validated."
        )
    );
    assert!(
        text(&o).contains("scope         as loaded — derived facts current; not advanced"),
        "{}",
        text(&o)
    );
}

#[tokio::test]
async fn validate_as_loaded_still_refuses_an_unknown_graph() {
    let (k, _) = kit(vec![v(json!([]))]);
    let r = refused(
        call(
            &k,
            "validate",
            json!({"data": "urn:d", "shapes": "urn:sh", "as_loaded": "true"}),
        )
        .await,
    );
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (Some("unknown graph"), "unknown graph <urn:d>")
    );
}

#[tokio::test]
async fn checkpoint_refusals_never_offer_validating_as_loaded() {
    let (k, _) = kit(vec![
        ledger_seen(),
        v(json!({"graph_iri": "urn:g", "state": "materialized"})),
    ]);
    let r = refused(call(&k, "checkpoint", json!({"iri": "urn:g"})).await);
    assert_eq!(
        r.cure.as_deref(),
        Some("order: import → materialize → validate → checkpoint")
    );
}

// ── checkpoint ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn checkpoint_records_the_manifest_then_locks_the_graph() {
    let validation = json!({"shapes": "urn:sh", "verdict": "conforms", "focus": 3, "at": "t"});
    let man =
        json!({"counts": {"asserted": 12}, "digests": {"bytes": {"value": "abc", "method": "m"}}});
    let (k, b) = kit(vec![
        ledger_seen(),
        v(json!({"graph_iri": "urn:g", "state": "validated", "validation": validation})),
        inv("urn:g", "current"),
        v(json!(7)),
        v(man.clone()),
        v(json!(true)),
        inv("urn:g", "current"),
        row("urn:g", "locked"),
    ]);
    let o = call(&k, "checkpoint", json!({"iri": "urn:g"})).await;
    sent_in_order(
        &b,
        &[
            "to_regclass",
            LEDGER_GET,
            INVENTORY,
            "pgrdf.graph_id('urn:g')",
            "select pgrdf.graph_manifest('7'::bigint);",
            "select to_json(pgrdf.lock_graph('7'::bigint, 'checkpoint'));",
            INVENTORY,
            "values ('urn:g', 'locked', '12'::bigint, '3'::bigint,
            nullif('',''), nullif('abc',''), nullif('{\"shapes\":\"urn:sh\",\"verdict\":\"conforms\",\"focus\":3,\"at\":\"t\"}','')::jsonb,
            nullif('checkpoint',''), case when 'locked'='locked' then now() end, now())",
        ],
    );
    let d = data(&o);
    let at = d["checkpoint"]["at"].as_str().unwrap().to_string();
    assert!(
        at.len() == 24 && at.ends_with('Z') && at.as_bytes()[10] == b'T',
        "an ISO time with milliseconds: {at}"
    );
    assert_eq!(
        d,
        json!({"checkpoint": {"iri": "urn:g", "graph_id": 7, "manifest": man, "validation": validation, "at": at},
               "locked": true,
               "note": "engine lock in force (55P03 on every write path); seal is pgCK business — hand the manifest across the seam",
               "_door": "bench.door"})
    );
}

#[tokio::test]
async fn checkpoint_needs_a_validated_graph() {
    let (k, b) = kit(vec![ledger_seen(), v(json!({"state": "materialized"}))]);
    let r = refused(call(&k, "checkpoint", json!({"iri": "urn:g"})).await);
    assert_eq!(
        r.message,
        "checkpoint requires lifecycle state [validated] but <urn:g> is 'materialized'"
    );
    assert!(!statements(&b).iter().any(|s| s.contains("lock_graph")));
}
