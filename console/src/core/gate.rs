//! The core: the rules that stand between a caller and the engine. It decides nothing
//! about data. It checks that this connection is the door it claims to be and that the
//! engine is new enough, asks the engine, and turns whatever happens into one of three
//! outcomes. It has no HTTP.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::config::{CoreConfig, Posture};
use super::door::RunOpts;
use super::engine::{Engine, ShapePart, Triple};
use super::outcome::{Failure, Outcome, PolicyRefusal, answer};
use super::toolkit::{Capability, Toolkit};

pub const CORE_NAME: &str = "pgrdf-web-console";
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");
/// The first engine that stores its counts and lists one graph by name.
pub const ENGINE_FLOOR: [u64; 3] = [0, 6, 42];

mod budget {
    pub const IDENTITY: u64 = 5_000;
    pub const LIST: u64 = 30_000;
    pub const ROW: u64 = 30_000;
    pub const SAMPLE: u64 = 100;
    pub const SHAPE: u64 = 30_000;
    pub const FEED: u64 = 5_000;
}
const SAMPLE_TRIPLES: u32 = 10;
/// A sampled term is shown, not stored: it is cut so that a sample is small whatever the graph holds.
const SAMPLE_TERM_CHARS: usize = 120;
const SHAPE_TOP: u32 = 5;
const FEED_PAGE: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CoreInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineInfo {
    pub version: String,
    pub build_id: String,
    pub extversion: Option<String>,
    pub citable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_citable: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RoleInfo {
    pub connected_as: String,
    pub expected: String,
    /// `confirmed` or `MISMATCH`.
    pub verdict: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FloorInfo {
    pub required: String,
    pub met: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Identity {
    pub door: String,
    pub posture: String,
    pub core: CoreInfo,
    pub engine: EngineInfo,
    pub postgres: String,
    pub role: RoleInfo,
    pub floor: FloorInfo,
}

/// What the graph list draws. The rest of a graph's row arrives with `row()`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ListRow {
    pub iri: String,
    pub asserted: i64,
    pub inferred: i64,
    pub state: String,
    pub materialization: String,
    pub locked: bool,
    pub change_seq: i64,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GraphList {
    pub totals: Value,
    pub graphs: Vec<ListRow>,
}

/// Names one set of triples while `verified` is true (pgRDF guide, "Stored counts").
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ContentKey {
    pub graph_id: i64,
    pub counts_scanned_at: Option<String>,
    pub change_seq: i64,
    pub verified: bool,
}

/// The engine's row, plus `state`, `key` and, when it applies, `source_sha256_covers`.
pub type GraphRow = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FeedAct {
    pub act_id: i64,
    pub graph_id: Option<i64>,
    pub graph_iri: Option<String>,
    pub act: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FeedRead {
    pub cursor: String,
    pub acts: Vec<FeedAct>,
}

pub struct Core {
    config: CoreConfig,
    engine: Arc<dyn Engine>,
    toolkit: Option<Arc<Toolkit>>,
    gate: Arc<Mutex<Option<Identity>>>,
    generation: Arc<AtomicU64>,
}

/// The content key of a row the core returned.
pub fn key_of(row: &GraphRow) -> Option<ContentKey> {
    serde_json::from_value(row.get("key")?.clone()).ok()
}

impl<'de> serde::Deserialize<'de> for ContentKey {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        struct K {
            graph_id: i64,
            counts_scanned_at: Option<String>,
            change_seq: i64,
            verified: bool,
        }
        let k = K::deserialize(d)?;
        Ok(ContentKey {
            graph_id: k.graph_id,
            counts_scanned_at: k.counts_scanned_at,
            change_seq: k.change_seq,
            verified: k.verified,
        })
    }
}

fn meets_floor(version: &str) -> bool {
    let parts: Vec<u64> = version
        .split('.')
        .take(3)
        .map(|p| {
            p.chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>()
        })
        .map_while(|d| d.parse().ok())
        .collect();
    if parts.len() < 3 {
        return false;
    }
    for i in 0..3 {
        if parts[i] != ENGINE_FLOOR[i] {
            return parts[i] > ENGINE_FLOOR[i];
        }
    }
    true
}

fn floor_text() -> String {
    ENGINE_FLOOR.map(|n| n.to_string()).join(".")
}

/// What SPARQL allows between < and >. A name outside it cannot be put in a query.
fn sparql_name(iri: &str) -> Result<(), Failure> {
    let ok = !iri.is_empty()
        && !iri.chars().any(|c| {
            (c as u32) <= 0x20 || matches!(c, '<' | '>' | '"' | '{' | '}' | '|' | '^' | '`' | '\\')
        });
    if ok {
        return Ok(());
    }
    Err(PolicyRefusal::new(
        "this graph name cannot be written in a SPARQL query: it is empty, or holds a space, a control character or one of < > \" { } | ^ ` \\",
        "invalid argument",
    )
    .cure("such a graph can still be listed and read by row; it cannot be sampled or summarised")
    .into())
}

fn cut(term: String) -> String {
    if term.chars().count() <= SAMPLE_TERM_CHARS {
        return term;
    }
    let mut t: String = term.chars().take(SAMPLE_TERM_CHARS - 1).collect();
    t.push('…');
    t
}

fn int(row: &Map<String, Value>, k: &str) -> i64 {
    row.get(k)
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
        .unwrap_or(0)
}
fn text(row: &Map<String, Value>, k: &str) -> Option<String> {
    row.get(k).and_then(Value::as_str).map(str::to_string)
}
fn flag(row: &Map<String, Value>, k: &str) -> bool {
    row.get(k).and_then(Value::as_bool).unwrap_or(false)
}

impl Core {
    pub fn new(config: CoreConfig, engine: Arc<dyn Engine>) -> Arc<Self> {
        Self::with_toolkit(config, engine, None)
    }

    pub fn with_toolkit(
        config: CoreConfig,
        engine: Arc<dyn Engine>,
        toolkit: Option<Arc<Toolkit>>,
    ) -> Arc<Self> {
        let core = Arc::new(Self {
            config,
            engine,
            toolkit,
            gate: Arc::default(),
            generation: Arc::default(),
        });
        // The verdict every read stands on is kept only for the connections it was read
        // under: a new backend may face another engine, so it voids the verdict.
        let (gate, generation, toolkit) = (
            core.gate.clone(),
            core.generation.clone(),
            core.toolkit.clone(),
        );
        core.engine.on_new_connection(Arc::new(move || {
            generation.fetch_add(1, Ordering::SeqCst);
            if let Some(k) = &toolkit {
                k.forget();
            }
            if let Ok(mut g) = gate.lock() {
                *g = None;
            }
        }));
        core
    }
    /// The registry: every capability, its arguments, and whether it is available on this door.
    pub fn capabilities(&self) -> Vec<Capability> {
        self.toolkit
            .as_ref()
            .map(|k| k.capabilities())
            .unwrap_or_default()
    }

    /// Runs one capability. Both faces, `/mcp` and `/api/`, reach the tools through this and
    /// nothing else. The tools pass the role gate but not the engine floor: they keep the
    /// baseline they had in pgrdf-mcp.
    pub async fn call(
        &self,
        name: &str,
        args: &Map<String, Value>,
        ct: &CancellationToken,
    ) -> Outcome<Value> {
        self.call_with(name, args, ct, None).await
    }

    /// As `call`, telling `progress` each step the tool reports.
    pub async fn call_with(
        &self,
        name: &str,
        args: &Map<String, Value>,
        ct: &CancellationToken,
        progress: Option<crate::core::toolkit::call::Progress>,
    ) -> Outcome<Value> {
        // Turned away before the tool ran, it still answers as a tool does (pgrdf-mcp's text).
        let Some(toolkit) = &self.toolkit else {
            return crate::core::toolkit::envelope(
                &PolicyRefusal::new(
                    format!("no capability is named '{name}'"),
                    "unknown capability",
                )
                .cure("this core was opened without its tools")
                .into(),
                self.door(),
            );
        };
        if let Err(f) = self.pass(ct, false).await {
            return crate::core::toolkit::envelope(&f, self.door());
        }
        toolkit.call_with(name, args, ct, progress).await
    }
    pub fn door(&self) -> &str {
        &self.config.door
    }
    pub fn posture(&self) -> Posture {
        self.config.posture
    }
    pub fn config(&self) -> &CoreConfig {
        &self.config
    }

    async fn read_identity(&self, ct: &CancellationToken) -> Result<Identity, Failure> {
        let e = self
            .engine
            .identity(&RunOpts::new(budget::IDENTITY, ct))
            .await?;
        let citable = e.build_id == format!("v{}", e.version)
            && e.extversion.as_deref() == Some(e.version.as_str());
        let not_citable = (!citable).then(|| {
            if e.build_id.contains("dirty") || e.build_id.contains("unknown") {
                "workstation build (the build id says so)".to_string()
            } else {
                "identity triple mismatch".to_string()
            }
        });
        Ok(Identity {
            door: self.config.door.clone(),
            posture: self.config.posture.as_str().into(),
            core: CoreInfo {
                name: CORE_NAME.into(),
                version: CORE_VERSION.into(),
            },
            floor: FloorInfo {
                required: floor_text(),
                met: meets_floor(&e.version),
            },
            engine: EngineInfo {
                version: e.version,
                build_id: e.build_id,
                extversion: e.extversion,
                citable,
                not_citable,
            },
            postgres: e.server_version,
            role: RoleInfo {
                verdict: if e.role == self.config.expected_role {
                    "confirmed"
                } else {
                    "MISMATCH"
                }
                .into(),
                connected_as: e.role,
                expected: self.config.expected_role.clone(),
            },
        })
    }

    /// `floor`: whether what follows needs the engine that stores its counts. The tools do not.
    pub async fn pass(&self, ct: &CancellationToken, floor: bool) -> Result<(), Failure> {
        let held = self.gate.lock().ok().and_then(|g| g.clone());
        let id = match held {
            Some(id) => id,
            None => {
                let before = self.generation.load(Ordering::SeqCst);
                let id = self.read_identity(ct).await?;
                if self.generation.load(Ordering::SeqCst) == before
                    && let Ok(mut g) = self.gate.lock()
                {
                    *g = Some(id.clone());
                }
                id
            }
        };
        if id.role.verdict == "MISMATCH" {
            return Err(PolicyRefusal::new(
                format!(
                    "refused: this connection is not this door's own role. Expected {}, connected as {}. The role name is the assertion that this is the right database: on the wrong one, nothing read is what it seems.",
                    id.role.expected, id.role.connected_as
                ),
                "bench assertion (current_user)",
            )
            .cure(format!("connect as {} (PGRDF_USER), or correct PGRDF_INSTANCE", id.role.expected))
            .into());
        }
        if floor && !id.floor.met {
            return Err(PolicyRefusal::new(
                format!(
                    "refused: this database runs pgRDF {}, and the graph list and the glance need {} or later, the first release that stores graph counts and lists one graph by name. The tools still run.",
                    id.engine.version,
                    floor_text()
                ),
                "engine floor",
            )
            .cure(format!("upgrade the pgRDF extension in this database to {} or later", floor_text()))
            .into());
        }
        Ok(())
    }

    fn state_of(
        &self,
        iri: &str,
        states: Option<&Map<String, Value>>,
        one: Option<&str>,
    ) -> String {
        if self.config.posture == Posture::ReadOnly {
            return "read-only".into();
        }
        one.or_else(|| states.and_then(|m| m.get(iri)).and_then(Value::as_str))
            .unwrap_or("untracked")
            .to_string()
    }

    pub async fn identity(&self, ct: &CancellationToken) -> Outcome<Identity> {
        answer(self.door(), self.read_identity(ct).await)
    }

    pub async fn list(&self, ct: &CancellationToken) -> Outcome<GraphList> {
        let r = async {
            self.pass(ct, true).await?;
            let l = self.engine.list(&RunOpts::new(budget::LIST, ct)).await?;
            let mut rows: Vec<ListRow> = l
                .graphs
                .iter()
                .map(|g| {
                    let iri = text(g, "iri").unwrap_or_default();
                    ListRow {
                        state: self.state_of(&iri, l.states.as_ref(), None),
                        iri,
                        asserted: int(g, "asserted"),
                        inferred: int(g, "inferred"),
                        materialization: text(g, "materialization").unwrap_or_default(),
                        locked: flag(g, "locked"),
                        change_seq: int(g, "change_seq"),
                        verified: flag(g, "counts_verified"),
                    }
                })
                .collect();
            rows.sort_by(|a, b| {
                b.asserted
                    .cmp(&a.asserted)
                    .then_with(|| a.iri.to_lowercase().cmp(&b.iri.to_lowercase()))
                    .then_with(|| a.iri.cmp(&b.iri))
            });
            Ok(GraphList {
                totals: l.totals,
                graphs: rows,
            })
        }
        .await;
        answer(self.door(), r)
    }

    pub async fn row(&self, iri: &str, ct: &CancellationToken) -> Outcome<GraphRow> {
        let r = async {
            if iri.is_empty() {
                return Err(PolicyRefusal::new("a graph name is required", "invalid argument").cure("pass the graph's IRI").into());
            }
            self.pass(ct, true).await?;
            let got = self.engine.row(iri, &RunOpts::new(budget::ROW, ct)).await?;
            let Some(mut row) = got.row else {
                return Err(PolicyRefusal::new(format!("unknown graph <{iri}>: the engine has no graph of that name"), "unknown graph")
                    .cure("check the IRI for typos and case. Two IRIs that differ only in case are two graphs")
                    .into());
            };
            let state = self.state_of(iri, None, got.state.as_deref());
            let loads = int(&row, "source_loads");
            let key = ContentKey {
                graph_id: int(&row, "graph_id"),
                counts_scanned_at: text(&row, "counts_scanned_at"),
                change_seq: int(&row, "change_seq"),
                verified: flag(&row, "counts_verified"),
            };
            row.insert("state".into(), json!(state));
            // The engine's source digest is of the last load only. Say so, so it is never read as the whole.
            if loads > 1 {
                row.insert("source_sha256_covers".into(), json!(format!("the last of {loads} loads only, not the whole graph")));
            }
            row.insert("key".into(), json!(key));
            Ok(row)
        }
        .await;
        answer(self.door(), r)
    }

    pub async fn sample(&self, iri: &str, ct: &CancellationToken) -> Outcome<Vec<Triple>> {
        let r = async {
            sparql_name(iri)?;
            self.pass(ct, true).await?;
            let triples = self
                .engine
                .sample(iri, SAMPLE_TRIPLES, &RunOpts::new(budget::SAMPLE, ct))
                .await?;
            Ok(triples
                .into_iter()
                .map(|[s, p, o]| [cut(s), cut(p), cut(o)])
                .collect())
        }
        .await;
        answer(self.door(), r)
    }

    pub async fn shape_part(
        &self,
        iri: &str,
        part: &str,
        ct: &CancellationToken,
    ) -> Outcome<Vec<(String, i64)>> {
        let r = async {
            sparql_name(iri)?;
            let Some(part) = ShapePart::parse(part) else {
                return Err(PolicyRefusal::new(
                    format!("a shape part is 'classes' or 'predicates', got '{part}'"),
                    "invalid argument",
                )
                .into());
            };
            self.pass(ct, true).await?;
            self.engine
                .shape(iri, part, SHAPE_TOP, &RunOpts::new(budget::SHAPE, ct))
                .await
        }
        .await;
        answer(self.door(), r)
    }

    /// One read of the change feed. `cursor` None asks only where the feed stands now.
    pub async fn feed(&self, cursor: Option<&str>, ct: &CancellationToken) -> Outcome<FeedRead> {
        let r = async {
            self.pass(ct, true).await?;
            let o = RunOpts::new(budget::FEED, ct);
            let Some(cursor) = cursor else {
                // Only where the feed stands now. The cursor is the same whatever the page
                // size, so one act is asked for and ignored, and the history is never read.
                let rows = self.engine.feed(None, None, 1, &o).await?;
                let cursor = rows
                    .first()
                    .map(|r| r.complete_below.clone())
                    .unwrap_or_default();
                return Ok(FeedRead {
                    cursor,
                    acts: vec![],
                });
            };
            let mut acts = vec![];
            let mut next = cursor.to_string();
            let mut page: Option<String> = None;
            loop {
                let rows = self
                    .engine
                    .feed(Some(cursor), page.as_deref(), FEED_PAGE, &o)
                    .await?;
                let Some(first) = rows.first() else { break };
                next = first.complete_below.clone(); // one read, one cursor: the same on every page
                for r in &rows {
                    if let Some(act_id) = r.act_id {
                        acts.push(FeedAct {
                            act_id,
                            graph_id: r.graph_id,
                            graph_iri: r.graph_iri.clone(),
                            act: r.act.clone(),
                        });
                    }
                }
                page = rows.last().and_then(|r| r.next_page.clone());
                if page.is_none() {
                    break;
                }
            }
            Ok(FeedRead { cursor: next, acts })
        }
        .await;
        answer(self.door(), r)
    }

    pub async fn close(&self) {
        self.engine.close().await;
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::core::config::{PgConfig, Posture};
    use crate::core::outcome::{DbError, Refusal};
    use crate::core::testing::{FakeEngine, feed_row, graph_row, identity};

    pub fn config(posture: Posture) -> CoreConfig {
        CoreConfig {
            instance: "test".into(),
            expected_role: "pgrdf_mcp__test".into(),
            door: "test.door".into(),
            posture,
            pool_reads: 4,
            pg: PgConfig {
                host: "h".into(),
                port: 1,
                database: "d".into(),
                user: "u".into(),
                password: None,
            },
        }
    }
    fn core(e: &FakeEngine) -> Arc<Core> {
        Core::new(config(Posture::Full), Arc::new(e.clone()))
    }
    fn ct() -> CancellationToken {
        CancellationToken::new()
    }
    fn ok<T: std::fmt::Debug>(o: Outcome<T>) -> T {
        match o {
            Outcome::Result { data, .. } => data,
            other => panic!("expected a result, got {other:?}"),
        }
    }
    fn refused<T: std::fmt::Debug>(o: Outcome<T>) -> Refusal {
        match o {
            Outcome::Refusal(r) => r,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn identity_names_the_door_the_posture_the_core_and_the_engine() {
        let id = ok(core(&FakeEngine::default()).identity(&ct()).await);
        assert_eq!(id.door, "test.door");
        assert_eq!(id.posture, "full");
        assert_eq!(
            id.core,
            CoreInfo {
                name: CORE_NAME.into(),
                version: CORE_VERSION.into()
            }
        );
        assert_eq!(id.engine.version, "0.6.44");
        assert!(id.engine.citable);
        assert_eq!(id.postgres, "18.7");
    }

    #[tokio::test]
    async fn an_identity_triple_that_is_not_equal_is_not_citable_and_says_why() {
        let e = FakeEngine::with(|s| {
            let mut i = identity("pgrdf_mcp__test", "0.6.44");
            i.build_id = "v0.6.44-dirty".into();
            s.identity = Ok(i);
        });
        let id = ok(core(&e).identity(&ct()).await);
        assert!(!id.engine.citable);
        assert_eq!(
            id.engine.not_citable.as_deref(),
            Some("workstation build (the build id says so)")
        );
        e.set(|s| {
            let mut i = identity("pgrdf_mcp__test", "0.6.44");
            i.extversion = Some("0.6.43".into());
            s.identity = Ok(i);
        });
        let id = ok(core(&e).identity(&ct()).await);
        assert_eq!(
            id.engine.not_citable.as_deref(),
            Some("identity triple mismatch")
        );
    }

    #[tokio::test]
    async fn identity_reports_whether_the_connection_is_the_door_and_whether_the_floor_is_met() {
        let e = FakeEngine::with(|s| s.identity = Ok(identity("someone_else", "0.6.41")));
        let id = ok(core(&e).identity(&ct()).await);
        assert_eq!(
            id.role,
            RoleInfo {
                connected_as: "someone_else".into(),
                expected: "pgrdf_mcp__test".into(),
                verdict: "MISMATCH".into()
            }
        );
        assert_eq!(
            id.floor,
            FloorInfo {
                required: "0.6.42".into(),
                met: false
            }
        );
        e.set(|s| s.identity = Ok(identity("pgrdf_mcp__test", "0.7.0")));
        assert!(ok(core(&e).identity(&ct()).await).floor.met);
    }

    #[tokio::test]
    async fn identity_is_read_from_the_engine_every_time_it_is_asked() {
        let e = FakeEngine::default();
        let c = core(&e);
        c.identity(&ct()).await;
        c.identity(&ct()).await;
        assert_eq!(e.calls(|c| c.identity), 2);
    }

    #[tokio::test]
    async fn on_the_wrong_role_every_read_is_refused_and_nothing_is_read() {
        let e = FakeEngine::with(|s| s.identity = Ok(identity("intruder", "0.6.44")));
        let r = refused(core(&e).list(&ct()).await);
        assert_eq!(r.policy.as_deref(), Some("bench assertion (current_user)"));
        assert_eq!(e.calls(|c| c.list), 0);
    }

    #[tokio::test]
    async fn below_the_engine_floor_every_read_is_refused_naming_both_versions() {
        let e = FakeEngine::with(|s| s.identity = Ok(identity("pgrdf_mcp__test", "0.6.41")));
        let r = refused(core(&e).row("urn:g", &ct()).await);
        assert_eq!(r.policy.as_deref(), Some("engine floor"));
        assert!(
            r.message.contains("0.6.41") && r.message.contains("0.6.42"),
            "{}",
            r.message
        );
        assert_eq!(e.calls(|c| c.row), 0);
    }

    #[tokio::test]
    async fn the_gate_is_read_once_and_reused_until_the_database_connection_is_new() {
        let e = FakeEngine::default();
        let c = core(&e);
        c.list(&ct()).await;
        c.list(&ct()).await;
        assert_eq!(e.calls(|c| c.identity), 1);
        e.connect_new();
        c.list(&ct()).await;
        assert_eq!(e.calls(|c| c.identity), 2);
    }

    #[tokio::test]
    async fn a_gate_that_could_not_be_read_is_not_remembered() {
        let e = FakeEngine::with(|s| {
            s.identity = Err(Failure::Db(DbError {
                code: None,
                message: "down".into(),
                ..Default::default()
            }))
        });
        let c = core(&e);
        assert!(matches!(c.list(&ct()).await, Outcome::Fault(_)));
        e.set(|s| s.identity = Ok(identity("pgrdf_mcp__test", "0.6.44")));
        assert!(c.list(&ct()).await.is_result());
    }

    #[tokio::test]
    async fn the_list_gives_the_totals_and_one_slim_row_per_graph_largest_first() {
        let e = FakeEngine::with(|s| {
            s.graphs = vec![
                graph_row(1, "urn:small", 3),
                graph_row(2, "urn:big", 900),
                graph_row(3, "urn:b", 3),
            ];
            s.states = Some(serde_json::from_value(json!({"urn:big": "validated"})).unwrap());
        });
        let l = ok(core(&e).list(&ct()).await);
        let names: Vec<&str> = l.graphs.iter().map(|g| g.iri.as_str()).collect();
        assert_eq!(names, ["urn:big", "urn:b", "urn:small"]);
        assert_eq!(l.graphs[0].state, "validated");
        assert_eq!(l.graphs[1].state, "untracked");
        assert_eq!(l.totals["scope"], json!("all"));
        let slim = serde_json::to_value(&l.graphs[0]).unwrap();
        assert_eq!(slim.as_object().unwrap().len(), 8, "{slim}");
    }

    #[tokio::test]
    async fn on_a_read_only_door_every_graph_state_is_read_only() {
        let e = FakeEngine::with(|s| s.graphs = vec![graph_row(1, "urn:g", 3)]);
        let c = Core::new(config(Posture::ReadOnly), Arc::new(e.clone()));
        assert_eq!(ok(c.list(&ct()).await).graphs[0].state, "read-only");
    }

    #[tokio::test]
    async fn an_engine_refusal_comes_back_with_its_sqlstate_and_a_lost_database_as_a_fault() {
        let e = FakeEngine::with(|s| {
            s.list_failure = Some(Failure::Db(DbError {
                code: Some("42501".into()),
                message: "denied".into(),
                ..Default::default()
            }))
        });
        assert_eq!(
            refused(core(&e).list(&ct()).await).sqlstate.as_deref(),
            Some("42501")
        );
        e.set(|s| {
            s.list_failure = Some(Failure::Db(DbError {
                code: None,
                message: "gone".into(),
                ..Default::default()
            }))
        });
        assert!(core(&e).list(&ct()).await.unreachable());
    }

    #[tokio::test]
    async fn a_row_carries_its_state_and_content_key_and_a_partial_source_digest_says_so() {
        let e = FakeEngine::with(|s| {
            let mut g = graph_row(7, "urn:g", 10);
            g.insert("source_loads".into(), json!(6));
            g.insert("change_seq".into(), json!(3));
            s.graphs = vec![g];
        });
        let r = ok(core(&e).row("urn:g", &ct()).await);
        assert_eq!(r["state"], json!("untracked"));
        assert_eq!(
            r["source_sha256_covers"],
            json!("the last of 6 loads only, not the whole graph")
        );
        assert_eq!(
            key_of(&r).unwrap(),
            ContentKey {
                graph_id: 7,
                counts_scanned_at: Some("2026-11-30T10:00:00Z".into()),
                change_seq: 3,
                verified: true
            }
        );
        assert_eq!(
            r["owner"],
            json!("pgrdf"),
            "every column of the engine's row is kept"
        );
    }

    #[tokio::test]
    async fn a_graph_that_does_not_exist_is_refused_by_name() {
        let r = refused(core(&FakeEngine::default()).row("urn:nope", &ct()).await);
        assert_eq!(r.policy.as_deref(), Some("unknown graph"));
        assert!(r.message.contains("<urn:nope>"));
    }

    #[tokio::test]
    async fn an_empty_graph_name_is_refused_before_the_database_is_asked() {
        let e = FakeEngine::default();
        assert_eq!(
            refused(core(&e).row("", &ct()).await).policy.as_deref(),
            Some("invalid argument")
        );
        assert_eq!(e.calls(|c| c.identity), 0);
    }

    #[tokio::test]
    async fn the_sample_is_at_most_10_triples_on_a_budget_of_100_ms() {
        let e = FakeEngine::with(|s| s.sample = Ok(vec![["s".into(), "p".into(), "o".into()]]));
        let t = ok(core(&e).sample("urn:g", &ct()).await);
        assert_eq!(t.len(), 1);
        assert_eq!(e.calls(|c| c.sample.clone()), vec![(10, 100)]);
    }

    #[tokio::test]
    async fn a_long_term_in_the_sample_is_cut() {
        let long = "x".repeat(500);
        let e = FakeEngine::with(|s| s.sample = Ok(vec![[long.clone(), "p".into(), "o".into()]]));
        let t = ok(core(&e).sample("urn:g", &ct()).await);
        assert_eq!(t[0][0].chars().count(), 120);
        assert!(t[0][0].ends_with('…'));
    }

    #[tokio::test]
    async fn a_sample_that_does_not_answer_inside_its_budget_is_a_call_budget_refusal() {
        let e = FakeEngine::with(|s| s.sample_delay = Some(Duration::from_millis(500)));
        assert_eq!(
            refused(core(&e).sample("urn:g", &ct()).await)
                .policy
                .as_deref(),
            Some("call budget")
        );
    }

    #[tokio::test]
    async fn a_graph_name_that_cannot_be_written_in_sparql_is_refused_for_sample_and_shape() {
        let c = core(&FakeEngine::default());
        for bad in ["urn:a b", "urn:<x>", "urn:\"q\"", "urn:{x}", ""] {
            assert_eq!(
                refused(c.sample(bad, &ct()).await).policy.as_deref(),
                Some("invalid argument"),
                "{bad}"
            );
            assert_eq!(
                refused(c.shape_part(bad, "classes", &ct()).await)
                    .policy
                    .as_deref(),
                Some("invalid argument"),
                "{bad}"
            );
        }
    }

    #[tokio::test]
    async fn a_shape_part_is_the_top_5_terms_with_their_counts() {
        let e = FakeEngine::with(|s| {
            s.shape
                .insert(ShapePart::Predicates, vec![("urn:p".into(), 9)]);
        });
        assert_eq!(
            ok(core(&e).shape_part("urn:g", "predicates", &ct()).await),
            vec![("urn:p".to_string(), 9)]
        );
        assert_eq!(
            e.calls(|c| c.shape.clone()),
            vec![("urn:g".to_string(), ShapePart::Predicates, 5)]
        );
    }

    #[tokio::test]
    async fn a_shape_part_other_than_classes_or_predicates_is_refused() {
        assert_eq!(
            refused(
                core(&FakeEngine::default())
                    .shape_part("urn:g", "colours", &ct())
                    .await
            )
            .policy
            .as_deref(),
            Some("invalid argument")
        );
    }

    #[tokio::test]
    async fn cancelling_a_shape_computation_ends_it_as_cancelled() {
        let e = FakeEngine::with(|s| s.shape_hangs = true);
        let c = core(&e);
        let token = ct();
        let t2 = token.clone();
        let run = tokio::spawn(async move { c.shape_part("urn:g", "classes", &t2).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        token.cancel();
        assert_eq!(
            refused(run.await.unwrap()).policy.as_deref(),
            Some("cancelled")
        );
    }

    #[tokio::test]
    async fn the_first_feed_read_asks_for_one_act_and_returns_the_cursor_with_no_acts() {
        let e = FakeEngine::with(|s| {
            s.feed
                .push_back(Ok(vec![feed_row("900", Some((5, "urn:old")), None)]))
        });
        let f = ok(core(&e).feed(None, &ct()).await);
        assert_eq!(
            f,
            FeedRead {
                cursor: "900".into(),
                acts: vec![]
            }
        );
        assert_eq!(e.calls(|c| c.feed.clone()), vec![(None, None, 1)]);
    }

    #[tokio::test]
    async fn a_later_feed_read_follows_every_page_before_it_gives_the_cursor_back() {
        let e = FakeEngine::with(|s| {
            s.feed.push_back(Ok(vec![
                feed_row("950", Some((7, "urn:a")), None),
                feed_row("950", Some((8, "urn:b")), Some("p2")),
            ]));
            s.feed
                .push_back(Ok(vec![feed_row("950", Some((9, "urn:c")), None)]));
        });
        let f = ok(core(&e).feed(Some("900"), &ct()).await);
        assert_eq!(f.cursor, "950");
        assert_eq!(
            f.acts.iter().map(|a| a.act_id).collect::<Vec<_>>(),
            [7, 8, 9]
        );
        assert_eq!(
            e.calls(|c| c.feed.clone()),
            vec![
                (Some("900".into()), None, 1000),
                (Some("900".into()), Some("p2".into()), 1000)
            ]
        );
    }

    #[tokio::test]
    async fn a_feed_read_with_nothing_new_returns_the_cursor_and_no_acts() {
        let e = FakeEngine::with(|s| s.feed.push_back(Ok(vec![feed_row("900", None, None)])));
        assert_eq!(
            ok(core(&e).feed(Some("900"), &ct()).await),
            FeedRead {
                cursor: "900".into(),
                acts: vec![]
            }
        );
    }

    fn toolkit(
        steps: Vec<crate::core::testing::Step>,
    ) -> (
        Arc<crate::core::toolkit::Toolkit>,
        crate::core::testing::FakeBackend,
    ) {
        use crate::core::toolkit::tests::{env, opening, tools};
        let mut all = opening("pgrdf_mcp__bench");
        all.extend(steps);
        let b = crate::core::testing::FakeBackend::new(all);
        (
            crate::core::toolkit::Toolkit::new(Arc::new(b.clone()), env(Posture::Full), tools()),
            b,
        )
    }

    #[tokio::test]
    async fn the_core_lists_the_capabilities_of_its_toolkit() {
        let (k, _) = toolkit(vec![]);
        let c = Core::with_toolkit(
            config(Posture::Full),
            Arc::new(FakeEngine::default()),
            Some(k),
        );
        assert_eq!(c.capabilities().len(), 4);
    }

    #[tokio::test]
    async fn a_call_goes_to_the_toolkit_with_its_name_and_arguments() {
        let (k, b) = toolkit(vec![crate::core::testing::value("\"hi\"")]);
        let c = Core::with_toolkit(
            config(Posture::Full),
            Arc::new(FakeEngine::default()),
            Some(k),
        );
        let args = serde_json::from_value(json!({"text": "hi"})).unwrap();
        assert_eq!(ok(c.call("echo", &args, &ct()).await)["echo"], json!("hi"));
        assert!(b.sent().last().unwrap().contains("'hi'"));
    }

    #[tokio::test]
    async fn a_call_passes_the_same_gate_the_wrong_role_never_reaches_a_tool() {
        let (k, b) = toolkit(vec![]);
        let e = FakeEngine::with(|s| s.identity = Ok(identity("intruder", "0.6.44")));
        let c = Core::with_toolkit(config(Posture::Full), Arc::new(e), Some(k));
        let r = refused(c.call("two", &Map::new(), &ct()).await);
        assert_eq!(r.policy.as_deref(), Some("bench assertion (current_user)"));
        assert!(b.sent().is_empty());
    }

    #[tokio::test]
    async fn the_engine_floor_does_not_apply_to_the_tools() {
        let (k, _) = toolkit(vec![
            crate::core::testing::value("1"),
            crate::core::testing::value("2"),
        ]);
        let e = FakeEngine::with(|s| s.identity = Ok(identity("pgrdf_mcp__test", "0.6.34")));
        let c = Core::with_toolkit(config(Posture::Full), Arc::new(e), Some(k));
        assert!(c.call("two", &Map::new(), &ct()).await.is_result());
    }

    #[tokio::test]
    async fn a_new_database_connection_makes_the_toolkit_forget_the_old_one() {
        let (k, b) = toolkit(vec![
            crate::core::testing::value("1"),
            crate::core::testing::value("2"),
            crate::core::testing::value("\"pgrdf_mcp__bench\""),
            crate::core::testing::value("true"),
            crate::core::testing::value("0"),
            crate::core::testing::value("1"),
            crate::core::testing::value("2"),
        ]);
        let e = FakeEngine::default();
        let c = Core::with_toolkit(config(Posture::Full), Arc::new(e.clone()), Some(k));
        c.call("two", &Map::new(), &ct()).await;
        e.connect_new();
        c.call("two", &Map::new(), &ct()).await;
        assert_eq!(
            b.sent()
                .iter()
                .filter(|s| s.contains("current_user"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn a_core_with_no_toolkit_lists_nothing_and_refuses_every_call() {
        let c = core(&FakeEngine::default());
        assert!(c.capabilities().is_empty());
        assert_eq!(
            refused(c.call("query", &Map::new(), &ct()).await)
                .policy
                .as_deref(),
            Some("unknown capability")
        );
    }

    #[tokio::test]
    async fn close_closes_the_engine() {
        let e = FakeEngine::default();
        core(&e).close().await;
        assert_eq!(e.calls(|c| c.closed), 1);
    }
}
