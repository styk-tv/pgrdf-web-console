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
use super::engine::{ClassMap, DiffFilter, Engine, FieldCount, Row, ShapePart, Triple};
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
    pub const ACTS: u64 = 10_000;
    pub const RELATIONS: u64 = 30_000;
    pub const CLASS_MAP: u64 = 30_000;
    pub const FIELDS: u64 = 30_000;
    pub const CAPABILITY: u64 = 5_000;
    pub const DIFF: u64 = 60_000;
    pub const ACTIVITY: u64 = 2_000;
    pub const VALIDATE: u64 = 120_000;
}
const SAMPLE_TRIPLES: u32 = 10;
/// A sampled term is shown, not stored: it is cut so that a sample is small whatever the graph holds.
const SAMPLE_TERM_CHARS: usize = 120;
/// How many classes or predicates a summary part lists unless asked for more.
pub const SHAPE_TOP: u32 = 5;
/// The most a summary part may be asked for.
pub const SHAPE_TOP_MAX: u32 = 200;
const FEED_PAGE: u32 = 1000;
/// The most acts one page of a graph's history holds, and how many it holds unless asked.
pub const ACTS_MAX: u32 = 200;
pub const ACTS_DEFAULT: u32 = 50;
/// An act's detail is shown whole up to this many bytes of JSON, and replaced by a note above.
const ACT_DETAIL_BYTES: usize = 4096;
/// The class map's links, largest first.
pub const CLASS_MAP_LINKS: u32 = 200;
/// How many fields of a type are profiled unless asked for more (at most [`SHAPE_TOP_MAX`]).
pub const FIELDS_TOP: u32 = 60;
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/// The records of one type in one graph, and the fields they use, most-used first.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FieldProfile {
    /// How many records the graph holds of the type (subjects typed with it).
    pub records: i64,
    pub fields: Vec<FieldCount>,
}
/// The most predicates and classes a diff summary lists, largest change first.
pub const DIFF_LIST_MAX: usize = 500;
/// Rows of a diff per page.
pub const DIFF_PAGE_ROWS: u32 = 200;
/// pgRDF's default `diff_max_rows` (LIB 0.6.44 §10): a diff larger than this is refused by the
/// engine with 54000, so no page starts beyond it.
pub const DIFF_MAX_ROWS_DEFAULT: u64 = 5_000_000;
pub const DIFF_MAX_PAGE: u64 = DIFF_MAX_ROWS_DEFAULT / DIFF_PAGE_ROWS as u64 - 1;
/// A term of a diff row is shown whole up to this many characters, then cut.
const DIFF_TERM_CHARS: usize = 2048;
/// The validation modes pgRDF 0.6.44 offers.
pub const VALIDATE_MODES: [&str; 3] = ["native", "sparql", "pgrdf"];
/// The most validation results a preview sends; the count says how many there were.
pub const PREVIEW_RESULTS_MAX: usize = 500;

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

/// One page of a graph's act record, newest first.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ActsPage {
    pub iri: String,
    pub graph_id: i64,
    pub max: u32,
    pub acts: Vec<Value>,
    /// Pass as `after` for the next, older page. None: this page reaches the first act.
    pub next: Option<i64>,
}

/// What the inventory says of one graph's act record: its newest act.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ActHead {
    pub graph_id: i64,
    pub iri: String,
    pub last_act_id: Option<i64>,
}

/// Which page of a diff, narrowed how.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct DiffRowsAsk {
    /// `added`, `removed`, or None for both.
    pub side: Option<String>,
    pub predicate: Option<String>,
    pub class: Option<String>,
    /// Only the rows inside blank-node structures (`component=only`).
    pub components_only: bool,
    pub page: u64,
}

/// One page of the triples that differ between two graphs.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DiffRowsPage {
    pub a_iri: String,
    pub b_iri: String,
    /// `added` (only in b), `removed` (only in a), or None for both.
    pub side: Option<String>,
    pub predicate: Option<String>,
    pub class: Option<String>,
    /// `only` when the rows are only those inside blank-node structures; None for all rows.
    pub component: Option<&'static str>,
    pub page: u64,
    pub page_rows: u32,
    pub rows: Vec<Value>,
    /// The next page, when there is more.
    pub next_page: Option<u64>,
    pub diff_max_rows: Option<u64>,
}

/// One graph's relations to other graphs, as its act record holds them.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GraphRelations {
    pub graph_id: i64,
    /// The newest validation of this graph, against whatever shapes graph.
    pub verdict: Option<Value>,
    /// Newest first: one per kind (`validated`, `carved`, `copied`, `moved`) and other graph.
    pub relations: Vec<Value>,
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
/// Whether `iri` can be written between `<` and `>` in a SPARQL query.
fn sparql_safe(iri: &str) -> bool {
    !iri.is_empty()
        && !iri.chars().any(|c| {
            (c as u32) <= 0x20 || matches!(c, '<' | '>' | '"' | '{' | '}' | '|' | '^' | '`' | '\\')
        })
}

/// A type named in a read must be writable in SPARQL, like a graph's name.
fn sparql_type(class: &str) -> Result<(), Failure> {
    if sparql_safe(class) {
        return Ok(());
    }
    Err(PolicyRefusal::new(
        "this type name cannot be written in a SPARQL query: it is empty, or holds a space, a control character or one of < > \" { } | ^ ` \\",
        "invalid argument",
    )
    .into())
}

fn sparql_name(iri: &str) -> Result<(), Failure> {
    if sparql_safe(iri) {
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

fn int_of(v: Option<&Value>) -> Option<i64> {
    v.and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    })
}

/// An act as the history shows it: what was done, when, who PostgreSQL verified, who the
/// client said it was, and what the engine recorded about it.
fn shown_act(r: &Row) -> Value {
    let pick = |keys: &[&str]| {
        Value::Object(
            keys.iter()
                .map(|k| (k.to_string(), r.get(*k).cloned().unwrap_or(Value::Null)))
                .collect(),
        )
    };
    let detail = r.get("detail").cloned().unwrap_or(Value::Null);
    let bytes = serde_json::to_vec(&detail).map(|v| v.len()).unwrap_or(0);
    let detail = if bytes > ACT_DETAIL_BYTES {
        json!({"_cut": format!("this act's detail is {bytes} bytes of JSON, over the {ACT_DETAIL_BYTES} shown here")})
    } else {
        detail
    };
    json!({
        "act_id": r.get("act_id"),
        "act": r.get("act"),
        "at": r.get("at"),
        "verified": pick(&["session_role", "acting_role"]),
        "declared": pick(&["application_name", "requester", "workspace", "agent", "thread", "on_behalf_of", "harness"]),
        "detail": detail,
    })
}

/// A `validate`, `carve`, `copy` or `move` act as a relation to another graph.
fn relation_of(r: &Row) -> Option<Value> {
    let act = r.get("act").and_then(Value::as_str)?;
    let d = r
        .get("detail")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let get = |k: &str| d.get(k).cloned().unwrap_or(Value::Null);
    let (kind, other) = match act {
        "validate" => ("validated", int_of(d.get("shapes_graph_id"))),
        "carve" => ("carved", int_of(d.get("from"))),
        "copy" => ("copied", int_of(d.get("from"))),
        "move" => ("moved", int_of(d.get("from"))),
        _ => return None,
    };
    let mut v = json!({
        "kind": kind,
        "other_id": other,
        "act_id": r.get("act_id"),
        "at": r.get("at"),
        "acting_role": r.get("acting_role"),
        "application_name": r.get("application_name"),
        "agent": r.get("agent"),
        "harness": r.get("harness"),
    });
    let m = v.as_object_mut().expect("an object");
    if kind == "validated" {
        let conforms = d.get("conforms").and_then(Value::as_bool);
        m.insert(
            "state".into(),
            json!(match conforms {
                Some(true) => "ok",
                Some(false) => "bad",
                None => "unknown",
            }),
        );
        for k in [
            "conforms",
            "results",
            "mode",
            "materialization",
            "shapes_digest",
        ] {
            m.insert(k.into(), get(k));
        }
        // The name the shapes graph had when it was judged against; the server adds today's.
        m.insert("shapes_graph_iri_then".into(), get("shapes_graph_iri"));
    } else {
        for k in ["by", "predicate", "hops", "rows", "rows_read", "boundary"] {
            if d.contains_key(k) {
                m.insert(k.into(), get(k));
            }
        }
    }
    Some(v)
}

/// A term cut to `DIFF_TERM_CHARS`, and whether it was.
fn cut_term(v: Option<&Value>) -> (Value, bool) {
    match v.and_then(Value::as_str) {
        Some(t) if t.chars().count() > DIFF_TERM_CHARS => {
            let mut c: String = t.chars().take(DIFF_TERM_CHARS - 1).collect();
            c.push('…');
            (json!(c), true)
        }
        _ => (v.cloned().unwrap_or(Value::Null), false),
    }
}

/// A row of `graph_diff` as the UI reads it: the side by name, long terms cut.
fn shown_diff_row(r: &Row) -> Value {
    let side = match r.get("side").and_then(Value::as_str) {
        Some("+") => "added",
        Some("-") => "removed",
        _ => "unknown",
    };
    let (s, cs) = cut_term(r.get("subject"));
    let (p, cp) = cut_term(r.get("predicate"));
    let (o, co) = cut_term(r.get("object"));
    let mut v = json!({"side": side, "subject": s, "predicate": p, "object": o,
                       "component": r.get("component").cloned().unwrap_or(Value::Null)});
    if cs || cp || co {
        v["cut"] = json!(true);
    }
    v
}

/// An activity row as the UI reads it: the act, the graph, who PostgreSQL verified and who
/// the client said it was.
fn shown_activity(r: &Row) -> Value {
    let pick = |keys: &[&str]| {
        Value::Object(
            keys.iter()
                .map(|k| (k.to_string(), r.get(*k).cloned().unwrap_or(Value::Null)))
                .collect(),
        )
    };
    json!({
        "pid": r.get("pid"),
        "graph_id": r.get("graph_id"),
        "graph_iri": r.get("graph_iri"),
        "act": r.get("act"),
        "started": r.get("started"),
        "part": r.get("part"),
        "verified": pick(&["session_role", "acting_role"]),
        "declared": pick(&["application_name", "requester", "workspace", "agent", "thread", "on_behalf_of", "harness"]),
    })
}

/// Largest change first, at most `DIFF_LIST_MAX`, saying how many were left out.
fn cap_diff_list(v: &mut Value, key: &str) {
    let Some(list) = v.get_mut(key).and_then(Value::as_array_mut) else {
        return;
    };
    let size =
        |e: &Value| int_of(e.get("removed")).unwrap_or(0) + int_of(e.get("added")).unwrap_or(0);
    list.sort_by_key(|e| std::cmp::Reverse(size(e)));
    let omitted = list.len().saturating_sub(DIFF_LIST_MAX);
    list.truncate(DIFF_LIST_MAX);
    v[format!("{key}_omitted")] = json!(omitted);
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
        self.call_as(name, args, ct, progress, None).await
    }

    /// As `call_with`, on behalf of `agent` (with logins on, the token's subject). A tool
    /// that writes declares it to the engine, which records it on the act.
    pub async fn call_as(
        &self,
        name: &str,
        args: &Map<String, Value>,
        ct: &CancellationToken,
        progress: Option<crate::core::toolkit::call::Progress>,
        agent: Option<String>,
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
        toolkit.call_as(name, args, ct, progress, agent).await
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
        answer(self.door(), self.row_inner(iri, ct).await)
    }

    async fn row_inner(&self, iri: &str, ct: &CancellationToken) -> Result<GraphRow, Failure> {
        {
            if iri.is_empty() {
                return Err(
                    PolicyRefusal::new("a graph name is required", "invalid argument")
                        .cure("pass the graph's IRI")
                        .into(),
                );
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
                row.insert(
                    "source_sha256_covers".into(),
                    json!(format!(
                        "the last of {loads} loads only, not the whole graph"
                    )),
                );
            }
            row.insert("key".into(), json!(key));
            Ok(row)
        }
    }

    /// The graph's id, from its inventory row. A graph the engine does not list is refused.
    async fn graph_id_of(&self, iri: &str, ct: &CancellationToken) -> Result<i64, Failure> {
        let row = self.row_inner(iri, ct).await?;
        Ok(int(&row, "graph_id"))
    }

    /// One page of a graph's act record, newest first: at most `max` acts older than `after`.
    pub async fn acts(
        &self,
        iri: &str,
        after: Option<i64>,
        max: u32,
        ct: &CancellationToken,
    ) -> Outcome<ActsPage> {
        let r = async {
            if max == 0 || max > ACTS_MAX {
                return Err(PolicyRefusal::new(
                    format!("max is how many acts one page holds, from 1 to {ACTS_MAX}, got {max}"),
                    "invalid argument",
                )
                .into());
            }
            let graph_id = self.graph_id_of(iri, ct).await?;
            let mut rows = self
                .engine
                .acts(graph_id, after, max + 1, &RunOpts::new(budget::ACTS, ct))
                .await?;
            let more = rows.len() > max as usize;
            rows.truncate(max as usize);
            let next = more
                .then(|| rows.last().and_then(|r| int_of(r.get("act_id"))))
                .flatten();
            Ok(ActsPage {
                iri: iri.to_string(),
                graph_id,
                max,
                acts: rows.iter().map(shown_act).collect(),
                next,
            })
        }
        .await;
        answer(self.door(), r)
    }

    /// Every listed graph with the id of its newest act, from the inventory.
    pub async fn act_heads(&self, ct: &CancellationToken) -> Outcome<Vec<ActHead>> {
        let r = async {
            self.pass(ct, true).await?;
            let l = self.engine.list(&RunOpts::new(budget::LIST, ct)).await?;
            Ok(l.graphs
                .iter()
                .map(|g| ActHead {
                    graph_id: int(g, "graph_id"),
                    iri: text(g, "iri").unwrap_or_default(),
                    last_act_id: int_of(g.get("last_act_id")),
                })
                .collect())
        }
        .await;
        answer(self.door(), r)
    }

    /// The relations of these graphs to others, read from their act records.
    pub async fn relations(
        &self,
        graph_ids: &[i64],
        ct: &CancellationToken,
    ) -> Outcome<Vec<GraphRelations>> {
        let r = async {
            self.pass(ct, true).await?;
            let rows = self
                .engine
                .relations(graph_ids, &RunOpts::new(budget::RELATIONS, ct))
                .await?;
            Ok(rows
                .iter()
                .map(|g| {
                    let acts = g
                        .get("acts")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let relations: Vec<Value> = acts
                        .iter()
                        .filter_map(Value::as_object)
                        .filter_map(relation_of)
                        .collect();
                    // The LED's answer, short: who judged and with what is in the relation itself.
                    let verdict = relations
                        .iter()
                        .find(|r| r["kind"] == "validated")
                        .map(|r| {
                            let keep = [
                                "state",
                                "conforms",
                                "results",
                                "mode",
                                "materialization",
                                "other_id",
                                "act_id",
                                "at",
                            ];
                            Value::Object(
                                keep.iter()
                                    .map(|k| (k.to_string(), r[*k].clone()))
                                    .collect(),
                            )
                        });
                    GraphRelations {
                        graph_id: int(g, "graph_id"),
                        verdict,
                        relations,
                    }
                })
                .collect())
        }
        .await;
        answer(self.door(), r)
    }

    /// What links to what among the graph's classes, with the declared hierarchy and the
    /// declared domains and ranges.
    pub async fn class_map(&self, iri: &str, ct: &CancellationToken) -> Outcome<ClassMap> {
        let r = async {
            sparql_name(iri)?;
            self.pass(ct, true).await?;
            self.engine
                .class_map(iri, CLASS_MAP_LINKS, &RunOpts::new(budget::CLASS_MAP, ct))
                .await
        }
        .await;
        answer(self.door(), r)
    }

    /// The fields the records of `class` use in the graph, most-used first: at most `top`
    /// (1 to [`SHAPE_TOP_MAX`]), with the record count. `rdf:type` gives the count and is
    /// not a field.
    pub async fn fields(
        &self,
        iri: &str,
        class: &str,
        top: u32,
        ct: &CancellationToken,
    ) -> Outcome<FieldProfile> {
        let r = async {
            sparql_name(iri)?;
            sparql_type(class)?;
            if !(1..=SHAPE_TOP_MAX).contains(&top) {
                return Err(PolicyRefusal::new(
                    format!("top is how many fields a profile lists, a whole number from 1 to {SHAPE_TOP_MAX}, got {top}"),
                    "invalid argument",
                )
                .into());
            }
            self.pass(ct, true).await?;
            let rows = self
                .engine
                .fields(iri, class, top + 1, &RunOpts::new(budget::FIELDS, ct))
                .await?;
            // Every record of the type carries the type, so its row holds the most records;
            // when every field is on every record they tie and that row can fall past the
            // cut, so the count is the largest of any row, not the type row's.
            let records = rows.iter().map(|f| f.records).max().unwrap_or(0);
            let fields = rows
                .into_iter()
                .filter(|f| f.property != RDF_TYPE)
                .take(top as usize)
                .collect();
            Ok(FieldProfile { records, fields })
        }
        .await;
        answer(self.door(), r)
    }

    /// The SHACL features the engine says it enforces, one row each.
    pub async fn shacl_capability(&self, ct: &CancellationToken) -> Outcome<Vec<Row>> {
        let r = async {
            self.pass(ct, true).await?;
            self.engine
                .shacl_capability(&RunOpts::new(budget::CAPABILITY, ct))
                .await
        }
        .await;
        answer(self.door(), r)
    }

    /// What changed from graph `a` to graph `b`, counted, with each list capped.
    pub async fn diff_summary(&self, a: &str, b: &str, ct: &CancellationToken) -> Outcome<Value> {
        let r = async {
            let (ia, ib) = tokio::join!(self.graph_id_of(a, ct), self.graph_id_of(b, ct));
            let (ia, ib) = (ia?, ib?);
            let mut v = self
                .engine
                .diff_summary(ia, ib, &RunOpts::new(budget::DIFF, ct))
                .await?;
            if !v.is_object() {
                return Err(Failure::Db(super::outcome::DbError {
                    code: None,
                    message: "the engine's answer to graph_diff_summary was not an object".into(),
                    ..Default::default()
                }));
            }
            cap_diff_list(&mut v, "by_predicate");
            cap_diff_list(&mut v, "by_type");
            v["a_iri"] = json!(a);
            v["b_iri"] = json!(b);
            Ok(v)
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

    /// The `top` classes or predicates of a graph by count, largest first (1 to
    /// [`SHAPE_TOP_MAX`]; [`SHAPE_TOP`] is what the summary shows).
    pub async fn shape_part(
        &self,
        iri: &str,
        part: &str,
        top: u32,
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
            if !(1..=SHAPE_TOP_MAX).contains(&top) {
                return Err(PolicyRefusal::new(
                    format!("top is how many terms a shape part lists, a whole number from 1 to {SHAPE_TOP_MAX}, got {top}"),
                    "invalid argument",
                )
                .into());
            }
            self.pass(ct, true).await?;
            self.engine
                .shape(iri, part, top, &RunOpts::new(budget::SHAPE, ct))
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

    /// One page of the triples that differ from graph `a` to graph `b`, narrowed by side
    /// (`added`, `removed`), predicate and class as the engine does.
    pub async fn diff_rows(
        &self,
        a: &str,
        b: &str,
        ask: &DiffRowsAsk,
        ct: &CancellationToken,
    ) -> Outcome<DiffRowsPage> {
        let (side, predicate, class, page) = (
            ask.side.as_deref(),
            ask.predicate.as_deref(),
            ask.class.as_deref(),
            ask.page,
        );
        let r = async {
            let side_code = match side {
                None => None,
                Some("added") => Some("+"),
                Some("removed") => Some("-"),
                Some(other) => {
                    return Err(PolicyRefusal::new(
                        format!("side is 'added' or 'removed', got '{other}'"),
                        "invalid argument",
                    )
                    .into());
                }
            };
            if page > DIFF_MAX_PAGE {
                return Err(PolicyRefusal::new(
                    format!("page {page} starts past the engine's diff budget of {DIFF_MAX_ROWS_DEFAULT} rows ({DIFF_PAGE_ROWS} a page, so the last page is {DIFF_MAX_PAGE})"),
                    "invalid argument",
                )
                .into());
            }
            let (ia, ib) = tokio::join!(self.graph_id_of(a, ct), self.graph_id_of(b, ct));
            let (ia, ib) = (ia?, ib?);
            let filter = DiffFilter {
                side: side_code,
                predicate: predicate.map(str::to_string),
                class: class.map(str::to_string),
                components_only: ask.components_only,
            };
            let got = self
                .engine
                .diff_rows(
                    ia,
                    ib,
                    &filter,
                    page * DIFF_PAGE_ROWS as u64,
                    DIFF_PAGE_ROWS + 1,
                    &RunOpts::new(budget::DIFF, ct),
                )
                .await?;
            let more = got.rows.len() > DIFF_PAGE_ROWS as usize;
            Ok(DiffRowsPage {
                a_iri: a.to_string(),
                b_iri: b.to_string(),
                side: side.map(str::to_string),
                predicate: predicate.map(str::to_string),
                class: class.map(str::to_string),
                component: ask.components_only.then_some("only"),
                page,
                page_rows: DIFF_PAGE_ROWS,
                rows: got
                    .rows
                    .iter()
                    .take(DIFF_PAGE_ROWS as usize)
                    .map(shown_diff_row)
                    .collect(),
                next_page: (more && page < DIFF_MAX_PAGE).then_some(page + 1),
                diff_max_rows: got.diff_max_rows.and_then(|v| v.parse().ok()),
            })
        }
        .await;
        answer(self.door(), r)
    }

    /// Who is inside a graph-level act right now. Empty when nothing runs, and also on an
    /// engine that was not preloaded (`shared_preload_libraries`), which cannot tell.
    pub async fn activity(&self, ct: &CancellationToken) -> Outcome<Vec<Value>> {
        let r = async {
            self.pass(ct, true).await?;
            let rows = self
                .engine
                .activity(&RunOpts::new(budget::ACTIVITY, ct))
                .await?;
            Ok(rows.iter().map(shown_activity).collect())
        }
        .await;
        answer(self.door(), r)
    }

    /// Validates `data` against `shapes` in a READ ONLY transaction: the engine's full
    /// report, and nothing recorded. The answer says so, with the data graph's
    /// materialization as the validation saw it.
    pub async fn validate_preview(
        &self,
        data: &str,
        shapes: &str,
        mode: &str,
        strict: bool,
        ct: &CancellationToken,
    ) -> Outcome<Value> {
        let r = async {
            if !VALIDATE_MODES.contains(&mode) {
                return Err(PolicyRefusal::new(
                    format!("a validation mode is one of {}, got '{mode}'", VALIDATE_MODES.join(", ")),
                    "invalid argument",
                )
                .into());
            }
            let (id, is) = tokio::join!(self.graph_id_of(data, ct), self.graph_id_of(shapes, ct));
            let (id, is) = (id?, is?);
            let got = self
                .engine
                .validate_read_only(id, is, mode, strict, &RunOpts::new(budget::VALIDATE, ct))
                .await
                .map_err(|f| match &f {
                    Failure::Db(e) if e.code.as_deref() == Some("25006") => PolicyRefusal::new(
                        format!(
                            "this validation needs to write, and a preview runs read-only, so it stopped and nothing was written (SQLSTATE 25006: {}). pgRDF #170: a read that walks a p* path can store new terms in the dictionary.",
                            e.message
                        ),
                        "read-only preview",
                    )
                    .cure("validate for the record (pgrdf_validate), which may write")
                    .into(),
                    _ => f,
                })?;
            // What makes this a preview is checked, not assumed: the transaction was read-only
            // and the engine says it recorded nothing.
            let read_only = got.get("read_only").and_then(Value::as_str) == Some("on");
            let mut report = got.get("report").cloned().unwrap_or(Value::Null);
            let recorded = report.get("act_recorded").and_then(Value::as_bool);
            if !read_only || recorded != Some(false) || !report.is_object() {
                return Err(Failure::Db(super::outcome::DbError {
                    code: None,
                    message: format!(
                        "the preview could not show that nothing was recorded: transaction_read_only was {}, act_recorded was {}",
                        got.get("read_only").map(Value::to_string).unwrap_or_else(|| "absent".into()),
                        report.get("act_recorded").map(Value::to_string).unwrap_or_else(|| "absent".into())
                    ),
                    ..Default::default()
                }));
            }
            let total = report.get("results").and_then(Value::as_array).map_or(0, Vec::len);
            if let Some(list) = report.get_mut("results").and_then(Value::as_array_mut) {
                list.truncate(PREVIEW_RESULTS_MAX);
            }
            report["results_total"] = json!(total);
            report["results_omitted"] = json!(total.saturating_sub(PREVIEW_RESULTS_MAX));
            Ok(json!({
                "data_iri": data,
                "shapes_iri": shapes,
                "mode": mode,
                "strict": strict,
                "recorded": false,
                "materialization": got.get("materialization").cloned().unwrap_or(Value::Null),
                "report": report,
            }))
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
    use crate::core::testing::{FakeEngine, act_row, feed_row, graph_row, identity};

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
                refused(c.shape_part(bad, "classes", SHAPE_TOP, &ct()).await)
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
            ok(core(&e)
                .shape_part("urn:g", "predicates", SHAPE_TOP, &ct())
                .await),
            vec![("urn:p".to_string(), 9)]
        );
        assert_eq!(
            e.calls(|c| c.shape.clone()),
            vec![("urn:g".to_string(), ShapePart::Predicates, 5)]
        );
    }

    #[tokio::test]
    async fn a_shape_part_asked_for_more_than_the_top_5_passes_its_top_to_the_read() {
        let e = FakeEngine::with(|s| {
            s.shape.insert(
                ShapePart::Classes,
                (0..80).map(|i| (format!("urn:C{i}"), 100 - i)).collect(),
            );
        });
        let c = core(&e);
        assert_eq!(
            ok(c.shape_part("urn:g", "classes", 60, &ct()).await).len(),
            60
        );
        assert_eq!(
            ok(c.shape_part("urn:g", "classes", SHAPE_TOP_MAX, &ct()).await).len(),
            80
        );
        assert_eq!(
            e.calls(|c| c.shape.clone()),
            vec![
                ("urn:g".to_string(), ShapePart::Classes, 60),
                ("urn:g".to_string(), ShapePart::Classes, SHAPE_TOP_MAX)
            ]
        );
    }

    #[tokio::test]
    async fn a_shape_part_top_outside_1_to_200_is_refused_without_a_read() {
        let e = FakeEngine::default();
        let c = core(&e);
        for top in [0, SHAPE_TOP_MAX + 1, u32::MAX] {
            assert_eq!(
                refused(c.shape_part("urn:g", "classes", top, &ct()).await)
                    .policy
                    .as_deref(),
                Some("invalid argument"),
                "{top}"
            );
        }
        assert!(e.calls(|c| c.shape.is_empty()));
    }

    #[tokio::test]
    async fn a_shape_part_other_than_classes_or_predicates_is_refused() {
        assert_eq!(
            refused(
                core(&FakeEngine::default())
                    .shape_part("urn:g", "colours", SHAPE_TOP, &ct())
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
        let run =
            tokio::spawn(async move { c.shape_part("urn:g", "classes", SHAPE_TOP, &t2).await });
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

    fn with_acts() -> FakeEngine {
        FakeEngine::with(|s| {
            s.graphs = vec![graph_row(7, "urn:g", 10), graph_row(3, "urn:shapes", 4)];
            s.acts.insert(
                7,
                vec![
                    act_row(1, "create", json!({})),
                    act_row(2, "carve", json!({"from": 5, "by": "predicate", "predicate": "urn:p", "rows_read": 9, "rows": 9})),
                    act_row(3, "validate", json!({"conforms": true, "results": 0, "mode": "pgrdf", "shapes_graph_id": 3, "shapes_graph_iri": "urn:shapes", "materialization": "stale"})),
                    act_row(4, "validate", json!({"conforms": false, "results": 4, "mode": "native", "shapes_graph_id": 3, "shapes_graph_iri": "urn:shapes", "materialization": "current"})),
                    act_row(5, "copy", json!({"from": 6, "rows_read": 2, "rows": 2})),
                ],
            );
        })
    }

    #[tokio::test]
    async fn a_page_of_acts_is_newest_first_and_says_where_the_next_page_starts() {
        let e = with_acts();
        let c = core(&e);
        let p = ok(c.acts("urn:g", None, 2, &ct()).await);
        assert_eq!(p.graph_id, 7);
        let ids: Vec<i64> = p
            .acts
            .iter()
            .map(|a| a["act_id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, [5, 4]);
        assert_eq!(p.next, Some(4));
        assert_eq!(
            e.calls(|c| c.acts.clone()),
            vec![(7, None, 3)],
            "one more than shown, to know if there is more"
        );
        let last = ok(c.acts("urn:g", Some(2), 2, &ct()).await);
        assert_eq!(last.acts.len(), 1);
        assert_eq!(last.next, None, "the first act was reached");
    }

    #[tokio::test]
    async fn an_act_keeps_verified_and_declared_identity_apart_and_its_detail() {
        let p = ok(core(&with_acts()).acts("urn:g", None, 1, &ct()).await);
        let a = &p.acts[0];
        assert_eq!(a["act"], json!("copy"));
        assert_eq!(a["verified"]["acting_role"], json!("pgrdf_mcp__test"));
        assert_eq!(
            a["declared"]["application_name"],
            json!("pgrdf-web-console")
        );
        assert!(a["declared"].as_object().unwrap().contains_key("harness"));
        assert_eq!(a["detail"]["from"], json!(6));
    }

    #[tokio::test]
    async fn a_large_act_detail_is_replaced_by_a_note_that_says_how_large() {
        let e = FakeEngine::with(|s| {
            s.graphs = vec![graph_row(7, "urn:g", 10)];
            s.acts.insert(
                7,
                vec![act_row(1, "load", json!({"blob": "x".repeat(5000)}))],
            );
        });
        let p = ok(core(&e).acts("urn:g", None, 5, &ct()).await);
        let note = p.acts[0]["detail"]["_cut"].as_str().unwrap();
        assert!(note.contains("over the 4096"), "{note}");
    }

    #[tokio::test]
    async fn acts_of_an_unknown_graph_or_too_many_at_once_are_refused_before_the_record_is_read() {
        let e = with_acts();
        let c = core(&e);
        assert_eq!(
            refused(c.acts("urn:nope", None, 5, &ct()).await)
                .policy
                .as_deref(),
            Some("unknown graph")
        );
        for bad in [0, 201] {
            assert_eq!(
                refused(c.acts("urn:g", None, bad, &ct()).await)
                    .policy
                    .as_deref(),
                Some("invalid argument")
            );
        }
        assert!(e.calls(|c| c.acts.is_empty()));
    }

    #[tokio::test]
    async fn the_act_heads_are_each_graphs_newest_act_from_the_inventory() {
        let e = FakeEngine::with(|s| {
            let mut g = graph_row(7, "urn:g", 10);
            g.insert("last_act_id".into(), json!(42));
            s.graphs = vec![g, graph_row(8, "urn:h", 1)];
        });
        let h = ok(core(&e).act_heads(&ct()).await);
        assert_eq!(
            h[0],
            ActHead {
                graph_id: 7,
                iri: "urn:g".into(),
                last_act_id: Some(42)
            }
        );
        assert_eq!(h[1].last_act_id, None);
    }

    #[tokio::test]
    async fn relations_are_the_newest_act_per_kind_and_other_graph_and_the_verdict_is_the_newest_validation()
     {
        let r = ok(core(&with_acts()).relations(&[7], &ct()).await);
        let g = &r[0];
        let kinds: Vec<(&str, i64)> = g
            .relations
            .iter()
            .map(|r| (r["kind"].as_str().unwrap(), r["other_id"].as_i64().unwrap()))
            .collect();
        assert_eq!(kinds, [("copied", 6), ("validated", 3), ("carved", 5)]);
        let v = g.verdict.as_ref().unwrap();
        assert_eq!(v["state"], json!("bad"));
        assert_eq!(v["results"], json!(4));
        assert_eq!(v["act_id"], json!(4));
        assert_eq!(v["materialization"], json!("current"));
        let carved = &g.relations[2];
        assert_eq!(carved["predicate"], json!("urn:p"));
        assert!(carved.get("hops").is_none(), "only what the act recorded");
    }

    #[tokio::test]
    async fn the_class_map_refuses_a_name_sparql_cannot_hold() {
        let e = FakeEngine::default();
        assert_eq!(
            refused(core(&e).class_map("urn:a b", &ct()).await)
                .policy
                .as_deref(),
            Some("invalid argument")
        );
        assert!(e.calls(|c| c.class_map.is_empty()));
    }

    #[tokio::test]
    async fn the_class_map_asks_for_the_top_200_links() {
        let e = FakeEngine::default();
        ok(core(&e).class_map("urn:g", &ct()).await);
        assert_eq!(
            e.calls(|c| c.class_map.clone()),
            vec![("urn:g".to_string(), 200)]
        );
    }

    const RDF_TYPE_IRI: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
    fn counted(p: &str, records: i64, values: i64) -> FieldCount {
        FieldCount {
            property: p.into(),
            records,
            values,
        }
    }

    #[tokio::test]
    async fn fields_refuses_a_name_sparql_cannot_hold_without_a_read() {
        let e = FakeEngine::default();
        for (iri, class) in [
            ("urn:a b", "urn:T"),
            ("urn:g>", "urn:T"),
            ("urn:g", "urn:a b"),
            ("urn:g", "x>"),
        ] {
            assert_eq!(
                refused(core(&e).fields(iri, class, 60, &ct()).await)
                    .policy
                    .as_deref(),
                Some("invalid argument"),
                "{iri} {class}"
            );
        }
        assert!(e.calls(|c| c.fields.is_empty()));
    }

    #[tokio::test]
    async fn fields_refuses_top_outside_1_to_200_without_a_read() {
        let e = FakeEngine::default();
        for top in [0, 201, u32::MAX] {
            assert_eq!(
                refused(core(&e).fields("urn:g", "urn:T", top, &ct()).await)
                    .policy
                    .as_deref(),
                Some("invalid argument"),
                "{top}"
            );
        }
        assert!(e.calls(|c| c.fields.is_empty()));
    }

    #[tokio::test]
    async fn the_field_profile_is_read_on_a_budget_of_30_s() {
        let e = FakeEngine::default();
        ok(core(&e).fields("urn:g", "urn:T", 60, &ct()).await);
        assert_eq!(
            e.calls(|c| c.fields.clone()),
            vec![("urn:g".to_string(), "urn:T".to_string(), 61, 30_000)]
        );
    }

    #[tokio::test]
    async fn the_record_count_is_the_type_row_and_the_type_row_is_no_field() {
        let e = FakeEngine::with(|s| {
            s.fields = Ok(vec![
                counted(RDF_TYPE_IRI, 3, 3),
                counted("urn:ex:age", 3, 3),
                counted("http://xmlns.com/foaf/0.1/knows", 2, 2),
            ]);
        });
        let p = ok(core(&e).fields("urn:g", "urn:T", 60, &ct()).await);
        assert_eq!(p.records, 3);
        assert_eq!(
            p.fields,
            vec![
                counted("urn:ex:age", 3, 3),
                counted("http://xmlns.com/foaf/0.1/knows", 2, 2)
            ]
        );
    }

    #[tokio::test]
    async fn the_fields_are_cut_to_top_once_the_type_row_is_dropped() {
        let e = FakeEngine::with(|s| {
            s.fields = Ok(vec![
                counted("urn:a", 9, 9),
                counted(RDF_TYPE_IRI, 9, 9),
                counted("urn:b", 5, 5),
                counted("urn:c", 2, 2),
            ]);
        });
        let p = ok(core(&e).fields("urn:g", "urn:T", 2, &ct()).await);
        assert_eq!(p.records, 9);
        assert_eq!(
            p.fields,
            vec![counted("urn:a", 9, 9), counted("urn:b", 5, 5)]
        );
    }

    #[tokio::test]
    async fn every_field_on_every_record_ties_and_the_cut_type_row_still_counts_them() {
        // top + 1 rows came back, all on all 4 records: the type's own row fell past the cut.
        let e = FakeEngine::with(|s| {
            s.fields = Ok(vec![
                counted("urn:a", 4, 4),
                counted("urn:b", 4, 4),
                counted("urn:c", 4, 4),
            ]);
        });
        let p = ok(core(&e).fields("urn:g", "urn:T", 2, &ct()).await);
        assert_eq!(p.records, 4);
        assert_eq!(
            p.fields,
            vec![counted("urn:a", 4, 4), counted("urn:b", 4, 4)]
        );
    }

    #[tokio::test]
    async fn a_type_with_no_records_profiles_to_zero_not_an_error() {
        let e = FakeEngine::with(|s| s.fields = Ok(vec![]));
        let p = ok(core(&e).fields("urn:g", "urn:T", 60, &ct()).await);
        assert_eq!(
            p,
            FieldProfile {
                records: 0,
                fields: vec![]
            }
        );
    }

    #[tokio::test]
    async fn a_diff_names_both_graphs_by_id_and_caps_its_lists_largest_change_first() {
        let e = FakeEngine::with(|s| {
            s.graphs = vec![graph_row(7, "urn:a", 10), graph_row(8, "urn:b", 4)];
            let preds: Vec<Value> = (0..600)
                .map(|i| json!({"p": format!("urn:p{i}"), "removed": i, "added": 0}))
                .collect();
            s.diff = Ok(json!({"ground": {}, "by_predicate": preds, "by_type": []}));
        });
        let d = ok(core(&e).diff_summary("urn:a", "urn:b", &ct()).await);
        assert_eq!(e.calls(|c| c.diff.clone()), vec![(7, 8)]);
        assert_eq!(d["by_predicate"].as_array().unwrap().len(), 500);
        assert_eq!(d["by_predicate"][0]["p"], json!("urn:p599"));
        assert_eq!(d["by_predicate_omitted"], json!(100));
        assert_eq!(d["by_type_omitted"], json!(0));
        assert_eq!(
            (d["a_iri"].clone(), d["b_iri"].clone()),
            (json!("urn:a"), json!("urn:b"))
        );
    }

    #[tokio::test]
    async fn a_diff_with_a_graph_that_does_not_exist_is_refused_by_name() {
        let e = FakeEngine::with(|s| s.graphs = vec![graph_row(7, "urn:a", 10)]);
        let r = refused(core(&e).diff_summary("urn:a", "urn:nope", &ct()).await);
        assert!(r.message.contains("<urn:nope>"), "{}", r.message);
        assert!(e.calls(|c| c.diff.is_empty()));
    }

    #[tokio::test]
    async fn close_closes_the_engine() {
        let e = FakeEngine::default();
        core(&e).close().await;
        assert_eq!(e.calls(|c| c.closed), 1);
    }
}
