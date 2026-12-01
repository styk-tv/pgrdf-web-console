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
    Engine, EngineIdentity, FeedRow, ListAnswer, ReadOpts, Row, RowAnswer, ShapePart, Triple,
};
use super::outcome::{DbError, Failure};

// The lifecycle ledger is this project's own table, in its own schema. It exists only
// after the first write through a full-posture door, so a read never assumes it and
// never creates it.
const LEDGER: &str = "pgrdf_mcp.ledger";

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

    use crate::core::testing::Step;
}
