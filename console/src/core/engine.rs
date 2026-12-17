//! What the core asks of the database, as typed reads. `emissions` implements this with SQL
//! against pgRDF's stable surface; nothing else in the crate holds SQL.

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::door::RunOpts;
use super::outcome::Failure;

pub type ReadOpts = RunOpts;
/// One row of pgRDF's graph inventory, as the engine sent it (0.6.42 columns and any later).
pub type Row = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct EngineIdentity {
    pub role: String,
    pub version: String,
    pub build_id: String,
    pub extversion: Option<String>,
    pub server_version: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ListAnswer {
    pub totals: Value,
    pub graphs: Vec<Row>,
    /// The lifecycle ledger by graph IRI, or None where there is no ledger to read.
    pub states: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RowAnswer {
    /// None for a graph that does not exist.
    pub row: Option<Row>,
    pub state: Option<String>,
}

pub type Triple = [String; 3];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ShapePart {
    Classes,
    Predicates,
}

impl ShapePart {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "classes" => Some(ShapePart::Classes),
            "predicates" => Some(ShapePart::Predicates),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            ShapePart::Classes => "classes",
            ShapePart::Predicates => "predicates",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct FeedRow {
    pub complete_below: String,
    pub next_page: Option<String>,
    pub act_id: Option<i64>,
    pub graph_id: Option<i64>,
    pub graph_iri: Option<String>,
    pub act: Option<String>,
}

/// The class map of one graph: what links to what, the declared hierarchy, and the declared
/// domain and range of properties. Each list is capped; `truncated` says which ran over.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ClassMap {
    /// `[from class, predicate, to class, triples]`, largest first.
    pub links: Vec<(String, String, String, i64)>,
    /// `[class, super class]`.
    pub subclass: Vec<(String, String)>,
    /// `[property, domain, range]`; a property with only one of the two has null for the other.
    pub declared: Vec<(String, Option<String>, Option<String>)>,
    pub truncated: Vec<String>,
}

#[async_trait]
pub trait Engine: Send + Sync {
    async fn identity(&self, o: &ReadOpts) -> Result<EngineIdentity, Failure>;
    async fn list(&self, o: &ReadOpts) -> Result<ListAnswer, Failure>;
    /// A graph not listed to the role is an engine refusal.
    async fn row(&self, iri: &str, o: &ReadOpts) -> Result<RowAnswer, Failure>;
    async fn sample(&self, iri: &str, limit: u32, o: &ReadOpts) -> Result<Vec<Triple>, Failure>;
    async fn shape(
        &self,
        iri: &str,
        part: ShapePart,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<Vec<(String, i64)>, Failure>;
    async fn feed(
        &self,
        after: Option<&str>,
        page: Option<&str>,
        max_acts: u32,
        o: &ReadOpts,
    ) -> Result<Vec<FeedRow>, Failure>;
    /// The act record of one graph, newest first: at most `max` acts whose id is below `before`.
    async fn acts(
        &self,
        graph_id: i64,
        before: Option<i64>,
        max: u32,
        o: &ReadOpts,
    ) -> Result<Vec<Row>, Failure>;
    /// For each graph: its latest `validate` act per shapes graph and its latest
    /// `carve`/`copy`/`move` act per source graph, newest first.
    async fn relations(&self, graph_ids: &[i64], o: &ReadOpts) -> Result<Vec<Row>, Failure>;
    async fn class_map(&self, iri: &str, limit: u32, o: &ReadOpts) -> Result<ClassMap, Failure>;
    async fn shacl_capability(&self, o: &ReadOpts) -> Result<Vec<Row>, Failure>;
    async fn diff_summary(&self, a: i64, b: i64, o: &ReadOpts) -> Result<Value, Failure>;
    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>);
    async fn close(&self);
}
