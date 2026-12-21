//! Test doubles for the database. Only compiled for tests.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::Notify;

use super::db::{Answer, Backend, Canceller, Checkout, Session};
use super::outcome::DbError;

/// What a scripted statement does.
#[derive(Clone)]
pub enum Step {
    /// Answers with this value (the text of the first column of the last row).
    Value(Option<String>),
    /// Answers with no row at all.
    NoRows,
    /// Fails with this database error.
    Error(DbError),
    /// The connection breaks under it.
    Lost,
    /// Runs until cancelled through the session's canceller, then fails with 57014.
    UntilCancelled,
    /// Answers after a while.
    Slow(Duration, Option<String>),
    /// Fails after a while.
    FailAfter(Duration, DbError),
    /// Answers with many rows (for a FETCH).
    Rows(Vec<Option<String>>),
}

pub fn value(json: &str) -> Step {
    Step::Value(Some(json.to_string()))
}

pub fn sql_error(code: &str, message: &str) -> Step {
    Step::Error(DbError {
        code: Some(code.into()),
        message: message.into(),
        ..Default::default()
    })
}

#[derive(Default)]
pub struct Counters {
    pub checkouts: AtomicUsize,
    pub returned: AtomicUsize,
    pub discarded: AtomicUsize,
    pub cancels: AtomicUsize,
    pub closed: AtomicUsize,
}

#[derive(Default)]
struct Inner {
    /// The rows of the last `Rows` step, for `rows()`.
    last_rows: Mutex<Option<Vec<Option<String>>>>,
    steps: Mutex<VecDeque<Step>>,
    sent: Mutex<Vec<String>>,
    counters: Counters,
    busy: Mutex<bool>,
    listeners: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
}

#[derive(Clone, Default)]
pub struct FakeBackend {
    inner: Arc<Inner>,
}

impl FakeBackend {
    pub fn new(steps: impl IntoIterator<Item = Step>) -> Self {
        let b = Self::default();
        b.inner.steps.lock().unwrap().extend(steps);
        b
    }
    pub fn push(&self, step: Step) {
        self.inner.steps.lock().unwrap().push_back(step);
    }
    pub fn sent(&self) -> Vec<String> {
        self.inner.sent.lock().unwrap().clone()
    }
    pub fn count(&self, f: impl Fn(&Counters) -> &AtomicUsize) -> usize {
        f(&self.inner.counters).load(Ordering::SeqCst)
    }
    pub fn set_busy(&self, busy: bool) {
        *self.inner.busy.lock().unwrap() = busy;
    }
    /// Pretends a new backend connection was made.
    pub fn connect_new(&self) {
        let listeners = self.inner.listeners.lock().unwrap().clone();
        for f in listeners {
            f();
        }
    }
}

#[async_trait]
impl Backend for FakeBackend {
    async fn checkout(&self) -> Result<Box<dyn Session>, Checkout> {
        if *self.inner.busy.lock().unwrap() {
            return Err(Checkout::Busy);
        }
        self.inner.counters.checkouts.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeSession {
            inner: self.inner.clone(),
            cancel: Arc::new(FakeCanceller {
                notify: Notify::new(),
                inner: self.inner.clone(),
            }),
            discarded: false,
        }))
    }
    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>) {
        self.inner.listeners.lock().unwrap().push(f);
    }
    async fn close(&self) {
        self.inner.counters.closed.fetch_add(1, Ordering::SeqCst);
    }
}

struct FakeCanceller {
    notify: Notify,
    inner: Arc<Inner>,
}

#[async_trait]
impl Canceller for FakeCanceller {
    async fn cancel(&self) {
        self.inner.counters.cancels.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_one();
    }
}

struct FakeSession {
    inner: Arc<Inner>,
    cancel: Arc<FakeCanceller>,
    discarded: bool,
}

#[async_trait]
impl Session for FakeSession {
    async fn batch(&mut self, sql: &str) -> Result<Answer, DbError> {
        self.inner.sent.lock().unwrap().push(sql.to_string());
        let step = self
            .inner
            .steps
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Step::NoRows);
        match step {
            Step::Value(v) => Ok(Some(v)),
            Step::NoRows => Ok(None),
            Step::Error(e) => Err(e),
            Step::Lost => Err(DbError {
                code: None,
                message: "Connection terminated unexpectedly".into(),
                ..Default::default()
            }),
            Step::UntilCancelled => {
                self.cancel.notify.notified().await;
                Err(DbError {
                    code: Some("57014".into()),
                    message: "canceling statement due to user request".into(),
                    ..Default::default()
                })
            }
            Step::Slow(d, v) => {
                tokio::time::sleep(d).await;
                Ok(Some(v))
            }
            Step::FailAfter(d, e) => {
                tokio::time::sleep(d).await;
                Err(e)
            }
            Step::Rows(rows) => {
                let last = rows.last().cloned();
                *self.inner.last_rows.lock().unwrap() = Some(rows);
                Ok(last)
            }
        }
    }
    async fn rows(&mut self, sql: &str) -> Result<Vec<Option<String>>, DbError> {
        let answer = self.batch(sql).await?;
        let scripted = self.inner.last_rows.lock().unwrap().take();
        Ok(scripted.unwrap_or_else(|| answer.into_iter().collect()))
    }
    fn canceller(&self) -> Arc<dyn Canceller> {
        self.cancel.clone()
    }
    fn discard(mut self: Box<Self>) {
        self.discarded = true;
        self.inner.counters.discarded.fetch_add(1, Ordering::SeqCst);
    }
    fn pid(&self) -> Option<i32> {
        Some(4242)
    }
}

impl Drop for FakeSession {
    fn drop(&mut self) {
        if !self.discarded {
            self.inner.counters.returned.fetch_add(1, Ordering::SeqCst);
        }
    }
}

// ── a fake engine, for the core's and the server's tests ─────────────────────

use std::collections::HashMap;

use serde_json::{Value, json};

use super::engine::{
    ClassMap, DiffFilter, DiffPage, Engine, EngineIdentity, FeedRow, FieldCount, ListAnswer,
    ReadOpts, Row, RowAnswer, ShapePart, Triple,
};
use super::outcome::Failure;

pub fn identity(role: &str, version: &str) -> EngineIdentity {
    EngineIdentity {
        role: role.into(),
        version: version.into(),
        build_id: format!("v{version}"),
        extversion: Some(version.into()),
        server_version: "18.7".into(),
    }
}

/// An inventory row with the 0.6.42 columns.
pub fn graph_row(id: i64, iri: &str, asserted: i64) -> Row {
    let v = json!({
        "graph_id": id, "iri": iri, "asserted": asserted, "inferred": 0, "locked": false, "lock_reason": null,
        "materialization": "never", "source_sha256": null, "source_loads": 1, "identity_digest": null,
        "owner": "pgrdf", "created_at": null, "created_workspace": null, "created_agent": null,
        "created_thread": null, "locked_by": null, "change_seq": 0, "counts_verified": true,
        "counts_scanned_at": "2026-11-30T10:00:00Z", "last_act_id": null
    });
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

pub fn feed_row(below: &str, act: Option<(i64, &str)>, next_page: Option<&str>) -> FeedRow {
    FeedRow {
        complete_below: below.into(),
        next_page: next_page.map(str::to_string),
        act_id: act.map(|a| a.0),
        graph_id: act.map(|_| 1),
        graph_iri: act.map(|a| a.1.to_string()),
        act: act.map(|_| "load".to_string()),
    }
}

#[derive(Default)]
pub struct EngineCalls {
    pub identity: usize,
    pub list: usize,
    pub row: usize,
    pub sample: Vec<(u32, u64)>,
    pub shape: Vec<(String, ShapePart, u32)>,
    pub feed: Vec<(Option<String>, Option<String>, u32)>,
    pub acts: Vec<(i64, Option<i64>, u32)>,
    pub relations: Vec<Vec<i64>>,
    pub class_map: Vec<(String, u32)>,
    /// `(iri, class, limit, budget ms)`.
    pub fields: Vec<(String, String, u32, u64)>,
    pub shacl_capability: usize,
    pub diff: Vec<(i64, i64)>,
    pub diff_rows: Vec<(i64, i64, DiffFilter, u64, u32)>,
    pub activity: usize,
    pub validate: Vec<(i64, i64, String, bool)>,
    pub closed: usize,
}

/// An act row as `graph_acts` gives it.
pub fn act_row(act_id: i64, act: &str, detail: Value) -> Row {
    match json!({
        "act_id": act_id, "act": act, "at": "2026-12-16T22:00:00+00:00",
        "session_role": "pgrdf_mcp__test", "acting_role": "pgrdf_mcp__test",
        "application_name": "pgrdf-web-console", "requester": null, "workspace": null,
        "agent": null, "thread": null, "on_behalf_of": null, "harness": null, "detail": detail
    }) {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

/// Everything a fake engine answers. Tests change it between calls.
/// Changes the graph while a shape is being computed.
pub type ShapeHook = Arc<dyn Fn(&mut EngineState) + Send + Sync>;
type Listeners = Arc<Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>>;

pub struct EngineState {
    pub identity: Result<EngineIdentity, Failure>,
    pub totals: Value,
    pub graphs: Vec<Row>,
    pub states: Option<serde_json::Map<String, Value>>,
    pub list_failure: Option<Failure>,
    pub row_failure: Option<Failure>,
    pub sample: Result<Vec<Triple>, Failure>,
    /// The sample waits this long before it answers, respecting its budget like the database would.
    pub sample_delay: Option<Duration>,
    pub shape: HashMap<ShapePart, Vec<(String, i64)>>,
    /// The shape waits until cancelled.
    pub shape_hangs: bool,
    /// Called while a shape is being computed: lets a test change the graph mid-computation.
    pub during_shape: Option<ShapeHook>,
    pub feed: VecDeque<Result<Vec<FeedRow>, Failure>>,
    /// Every act by graph id, oldest first, as the act record holds them.
    pub acts: HashMap<i64, Vec<Row>>,
    pub acts_failure: Option<Failure>,
    pub class_map: Result<ClassMap, Failure>,
    pub fields: Result<Vec<FieldCount>, Failure>,
    pub shacl_capability: Result<Vec<Row>, Failure>,
    pub diff: Result<Value, Failure>,
    /// Every differing triple, in the engine's order; a page is cut from it.
    pub diff_rows: Result<Vec<Row>, Failure>,
    pub diff_max_rows: Option<String>,
    pub activity: Result<Vec<Row>, Failure>,
    pub validate: Result<Value, Failure>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            identity: Ok(identity("pgrdf_mcp__test", "0.6.44")),
            totals: json!({"scope": "all", "graphs_listed": 0, "graphs_total": 0, "asserted": 0, "inferred": 0, "unverified_graphs": 0, "terms": 0, "terms_verified": true}),
            graphs: vec![],
            states: None,
            list_failure: None,
            row_failure: None,
            sample: Ok(vec![]),
            sample_delay: None,
            shape: HashMap::new(),
            shape_hangs: false,
            during_shape: None,
            feed: VecDeque::new(),
            acts: HashMap::new(),
            acts_failure: None,
            class_map: Ok(ClassMap::default()),
            fields: Ok(vec![]),
            shacl_capability: Ok(vec![]),
            diff: Ok(json!({})),
            diff_rows: Ok(vec![]),
            diff_max_rows: Some("5000000".into()),
            activity: Ok(vec![]),
            validate: Ok(json!({
                "materialization": "current", "read_only": "on",
                "report": {"conforms": true, "results": [], "mode": "native",
                           "act_recorded": false, "act_id": null, "act_reason": "the transaction is read-only"}
            })),
        }
    }
}

#[derive(Clone, Default)]
pub struct FakeEngine {
    pub state: Arc<Mutex<EngineState>>,
    pub calls: Arc<Mutex<EngineCalls>>,
    listeners: Listeners,
}

impl FakeEngine {
    pub fn with(f: impl FnOnce(&mut EngineState)) -> Self {
        let e = Self::default();
        f(&mut e.state.lock().unwrap());
        e
    }
    pub fn set(&self, f: impl FnOnce(&mut EngineState)) {
        f(&mut self.state.lock().unwrap());
    }
    pub fn connect_new(&self) {
        let l = self.listeners.lock().unwrap().clone();
        for f in l {
            f();
        }
    }
    pub fn calls<T>(&self, f: impl FnOnce(&EngineCalls) -> T) -> T {
        f(&self.calls.lock().unwrap())
    }
}

#[async_trait]
impl Engine for FakeEngine {
    async fn identity(&self, _o: &ReadOpts) -> Result<EngineIdentity, Failure> {
        self.calls.lock().unwrap().identity += 1;
        self.state.lock().unwrap().identity.clone()
    }
    async fn list(&self, _o: &ReadOpts) -> Result<ListAnswer, Failure> {
        self.calls.lock().unwrap().list += 1;
        let s = self.state.lock().unwrap();
        if let Some(f) = &s.list_failure {
            return Err(f.clone());
        }
        Ok(ListAnswer {
            totals: s.totals.clone(),
            graphs: s.graphs.clone(),
            states: s.states.clone(),
        })
    }
    async fn row(&self, iri: &str, _o: &ReadOpts) -> Result<RowAnswer, Failure> {
        self.calls.lock().unwrap().row += 1;
        let s = self.state.lock().unwrap();
        if let Some(f) = &s.row_failure {
            return Err(f.clone());
        }
        let row = s
            .graphs
            .iter()
            .find(|g| g.get("iri").and_then(Value::as_str) == Some(iri))
            .cloned();
        let state = s
            .states
            .as_ref()
            .and_then(|m| m.get(iri))
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(RowAnswer { row, state })
    }
    async fn sample(&self, _iri: &str, limit: u32, o: &ReadOpts) -> Result<Vec<Triple>, Failure> {
        self.calls.lock().unwrap().sample.push((limit, o.budget_ms));
        let (delay, answer) = {
            let s = self.state.lock().unwrap();
            (s.sample_delay, s.sample.clone())
        };
        if let Some(d) = delay {
            let budget = Duration::from_millis(o.budget_ms);
            tokio::select! {
                _ = tokio::time::sleep(d.min(budget)) => {}
                _ = o.cancel.cancelled() => return Err(super::door::cancelled()),
            }
            if d >= budget {
                return Err(super::outcome::PolicyRefusal::new(
                    format!("ran past its {} ms budget: the database stopped the running statement and rolled it back. Nothing this call ran had committed.", o.budget_ms),
                    "call budget",
                ).into());
            }
        }
        answer
    }
    async fn shape(
        &self,
        iri: &str,
        part: ShapePart,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<Vec<(String, i64)>, Failure> {
        self.calls
            .lock()
            .unwrap()
            .shape
            .push((iri.to_string(), part, limit));
        let (hangs, during) = {
            let s = self.state.lock().unwrap();
            (s.shape_hangs, s.during_shape.clone())
        };
        if let Some(f) = during {
            f(&mut self.state.lock().unwrap());
        }
        if hangs {
            o.cancel.cancelled().await;
            return Err(super::door::cancelled());
        }
        // The engine's LIMIT: at most `limit` rows, largest first as they are held.
        Ok(self
            .state
            .lock()
            .unwrap()
            .shape
            .get(&part)
            .map(|rows| rows.iter().take(limit as usize).cloned().collect())
            .unwrap_or_default())
    }
    async fn feed(
        &self,
        after: Option<&str>,
        page: Option<&str>,
        max_acts: u32,
        _o: &ReadOpts,
    ) -> Result<Vec<FeedRow>, Failure> {
        self.calls.lock().unwrap().feed.push((
            after.map(str::to_string),
            page.map(str::to_string),
            max_acts,
        ));
        self.state
            .lock()
            .unwrap()
            .feed
            .pop_front()
            .unwrap_or_else(|| Ok(vec![]))
    }
    async fn acts(
        &self,
        graph_id: i64,
        before: Option<i64>,
        max: u32,
        _o: &ReadOpts,
    ) -> Result<Vec<Row>, Failure> {
        self.calls
            .lock()
            .unwrap()
            .acts
            .push((graph_id, before, max));
        let s = self.state.lock().unwrap();
        if let Some(f) = &s.acts_failure {
            return Err(f.clone());
        }
        let id = |r: &Row| r.get("act_id").and_then(Value::as_i64).unwrap_or(0);
        let mut rows: Vec<Row> = s
            .acts
            .get(&graph_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|r| before.is_none_or(|b| id(r) < b))
            .collect();
        rows.sort_by_key(|r| -id(r));
        rows.truncate(max as usize);
        Ok(rows)
    }
    async fn relations(&self, graph_ids: &[i64], _o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        self.calls
            .lock()
            .unwrap()
            .relations
            .push(graph_ids.to_vec());
        let s = self.state.lock().unwrap();
        if let Some(f) = &s.acts_failure {
            return Err(f.clone());
        }
        let id = |r: &Row| r.get("act_id").and_then(Value::as_i64).unwrap_or(0);
        Ok(graph_ids
            .iter()
            .map(|g| {
                // The newest per kind and other graph, like the engine's statement.
                let mut all = s.acts.get(g).cloned().unwrap_or_default();
                all.sort_by_key(|r| -id(r));
                let mut seen = std::collections::HashSet::new();
                let picked: Vec<Row> = all
                    .into_iter()
                    .filter(|r| {
                        let act = r.get("act").and_then(Value::as_str).unwrap_or_default();
                        let d = r.get("detail").cloned().unwrap_or(Value::Null);
                        let other = match act {
                            "validate" => d.get("shapes_graph_id").cloned(),
                            "carve" | "copy" | "move" => d.get("from").cloned(),
                            _ => None,
                        };
                        other.is_some_and(|o| seen.insert((act.to_string(), o.to_string())))
                    })
                    .collect();
                match json!({"graph_id": g, "acts": picked}) {
                    Value::Object(m) => m,
                    _ => unreachable!(),
                }
            })
            .collect())
    }
    async fn class_map(&self, iri: &str, limit: u32, _o: &ReadOpts) -> Result<ClassMap, Failure> {
        self.calls
            .lock()
            .unwrap()
            .class_map
            .push((iri.to_string(), limit));
        self.state.lock().unwrap().class_map.clone()
    }
    async fn fields(
        &self,
        iri: &str,
        class: &str,
        limit: u32,
        o: &ReadOpts,
    ) -> Result<Vec<FieldCount>, Failure> {
        self.calls.lock().unwrap().fields.push((
            iri.to_string(),
            class.to_string(),
            limit,
            o.budget_ms,
        ));
        self.state.lock().unwrap().fields.clone()
    }
    async fn shacl_capability(&self, _o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        self.calls.lock().unwrap().shacl_capability += 1;
        self.state.lock().unwrap().shacl_capability.clone()
    }
    async fn diff_summary(&self, a: i64, b: i64, _o: &ReadOpts) -> Result<Value, Failure> {
        self.calls.lock().unwrap().diff.push((a, b));
        self.state.lock().unwrap().diff.clone()
    }
    async fn diff_rows(
        &self,
        a: i64,
        b: i64,
        filter: &DiffFilter,
        offset: u64,
        limit: u32,
        _o: &ReadOpts,
    ) -> Result<DiffPage, Failure> {
        self.calls
            .lock()
            .unwrap()
            .diff_rows
            .push((a, b, filter.clone(), offset, limit));
        let s = self.state.lock().unwrap();
        let rows = s.diff_rows.clone()?;
        Ok(DiffPage {
            rows: rows
                .into_iter()
                .filter(|r| {
                    filter
                        .side
                        .is_none_or(|x| r.get("side").and_then(Value::as_str) == Some(x))
                })
                .filter(|r| {
                    !filter.components_only || r.get("component").is_some_and(|c| !c.is_null())
                })
                .skip(offset as usize)
                .take(limit as usize)
                .collect(),
            diff_max_rows: s.diff_max_rows.clone(),
        })
    }
    async fn activity(&self, _o: &ReadOpts) -> Result<Vec<Row>, Failure> {
        self.calls.lock().unwrap().activity += 1;
        self.state.lock().unwrap().activity.clone()
    }
    async fn validate_read_only(
        &self,
        data: i64,
        shapes: i64,
        mode: &str,
        strict: bool,
        _o: &ReadOpts,
    ) -> Result<Value, Failure> {
        self.calls
            .lock()
            .unwrap()
            .validate
            .push((data, shapes, mode.to_string(), strict));
        self.state.lock().unwrap().validate.clone()
    }
    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>) {
        self.listeners.lock().unwrap().push(f);
    }
    async fn close(&self) {
        self.calls.lock().unwrap().closed += 1;
    }
}
