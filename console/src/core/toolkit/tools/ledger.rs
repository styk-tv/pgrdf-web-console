//! The policy ledger (`pgrdf_mcp.ledger`): which lifecycle step this server last completed
//! for a graph, and why. Drift and locks are the engine's facts; this keeps only what the
//! engine cannot know.
//!
//! pgrdf-mcp created the ledger on the first call of any tool. Here a read uses it once it
//! has been seen and never creates it; only a write does (SPEC v0.4 5.4). Where the ledger
//! exists, a read sends exactly what pgrdf-mcp sent.

use std::cmp::Ordering;

use serde_json::{Map, Value, json};

use super::super::call::Call;
use super::common::{
    at, defined, inventory, inventory_for, jnum, js_number, locale_cmp, tpl, truthy, truthy_opt,
};
use crate::core::outcome::{Failure, PolicyRefusal};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Ledger {
    /// A read-only door keeps no ledger: it would be a write.
    ReadOnly,
    Ready,
    /// Not there, and this call may not create it.
    Absent,
}

pub(crate) async fn ensure_ledger(c: &mut Call, create: bool) -> Result<Ledger, Failure> {
    if c.env.read_only() {
        return Ok(Ledger::ReadOnly);
    }
    if c.shared.lock().map(|s| s.ledger_ready).unwrap_or(false) {
        return Ok(Ledger::Ready);
    }
    // Create only what is missing: `create schema if not exists` is privilege-checked
    // against database CREATE before it checks existence.
    let have = c
        .q(
            "select json_build_object('schema', to_regnamespace('pgrdf_mcp') is not null,
                                                 'table',  to_regclass('pgrdf_mcp.ledger') is not null);",
            &[],
        )
        .await?;
    if truthy_opt(have.get("table")) {
        ready(c);
        return Ok(Ledger::Ready);
    }
    if !create {
        return Ok(Ledger::Absent);
    }
    let sql = format!(
        "
    {}
    create table if not exists pgrdf_mcp.ledger(
      graph_iri      text primary key,
      state          text not null default 'ingested',
      asserted       bigint,
      inferred       bigint,
      source_digest  text,
      content_digest text,
      validation     jsonb,
      lock_reason    text,
      locked_at      timestamptz,
      updated_at     timestamptz not null default now());
    select json_build_object('ok', true);",
        if truthy_opt(have.get("schema")) {
            ""
        } else {
            "create schema if not exists pgrdf_mcp;"
        }
    );
    c.q(&sql, &[]).await?;
    ready(c);
    Ok(Ledger::Ready)
}

fn ready(c: &Call) {
    if let Ok(mut s) = c.shared.lock() {
        s.ledger_ready = true;
    }
}

/// The ledger row of one graph, or null. `create`: this call writes, so it may create the
/// ledger first.
pub(crate) async fn ledger_get(c: &mut Call, iri: &str, create: bool) -> Result<Value, Failure> {
    if ensure_ledger(c, create).await? != Ledger::Ready {
        return Ok(Value::Null);
    }
    c.q(
        "select coalesce(row_to_json(l)::json, 'null'::json)
            from (select * from pgrdf_mcp.ledger where graph_iri = :'iri') l;",
        &[("iri", iri)],
    )
    .await
}

/// What a ledger write carries besides the state. Values are taken as JS took them:
/// a falsy one is not recorded.
#[derive(Default)]
pub(crate) struct Extra {
    pub source_digest: Option<String>,
    pub content_digest: Option<Value>,
    pub validation: Option<Value>,
    pub lock_reason: Option<String>,
}

fn text_of(v: &Option<Value>) -> String {
    match v {
        Some(v) if truthy(v) => tpl(Some(v)),
        _ => String::new(),
    }
}

pub(crate) async fn ledger_set(
    c: &mut Call,
    iri: &str,
    state: &str,
    extra: Extra,
) -> Result<Value, Failure> {
    ensure_ledger(c, true).await?;
    let g = inventory_for(c, iri).await?.unwrap_or(Value::Null);
    let count = |k: &str| {
        defined(g.get(k))
            .map(|v| tpl(Some(v)))
            .unwrap_or_else(|| "0".into())
    };
    let (a, i) = (count("asserted"), count("inferred"));
    let val = match &extra.validation {
        Some(v) if truthy(v) => serde_json::to_string(v).unwrap_or_default(),
        _ => String::new(),
    };
    let sd = extra.source_digest.unwrap_or_default();
    let cd = text_of(&extra.content_digest);
    let lr = extra.lock_reason.unwrap_or_default();
    c.q(
        "
    insert into pgrdf_mcp.ledger as l
      (graph_iri, state, asserted, inferred, source_digest, content_digest, validation, lock_reason, locked_at, updated_at)
    values (:'iri', :'state', :'a'::bigint, :'i'::bigint,
            nullif(:'sd',''), nullif(:'cd',''), nullif(:'val','')::jsonb,
            nullif(:'lr',''), case when :'state'='locked' then now() end, now())
    on conflict (graph_iri) do update set
      state = excluded.state, asserted = excluded.asserted, inferred = excluded.inferred,
      source_digest  = coalesce(excluded.source_digest,  l.source_digest),
      content_digest = case when excluded.state='locked' then excluded.content_digest else l.content_digest end,
      validation     = coalesce(excluded.validation, case when excluded.state in ('validated','locked') then l.validation end),
      lock_reason    = excluded.lock_reason, locked_at = excluded.locked_at, updated_at = now()
    returning row_to_json(l);",
        &[
            ("iri", iri),
            ("state", state),
            ("a", &a),
            ("i", &i),
            ("sd", &sd),
            ("cd", &cd),
            ("val", &val),
            ("lr", &lr),
        ],
    )
    .await
}

pub(crate) async fn ledger_drop(c: &mut Call, iri: &str) -> Result<Value, Failure> {
    c.q(
        "delete from pgrdf_mcp.ledger where graph_iri = :'iri'; select json_build_object('ok',true);",
        &[("iri", iri)],
    )
    .await
}

/// The ordering policy (I1): this order is this server's opinion, kept as the default. `alt`
/// is another way the caller may choose instead, named in the cure (validate's as-loaded run).
pub(crate) async fn guard_order(
    c: &mut Call,
    iri: &str,
    need: &[&str],
    verb: &str,
    alt: Option<&str>,
) -> Result<Value, Failure> {
    let l = ledger_get(c, iri, true).await?;
    let state = l.get("state");
    let ok = truthy(&l) && need.iter().any(|s| state == Some(&json!(s)));
    if !ok {
        let is = if truthy_opt(state) {
            tpl(state)
        } else {
            "untracked".into()
        };
        return Err(PolicyRefusal::new(
            format!(
                "{verb} requires lifecycle state [{}] but <{iri}> is '{is}'",
                need.join(",")
            ),
            "lifecycle ordering",
        )
        .cure(with_alt(
            "order: import → materialize → validate → checkpoint",
            alt,
        ))
        .into());
    }
    Ok(l)
}

/// A cure, then the other way the caller may choose, when there is one.
fn with_alt(cure: &str, alt: Option<&str>) -> String {
    match alt {
        Some(a) => format!("{cure} — or, the owner's choice, {a}"),
        None => cure.to_string(),
    }
}

/// Freshness is the engine's fact (E4).
pub(crate) async fn guard_fresh(
    c: &mut Call,
    iri: &str,
    verb: &str,
    alt: Option<&str>,
) -> Result<Value, Failure> {
    let Some(g) = inventory_for(c, iri).await? else {
        return Err(PolicyRefusal::new(format!("unknown graph <{iri}>"), "unknown graph").into());
    };
    let m = g.get("materialization");
    if m != Some(&json!("current")) {
        return Err(PolicyRefusal::new(
            format!(
                "{verb} needs a current materialization but the engine reports '{}' for <{iri}>",
                tpl(m)
            ),
            "stale materialization",
        )
        .cure(with_alt(
            &format!(
                "run pgrdf_materialize iri={iri} — the engine records freshness at materialize time"
            ),
            alt,
        ))
        .into());
    }
    Ok(g)
}

/// The inventory merged with the ledger: the graph table's rows, largest first.
/// `create`: this call writes, so it may create the ledger first.
pub(crate) async fn graph_rows(c: &mut Call, create: bool) -> Result<Vec<Value>, Failure> {
    let ledger = ensure_ledger(c, create).await?;
    let inv = inventory(c).await?;
    let led = match ledger {
        Ledger::Ready => c
            .q(
                "select coalesce(json_object_agg(graph_iri, row_to_json(l)), '{}'::json) from pgrdf_mcp.ledger l;",
                &[],
            )
            .await?,
        Ledger::ReadOnly | Ledger::Absent => json!({}),
    };
    let fallback = if ledger == Ledger::ReadOnly {
        "read-only"
    } else {
        "untracked"
    };
    let mut rows: Vec<Value> = inv
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|g| {
            let mut m: Map<String, Value> = match g {
                Value::Object(m) => m,
                _ => Map::new(),
            };
            let asserted = jnum(js_number(m.get("asserted")));
            let inferred = jnum(js_number(m.get("inferred")));
            m.insert("asserted".into(), asserted);
            m.insert("inferred".into(), inferred);
            // source_sha256 is the engine's digest of the LAST load only.
            if js_number(m.get("source_loads")) > 1.0 {
                let loads = tpl(m.get("source_loads"));
                m.insert(
                    "source_sha256_covers".into(),
                    json!(format!(
                        "the last of {loads} loads only, not the whole graph"
                    )),
                );
            }
            let key = tpl(m.get("iri"));
            let state = at(&led, &[&key, "state"])
                .filter(|s| truthy(s))
                .cloned()
                .unwrap_or_else(|| json!(fallback));
            m.insert("state".into(), state);
            Value::Object(m)
        })
        .collect();
    rows.sort_by(|a, b| {
        let n = |g: &Value| {
            let x = js_number(g.get("asserted"));
            if x.is_nan() { 0.0 } else { x }
        };
        let d = n(b) - n(a);
        if d > 0.0 {
            Ordering::Greater
        } else if d < 0.0 {
            Ordering::Less
        } else {
            locale_cmp(&tpl(a.get("iri")), &tpl(b.get("iri")))
        }
    });
    Ok(rows)
}
