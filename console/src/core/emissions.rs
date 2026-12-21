//! Emissions: every SQL statement of the selection path. Each one calls pgRDF's stable
//! surface (0.6.42) and returns a single JSON value. No private table of the engine is read.
//! The comment that opens each statement names it in pg_stat_activity.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::config::Posture;
use super::door::{Door, Vars};
use super::engine::{
    ClassMap, DiffFilter, DiffPage, Engine, EngineIdentity, FeedRow, FieldCount, ListAnswer,
    ReadOpts, Row, RowAnswer, ShapePart, Triple,
};
use super::outcome::{DbError, Failure};

// The lifecycle ledger is this project's own table, in its own schema. It exists only
// after the first write through a full-posture door, so a read never assumes it and
// never creates it.
const LEDGER: &str = "pgrdf_mcp.ledger";
/// The most relations kept per graph: the newest, one per kind of act and other graph.
pub const RELATIONS_PER_GRAPH: u32 = 50;

pub struct Emissions {
    door: Door,
    /// Whether the ledger is known to exist. A statement that names a missing table fails
    /// as a whole, so the table is named only once it has been seen.
    ledger: AtomicBool,
    ledger_allowed: bool,
}

impl Emissions {
    pub fn new(door: Door, posture: Posture) -> Self {
        Self {
            door,
            ledger: AtomicBool::new(false),
            ledger_allowed: posture != Posture::ReadOnly,
        }
    }
}

/// The engine's answer in the shape this code expects, or a fault that says it was not.
fn shaped<T: DeserializeOwned>(what: &str, v: Value) -> Result<T, Failure> {
    serde_json::from_value(v).map_err(|e| {
        Failure::Db(DbError {
            code: None,
            message: format!("the engine's answer to {what} was not of the expected shape: {e}"),
            ..Default::default()
        })
    })
}

fn sqlstate(f: &Failure) -> Option<&str> {
    f.sqlstate()
}

#[derive(serde::Deserialize)]
struct ListRaw {
    totals: Value,
    graphs: Vec<Row>,
    ledger_exists: bool,
    states: Option<Map<String, Value>>,
}

#[derive(serde::Deserialize)]
struct RowRaw {
    row: Option<Row>,
    ledger_exists: bool,
    state: Option<String>,
}

trait SeesLedger {
    fn ledger_exists(&self) -> bool;
}
impl SeesLedger for ListRaw {
    fn ledger_exists(&self) -> bool {
        self.ledger_exists
    }
}
impl SeesLedger for RowRaw {
    fn ledger_exists(&self) -> bool {
        self.ledger_exists
    }
}

impl Emissions {
    /// Runs the statement `build(named)` gives and keeps the ledger flag true to what the
    /// database says.
    async fn with_ledger<T: DeserializeOwned + SeesLedger>(
        &self,
        what: &str,
        build: impl Fn(bool) -> String,
        vars: Vars<'_>,
        o: &ReadOpts,
    ) -> Result<T, Failure> {
        let ask = |named: bool| {
            let sql = build(named);
            async move { shaped::<T>(what, self.door.run(&sql, vars, o).await?) }
        };
        if !self.ledger_allowed {
            return ask(false).await;
        }
        let named = self.ledger.load(Ordering::SeqCst);
        let mut r = match ask(named).await {
            Ok(r) => r,
            Err(f) if named && sqlstate(&f) == Some("42P01") => {
                self.ledger.store(false, Ordering::SeqCst); // dropped since it was last seen
                return ask(false).await;
            }
            Err(f) => return Err(f),
        };
        if r.ledger_exists() && !named {
            self.ledger.store(true, Ordering::SeqCst); // first sight of it: ask once more, with it
            r = ask(true).await?;
        }
        Ok(r)
    }

    async fn sparql<T: DeserializeOwned>(
        &self,
        tag: &str,
        query: &str,
        cap: u32,
        o: &ReadOpts,
    ) -> Result<Vec<T>, Failure> {
        let sql = format!(
            "/* console:{tag} */\nselect coalesce(json_agg(r.sparql), '[]'::json) from (select * from pgrdf.sparql(:'q') limit {cap}) r;"
        );
        shaped(tag, self.door.run(&sql, &[("q", query)], o).await?)
    }
}

#[derive(serde::Deserialize)]
struct Spo {
    s: Option<String>,
    p: Option<String>,
    o: Option<String>,
}

#[derive(serde::Deserialize)]
struct Counted {
    #[serde(alias = "c", alias = "p")]
    term: Option<String>,
    n: Option<Value>,
}

#[derive(serde::Deserialize)]
struct FieldRow {
    p: Option<String>,
    records: Option<Value>,
    values: Option<Value>,
}

#[derive(serde::Deserialize)]
struct ClassMapRaw {
    links: Vec<LinkRow>,
    subclass: Vec<SubRow>,
    declared: Vec<DeclRow>,
}
#[derive(serde::Deserialize)]
struct LinkRow {
    c1: Option<String>,
    p: Option<String>,
    c2: Option<String>,
    n: Option<Value>,
}
#[derive(serde::Deserialize)]
struct SubRow {
    c: Option<String>,
    sup: Option<String>,
}
#[derive(serde::Deserialize)]
struct DeclRow {
    p: Option<String>,
    d: Option<String>,
    r: Option<String>,
}

const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_SUBCLASS: &str = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const RDFS_DOMAIN: &str = "http://www.w3.org/2000/01/rdf-schema#domain";
const RDFS_RANGE: &str = "http://www.w3.org/2000/01/rdf-schema#range";
/// Classes every resource has under a reasoner. They say nothing about the data's shape and
/// would fill every row of a class map of a materialised graph, so the map leaves them out.
const UNIVERSAL_CLASSES: [&str; 2] = [
    "http://www.w3.org/2002/07/owl#Thing",
    "http://www.w3.org/2000/01/rdf-schema#Resource",
];
/// How many rows of each list the class map takes at most.
pub const CLASS_MAP_SUBCLASS: u32 = 500;
pub const CLASS_MAP_DECLARED: u32 = 500;

/// One property's declared domains and ranges as `[property, domain, range]` rows: every
/// domain with every range, or one side alone where the other is not declared.
fn pair_declared(rows: Vec<DeclRow>) -> Vec<(String, Option<String>, Option<String>)> {
    let mut order: Vec<String> = vec![];
    let mut by_p: std::collections::HashMap<String, (Vec<String>, Vec<String>)> =
        std::collections::HashMap::new();
    for r in rows {
        let Some(p) = r.p else { continue };
        let e = by_p.entry(p.clone()).or_insert_with(|| {
            order.push(p.clone());
            (vec![], vec![])
        });
        if let Some(d) = r.d
            && !e.0.contains(&d)
        {
            e.0.push(d);
        }
        if let Some(rg) = r.r
            && !e.1.contains(&rg)
        {
            e.1.push(rg);
        }
    }
    let mut out = vec![];
    for p in order {
        let (ds, rs) = by_p.remove(&p).unwrap_or_default();
        match (ds.is_empty(), rs.is_empty()) {
            (false, false) => {
                for d in &ds {
                    for r in &rs {
                        out.push((p.clone(), Some(d.clone()), Some(r.clone())));
                    }
                }
            }
            (false, true) => out.extend(ds.into_iter().map(|d| (p.clone(), Some(d), None))),
            (true, false) => out.extend(rs.into_iter().map(|r| (p.clone(), None, Some(r)))),
            (true, true) => {}
        }
    }
    out
}

fn count_of(v: &Option<Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.parse::<f64>().map(|f| f as i64).unwrap_or(0),
        _ => 0,
    }
}

#[async_trait]
impl Engine for Emissions {
    async fn identity(&self, o: &ReadOpts) -> Result<EngineIdentity, Failure> {
        let sql = "/* console:identity */
select json_build_object(
  'role', current_user,
  'version', pgrdf.version(),
  'build_id', pgrdf.build_id(),
  'extversion', (select extversion from pg_extension where extname = 'pgrdf'),
  'server_version', current_setting('server_version'));";
        shaped("identity", self.door.run(sql, &[], o).await?)
    }

    async fn list(&self, o: &ReadOpts) -> Result<ListAnswer, Failure> {
        let r: ListRaw = self
            .with_ledger(
                "list",
                |named| {
                    let states = if named {
                        format!("(select coalesce(json_object_agg(l.graph_iri, l.state), '{{}}'::json) from {LEDGER} l)")
                    } else {
                        "null::json".to_string()
                    };
                    format!(
                        "/* console:list */
select json_build_object(
  'totals', (select row_to_json(t) from pgrdf.graph_totals() t),
  'graphs', (select coalesce(json_agg(row_to_json(g)), '[]'::json) from pgrdf.graph_inventory() g),
  'ledger_exists', to_regclass('{LEDGER}') is not null,
  'states', {states});"
                    )
                },
                &[],
                o,
            )
            .await?;
        Ok(ListAnswer {
            totals: r.totals,
            graphs: r.graphs,
            states: r.states,
        })
    }

    async fn row(&self, iri: &str, o: &ReadOpts) -> Result<RowAnswer, Failure> {
        let r: RowRaw = self
            .with_ledger(
                "row",
                |named| {
                    let state = if named {
                        format!("(select l.state from {LEDGER} l where l.graph_iri = :'iri')")
                    } else {
                        "null::text".to_string()
                    };
                    // The name is typed as text on purpose: the cast leaves no doubt which
                    // form of the function is meant.
                    format!(
                        "/* console:row */
select json_build_object(
  'row', (select row_to_json(g) from pgrdf.graph_inventory(:'iri'::text) g),
  'ledger_exists', to_regclass('{LEDGER}') is not null,
  'state', {state});"
                    )
                },
                &[("iri", iri)],
                o,
            )
            .await?;
        Ok(RowAnswer {
            row: r.row,
            state: r.state,
        })
    }

    async fn sample(&self, iri: &str, limit: u32, o: &ReadOpts) -> Result<Vec<Triple>, Failure> {
        let q = format!("SELECT ?s ?p ?o WHERE {{ GRAPH <{iri}> {{ ?s ?p ?o }} }} LIMIT {limit}");
        let rows: Vec<Spo> = self.sparql("sample", &q, limit, o).await?;
        Ok(rows
            .into_iter()
            .map(|b| {
                [
                    b.s.unwrap_or_default(),
                    b.p.unwrap_or_default(),
                    b.o.unwrap_or_default(),
                ]
            })
            .collect())
    }

    async fn shape(
        &self,
        iri: &str,
        part: ShapePart,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<Vec<(String, i64)>, Failure> {
        // Counts in SPARQL bindings arrive as strings.
        let (tag, q) = match part {
            ShapePart::Classes => (
                "shape-classes",
                format!(
                    "SELECT ?c (COUNT(?s) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s a ?c }} }} GROUP BY ?c ORDER BY DESC(?n) LIMIT {limit}"
                ),
            ),
            ShapePart::Predicates => (
                "shape-predicates",
                format!(
                    "SELECT ?p (COUNT(*) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s ?p ?o }} }} GROUP BY ?p ORDER BY DESC(?n) LIMIT {limit}"
                ),
            ),
        };
        let rows: Vec<Counted> = self.sparql(tag, &q, limit, o).await?;
        Ok(rows
            .into_iter()
            .map(|b| (b.term.unwrap_or_default(), count_of(&b.n)))
            .collect())
    }

    async fn feed(
        &self,
        after: Option<&str>,
        page: Option<&str>,
        max_acts: u32,
        o: &ReadOpts,
    ) -> Result<Vec<FeedRow>, Failure> {
        let mut args = vec![];
        let mut vars: Vec<(&str, &str)> = vec![];
        if let Some(a) = after {
            args.push("after => :'after'::xid8".to_string());
            vars.push(("after", a));
        }
        if let Some(p) = page {
            args.push("page => :'page'".to_string());
            vars.push(("page", p));
        }
        args.push(format!("max_acts => {max_acts}"));
        let sql = format!(
            "/* console:feed */
select coalesce(json_agg(json_build_object(
  'complete_below', f.complete_below::text, 'next_page', f.next_page,
  'act_id', f.act_id, 'graph_id', f.graph_id, 'graph_iri', f.graph_iri, 'act', f.act) order by f.ordinality), '[]'::json)
from pgrdf.graph_act_feed({}) with ordinality f;",
            args.join(", ")
        );
        shaped("feed", self.door.run(&sql, &vars, o).await?)
    }

    async fn acts(
        &self,
        graph_id: i64,
        before: Option<i64>,
        max: u32,
        o: &ReadOpts,
    ) -> Result<Vec<Row>, Failure> {
        let below = before
            .map(|b| format!("where a.act_id < {b}"))
            .unwrap_or_default();
        let sql = format!(
            "/* console:acts */
select coalesce(json_agg(row_to_json(a) order by a.act_id desc), '[]'::json) from (
  select a.act_id, a.act, a.at, a.session_role, a.acting_role, a.application_name, a.requester,
         a.workspace, a.agent, a.thread, a.on_behalf_of, a.harness, a.detail
    from pgrdf.graph_acts({graph_id}::bigint) a {below}
   order by a.act_id desc limit {max}) a;"
        );
        shaped("acts", self.door.run(&sql, &[], o).await?)
    }

    async fn relations(&self, graph_ids: &[i64], o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        if graph_ids.is_empty() {
            return Ok(vec![]);
        }
        let ids = graph_ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(",");
        // Per graph: the newest act of each kind per other graph (the shapes graph of a
        // validation, the source of a carve, copy or move). The source of a move is recorded
        // on the destination as `from`; the source's own row says `to` and the source is gone.
        let sql = format!(
            "/* console:relations */
select coalesce(json_agg(json_build_object('graph_id', g.id, 'acts', (
  select coalesce(json_agg(row_to_json(x) order by x.act_id desc), '[]'::json) from (
    select y.* from (
      select distinct on (a.act, coalesce(a.detail->>'shapes_graph_id', a.detail->>'from'))
             a.act_id, a.act, a.at, a.session_role, a.acting_role, a.application_name, a.agent,
             a.harness, a.detail
        from pgrdf.graph_acts(g.id) a
       where a.act = 'validate' or (a.act in ('carve', 'copy', 'move') and a.detail ? 'from')
       order by a.act, coalesce(a.detail->>'shapes_graph_id', a.detail->>'from'), a.act_id desc) y
    order by y.act_id desc limit {RELATIONS_PER_GRAPH}) x)) order by g.id), '[]'::json)
from unnest('{{{ids}}}'::bigint[]) g(id);"
        );
        shaped("relations", self.door.run(&sql, &[], o).await?)
    }

    async fn fields(
        &self,
        iri: &str,
        class: &str,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<Vec<FieldCount>, Failure> {
        let q = format!(
            "SELECT ?p (COUNT(DISTINCT ?s) AS ?records) (COUNT(?o) AS ?values) WHERE {{ GRAPH <{iri}> {{ ?s a <{class}> . ?s ?p ?o }} }} GROUP BY ?p ORDER BY DESC(?records) LIMIT {limit}"
        );
        let rows: Vec<FieldRow> = self.sparql("fields", &q, limit, o).await?;
        Ok(rows
            .into_iter()
            .map(|r| FieldCount {
                property: r.p.unwrap_or_default(),
                records: count_of(&r.records),
                values: count_of(&r.values),
            })
            .collect())
    }

    async fn class_map(&self, iri: &str, limit: u32, o: &ReadOpts) -> Result<ClassMap, Failure> {
        let not_universal = |v: &str| {
            UNIVERSAL_CLASSES
                .iter()
                .map(|c| format!("{v} != <{c}>"))
                .collect::<Vec<_>>()
                .join(" && ")
        };
        let links = format!(
            "SELECT ?c1 ?p ?c2 (COUNT(*) AS ?n) WHERE {{ GRAPH <{iri}> {{ ?s ?p ?o . ?s a ?c1 . ?o a ?c2 . FILTER(?p != <{RDF_TYPE}> && {} && {}) }} }} GROUP BY ?c1 ?p ?c2 ORDER BY DESC(?n) LIMIT {}",
            not_universal("?c1"),
            not_universal("?c2"),
            limit + 1
        );
        let subclass = format!(
            "SELECT ?c ?sup WHERE {{ GRAPH <{iri}> {{ ?c <{RDFS_SUBCLASS}> ?sup . FILTER(?c != ?sup && {}) }} }} LIMIT {}",
            not_universal("?sup"),
            CLASS_MAP_SUBCLASS + 1
        );
        let declared = format!(
            "SELECT ?p ?d ?r WHERE {{ GRAPH <{iri}> {{ {{ ?p <{RDFS_DOMAIN}> ?d }} UNION {{ ?p <{RDFS_RANGE}> ?r }} }} }} LIMIT {}",
            CLASS_MAP_DECLARED + 1
        );
        let part = |var: &str, cap: u32| {
            format!(
                "(select coalesce(json_agg(r.sparql), '[]'::json) from (select * from pgrdf.sparql(:'{var}') limit {}) r)",
                cap + 1
            )
        };
        let sql = format!(
            "/* console:class-map */\nselect json_build_object('links', {}, 'subclass', {}, 'declared', {});",
            part("ql", limit),
            part("qs", CLASS_MAP_SUBCLASS),
            part("qd", CLASS_MAP_DECLARED)
        );
        let raw: ClassMapRaw = shaped(
            "class-map",
            self.door
                .run(
                    &sql,
                    &[("ql", &links), ("qs", &subclass), ("qd", &declared)],
                    o,
                )
                .await?,
        )?;
        let mut truncated = vec![];
        let mut cut = |name: &str, len: usize, cap: u32| {
            if len > cap as usize {
                truncated.push(name.to_string());
            }
        };
        cut("links", raw.links.len(), limit);
        cut("subclass", raw.subclass.len(), CLASS_MAP_SUBCLASS);
        let declared_rows = raw.declared.len();
        cut("declared", declared_rows, CLASS_MAP_DECLARED);
        let mut declared = pair_declared(
            raw.declared
                .into_iter()
                .take(CLASS_MAP_DECLARED as usize)
                .collect(),
        );
        declared.truncate(CLASS_MAP_DECLARED as usize);
        Ok(ClassMap {
            links: raw
                .links
                .into_iter()
                .take(limit as usize)
                .map(|l| {
                    (
                        l.c1.unwrap_or_default(),
                        l.p.unwrap_or_default(),
                        l.c2.unwrap_or_default(),
                        count_of(&l.n),
                    )
                })
                .collect(),
            subclass: raw
                .subclass
                .into_iter()
                .take(CLASS_MAP_SUBCLASS as usize)
                .filter_map(|r| Some((r.c?, r.sup?)))
                .collect(),
            declared,
            truncated,
        })
    }

    async fn shacl_capability(&self, o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        let sql = "/* console:shacl-capability */
select coalesce(json_agg(row_to_json(c)), '[]'::json) from pgrdf.shacl_capability() c;";
        shaped("shacl-capability", self.door.run(sql, &[], o).await?)
    }

    async fn diff_summary(&self, a: i64, b: i64, o: &ReadOpts) -> Result<Value, Failure> {
        let sql = format!(
            "/* console:diff-summary */\nselect pgrdf.graph_diff_summary({a}::bigint, {b}::bigint)::json;"
        );
        self.door.run(&sql, &[], o).await
    }

    async fn diff_rows(
        &self,
        a: i64,
        b: i64,
        filter: &DiffFilter,
        offset: u64,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<DiffPage, Failure> {
        let side = filter
            .side
            .map(|s| format!("'{s}'"))
            .unwrap_or_else(|| "null::text".into());
        let mut vars: Vec<(&str, &str)> = vec![];
        let predicate = match &filter.predicate {
            Some(p) => {
                vars.push(("predicate", p));
                ":'predicate'::text"
            }
            None => "null::text",
        };
        let class = match &filter.class {
            Some(c) => {
                vars.push(("class", c));
                ":'class'::text"
            }
            None => "null::text",
        };
        // Only the rows of blank-node structures: filtered before the page is cut, so the
        // offset counts pages of the filtered set. The engine's own order is kept (`g.n`).
        let only = if filter.components_only {
            "\n                 where g.component is not null"
        } else {
            ""
        };
        // The rows first: the diff loads the engine, so its budget setting can be read after.
        let sql = format!(
            "/* console:diff-rows */
select json_build_object(
  'rows', (select coalesce(json_agg(json_build_object('side', d.side, 'subject', d.subject,
             'predicate', d.predicate, 'object', d.object, 'component', d.component) order by d.n), '[]'::json)
           from (select * from pgrdf.graph_diff({a}::bigint, {b}::bigint, {side}, {predicate}, {class})
                 with ordinality g(side, subject, predicate, object, component, n){only}
                 order by g.n offset {offset} limit {limit}) d),
  'diff_max_rows', current_setting('pgrdf.diff_max_rows', true));"
        );
        shaped("diff-rows", self.door.run(&sql, &vars, o).await?)
    }

    async fn activity(&self, o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        let sql = "/* console:activity */
select coalesce(json_agg(to_jsonb(a) || jsonb_build_object('graph_iri', pgrdf.graph_iri(a.graph_id))
                         order by a.started, a.pid), '[]'::json)
from pgrdf.graph_activity() a;";
        shaped("activity", self.door.run(sql, &[], o).await?)
    }

    async fn validate_read_only(
        &self,
        data: i64,
        shapes: i64,
        mode: &str,
        strict: bool,
        o: &ReadOpts,
    ) -> Result<Value, Failure> {
        // One batch is one transaction, and this one is READ ONLY: pgRDF answers in full and
        // records no act ("the transaction is read-only"); anything that would write fails
        // with 25006 and rolls back. The materialization is read in the same statement, so
        // it is what the validation saw.
        let sql = format!(
            "/* console:validate-preview */
set transaction read only;
select json_build_object(
  'materialization', (select g.materialization from pgrdf.graph_inventory({data}::bigint) g),
  'report', pgrdf.validate({data}::bigint, {shapes}::bigint, :'mode', {strict}),
  'read_only', current_setting('transaction_read_only'));"
        );
        self.door.run(&sql, &[("mode", mode)], o).await
    }

    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>) {
        self.door.on_new_connection(f);
    }
    async fn close(&self) {
        self.door.close().await;
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::core::door::RunOpts;
    use crate::core::testing::{FakeBackend, sql_error, value};

    fn emissions(b: &FakeBackend, posture: Posture) -> Emissions {
        Emissions::new(Door::new(Arc::new(b.clone())), posture)
    }
    fn o() -> ReadOpts {
        RunOpts::new(5000, &CancellationToken::new())
    }
    fn list_json(ledger_exists: bool, states: Value) -> String {
        json!({
            "totals": {"scope": "all", "graphs_listed": 1, "graphs_total": 1, "asserted": 5, "inferred": 0, "unverified_graphs": 0},
            "graphs": [{"graph_id": 7, "iri": "urn:g", "asserted": 5}],
            "ledger_exists": ledger_exists,
            "states": states
        })
        .to_string()
    }

    #[tokio::test]
    async fn identity_asks_who_is_connected_and_which_engine_and_server_answer() {
        let b = FakeBackend::new([value(
            r#"{"role":"pgrdf_mcp__a","version":"0.6.44","build_id":"v0.6.44","extversion":"0.6.44","server_version":"18.7"}"#,
        )]);
        let id = emissions(&b, Posture::Full).identity(&o()).await.unwrap();
        assert_eq!(id.version, "0.6.44");
        assert_eq!(id.extversion.as_deref(), Some("0.6.44"));
        let sql = &b.sent()[0];
        for part in [
            "/* console:identity */",
            "current_user",
            "pgrdf.version()",
            "pgrdf.build_id()",
            "extversion",
            "server_version",
        ] {
            assert!(sql.contains(part), "{part} missing from {sql}");
        }
    }

    #[tokio::test]
    async fn the_list_is_one_statement_over_graph_totals_and_graph_inventory() {
        let b = FakeBackend::new([Step::Value(Some(list_json(false, Value::Null)))]);
        let l = emissions(&b, Posture::Full).list(&o()).await.unwrap();
        assert_eq!(l.graphs.len(), 1);
        assert_eq!(l.totals["graphs_total"], json!(1));
        assert_eq!(l.states, None);
        assert_eq!(b.sent().len(), 1);
        assert!(
            b.sent()[0].contains("pgrdf.graph_totals()")
                && b.sent()[0].contains("pgrdf.graph_inventory()")
        );
    }

    #[tokio::test]
    async fn where_there_is_no_ledger_the_ledger_table_is_never_named_in_a_from() {
        let b = FakeBackend::new([Step::Value(Some(list_json(false, Value::Null)))]);
        emissions(&b, Posture::Full).list(&o()).await.unwrap();
        assert!(
            !b.sent()[0].contains("from pgrdf_mcp.ledger"),
            "{}",
            b.sent()[0]
        );
    }

    #[tokio::test]
    async fn once_a_ledger_is_seen_the_list_reads_it_in_one_statement_from_then_on() {
        let b = FakeBackend::new([
            Step::Value(Some(list_json(true, Value::Null))),
            Step::Value(Some(list_json(true, json!({"urn:g": "validated"})))),
            Step::Value(Some(list_json(true, json!({"urn:g": "locked"})))),
        ]);
        let e = emissions(&b, Posture::Full);
        let first = e.list(&o()).await.unwrap();
        assert_eq!(first.states.unwrap()["urn:g"], json!("validated"));
        assert_eq!(
            b.sent().len(),
            2,
            "first sight of the ledger: asked once more, with it"
        );
        let second = e.list(&o()).await.unwrap();
        assert_eq!(second.states.unwrap()["urn:g"], json!("locked"));
        assert_eq!(b.sent().len(), 3);
        assert!(b.sent()[2].contains("from pgrdf_mcp.ledger"));
    }

    #[tokio::test]
    async fn on_a_read_only_door_the_ledger_is_never_read_even_where_one_exists() {
        let b = FakeBackend::new([Step::Value(Some(list_json(true, Value::Null)))]);
        let l = emissions(&b, Posture::ReadOnly).list(&o()).await.unwrap();
        assert_eq!(l.states, None);
        assert_eq!(b.sent().len(), 1);
        assert!(!b.sent()[0].contains("from pgrdf_mcp.ledger"));
    }

    #[tokio::test]
    async fn a_ledger_that_has_gone_is_forgotten_and_the_list_is_asked_again_without_it() {
        let b = FakeBackend::new([
            Step::Value(Some(list_json(true, Value::Null))),
            Step::Value(Some(list_json(true, json!({})))),
            sql_error("42P01", "relation \"pgrdf_mcp.ledger\" does not exist"),
            Step::Value(Some(list_json(false, Value::Null))),
        ]);
        let e = emissions(&b, Posture::Full);
        e.list(&o()).await.unwrap();
        let after = e.list(&o()).await.unwrap();
        assert_eq!(after.states, None);
        assert!(!b.sent()[3].contains("from pgrdf_mcp.ledger"));
    }

    #[tokio::test]
    async fn a_graph_that_does_not_exist_gives_a_null_row() {
        let b = FakeBackend::new([value(r#"{"row":null,"ledger_exists":false,"state":null}"#)]);
        let r = emissions(&b, Posture::Full)
            .row("urn:nope", &o())
            .await
            .unwrap();
        assert_eq!(
            r,
            RowAnswer {
                row: None,
                state: None
            }
        );
        assert!(b.sent()[0].contains("pgrdf.graph_inventory('urn:nope'::text)"));
    }

    #[tokio::test]
    async fn the_sample_is_a_sparql_read_scoped_to_the_graph_capped_and_comes_back_as_triples() {
        let b = FakeBackend::new([value(r#"[{"s":"urn:s","p":"urn:p","o":"lit"}]"#)]);
        let t = emissions(&b, Posture::Full)
            .sample("urn:g", 10, &o())
            .await
            .unwrap();
        assert_eq!(
            t,
            vec![["urn:s".to_string(), "urn:p".to_string(), "lit".to_string()]]
        );
        let sql = &b.sent()[0];
        assert!(
            sql.contains("GRAPH <urn:g>") && sql.contains("LIMIT 10") && sql.contains("limit 10"),
            "{sql}"
        );
    }

    #[tokio::test]
    async fn top_classes_counts_instances_per_class_scoped_and_counts_come_back_as_numbers() {
        let b = FakeBackend::new([value(r#"[{"c":"urn:C","n":"12"},{"c":"urn:D","n":"3"}]"#)]);
        let s = emissions(&b, Posture::Full)
            .shape("urn:g", ShapePart::Classes, 5, &o())
            .await
            .unwrap();
        assert_eq!(s, vec![("urn:C".to_string(), 12), ("urn:D".to_string(), 3)]);
        assert!(b.sent()[0].contains("?s a ?c") && b.sent()[0].contains("GRAPH <urn:g>"));
    }

    #[tokio::test]
    async fn top_predicates_counts_triples_per_predicate() {
        let b = FakeBackend::new([value(r#"[{"p":"urn:p","n":"40"}]"#)]);
        let s = emissions(&b, Posture::Full)
            .shape("urn:g", ShapePart::Predicates, 5, &o())
            .await
            .unwrap();
        assert_eq!(s, vec![("urn:p".to_string(), 40)]);
        assert!(b.sent()[0].contains("GROUP BY ?p"));
    }

    #[tokio::test]
    async fn the_first_feed_read_passes_no_cursor() {
        let b = FakeBackend::new([value(
            r#"[{"complete_below":"900","next_page":null,"act_id":null,"graph_id":null,"graph_iri":null,"act":null}]"#,
        )]);
        let rows = emissions(&b, Posture::Full)
            .feed(None, None, 1, &o())
            .await
            .unwrap();
        assert_eq!(rows[0].complete_below, "900");
        let sql = &b.sent()[0];
        assert!(sql.contains("graph_act_feed(max_acts => 1)"), "{sql}");
    }

    #[tokio::test]
    async fn a_later_feed_read_passes_the_cursor_as_a_transaction_id_and_a_page_token_as_given() {
        let b = FakeBackend::new([value("[]")]);
        emissions(&b, Posture::Full)
            .feed(Some("900"), Some("p:2"), 1000, &o())
            .await
            .unwrap();
        let sql = &b.sent()[0];
        assert!(
            sql.contains("after => '900'::xid8, page => 'p:2', max_acts => 1000"),
            "{sql}"
        );
    }

    #[tokio::test]
    async fn the_cursor_leaves_the_database_as_text_so_no_digit_is_lost() {
        let b = FakeBackend::new([value("[]")]);
        emissions(&b, Posture::Full)
            .feed(None, None, 1, &o())
            .await
            .unwrap();
        assert!(b.sent()[0].contains("f.complete_below::text"));
    }

    #[tokio::test]
    async fn an_answer_of_the_wrong_shape_is_a_fault_that_says_so() {
        let b = FakeBackend::new([value(r#"{"role":1}"#)]);
        let f = emissions(&b, Posture::Full)
            .identity(&o())
            .await
            .unwrap_err();
        assert!(
            matches!(f, Failure::Db(DbError { code: None, .. })),
            "{f:?}"
        );
    }

    #[tokio::test]
    async fn a_graphs_acts_are_read_newest_first_through_graph_acts_by_id_below_a_cursor() {
        let b = FakeBackend::new([value(r#"[{"act_id":9,"act":"load","detail":{}}]"#)]);
        let rows = emissions(&b, Posture::Full)
            .acts(7, Some(12), 51, &o())
            .await
            .unwrap();
        assert_eq!(rows[0]["act_id"], json!(9));
        let sql = &b.sent()[0];
        for part in [
            "/* console:acts */",
            "pgrdf.graph_acts(7::bigint)",
            "where a.act_id < 12",
            "order by a.act_id desc limit 51",
        ] {
            assert!(sql.contains(part), "{part} missing from {sql}");
        }
        assert!(
            !sql.contains("_pgrdf_graph_acts"),
            "never the private table"
        );
    }

    #[tokio::test]
    async fn the_first_page_of_acts_has_no_cursor() {
        let b = FakeBackend::new([value("[]")]);
        emissions(&b, Posture::Full)
            .acts(7, None, 5, &o())
            .await
            .unwrap();
        assert!(!b.sent()[0].contains("act_id <"), "{}", b.sent()[0]);
    }

    #[tokio::test]
    async fn relations_are_one_statement_over_the_given_graphs_newest_per_kind_and_other_graph() {
        let b = FakeBackend::new([value(r#"[{"graph_id":7,"acts":[]}]"#)]);
        let rows = emissions(&b, Posture::Full)
            .relations(&[7, 8], &o())
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        let sql = &b.sent()[0];
        for part in [
            "/* console:relations */",
            "unnest('{7,8}'::bigint[])",
            "pgrdf.graph_acts(g.id)",
            "distinct on (a.act, coalesce(a.detail->>'shapes_graph_id', a.detail->>'from'))",
            "a.act in ('carve', 'copy', 'move') and a.detail ? 'from'",
            "limit 50",
        ] {
            assert!(sql.contains(part), "{part} missing from {sql}");
        }
    }

    #[tokio::test]
    async fn relations_of_no_graph_ask_nothing() {
        let b = FakeBackend::new([]);
        assert!(
            emissions(&b, Posture::Full)
                .relations(&[], &o())
                .await
                .unwrap()
                .is_empty()
        );
        assert!(b.sent().is_empty());
    }

    #[tokio::test]
    async fn the_class_map_is_three_sparql_reads_in_one_statement_scoped_and_capped() {
        let b = FakeBackend::new([value(
            &json!({
                "links": [{"c1": "urn:A", "p": "urn:p", "c2": "urn:B", "n": "7"},
                          {"c1": "urn:A", "p": "urn:q", "c2": "urn:A", "n": "2"},
                          {"c1": "urn:B", "p": "urn:q", "c2": "urn:A", "n": "1"}],
                "subclass": [{"c": "urn:A", "sup": "urn:B"}],
                "declared": [{"p": "urn:p", "d": "urn:A", "r": null},
                             {"p": "urn:p", "d": null, "r": "urn:B"},
                             {"p": "urn:r", "d": null, "r": "urn:C"}]
            })
            .to_string(),
        )]);
        let m = emissions(&b, Posture::Full)
            .class_map("urn:g", 2, &o())
            .await
            .unwrap();
        assert_eq!(
            m.links,
            vec![
                ("urn:A".into(), "urn:p".into(), "urn:B".into(), 7),
                ("urn:A".into(), "urn:q".into(), "urn:A".into(), 2)
            ]
        );
        assert_eq!(
            m.truncated,
            vec!["links".to_string()],
            "3 rows came for a cap of 2"
        );
        assert_eq!(m.subclass, vec![("urn:A".into(), "urn:B".into())]);
        assert_eq!(
            m.declared,
            vec![
                ("urn:p".into(), Some("urn:A".into()), Some("urn:B".into())),
                ("urn:r".into(), None, Some("urn:C".into()))
            ],
            "a domain and a range of one property pair up"
        );
        let sql = &b.sent()[0];
        assert_eq!(b.sent().len(), 1);
        for part in [
            "/* console:class-map */",
            "GRAPH <urn:g>",
            "?s a ?c1 . ?o a ?c2",
            "?p != <http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
            "?c1 != <http://www.w3.org/2002/07/owl#Thing>",
            "rdf-schema#subClassOf",
            "rdf-schema#domain",
            "LIMIT 3",
        ] {
            assert!(sql.contains(part), "{part} missing from {sql}");
        }
    }

    #[tokio::test]
    async fn the_shacl_capability_is_read_whole_from_the_engine() {
        let b = FakeBackend::new([value(r#"[{"feature":"class","kind":"component"}]"#)]);
        let rows = emissions(&b, Posture::Full)
            .shacl_capability(&o())
            .await
            .unwrap();
        assert_eq!(rows[0]["feature"], json!("class"));
        assert!(b.sent()[0].contains("pgrdf.shacl_capability()"));
    }

    #[tokio::test]
    async fn a_diff_summary_is_the_engines_by_graph_id() {
        let b = FakeBackend::new([value(r#"{"ground":{"added":1}}"#)]);
        let v = emissions(&b, Posture::Full)
            .diff_summary(3, 4, &o())
            .await
            .unwrap();
        assert_eq!(v["ground"]["added"], json!(1));
        assert!(b.sent()[0].contains("pgrdf.graph_diff_summary(3::bigint, 4::bigint)"));
    }

    #[tokio::test]
    async fn a_diff_page_is_graph_diff_in_its_own_order_cut_by_offset_and_limit() {
        let b = FakeBackend::new([value(
            r#"{"rows":[{"side":"+","subject":"<urn:s>","predicate":"<urn:p>","object":"<urn:o>","component":null}],"diff_max_rows":"5000000"}"#,
        )]);
        let f = DiffFilter {
            side: Some("+"),
            predicate: Some("urn:p'x".into()),
            class: None,
            components_only: false,
        };
        let page = emissions(&b, Posture::Full)
            .diff_rows(3, 4, &f, 400, 201, &o())
            .await
            .unwrap();
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.diff_max_rows.as_deref(), Some("5000000"));
        let sql = &b.sent()[0];
        for part in [
            "/* console:diff-rows */",
            "pgrdf.graph_diff(3::bigint, 4::bigint, '+', 'urn:p''x'::text, null::text)",
            "with ordinality",
            "order by g.n offset 400 limit 201",
            "current_setting('pgrdf.diff_max_rows', true)",
        ] {
            assert!(sql.contains(part), "{part} missing from {sql}");
        }
        assert!(!sql.contains("component is not null"), "{sql}");
    }

    #[tokio::test]
    async fn a_diff_page_of_blank_node_structures_filters_before_the_page_is_cut() {
        let b = FakeBackend::new([value(r#"{"rows":[],"diff_max_rows":"5000000"}"#)]);
        let f = DiffFilter {
            side: Some("-"),
            components_only: true,
            ..DiffFilter::default()
        };
        emissions(&b, Posture::Full)
            .diff_rows(3, 4, &f, 200, 201, &o())
            .await
            .unwrap();
        let sql = &b.sent()[0];
        let filter = sql
            .find("where g.component is not null")
            .unwrap_or_else(|| panic!("no component filter in {sql}"));
        let cut = sql.find("order by g.n offset 200 limit 201").unwrap();
        assert!(filter < cut, "the filter comes before offset/limit: {sql}");
        assert!(
            sql.contains("pgrdf.graph_diff(3::bigint, 4::bigint, '-', null::text, null::text)")
        );
    }

    #[tokio::test]
    async fn activity_is_graph_activity_with_each_graphs_name() {
        let b = FakeBackend::new([value(
            r#"[{"pid":4,"graph_id":7,"graph_iri":"urn:g","act":"load"}]"#,
        )]);
        let rows = emissions(&b, Posture::Full).activity(&o()).await.unwrap();
        assert_eq!(rows[0]["act"], json!("load"));
        let sql = &b.sent()[0];
        assert!(
            sql.contains("from pgrdf.graph_activity() a")
                && sql.contains("pgrdf.graph_iri(a.graph_id)"),
            "{sql}"
        );
    }

    #[tokio::test]
    async fn the_preview_validates_inside_a_read_only_transaction_and_reads_the_materialization_beside_it()
     {
        let b = FakeBackend::new([value(
            r#"{"materialization":"current","report":{},"read_only":"on"}"#,
        )]);
        let v = emissions(&b, Posture::Full)
            .validate_read_only(7, 8, "pgrdf", true, &o())
            .await
            .unwrap();
        assert_eq!(v["read_only"], json!("on"));
        let sql = &b.sent()[0];
        let ro = sql.find("set transaction read only;").expect("read only");
        let validate = sql
            .find("pgrdf.validate(7::bigint, 8::bigint, 'pgrdf', true)")
            .expect("validate");
        assert!(ro < validate, "read-only before the validation: {sql}");
        assert!(sql.contains("pgrdf.graph_inventory(7::bigint)"), "{sql}");
        assert!(
            sql.contains("current_setting('transaction_read_only')"),
            "{sql}"
        );
        assert_eq!(b.sent().len(), 1, "one batch: one transaction");
    }

    use crate::core::testing::Step;
}
