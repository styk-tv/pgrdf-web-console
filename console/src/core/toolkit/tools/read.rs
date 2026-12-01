//! The read tools: status, graphs, profile, shapes, query, explain, fingerprint.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use super::super::bench_check;
use super::super::call::{Args, BUDGET_LONG_S, BUDGET_READ_S, Call};
use super::super::text::{as_number, js_string};
use super::common::*;
use super::ledger::graph_rows;
use crate::core::outcome::{Failure, PolicyRefusal};

tool!(status, status_run);
tool!(graphs, graphs_run);
tool!(profile, profile_run);
tool!(shapes, shapes_run);
tool!(query, query_run);
tool!(explain, explain_run);
tool!(fingerprint, fingerprint_run);

const SH: &str = "http://www.w3.org/ns/shacl#";
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

// ── status ───────────────────────────────────────────────────────────────────

async fn status_run(c: &mut Call, _a: &Args) -> Result<Value, Failure> {
    let eng = identity(c).await?;
    let stable = surface_set(c, &eng).await?;
    // stats() is optional: its counters are instance-wide, so a tenant role is refused
    // them. Withheld is the right answer for a tenant, never a reason to fail status.
    let stats = match c.q("select pgrdf.stats();", &[]).await {
        Ok(v) => v,
        Err(e) if e.sqlstate() == Some("42501") => json!({
            "not_granted": true,
            "reading": "pgrdf.stats() not granted — instance-wide metadata, correctly withheld from a tenant role"
        }),
        Err(e) => return Err(e),
    };
    let lcs = last_call(c).await?;
    let b = bench_check(c).await?;
    let tg = temp_guard(c).await?;
    let temp_unguarded = tpl(at(&tg, &["temp_file_limit"])) == "-1";
    let create = match create_of(c, &stable.names).await {
        Ok(v) => v,
        Err(e) => json!({
            "can": "unknown",
            "by": format!("capability read failed: {}", first_line(&message_of(&e)))
        }),
    };
    let (role_ms, conn_check) = c
        .shared
        .lock()
        .map(|s| {
            (
                s.role_timeout_ms.unwrap_or(0),
                s.conn_check.clone().flatten(),
            )
        })
        .unwrap_or((0, None));

    let mut out = obj(eng);
    out.insert("server".into(), json!(c.env.version));
    out.insert("door".into(), json!(c.env.door));
    out.insert("posture".into(), json!(c.env.posture.as_str()));
    let reading = match b.verdict.as_str() {
        "confirmed" => "authenticated as this bench's own role — the credential is the assertion",
        "MISMATCH" => "NOT THIS BENCH'S ROLE — every verb refuses",
        _ => "this registration names no instance (PGRDF_INSTANCE unset) — nothing to assert",
    };
    out.insert(
        "bench".into(),
        json!({"named": b.named, "expected": b.expected, "verdict": b.verdict, "reading": reading}),
    );
    out.insert(
        "guard".into(),
        json!({"evaluated": true, "live_siblings": [], "verdict": "one database per server process: this door cannot face two"}),
    );
    out.insert(
        "stable_surface".into(),
        json!({"rows": stable.rows, "names": stable.names.len(), "unit": "(proname, identity_args) — overloads are distinct rows (PL-1)"}),
    );
    let mut budget = Map::new();
    budget.insert("read_s".into(), jnum(BUDGET_READ_S));
    budget.insert("long_s".into(), jnum(BUDGET_LONG_S));
    budget.insert("arg".into(), json!("timeout_s (0 = no budget of ours)"));
    budget.insert(
        "enforced_by".into(),
        json!("the database — SET LOCAL statement_timeout on every statement of a call"),
    );
    let role_s = role_ms as f64 / 1000.0;
    budget.insert("session_statement_timeout_s".into(), jnum(role_s));
    if role_ms > 0 {
        budget.insert(
            "note".into(),
            json!(format!(
                "the session default ({} s, role/database/server) caps the DEFAULT budgets per statement; an explicit timeout_s overrides it",
                js_num(role_s)
            )),
        );
    }
    let mut temp = Map::new();
    put(
        &mut temp,
        "temp_file_limit",
        tg.get("temp_file_limit").cloned(),
    );
    put(&mut temp, "source", tg.get("source").cloned());
    temp.insert(
        "verdict".into(),
        json!(if temp_unguarded {
            "UNGUARDED"
        } else {
            "guarded"
        }),
    );
    if temp_unguarded {
        temp.insert("cure".into(), json!("a runaway can fill the disk: ALTER ROLE <this role> SET temp_file_limit = '<size>' (superuser — SUSET), then reconnect"));
    }
    out.insert(
        "guards".into(),
        json!({
            "budget": budget,
            "temp": temp,
            "dead_client_check": conn_check.unwrap_or_else(|| "unavailable (PG < 14) — the budget still bounds every statement".into()),
            "cancel": "out of band: a caller that cancels or goes away signals the running backend"
        }),
    );
    out.insert("can_create_graphs".into(), create);
    out.insert("stats".into(), stats);
    out.insert("last_call_stats".into(), lcs);
    Ok(Value::Object(out))
}

/// May this role create graphs: the engine's own predicates when it states them, otherwise
/// what ownership of the quad storage says.
async fn create_of(c: &mut Call, names: &HashSet<String>) -> Result<Value, Failure> {
    let (create, drop) = (
        names.contains("can_create_graphs"),
        names.contains("can_drop_graphs"),
    );
    let cap = create_cap(c, create, drop).await?;
    let yes_no = |k: &str| {
        if cap.get(k) == Some(&Value::Bool(true)) {
            "yes"
        } else {
            "no"
        }
    };
    if create {
        let mut m = Map::new();
        m.insert("can".into(), json!(yes_no("create")));
        m.insert(
            "by".into(),
            json!("the engine's own predicate can_create_graphs()"),
        );
        if drop {
            m.insert("can_drop".into(), json!(yes_no("drop")));
        }
        return Ok(Value::Object(m));
    }
    if !truthy(&cap) {
        return Ok(
            json!({"can": "unknown", "by": "quad storage not found by name — RESIDUAL-3 has nothing to read"}),
        );
    }
    let owner = tpl(cap.get("owner"));
    if truthy_opt(cap.get("is_owner")) {
        return Ok(json!({"can": "yes", "by": format!("owns the quad storage (owner {owner})")}));
    }
    Ok(json!({
        "can": "no",
        "by": format!("not the owner of the quad storage (owner {owner}) — add_graph will refuse 42501; writes into EXISTING graphs are unaffected"),
        "note": "the engine states no capability predicate yet — a grant it does not state would not show here"
    }))
}

// ── graphs ───────────────────────────────────────────────────────────────────

async fn graphs_run(c: &mut Call, _a: &Args) -> Result<Value, Failure> {
    let rows = graph_rows(c, false).await?;
    let orphan = orphans(c).await?;
    Ok(json!({"graphs": rows, "orphan_partitions": orphan}))
}

// ── profile ──────────────────────────────────────────────────────────────────

const HCAP: f64 = 100000.0;

struct Window {
    page: Vec<Value>,
    distinct: usize,
    matched: usize,
    capped: bool,
    window: Value,
    ranks: String,
}

/// A whole histogram, ranked here and windowed: counts descending, ties by IRI.
fn window(rows: &Value, key: &str, label: &str, off: f64, n: f64, ns: Option<&str>) -> Window {
    let rows = rows.as_array().cloned().unwrap_or_default();
    let mut all: Vec<(Option<Value>, f64)> = rows
        .iter()
        .map(|r| (r.get(key).cloned(), js_number(r.get("n"))))
        .collect();
    all.sort_by(|a, b| {
        let fix = |x: f64| if x.is_nan() { 0.0 } else { x };
        match fix(b.1) - fix(a.1) {
            d if d > 0.0 => Ordering::Greater,
            d if d < 0.0 => Ordering::Less,
            _ => match (&a.0, &b.0) {
                (Some(Value::String(x)), Some(Value::String(y))) => js_cmp(x, y),
                _ => Ordering::Equal,
            },
        }
    });
    let kept: Vec<&(Option<Value>, f64)> = all
        .iter()
        .filter(|r| ns.is_none_or(|ns| tpl(r.0.as_ref()).starts_with(ns)))
        .collect();
    let start = (off as usize).min(kept.len());
    let end = ((off + n) as usize).min(kept.len()).max(start);
    let page: Vec<Value> = kept[start..end]
        .iter()
        .map(|(v, cnt)| {
            let mut m = Map::new();
            put(&mut m, label, v.clone());
            m.insert("n".into(), jnum(*cnt));
            Value::Object(m)
        })
        .collect();
    let ranks = if page.is_empty() {
        "none".to_string()
    } else {
        format!("{}–{}", js_num(off + 1.0), js_num(off + page.len() as f64))
    };
    let mut w = Map::new();
    w.insert("offset".into(), jnum(off));
    w.insert("top".into(), jnum(n));
    w.insert("shown".into(), json!(page.len()));
    w.insert("of".into(), json!(kept.len()));
    if let Some(ns) = ns {
        w.insert("namespace".into(), json!(ns));
    }
    w.insert("ranks".into(), json!(ranks));
    Window {
        distinct: all.len(),
        matched: kept.len(),
        capped: rows.len() as f64 >= HCAP,
        window: Value::Object(w),
        page,
        ranks,
    }
}

fn window_note(h: &Window, what: &str, ns: Option<&str>) -> Option<String> {
    if h.capped {
        return Some(format!(
            "histogram itself capped at {} distinct {what} — the totals are lower bounds",
            js_num(HCAP)
        ));
    }
    if h.page.len() < h.matched {
        return Some(format!(
            "ranks {} of {}{} ({} distinct in the graph) — page with offset",
            h.ranks,
            h.matched,
            ns.map(|n| format!(" matching {n}")).unwrap_or_default(),
            h.distinct
        ));
    }
    None
}

async fn profile_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    let n = given(a, "top").map_or(25.0, |t| as_number(&json!(t)));
    let off = given(a, "offset").map_or(0.0, |t| as_number(&json!(t)));
    if !is_integer(n) || !(1.0..=1000.0).contains(&n) {
        return Err(PolicyRefusal::new(
            format!("top must be an integer 1–1000, got '{}'", tpl_arg(a, "top")),
            "invalid argument",
        )
        .into());
    }
    if !is_integer(off) || off < 0.0 {
        return Err(PolicyRefusal::new(
            format!(
                "offset must be an integer ≥ 0, got '{}'",
                tpl_arg(a, "offset")
            ),
            "invalid argument",
        )
        .into());
    }
    let ns = given(a, "namespace");
    let gid = gid_of(c, &iri, true).await?;
    let g_id = js_string(&gid);
    let card = sparql_first(
        c,
        &format!("SELECT (COUNT(*) AS ?quads) (COUNT(DISTINCT ?s) AS ?subjects) (COUNT(DISTINCT ?p) AS ?predicates) (COUNT(DISTINCT ?o) AS ?objects) WHERE {{ GRAPH <{iri}> {{ ?s ?p ?o }} }}"),
        1.0,
    )
    .await?;
    let g = inventory_for(c, &iri).await?.unwrap_or(Value::Null);
    let integ = integrity_of(c, &g_id).await?;
    // Whole histograms, windowed here: the engine may drop a FILTER it cannot translate,
    // which would silently widen a namespace view into the whole graph.
    let preds = sparql_rows(
        c,
        &format!("SELECT ?p (COUNT(*) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s ?p ?o }} }} GROUP BY ?p"),
        "sparql",
        HCAP,
        false,
    )
    .await?;
    let types = sparql_rows(
        c,
        &format!("SELECT ?c (COUNT(*) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s <{RDF_TYPE}> ?c }} }} GROUP BY ?c"),
        "sparql",
        HCAP,
        false,
    )
    .await?;
    let p = window(&preds, "p", "predicate", off, n, ns);
    let t = window(&types, "c", "class", off, n, ns);
    let count = |k: &str| {
        let v = card
            .get(k)
            .filter(|v| truthy(v))
            .cloned()
            .unwrap_or(json!(0));
        jnum(as_number(&v))
    };
    let inv = |k: &str| jnum(as_number(defined(g.get(k)).unwrap_or(&json!(0))));
    let mut out = Map::new();
    out.insert("iri".into(), json!(iri));
    out.insert("graph_id".into(), gid);
    out.insert(
        "cardinality".into(),
        json!({"quads": count("quads"), "asserted": inv("asserted"), "inferred": inv("inferred"),
               "subjects": count("subjects"), "predicates": count("predicates"), "objects": count("objects")}),
    );
    out.insert("integrity".into(), integ);
    out.insert("predicates".into(), Value::Array(p.page.clone()));
    out.insert("predicates_window".into(), p.window.clone());
    out.insert(
        "predicates_truncated".into(),
        json!(p.page.len() < p.matched || p.capped),
    );
    put(
        &mut out,
        "predicates_note",
        window_note(&p, "predicates", ns).map(Value::String),
    );
    out.insert("types".into(), Value::Array(t.page.clone()));
    out.insert("types_window".into(), t.window.clone());
    out.insert("types_distinct".into(), json!(t.distinct));
    out.insert(
        "types_truncated".into(),
        json!(t.page.len() < t.matched || t.capped),
    );
    put(
        &mut out,
        "types_note",
        window_note(&t, "classes", ns).map(Value::String),
    );
    Ok(Value::Object(out))
}

// ── shapes ───────────────────────────────────────────────────────────────────

fn column(rows: &Value, k: &str) -> Vec<Value> {
    rows.as_array()
        .map(|l| {
            l.iter()
                .map(|r| r.get(k).cloned().unwrap_or(Value::Null))
                .collect()
        })
        .unwrap_or_default()
}

async fn shapes_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    gid_of(c, &iri, true).await?;
    let mut shapes = column(
        &sparql_rows(
            c,
            &format!("SELECT ?s WHERE {{ GRAPH <{iri}> {{ ?s <{RDF_TYPE}> <{SH}NodeShape> }} }}"),
            "sparql",
            500.0,
            false,
        )
        .await?,
        "s",
    );
    let tc = sparql_rows(
        c,
        &format!("SELECT ?s ?o WHERE {{ GRAPH <{iri}> {{ ?s <{SH}targetClass> ?o }} }}"),
        "sparql",
        1000.0,
        false,
    )
    .await?;
    let mut targeted: HashSet<String> = column(&tc, "s").iter().map(Value::to_string).collect();
    for p in ["targetNode", "targetSubjectsOf", "targetObjectsOf"] {
        let rows = sparql_rows(
            c,
            &format!("SELECT ?s WHERE {{ GRAPH <{iri}> {{ ?s <{SH}{p}> ?o }} }}"),
            "sparql",
            1000.0,
            false,
        )
        .await?;
        targeted.extend(column(&rows, "s").iter().map(Value::to_string));
    }
    let props = sparql_rows(
        c,
        &format!("SELECT ?s (COUNT(*) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s <{SH}property> ?ps }} }} GROUP BY ?s"),
        "sparql",
        500.0,
        false,
    )
    .await?;
    let mut prop_by: HashMap<String, Value> = HashMap::new();
    for r in props.as_array().cloned().unwrap_or_default() {
        prop_by.insert(tpl(r.get("s")), jnum(js_number(r.get("n"))));
    }
    let mut tc_by: HashMap<String, Value> = HashMap::new();
    for r in tc.as_array().cloned().unwrap_or_default() {
        let k = tpl(r.get("s"));
        if !tc_by.get(&k).is_some_and(truthy) {
            tc_by.insert(k, r.get("o").cloned().unwrap_or(Value::Null));
        }
    }
    let lists = sh_in_lists(c, &iri).await?;
    let lists = lists.as_array().cloned().unwrap_or_default();
    let iri_members: f64 = lists
        .iter()
        .map(|l| {
            let m = l
                .get("iri_members")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or(json!(0));
            as_number(&m)
        })
        .sum();
    // Array#sort with no comparator: by the text of each value, UTF-16 order.
    shapes.sort_by(|x, y| js_cmp(&js_string(x), &js_string(y)));
    let node_shapes: Vec<Value> = shapes
        .iter()
        .map(|s| {
            let k = js_string(s);
            json!({
                "shape": s,
                "target_class": tc_by.get(&k).filter(|v| truthy(v)).cloned().unwrap_or(Value::Null),
                "targeted": targeted.contains(&s.to_string()),
                "property_shapes": prop_by.get(&k).filter(|v| truthy(v)).cloned().unwrap_or(json!(0)),
            })
        })
        .collect();
    let untargeted = shapes
        .iter()
        .filter(|s| !targeted.contains(&s.to_string()))
        .count();
    Ok(json!({
        "iri": iri,
        "node_shapes": node_shapes,
        "untargeted": untargeted,
        "sh_in_lists": lists.len(),
        "sh_in_iri_members_total": jnum(iri_members),
        "pgrdf_102_risk": iri_members > 0.0,
    }))
}

// ── query ────────────────────────────────────────────────────────────────────

async fn query_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let query = tpl_arg(a, "query");
    let parsed = parse_q(c, &query).await?;
    if at(&parsed, &["form"]) == Some(&json!("UPDATE")) {
        return Err(PolicyRefusal::new(
            "this is an UPDATE — use pgrdf_update (it tracks lifecycle state)",
            "wrong verb",
        )
        .into());
    }
    let func = match given(a, "form").unwrap_or("select") {
        "select" => "sparql",
        "construct" => "construct",
        "describe" => "describe",
        _ => {
            return Err(PolicyRefusal::new(
                format!("unknown form '{}'", tpl_arg(a, "form")),
                "invalid argument",
            )
            .cure("select | construct | describe")
            .into());
        }
    };
    c.take_notices();
    let cap = as_number(&json!(given(a, "limit_rows").unwrap_or("500")));
    let rows = sparql_rows(c, &query, func, cap, flag(a, "complete")).await?;
    let Value::Array(list) = &rows else {
        return Err(PolicyRefusal::new(
            format!(
                "result is {}, not a row array — refusing to report a count over it",
                js_typeof(&rows)
            ),
            "shape check",
        )
        .into());
    };
    let count = list.len();
    let lcs = last_call(c).await?;
    let notices = c.take_notices();
    let trunc = as_number(defined(at(&lcs, &["path_depth_truncations"])).unwrap_or(&json!(0)));
    let mut out = Map::new();
    out.insert("rows".into(), rows.clone());
    out.insert("row_count".into(), json!(count));
    out.insert("capped".into(), json!(count as f64 == cap));
    out.insert("last_call_stats".into(), lcs);
    if !notices.is_empty() {
        out.insert(
            "notices".into(),
            json!(
                notices
                    .iter()
                    .map(|n| n.message.clone())
                    .collect::<Vec<_>>()
            ),
        );
    }
    if trunc > 0.0 {
        out.insert(
            "WARNING".into(),
            json!(format!(
                "path truncation ×{} in THIS call — the answer is silently short; re-run with complete=true to refuse partials",
                js_num(trunc)
            )),
        );
    }
    Ok(Value::Object(out))
}

// ── explain ──────────────────────────────────────────────────────────────────

async fn explain_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let query = tpl_arg(a, "query");
    let parse = parse_q(c, &query).await?;
    let sql = match sql_q(c, &query).await {
        Ok(v) => v,
        Err(e) => json!(format!("unavailable: {}", first_line(&message_of(&e)))),
    };
    Ok(json!({
        "parse": parse,
        "sql": sql,
        "caveat": "a clean dry-run is evidence, not proof — execution refusals are typed and final"
    }))
}

// ── fingerprint ──────────────────────────────────────────────────────────────

async fn fingerprint_one(c: &mut Call, iri: &str) -> Result<Value, Failure> {
    let gid = gid_of(c, iri, true).await?;
    let man = manifest_of(c, &js_string(&gid)).await?;
    let mut m = Map::new();
    m.insert("iri".into(), json!(iri));
    m.insert("graph_id".into(), gid);
    put(&mut m, "counts", prop(Some(&man), "counts")?.cloned());
    put(&mut m, "digests", prop(Some(&man), "digests")?.cloned());
    Ok(Value::Object(m))
}

async fn fingerprint_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let one = fingerprint_one(c, &tpl_arg(a, "iri")).await?;
    let Some(compare) = given(a, "compare") else {
        let mut m = obj(one);
        m.insert("note".into(), json!("three digests, three questions: bytes = this copy · identity (rdfc-1.0) = the graph, conclusive both ways · structure (fd1) = the fleet pin, DIFFERENT conclusive / SAME evidence"));
        return Ok(Value::Object(m));
    };
    let two = fingerprint_one(c, compare).await?;
    let d = |k: &str| -> Result<(Option<Value>, Option<Value>), Failure> {
        Ok((
            prop(one.get("digests"), k)?
                .and_then(|x| x.get("value"))
                .cloned(),
            prop(two.get("digests"), k)?
                .and_then(|x| x.get("value"))
                .cloned(),
        ))
    };
    let (ab, bb) = d("bytes")?;
    let (ai, bi) = d("identity")?;
    let (as_, bs) = d("structure")?;
    let verdict = if ab == bb {
        "IDENTICAL"
    } else if ai == bi {
        "ISOMORPHIC"
    } else {
        "DIFFERENT"
    };
    let means = match verdict {
        "IDENTICAL" => "byte-for-byte the same canonical serialization",
        "ISOMORPHIC" => {
            "same graph, different blank-node labels — PROVEN by rdfc-1.0-sha256 (equal is proof under this method)"
        }
        _ => "these graphs genuinely differ — rdfc-1.0 digests are unequal, which is conclusive",
    };
    let same = as_ == bs;
    Ok(json!({
        "verdict": verdict,
        "means": means,
        "fleet_pin": {"method": "pgrdf-fd1-sha256", "equal": same,
                      "note": if same { "fd1 SAME — evidence only; the rdfc verdict above is the proof" } else { "fd1 DIFFERENT — independently conclusive" }},
        "a": one,
        "b": two,
    }))
}
