//! The JSON API. Every answer is one of the core's three outcomes. The HTTP status says
//! what happened to the request, never what the engine decided: 200 whenever the core
//! answered, a 4xx when this server turned the request away itself, 503 when the database
//! could not be reached at all.
//!
//! Every route that reads the database runs in a task of its own. When the caller leaves,
//! its request future is dropped, the task's token is cancelled, and the door stops the
//! statement properly instead of abandoning it on a pooled connection.

use std::collections::HashMap;
use std::convert::Infallible;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use futures::StreamExt;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use super::agents::{Agents, McpOptions, SwitchRule};
use super::calls::Calls;
use super::feed_follower::{FeedSource, Follower};
use super::relations_cache::RelationsCache;
use super::summary_cache::SummaryCache;
use crate::core::engine::ShapePart;
use crate::core::gate::{ACTS_DEFAULT, ACTS_MAX, Core, key_of};
use crate::core::outcome::{Outcome, Refusal};

/// Nothing larger than this goes to the UI unless the user asked for it.
pub const RESPONSE_CEILING_BYTES: usize = 256 * 1024;
const KEEP_ALIVE: Duration = Duration::from_secs(20);
const SUMMARY_GRAPHS: usize = 500;

pub struct Api {
    core: Arc<Core>,
    door: String,
    feed_interval_ms: u64,
    shape_auto_max_triples: u64,
    cache: Mutex<SummaryCache>,
    relations: Mutex<RelationsCache>,
    /// graph id → shape parts being computed now
    computing: Mutex<HashMap<i64, usize>>,
    events: broadcast::Sender<(String, String)>,
    listening: Mutex<(usize, Option<CancellationToken>)>,
    /// Calls from both faces, by id.
    pub calls: Calls,
    /// Who uses `/mcp`, and whether it is served.
    pub mcp: Arc<Agents>,
    mcp_url: String,
    switch_rule: SwitchRule,
}

pub fn refusal(door: &str, policy: &str, message: &str, cure: Option<&str>) -> Refusal {
    Refusal {
        door: door.to_string(),
        sqlstate: None,
        class: None,
        policy: Some(policy.to_string()),
        message: message.to_string(),
        cure: cure.map(str::to_string),
        detail: None,
        text: format!(
            "REFUSED   {policy}\n{message}\n{}door      {door}\n",
            cure.map(|c| format!("cure      {c}\n")).unwrap_or_default()
        ),
    }
}

pub fn json_response(
    status: StatusCode,
    body: String,
    extra: &[(header::HeaderName, String)],
) -> Response {
    let mut res = Response::new(Body::from(body));
    *res.status_mut() = status;
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    for (k, v) in extra {
        if let Ok(v) = HeaderValue::from_str(v) {
            h.insert(k.clone(), v);
        }
    }
    res
}

pub fn refuse(
    status: StatusCode,
    door: &str,
    policy: &str,
    message: &str,
    cure: Option<&str>,
) -> Response {
    let r: Outcome<()> = Outcome::Refusal(refusal(door, policy, message, cure));
    json_response(status, serde_json::to_string(&r).unwrap_or_default(), &[])
}

/// Runs `fut` in a task of its own; dropping the returned future cancels `ct`.
pub async fn detached<T: Send + 'static>(
    ct: CancellationToken,
    fut: impl Future<Output = T> + Send + 'static,
) -> Option<T> {
    let guard = ct.clone().drop_guard();
    let r = tokio::spawn(fut).await.ok();
    guard.disarm();
    r
}

impl Api {
    pub fn new(
        core: Arc<Core>,
        feed_interval_ms: u64,
        shape_auto_max_triples: u64,
        mcp: McpOptions,
    ) -> Arc<Self> {
        let (events, _) = broadcast::channel(256);
        Arc::new(Self {
            door: core.door().to_string(),
            core,
            feed_interval_ms,
            shape_auto_max_triples,
            cache: Mutex::new(SummaryCache::new(SUMMARY_GRAPHS)),
            relations: Mutex::new(RelationsCache::new()),
            computing: Mutex::default(),
            calls: Calls::new(events.clone()),
            mcp: Agents::new(events.clone(), mcp.exposed),
            mcp_url: mcp.url,
            switch_rule: mcp.rule,
            events,
            listening: Mutex::default(),
        })
    }

    pub fn door(&self) -> &str {
        &self.door
    }

    pub fn core(&self) -> &Arc<Core> {
        &self.core
    }

    /// `/mcp` as the panel shows it: served or not, where, which revisions, who uses it,
    /// and whether this caller may switch it.
    fn mcp_view(
        &self,
        peer: Option<IpAddr>,
        headers: &HeaderMap,
        caller: Option<&crate::server::auth::Who>,
    ) -> Value {
        let snap = self.mcp.snapshot();
        let switch = match self.switch_rule.check(peer, headers, caller) {
            Ok(()) => json!({"allowed": true, "rule": self.switch_rule.describe()}),
            Err(why) => {
                json!({"allowed": false, "rule": self.switch_rule.describe(), "reason": why})
            }
        };
        json!({
            "exposed": snap["exposed"],
            "url": self.mcp_url,
            "protocol_revisions": super::super::mcp::protocol_revisions(),
            "switch": switch,
            "agents": snap["agents"],
            "omitted": snap["omitted"],
            "totals": snap["totals"],
        })
    }

    pub fn broadcast(&self, event: &str, data: Value) {
        let _ = self.events.send((event.to_string(), data.to_string()));
    }

    /// Sends an outcome. A body over the ceiling is replaced by a refusal that says so.
    fn send<T: Serialize>(
        &self,
        outcome: &Outcome<T>,
        extra: &[(header::HeaderName, String)],
    ) -> Response {
        let text = serde_json::to_string(outcome).unwrap_or_default();
        if text.len() > RESPONSE_CEILING_BYTES {
            return refuse(
                StatusCode::OK,
                &self.door,
                "response size",
                &format!(
                    "this answer is {} bytes, over the {RESPONSE_CEILING_BYTES}-byte ceiling for one response, so it was not sent",
                    text.len()
                ),
                Some("ask for less: narrow the request"),
            );
        }
        // A fault with no SQLSTATE never reached a database that could answer.
        let status = if outcome.unreachable() {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::OK
        };
        json_response(status, text, extra)
    }

    fn missing(&self, name: &str) -> Response {
        refuse(
            StatusCode::BAD_REQUEST,
            &self.door,
            "missing argument",
            &format!("the '{name}' query parameter is required"),
            None,
        )
    }

    fn invalid(&self, message: &str) -> Response {
        refuse(
            StatusCode::BAD_REQUEST,
            &self.door,
            "invalid argument",
            message,
            None,
        )
    }

    async fn door_route(self: Arc<Self>, ct: CancellationToken) -> Response {
        let id = self.core.identity(&ct).await;
        let server = json!({"shape_auto_max_triples": self.shape_auto_max_triples, "feed_interval_ms": self.feed_interval_ms});
        let out = id.map(|i| {
            let mut v = serde_json::to_value(i).unwrap_or(Value::Null);
            v["server"] = server;
            v
        });
        self.send(&out, &[])
    }

    async fn list_route(
        self: Arc<Self>,
        if_none_match: Option<String>,
        ct: CancellationToken,
    ) -> Response {
        let list = self.core.list(&ct).await;
        let Some(data) = list.data() else {
            return self.send(&list, &[]);
        };
        // Computed over the rows as sent. The change sequences alone would miss a lock or a
        // change of owner, which leave a graph's sequence where it was.
        let digest = Sha256::digest(serde_json::to_vec(data).unwrap_or_default());
        let etag = format!(
            "\"{}\"",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..20])
        );
        if if_none_match.as_deref() == Some(etag.as_str()) {
            let mut res = Response::new(Body::empty());
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            res.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&etag).expect("ascii"));
            res.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            return res;
        }
        self.send(&list, &[(header::ETAG, etag)])
    }

    fn held_shape(&self, graph_id: i64, key: &crate::core::gate::ContentKey) -> Value {
        let held = self.cache.lock().map(|c| c.lookup(key)).ok();
        let mut v = serde_json::to_value(held).unwrap_or(Value::Null);
        if self
            .computing
            .lock()
            .map(|c| c.contains_key(&graph_id))
            .unwrap_or(false)
        {
            v["state"] = json!("computing");
        }
        v
    }

    async fn glance_route(self: Arc<Self>, iri: String, ct: CancellationToken) -> Response {
        // Side by side, on two connections. The sample has its own small budget, so the
        // glance never waits longer than that for it.
        let (row, sample) = tokio::join!(self.core.row(&iri, &ct), self.core.sample(&iri, &ct));
        let Some(row_data) = row.data() else {
            return self.send(&row, &[]);
        };
        let Some(key) = key_of(row_data) else {
            return self.send(&row, &[]);
        };
        let sample = match &sample {
            Outcome::Result { data, .. } => json!({"state": "ok", "triples": data}),
            Outcome::Refusal(r) => {
                let mut v =
                    json!({"state": "unavailable", "outcome": "refusal", "message": r.message});
                if let Some(p) = &r.policy {
                    v["policy"] = json!(p);
                }
                if let Some(s) = &r.sqlstate {
                    v["sqlstate"] = json!(s);
                }
                v
            }
            Outcome::Fault(f) => {
                let mut v =
                    json!({"state": "unavailable", "outcome": "fault", "message": f.message});
                if let Some(s) = &f.sqlstate {
                    v["sqlstate"] = json!(s);
                }
                v
            }
        };
        // The glance never computes a shape. It reports what the server already holds.
        let shape = self.held_shape(key.graph_id, &key);
        let out = Outcome::result(
            &self.door,
            json!({"iri": iri, "row": row_data, "sample": sample, "shape": shape}),
        );
        self.send(&out, &[])
    }

    async fn shape_route(
        self: Arc<Self>,
        iri: String,
        part: String,
        force: bool,
        ct: CancellationToken,
    ) -> Response {
        let before = self.core.row(&iri, &ct).await;
        let Some(key) = before.data().and_then(key_of) else {
            return self.send(&before, &[]);
        };

        if let Some(p) = ShapePart::parse(&part)
            && !force
        {
            let held = self.cache.lock().map(|c| c.lookup(&key)).ok();
            if let Some(have) = held
                .as_ref()
                .filter(|h| h.state == "cached")
                .and_then(|h| h.part(p))
            {
                let out = Outcome::result(
                    &self.door,
                    json!({"iri": iri, "part": part, "rows": have.rows, "computed_at": have.computed_at,
                           "change_seq": key.change_seq, "stored": true, "from_cache": true}),
                );
                return self.send(&out, &[]);
            }
        }

        let _computing = Computing::start(&self, key.graph_id);

        let computed = self.core.shape_part(&iri, &part, &ct).await;
        let Some(rows) = computed.data().cloned() else {
            return self.send(&computed, &[]);
        };
        if ct.is_cancelled() {
            return self.send(&computed, &[]);
        }
        // Kept only if the graph is the same content after the computation as before it. A
        // write that commits in between costs a recomputation and never a wrong entry.
        let after = self.core.row(&iri, &ct).await;
        let computed_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let same = after.data().and_then(key_of).as_ref() == Some(&key);
        let stored = same
            && ShapePart::parse(&part)
                .map(|p| {
                    self.cache
                        .lock()
                        .map(|mut c| c.store(&key, p, rows.clone(), &computed_at))
                        .unwrap_or(false)
                })
                .unwrap_or(false);
        let out = Outcome::result(
            &self.door,
            json!({"iri": iri, "part": part, "rows": rows, "computed_at": computed_at,
                   "change_seq": key.change_seq, "stored": stored, "from_cache": false}),
        );
        self.send(&out, &[])
    }

    /// The class map of one graph (`part=links`), kept like the summary's parts: for exactly
    /// the content it was computed on.
    async fn links_route(
        self: Arc<Self>,
        iri: String,
        force: bool,
        ct: CancellationToken,
    ) -> Response {
        let before = self.core.row(&iri, &ct).await;
        let Some(row) = before.data() else {
            return self.send(&before, &[]);
        };
        let Some(key) = key_of(row) else {
            return self.send(&before, &[]);
        };
        let num = |k: &str| row.get(k).and_then(Value::as_i64).unwrap_or(0);
        let triples = num("asserted") + num("inferred");
        let heavy = triples as u64 > self.shape_auto_max_triples;
        let reply = |map: &crate::core::engine::ClassMap,
                     computed_at: &str,
                     stored: bool,
                     from_cache: bool| {
            Outcome::result(
                &self.door,
                json!({"iri": iri, "part": "links", "links": map.links, "subclass": map.subclass,
                       "declared": map.declared, "truncated": map.truncated,
                       "limits": {"links": crate::core::gate::CLASS_MAP_LINKS,
                                  "subclass": crate::core::emissions::CLASS_MAP_SUBCLASS,
                                  "declared": crate::core::emissions::CLASS_MAP_DECLARED},
                       "triples": triples, "heavy": heavy, "computed_at": computed_at,
                       "change_seq": key.change_seq, "stored": stored, "from_cache": from_cache}),
            )
        };
        if !force && let Some(have) = self.cache.lock().ok().and_then(|c| c.links(&key)) {
            return self.send(&reply(&have.map, &have.computed_at, true, true), &[]);
        }
        let _computing = Computing::start(&self, key.graph_id);
        let computed = self.core.class_map(&iri, &ct).await;
        let Some(map) = computed.data().cloned() else {
            return self.send(&computed, &[]);
        };
        if ct.is_cancelled() {
            return self.send(&computed, &[]);
        }
        let after = self.core.row(&iri, &ct).await;
        let computed_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let same = after.data().and_then(key_of).as_ref() == Some(&key);
        let stored = same
            && self
                .cache
                .lock()
                .map(|mut c| c.store_links(&key, map.clone(), &computed_at))
                .unwrap_or(false);
        self.send(&reply(&map, &computed_at, stored, false), &[])
    }

    async fn acts_route(
        self: Arc<Self>,
        iri: String,
        after: Option<i64>,
        max: u32,
        ct: CancellationToken,
    ) -> Response {
        let out = self.core.acts(&iri, after, max, &ct).await;
        self.send(&out, &[])
    }

    /// Every listed graph's relations to other graphs and its newest verdict, from the
    /// engine's act record. Only graphs with a new act since the last read are read again.
    async fn relations_route(self: Arc<Self>, ct: CancellationToken) -> Response {
        let heads = self.core.act_heads(&ct).await;
        let Some(heads) = heads.data().cloned() else {
            return self.send(&heads, &[]);
        };
        let now = std::time::Instant::now();
        let stale = self
            .relations
            .lock()
            .map(|mut c| c.stale(&heads, now))
            .unwrap_or_default();
        if !stale.is_empty() {
            let read = self.core.relations(&stale, &ct).await;
            let Some(read) = read.data().cloned() else {
                return self.send(&read, &[]);
            };
            if let Ok(mut c) = self.relations.lock() {
                c.store(&heads, read, now);
            }
        } else if let Ok(mut c) = self.relations.lock() {
            c.store(&heads, vec![], now);
        }
        let names: HashMap<i64, &str> =
            heads.iter().map(|h| (h.graph_id, h.iri.as_str())).collect();
        let name_of = |v: &mut Value| {
            let other = v.get("other_id").and_then(Value::as_i64);
            v["other_iri"] = json!(other.and_then(|o| names.get(&o).copied()));
        };
        let cache = self.relations.lock().ok();
        let graphs: Vec<Value> = heads
            .iter()
            .map(|h| {
                let r = cache.as_ref().and_then(|c| c.get(h.graph_id)).cloned();
                let mut verdict = r.as_ref().and_then(|r| r.verdict.clone());
                if let Some(v) = verdict.as_mut() {
                    name_of(v);
                }
                let mut relations = r.map(|r| r.relations).unwrap_or_default();
                relations.iter_mut().for_each(name_of);
                json!({"iri": h.iri, "graph_id": h.graph_id, "last_act_id": h.last_act_id,
                       "verdict": verdict, "relations": relations})
            })
            .collect();
        drop(cache);
        let key = heads.iter().filter_map(|h| h.last_act_id).max();
        let out = Outcome::result(
            &self.door,
            json!({"key": key, "read": stale.len(), "graphs": graphs}),
        );
        self.send(&out, &[])
    }

    async fn capability_route(self: Arc<Self>, ct: CancellationToken) -> Response {
        let out = self.core.shacl_capability(&ct).await.map(|rows| {
            let mut by_kind: std::collections::BTreeMap<String, usize> = Default::default();
            let mut by_verdict: std::collections::BTreeMap<String, usize> = Default::default();
            for r in &rows {
                let k = |f: &str| r.get(f).and_then(Value::as_str).unwrap_or("?").to_string();
                *by_kind.entry(k("kind")).or_default() += 1;
                *by_verdict.entry(k("verdict")).or_default() += 1;
            }
            json!({
                "features": rows,
                "counts": {"total": rows.len(), "by_kind": by_kind, "by_verdict": by_verdict},
                "not_listed": "SPARQL-based constraint components (sh:ConstraintComponent with validators) have no row: they are not evaluated and pass with conforms true (pgRDF #191)",
            })
        });
        self.send(&out, &[])
    }

    async fn diff_route(self: Arc<Self>, a: String, b: String, ct: CancellationToken) -> Response {
        let out = self.core.diff_summary(&a, &b, &ct).await;
        self.send(&out, &[])
    }

    /// The feed is followed only while somebody listens.
    fn listen(self: &Arc<Self>) -> Listening {
        let mut l = self.listening.lock().expect("not poisoned");
        l.0 += 1;
        if l.0 == 1 {
            let stop = CancellationToken::new();
            l.1 = Some(stop.clone());
            let api = self.clone();
            let source: Arc<dyn FeedSource> = self.core.clone();
            tokio::spawn(async move {
                let a = api.clone();
                let mut follower = Follower::new(
                    source,
                    Arc::new(move |changed: Option<Vec<String>>| {
                        if let Ok(mut r) = a.relations.lock() {
                            r.changed(changed.as_deref());
                        }
                        a.broadcast("inventory", json!({"changed": changed}))
                    }),
                );
                loop {
                    tokio::select! {
                        _ = follower.poll() => {}
                        _ = stop.cancelled() => break,
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(api.feed_interval_ms)) => {}
                        _ = stop.cancelled() => break,
                    }
                }
            });
        }
        Listening(self.clone())
    }

    fn events_route(self: &Arc<Self>) -> Response {
        let rx = self.events.subscribe();
        let listening = self.listen();
        let stream = futures::stream::unfold((rx, listening), |(mut rx, l)| async move {
            loop {
                match rx.recv().await {
                    Ok((event, data)) => {
                        return Some((
                            Ok::<Event, Infallible>(Event::default().event(event).data(data)),
                            (rx, l),
                        ));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        });
        let first = futures::stream::once(async {
            Ok::<Event, Infallible>(Event::default().comment("connected"))
        });
        let mut res = Sse::new(first.chain(stream))
            .keep_alive(KeepAlive::new().interval(KEEP_ALIVE).text("keep-alive"))
            .into_response();
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        );
        res.headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        res
    }
}

/// Says, for as long as it lives, that a shape part of this graph is being computed.
struct Computing<'a>(&'a Api, i64);

impl<'a> Computing<'a> {
    fn start(api: &'a Api, graph_id: i64) -> Self {
        if let Ok(mut c) = api.computing.lock() {
            *c.entry(graph_id).or_default() += 1;
        }
        Computing(api, graph_id)
    }
}

impl Drop for Computing<'_> {
    fn drop(&mut self) {
        if let Ok(mut c) = self.0.computing.lock() {
            match c.get(&self.1).copied() {
                Some(n) if n > 1 => {
                    c.insert(self.1, n - 1);
                }
                _ => {
                    c.remove(&self.1);
                }
            }
        }
    }
}

struct Listening(Arc<Api>);

impl Drop for Listening {
    fn drop(&mut self) {
        if let Ok(mut l) = self.0.listening.lock() {
            l.0 = l.0.saturating_sub(1);
            if l.0 == 0
                && let Some(stop) = l.1.take()
            {
                stop.cancel();
            }
        }
    }
}

fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let authority = origin
        .split_once("://")
        .map(|(_, rest)| rest.trim_end_matches('/'))
        .unwrap_or("");
    !authority.is_empty() && authority.eq_ignore_ascii_case(host)
}

/// The methods each route serves.
fn methods(path: &str) -> Option<&'static [&'static str]> {
    if path
        .strip_prefix("/api/call/")
        .is_some_and(|n| !n.is_empty() && !n.contains('/'))
    {
        return Some(&["POST"]);
    }
    if path
        .strip_prefix("/api/calls/")
        .is_some_and(|n| !n.is_empty() && !n.contains('/'))
    {
        return Some(&["GET", "DELETE"]);
    }
    Some(match path {
        "/api/health"
        | "/api/door"
        | "/api/capabilities"
        | "/api/calls"
        | "/api/graphs"
        | "/api/graphs/glance"
        | "/api/events"
        | "/api/mcp"
        | "/api/graphs/acts"
        | "/api/graphs/relations"
        | "/api/graphs/diff"
        | "/api/engine/shacl-capability" => &["GET"],
        "/api/graphs/shape" | "/api/mcp/exposure" => &["POST"],
        _ => return None,
    })
}

pub async fn handle(State(api): State<Arc<Api>>, req: Request) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let door = api.door.clone();
    let Some(allowed) = methods(&path) else {
        return refuse(
            StatusCode::NOT_FOUND,
            &door,
            "no such route",
            &format!("{path} is not a route of this API"),
            None,
        );
    };
    if !allowed.contains(&method.as_str()) {
        let mut res = refuse(
            StatusCode::METHOD_NOT_ALLOWED,
            &door,
            "method not allowed",
            &format!("{method} is not served at {path}"),
            None,
        );
        res.headers_mut().insert(
            header::ALLOW,
            HeaderValue::from_str(&allowed.join(", ")).expect("ascii"),
        );
        return res;
    }
    let headers = req.headers().clone();
    let caller = req.extensions().get::<crate::server::auth::Who>().cloned();
    let who = caller.as_ref().map(|w| w.sub.clone());
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    if method != Method::GET && method != Method::HEAD {
        // A request that can change something must be JSON and must come from this origin.
        // A page on another site cannot send JSON here without a preflight, and no preflight
        // is ever answered: this server sends no CORS header.
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if !ct.to_ascii_lowercase().starts_with("application/json") {
            return refuse(
                StatusCode::BAD_REQUEST,
                &door,
                "content type",
                "this request must carry Content-Type: application/json",
                None,
            );
        }
        if !same_origin(&headers) {
            let origin = headers
                .get(header::ORIGIN)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            return refuse(
                StatusCode::FORBIDDEN,
                &door,
                "origin not allowed",
                &format!("a request from {origin} cannot change anything here"),
                None,
            );
        }
    }
    let query: HashMap<String, String> = Query::try_from_uri(req.uri())
        .map(|Query(q)| q)
        .unwrap_or_default();
    let ct = CancellationToken::new();
    let failed_door = door.clone();
    let run = |fut: std::pin::Pin<Box<dyn Future<Output = Response> + Send>>| {
        let ct = ct.clone();
        let door = failed_door.clone();
        async move {
            detached(ct, fut).await.unwrap_or_else(|| {
                json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({"outcome": "fault", "door": door, "message": "the server failed to answer",
                           "text": format!("FAULT     the server failed to answer\ndoor      {door}\n")})
                    .to_string(),
                    &[],
                )
            })
        }
    };
    match path.as_str() {
        "/api/health" => json_response(StatusCode::OK, r#"{"ok":true}"#.into(), &[]),
        "/api/capabilities" => api.send(
            &Outcome::result(&api.door, json!({"capabilities": api.core.capabilities()})),
            &[],
        ),
        "/api/calls" => api.send(
            &Outcome::result(&api.door, json!({"calls": api.calls.list()})),
            &[],
        ),
        "/api/events" => api.events_route(),
        "/api/mcp" => api.send(
            &Outcome::result(&api.door, api.mcp_view(peer, &headers, caller.as_ref())),
            &[],
        ),
        "/api/mcp/exposure" => {
            if let Err(why) = api.switch_rule.check(peer, &headers, caller.as_ref()) {
                return refuse(
                    StatusCode::FORBIDDEN,
                    &door,
                    "admin only",
                    &why,
                    Some(api.switch_rule.cure().as_str()),
                );
            }
            let bytes = match axum::body::to_bytes(req.into_body(), BODY_CEILING_BYTES).await {
                Ok(b) => b,
                Err(_) => {
                    return refuse(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        &door,
                        "request size",
                        &format!(
                            "the request body is larger than {BODY_CEILING_BYTES} bytes, the most this server takes in one request"
                        ),
                        None,
                    );
                }
            };
            let Some(on) = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| v.get("on").and_then(Value::as_bool))
            else {
                return refuse(
                    StatusCode::BAD_REQUEST,
                    &door,
                    "invalid body",
                    "the body must be JSON of the form { \"on\": true } or { \"on\": false }",
                    None,
                );
            };
            let changed = api.mcp.set_exposed(on);
            if changed {
                eprintln!(
                    "[console] /mcp switched {} by {}",
                    if on { "on" } else { "off" },
                    who.as_deref().unwrap_or("a caller on this machine")
                );
            }
            api.send(
                &Outcome::result(&api.door, json!({"exposed": on, "changed": changed})),
                &[],
            )
        }
        "/api/door" => run(Box::pin(api.clone().door_route(ct.clone()))).await,
        "/api/graphs" => {
            let inm = headers
                .get(header::IF_NONE_MATCH)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            run(Box::pin(api.clone().list_route(inm, ct.clone()))).await
        }
        "/api/graphs/glance" => match query.get("iri").filter(|s| !s.is_empty()) {
            None => api.missing("iri"),
            Some(iri) => run(Box::pin(api.clone().glance_route(iri.clone(), ct.clone()))).await,
        },
        "/api/graphs/shape" => {
            let (Some(iri), Some(part)) = (
                query.get("iri").filter(|s| !s.is_empty()),
                query.get("part").filter(|s| !s.is_empty()),
            ) else {
                return api.missing(if query.get("iri").is_none_or(|s| s.is_empty()) {
                    "iri"
                } else {
                    "part"
                });
            };
            let force = query.get("force").map(String::as_str) == Some("1");
            if part == "links" {
                return run(Box::pin(api.clone().links_route(
                    iri.clone(),
                    force,
                    ct.clone(),
                )))
                .await;
            }
            run(Box::pin(api.clone().shape_route(
                iri.clone(),
                part.clone(),
                force,
                ct.clone(),
            )))
            .await
        }
        "/api/graphs/acts" => {
            let Some(iri) = query.get("iri").filter(|s| !s.is_empty()) else {
                return api.missing("iri");
            };
            let max = match query.get("max").filter(|s| !s.is_empty()) {
                None => ACTS_DEFAULT,
                Some(m) => match m.parse::<u32>() {
                    Ok(n) if (1..=ACTS_MAX).contains(&n) => n,
                    _ => {
                        return api.invalid(&format!(
                            "max is how many acts one page holds, a whole number from 1 to {ACTS_MAX}, got '{m}'"
                        ));
                    }
                },
            };
            let after = match query.get("after").filter(|s| !s.is_empty()) {
                None => None,
                Some(a) => match a.parse::<i64>() {
                    Ok(n) if n > 0 => Some(n),
                    _ => {
                        return api.invalid(&format!(
                            "after is the act id a page ends at (the 'next' of the page before), got '{a}'"
                        ));
                    }
                },
            };
            run(Box::pin(api.clone().acts_route(
                iri.clone(),
                after,
                max,
                ct.clone(),
            )))
            .await
        }
        "/api/graphs/relations" => run(Box::pin(api.clone().relations_route(ct.clone()))).await,
        "/api/engine/shacl-capability" => {
            run(Box::pin(api.clone().capability_route(ct.clone()))).await
        }
        "/api/graphs/diff" => {
            let (Some(a), Some(b)) = (
                query.get("a").filter(|s| !s.is_empty()),
                query.get("b").filter(|s| !s.is_empty()),
            ) else {
                return api.missing(if query.get("a").is_none_or(|s| s.is_empty()) {
                    "a"
                } else {
                    "b"
                });
            };
            run(Box::pin(api.clone().diff_route(
                a.clone(),
                b.clone(),
                ct.clone(),
            )))
            .await
        }
        p if p.starts_with("/api/call/") => {
            let name = percent_decode(&p["/api/call/".len()..]).unwrap_or_default();
            let bytes = match axum::body::to_bytes(req.into_body(), BODY_CEILING_BYTES).await {
                Ok(b) => b,
                Err(_) => {
                    return refuse(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        &door,
                        "request size",
                        &format!(
                            "the request body is larger than {BODY_CEILING_BYTES} bytes, the most this server takes in one request"
                        ),
                        Some(
                            "send less inline: a url or a file source carries a source of any size",
                        ),
                    );
                }
            };
            api.clone().call_route(name, &bytes, who).await
        }
        p if p.starts_with("/api/calls/") => {
            let id = percent_decode(&p["/api/calls/".len()..]).unwrap_or_default();
            let found = if method == Method::DELETE {
                api.calls.cancel(&id, &door)
            } else {
                api.calls.get(&id, &door)
            };
            match found {
                Some(v) => json_response(StatusCode::OK, v.to_string(), &[]),
                None => refuse(
                    StatusCode::NOT_FOUND,
                    &door,
                    "no such call",
                    &format!(
                        "no call has the id '{id}': it never ran here, or it is no longer kept"
                    ),
                    None,
                ),
            }
        }
        _ => unreachable!("every path in methods() is routed"),
    }
}

/// The most a request body may hold: enough for a pasted source, not for a whole large graph.
pub const BODY_CEILING_BYTES: usize = 4 * 1024 * 1024;

pub fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

impl Api {
    async fn call_route(
        self: Arc<Self>,
        name: String,
        body: &[u8],
        who: Option<String>,
    ) -> Response {
        let invalid = || {
            refuse(
                StatusCode::BAD_REQUEST,
                &self.door,
                "invalid body",
                "the body must be JSON of the form { \"args\": { … } }, or empty",
                None,
            )
        };
        let parsed: Value = if body.iter().all(u8::is_ascii_whitespace) {
            json!({})
        } else {
            match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => return invalid(),
            }
        };
        let Some(obj) = parsed.as_object() else {
            return invalid();
        };
        let args = match obj.get("args") {
            None | Some(Value::Null) => serde_json::Map::new(),
            Some(Value::Object(m)) => m.clone(),
            Some(_) => return invalid(),
        };
        let cap = self
            .core
            .capabilities()
            .into_iter()
            .find(|c| c.name == name || c.tool == name);
        let (n, _id, token) = self.calls.start(
            cap.as_ref().map_or(name.as_str(), |c| c.name.as_str()),
            cap.as_ref().map(|c| c.budget_s),
            "api",
            who.clone(),
        );
        let long = cap.as_ref().is_some_and(|c| c.long);
        let api = self.clone();
        let t = token.clone();
        let task = tokio::spawn(async move {
            let outcome = api.core.call_as(&name, &args, &t, None, who).await;
            let unreachable = outcome.unreachable();
            (api.calls.finish(n, outcome), unreachable)
        });
        // A read whose caller left is cancelled, so nothing runs for nobody. A long-budget
        // call goes on: it may be half way through a write, and its answer is kept by id.
        let guard = (!long).then(|| token.clone().drop_guard());
        let done = task.await;
        if let Some(g) = guard {
            g.disarm();
        }
        match done {
            Ok((envelope, unreachable)) => json_response(
                if unreachable { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK },
                envelope.to_string(),
                &[],
            ),
            Err(_) => json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"outcome": "fault", "door": self.door, "message": "the server failed to answer"}).to_string(),
                &[],
            ),
        }
    }
}
