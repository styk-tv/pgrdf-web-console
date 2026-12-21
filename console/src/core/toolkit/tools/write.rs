//! The write tools: graph_create, graph_op, update, derive, materialize, validate,
//! checkpoint. Each one records the lifecycle step in the ledger after the engine acts.

use serde_json::{Map, Value, json};

use super::super::call::{Args, Call};
use super::super::text::js_string;
use super::common::*;
use super::ledger::{Extra, guard_fresh, guard_order, ledger_drop, ledger_get, ledger_set};
use crate::core::outcome::{Failure, PolicyRefusal};

tool!(graph_create, graph_create_run);
tool!(graph_op, graph_op_run);
tool!(update, update_run);
tool!(derive, derive_run);
tool!(materialize, materialize_run);
tool!(validate, validate_run);
tool!(checkpoint, checkpoint_run);

const SH: &str = "http://www.w3.org/ns/shacl#";
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_CLASS: &str = "http://www.w3.org/2000/01/rdf-schema#Class";

/// The classes a shapes graph targets, as the engine targets them: named by `sh:targetClass`,
/// or implicitly, a shape that is itself an `rdfs:Class` and a `sh:NodeShape` (SHACL 2.1.3.3).
/// Measured on pgRDF 0.6.44: the engine checks the instances of such a class, but not of an
/// `owl:Class` that is a node shape, nor of an `rdfs:Class` carrying `sh:property` without
/// `a sh:NodeShape` (both: "declares no SHACL target"). Counting a class the engine does not
/// target would turn a vacuous run into a pass, so only these two are counted.
fn targeted_classes(shapes: &str) -> [String; 2] {
    [
        format!("GRAPH <{shapes}> {{ ?ns <{SH}targetClass> ?c }}"),
        format!(
            "GRAPH <{shapes}> {{ ?c <{RDF_TYPE}> <{RDFS_CLASS}> . ?c <{RDF_TYPE}> <{SH}NodeShape> }}"
        ),
    ]
}

pub(crate) async fn graph_create_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    let id = add_graph(c, &iri).await?;
    let mut l = ledger_get(c, &iri, true).await?;
    if !truthy(&l) {
        l = ledger_set(c, &iri, "ingested", Extra::default()).await?;
    }
    Ok(json!({"graph_id": id, "iri": iri, "state": prop(Some(&l), "state")?}))
}

async fn graph_op_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let (iri, src, dst) = (tpl_arg(a, "iri"), tpl_arg(a, "src"), tpl_arg(a, "dst"));
    match arg(a, "op").unwrap_or_default() {
        "copy" => {
            if !flag(a, "append") {
                clear_graph(c, &dst).await?;
            }
            let n = c
                .q(
                    "select to_json(pgrdf.copy_graph(:'s'::text, :'d'::text));",
                    &[("s", &src), ("d", &dst)],
                )
                .await?;
            let l = ledger_set(c, &dst, "ingested", Extra::default()).await?;
            Ok(
                json!({"copied": n, "note": "copy carries inferred triples; destination dirtied — re-materialize", "state": prop(Some(&l), "state")?}),
            )
        }
        "move" => {
            let n = c
                .q(
                    "select to_json(pgrdf.move_graph(:'s'::text, :'d'::text));",
                    &[("s", &src), ("d", &dst)],
                )
                .await?;
            ledger_set(c, &dst, "ingested", Extra::default()).await?;
            ledger_drop(c, &src).await?;
            Ok(json!({"moved": n}))
        }
        "clear" => {
            let n = clear_graph(c, &iri).await?;
            ledger_set(c, &iri, "ingested", Extra::default()).await?;
            Ok(json!({"cleared": n}))
        }
        "drop" => {
            let sql = format!(
                "select to_json(pgrdf.drop_graph(:'iri'::text, {}));",
                flag(a, "cascade")
            );
            let n = c.q(&sql, &[("iri", &iri)]).await?;
            ledger_drop(c, &iri).await?;
            Ok(json!({"dropped": n}))
        }
        "unlock" => {
            let Some(reason) = given(a, "reason") else {
                return Err(PolicyRefusal::new(
                    "unlock requires a reason — it is recorded by the engine",
                    "missing argument",
                )
                .into());
            };
            let gid = gid_of(c, &iri, true).await?;
            // The engine refuses typed (55000) when the graph is not locked.
            unlock_graph(c, &js_string(&gid), reason).await?;
            ledger_set(
                c,
                &iri,
                "ingested",
                Extra {
                    lock_reason: Some(format!("unlocked: {reason}")),
                    ..Extra::default()
                },
            )
            .await?;
            Ok(json!({"unlocked": arg(a, "iri"), "reason": reason, "state": "ingested"}))
        }
        _ => Err(PolicyRefusal::new(
            format!("unknown op '{}'", tpl_arg(a, "op")),
            "invalid argument",
        )
        .cure("copy | move | clear | drop | unlock")
        .into()),
    }
}

async fn update_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let update = tpl_arg(a, "update");
    let parsed = parse_q(c, &update).await?;
    let form = at(&parsed, &["form"]);
    if form != Some(&json!("UPDATE")) {
        return Err(PolicyRefusal::new(
            format!(
                "not an UPDATE (parsed form: {}) — use pgrdf_query",
                tpl(form)
            ),
            "wrong verb",
        )
        .into());
    }
    let r = sparql_update(c, &update).await?;
    // `r[0]?._update || r[0] || r`
    let first = r.get(0).filter(|v| !v.is_null());
    let report = first
        .and_then(|f| f.get("_update"))
        .filter(|v| truthy(v))
        .or(first.filter(|v| truthy(v)))
        .unwrap_or(&r)
        .clone();
    let touched = report
        .get("graphs_touched")
        .filter(|v| truthy(v))
        .cloned()
        .unwrap_or(json!([]));
    for g in touched.as_array().cloned().unwrap_or_default() {
        ledger_set(c, &js_string(&g), "ingested", Extra::default()).await?;
    }
    Ok(json!({"report": report, "dirtied": touched, "next": "pgrdf_materialize"}))
}

async fn derive_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let dst = tpl_arg(a, "dst");
    let dst_gid = gid_of(c, &dst, true).await?;
    if flag(a, "replace") {
        clear_graph(c, &dst).await?;
    }
    // RESIDUAL-2
    let n = derive_into(c, &tpl_arg(a, "construct"), &js_string(&dst_gid)).await?;
    let l = ledger_set(c, &dst, "ingested", Extra::default()).await?;
    Ok(
        json!({"written": n, "dst": dst, "state": prop(Some(&l), "state")?, "next": "pgrdf_materialize"}),
    )
}

pub(crate) async fn materialize_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    let gid = gid_of(c, &iri, true).await?;
    let report =
        materialize_g(c, &js_string(&gid), given(a, "profile").unwrap_or("owl-rl")).await?;
    let l = ledger_set(c, &iri, "materialized", Extra::default()).await?;
    Ok(json!({"report": report, "state": prop(Some(&l), "state")?, "next": "pgrdf_validate"}))
}

/// What a refusal of validate offers instead of the order: the owner may judge the data as loaded.
const AS_LOADED: &str =
    "validate as loaded (as_loaded=true): its verdict says the derived facts were not worked out";

pub(crate) async fn validate_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let (data, shapes) = (tpl_arg(a, "data"), tpl_arg(a, "shapes"));
    // The owner's choice: judge the data as it is loaded. No lifecycle or freshness gate, the
    // engine's materialization state goes into the answer, and the lifecycle never moves.
    let as_loaded = flag(a, "as_loaded");
    let materialization = if as_loaded {
        let Some(g) = inventory_for(c, &data).await? else {
            return Err(
                PolicyRefusal::new(format!("unknown graph <{data}>"), "unknown graph").into(),
            );
        };
        Some(tpl(g.get("materialization")))
    } else {
        guard_order(
            c,
            &data,
            &["materialized", "validated"],
            "validate",
            Some(AS_LOADED),
        )
        .await?;
        guard_fresh(c, &data, "validate", Some(AS_LOADED)).await?;
        None
    };
    let data_gid = gid_of(c, &data, true).await?;
    let shapes_gid = gid_of(c, &shapes, true).await?;
    let report = validate_g(
        c,
        &js_string(&data_gid),
        &js_string(&shapes_gid),
        "pgrdf",
        true,
    )
    .await?;
    // The engine refuses a triple pattern beside a UNION (pgRDF#114), so the data pattern
    // goes into each branch.
    let [named, implicit] = targeted_classes(&shapes);
    let typed = format!("GRAPH <{data}> {{ ?s <{RDF_TYPE}> ?c }}");
    let focus_row = sparql_first(
        c,
        &format!("SELECT (COUNT(DISTINCT ?s) AS ?focus) WHERE {{ {{ {typed} {named} }} UNION {{ {typed} {implicit} }} }}"),
        1.0,
    )
    .await?;
    let tc_row = sparql_first(
        c,
        &format!(
            "SELECT (COUNT(DISTINCT ?c) AS ?n) WHERE {{ {{ {named} }} UNION {{ {implicit} }} }}"
        ),
        1.0,
    )
    .await?;
    let mut other = 0.0;
    for p in ["targetNode", "targetSubjectsOf", "targetObjectsOf"] {
        let r = sparql_first(
            c,
            &format!("SELECT (COUNT(*) AS ?n) WHERE {{ GRAPH <{shapes}> {{ ?a <{SH}{p}> ?x }} }}"),
            1.0,
        )
        .await?;
        other += truthy_or_zero(r.get("n"));
    }
    let focus = truthy_or_zero(focus_row.get("focus"));
    let conforms = matches!(at(&report, &["conforms"]), Some(Value::Bool(true)))
        || at(&report, &["conforms"]) == Some(&json!("true"));
    let vacuous = conforms && focus == 0.0 && other == 0.0;
    let verdict = if vacuous {
        "VACUOUS"
    } else if conforms {
        "conforms"
    } else {
        "violations"
    };
    if verdict == "conforms" && !as_loaded {
        ledger_set(
            c,
            &data,
            "validated",
            Extra {
                validation: Some(json!({"shapes": shapes, "verdict": verdict, "focus": jnum(focus), "at": iso_now()})),
                ..Extra::default()
            },
        )
        .await?;
    }
    let mut out = Map::new();
    out.insert("verdict".into(), json!(verdict));
    out.insert("focus_node_count".into(), jnum(focus));
    out.insert(
        "target_classes".into(),
        jnum(truthy_or_zero(tc_row.get("n"))),
    );
    out.insert("other_target_kinds".into(), jnum(other));
    if let Some(m) = &materialization {
        let derived = if m == "current" {
            "so the derived facts are worked out and current".to_string()
        } else {
            "so the derived facts were not worked out; a rule that depends on them may pass without checking anything".to_string()
        };
        out.insert("as_loaded".into(), json!(true));
        out.insert("materialization".into(), json!(m));
        out.insert(
            "scope".into(),
            json!(format!("validated as loaded: the engine reports materialization '{m}', {derived}. Not advanced to validated.")),
        );
    }
    out.insert("report".into(), report);
    if vacuous {
        out.insert("WARNING".into(), json!("conforms:true with ZERO focus nodes — nothing was checked. Not advanced to validated."));
    }
    if verdict == "conforms" && !as_loaded {
        out.insert("next".into(), json!("pgrdf_checkpoint"));
    }
    Ok(Value::Object(out))
}

/// `Number(x || 0)`.
fn truthy_or_zero(v: Option<&Value>) -> f64 {
    match v {
        Some(x) if truthy(x) => js_number(Some(x)),
        _ => 0.0,
    }
}

pub(crate) async fn checkpoint_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    let l = guard_order(c, &iri, &["validated"], "checkpoint", None).await?;
    guard_fresh(c, &iri, "checkpoint", None).await?;
    let gid = gid_of(c, &iri, true).await?;
    let g = js_string(&gid);
    let man = manifest_of(c, &g).await?;
    lock_graph(c, &g, "checkpoint").await?;
    let validation = l.get("validation").cloned();
    ledger_set(
        c,
        &iri,
        "locked",
        Extra {
            content_digest: at(&man, &["digests", "bytes", "value"]).cloned(),
            lock_reason: Some("checkpoint".into()),
            validation: validation.clone(),
            ..Extra::default()
        },
    )
    .await?;
    let mut cp = Map::new();
    cp.insert("iri".into(), json!(iri));
    cp.insert("graph_id".into(), gid);
    cp.insert("manifest".into(), man);
    put(&mut cp, "validation", validation);
    cp.insert("at".into(), json!(iso_now()));
    Ok(json!({
        "checkpoint": cp,
        "locked": true,
        "note": "engine lock in force (55P03 on every write path); seal is pgCK business — hand the manifest across the seam"
    }))
}
