//! Who uses `/mcp`, and the switch that turns it off and on while the server runs.
//!
//! `/mcp` is stateless, so there is no MCP session to ask who is there. Every request is
//! put down to an *agent* instead: the login's subject (with logins off, the caller's
//! address) together with the client's name. A client names itself in `initialize`, or in
//! each request's `_meta` from revision 2026-07-28 on. A request that carries no name is
//! matched to the client that last named itself from the same place with the same
//! `User-Agent`; failing that, the `User-Agent` stands in for the name.
//!
//! Kept in memory only, for the newest agents, and never holding a token.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, header};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::core::outcome::Outcome;
use crate::server::auth::Who;
use crate::server::settings::{Cidr, is_loopback, ranges};

/// The most agents kept; the least recently seen go first.
pub const KEPT_AGENTS: usize = 256;
/// An agent seen within this long (or with a call in flight) counts as active.
pub const ACTIVE_WINDOW: Duration = Duration::from_secs(300);
/// Counter changes reach the event stream at most this often.
pub const EVENT_INTERVAL: Duration = Duration::from_secs(1);
/// What a call to a tool this server does not have is counted under.
pub const UNKNOWN_TOOL: &str = "(unknown tool)";
/// The agent list sent in one answer stays under this, well inside the API's ceiling.
const LIST_BYTES: usize = 192 * 1024;

const NAME_MAX: usize = 80;
const VERSION_MAX: usize = 40;
const USER_AGENT_MAX: usize = 160;
const SUB_MAX: usize = 128;
const REVISION_MAX: usize = 32;

/// Printable, trimmed and no longer than `max` characters. Whatever a client sends about
/// itself is shown, so it is kept short.
fn clip(s: &str, max: usize) -> Option<String> {
    let clean: String = s.chars().filter(|c| !c.is_control()).collect();
    let t = clean.trim();
    if t.is_empty() {
        return None;
    }
    if t.chars().count() <= max {
        return Some(t.to_string());
    }
    let mut out: String = t.chars().take(max - 1).collect();
    out.push('…');
    Some(out)
}

fn stamp(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// What one `/mcp` request says about whoever sent it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Sighting {
    /// The login's subject, when logins are on.
    pub sub: Option<String>,
    pub remote: Option<IpAddr>,
    pub user_agent: Option<String>,
    /// The client's own name and version, when this request carries them.
    pub client: Option<(String, Option<String>)>,
    pub revision: Option<String>,
}

impl Sighting {
    /// Reads the headers, the login, the peer and the JSON-RPC message (one, or a batch).
    pub fn read(
        headers: &HeaderMap,
        who: Option<&Who>,
        remote: Option<IpAddr>,
        message: Option<&Value>,
    ) -> Self {
        let text = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let messages: Vec<&Value> = match message {
            Some(Value::Array(list)) => list.iter().collect(),
            Some(m) => vec![m],
            None => vec![],
        };
        let named = |v: Option<&Value>| {
            let v = v?;
            let name = clip(v.get("name")?.as_str()?, NAME_MAX)?;
            let version = v
                .get("version")
                .and_then(Value::as_str)
                .and_then(|s| clip(s, VERSION_MAX));
            Some((name, version))
        };
        let mut client = None;
        let mut body_revision = None;
        for m in messages {
            let params = m.get("params");
            let meta = params.and_then(|p| p.get("_meta"));
            if m.get("method").and_then(Value::as_str) == Some("initialize") {
                client = client.or_else(|| named(params.and_then(|p| p.get("clientInfo"))));
                body_revision = body_revision.or_else(|| {
                    params
                        .and_then(|p| p.get("protocolVersion"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            }
            client = client
                .or_else(|| named(meta.and_then(|m| m.get("io.modelcontextprotocol/clientInfo"))));
            body_revision = body_revision.or_else(|| {
                meta.and_then(|m| m.get("io.modelcontextprotocol/protocolVersion"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        }
        Self {
            sub: who.and_then(|w| clip(&w.sub, SUB_MAX)),
            remote: remote.map(|ip| ip.to_canonical()),
            user_agent: text(header::USER_AGENT.as_str()).and_then(|s| clip(&s, USER_AGENT_MAX)),
            client,
            revision: text("mcp-protocol-version")
                .or(body_revision)
                .and_then(|s| clip(&s, REVISION_MAX)),
        }
    }

    /// Who is behind the request: the login when there is one, else the address.
    fn principal(&self) -> String {
        match (&self.sub, &self.remote) {
            (Some(sub), _) => format!("sub:{sub}"),
            (None, Some(ip)) => format!("ip:{ip}"),
            (None, None) => "unknown".into(),
        }
    }
}

/// One agent: a principal and a client name.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AgentKey {
    principal: String,
    name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NamedBy {
    ClientInfo,
    UserAgent,
    Unknown,
}

impl NamedBy {
    fn as_str(self) -> &'static str {
        match self {
            NamedBy::ClientInfo => "clientInfo",
            NamedBy::UserAgent => "user-agent",
            NamedBy::Unknown => "unknown",
        }
    }
}

struct Agent {
    id: String,
    named_by: NamedBy,
    version: Option<String>,
    revision: Option<String>,
    user_agent: Option<String>,
    remote: Option<IpAddr>,
    sub: Option<String>,
    first_seen: DateTime<Utc>,
    last_seen: DateTime<Utc>,
    seen_at: Instant,
    requests: u64,
    tool_calls: BTreeMap<String, u64>,
    last_tool: Option<String>,
    in_flight: u64,
    refusals: u64,
    cancels: u64,
    faults: u64,
}

impl Agent {
    fn active(&self, now: Instant) -> bool {
        self.in_flight > 0 || now.saturating_duration_since(self.seen_at) <= ACTIVE_WINDOW
    }

    fn view(&self, key: &AgentKey, now: Instant) -> Value {
        json!({
            "id": self.id,
            "name": key.name,
            "named_by": self.named_by.as_str(),
            "version": self.version,
            "protocol_revision": self.revision,
            "user_agent": self.user_agent,
            "remote": self.remote.map(|ip| ip.to_string()),
            "sub": self.sub,
            "first_seen": stamp(self.first_seen),
            "last_seen": stamp(self.last_seen),
            "idle_ms": now.saturating_duration_since(self.seen_at).as_millis() as u64,
            "active": self.active(now),
            "requests": self.requests,
            "tool_calls": self.tool_calls,
            "tool_calls_total": self.tool_calls.values().sum::<u64>(),
            "last_tool": self.last_tool,
            "in_flight": self.in_flight,
            "refusals": self.refusals,
            "cancels": self.cancels,
            "faults": self.faults,
        })
    }
}

#[derive(Default)]
struct Inner {
    agents: HashMap<AgentKey, Agent>,
    /// Agents whose counters moved since the last update went out.
    dirty: HashSet<AgentKey>,
    last_update: Option<Instant>,
    /// An update is already due.
    pending: bool,
}

pub struct Agents {
    exposed: AtomicBool,
    events: broadcast::Sender<(String, String)>,
    interval: Duration,
    serial: AtomicU64,
    /// Since the server started, including agents no longer kept.
    requests: AtomicU64,
    tool_calls: AtomicU64,
    in_flight: AtomicU64,
    inner: Mutex<Inner>,
}

impl Agents {
    pub fn new(events: broadcast::Sender<(String, String)>, exposed: bool) -> Arc<Self> {
        Self::with_interval(events, exposed, EVENT_INTERVAL)
    }

    pub fn with_interval(
        events: broadcast::Sender<(String, String)>,
        exposed: bool,
        interval: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            exposed: AtomicBool::new(exposed),
            events,
            interval,
            serial: AtomicU64::new(0),
            requests: AtomicU64::new(0),
            tool_calls: AtomicU64::new(0),
            in_flight: AtomicU64::new(0),
            inner: Mutex::default(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn emit(&self, data: Value) {
        let _ = self.events.send(("mcp".into(), data.to_string()));
    }

    pub fn exposed(&self) -> bool {
        self.exposed.load(Ordering::SeqCst)
    }

    /// Turns `/mcp` on or off. Says whether that changed anything.
    pub fn set_exposed(&self, on: bool) -> bool {
        let changed = self.exposed.swap(on, Ordering::SeqCst) != on;
        if changed {
            self.emit(json!({"kind": "exposure", "exposed": on}));
        }
        changed
    }

    /// Records a request and returns the agent it is put down to.
    pub fn seen(self: &Arc<Self>, s: &Sighting) -> AgentKey {
        self.seen_at(s, Instant::now(), Utc::now())
    }

    fn seen_at(self: &Arc<Self>, s: &Sighting, now: Instant, wall: DateTime<Utc>) -> AgentKey {
        self.requests.fetch_add(1, Ordering::SeqCst);
        let principal = s.principal();
        let mut inner = self.lock();
        let (name, named_by) = match &s.client {
            Some((name, _)) => (name.clone(), NamedBy::ClientInfo),
            None => inner
                .agents
                .iter()
                .filter(|(k, a)| {
                    k.principal == principal
                        && a.named_by == NamedBy::ClientInfo
                        && a.user_agent == s.user_agent
                })
                .max_by_key(|(_, a)| a.seen_at)
                .map(|(k, _)| (k.name.clone(), NamedBy::ClientInfo))
                .or_else(|| s.user_agent.clone().map(|ua| (ua, NamedBy::UserAgent)))
                .unwrap_or_else(|| ("unknown".into(), NamedBy::Unknown)),
        };
        let key = AgentKey { principal, name };
        if let Some(a) = inner.agents.get_mut(&key) {
            a.requests += 1;
            a.last_seen = wall;
            a.seen_at = now;
            a.remote = s.remote.or(a.remote);
            a.sub = s.sub.clone().or(a.sub.take());
            a.user_agent = s.user_agent.clone().or(a.user_agent.take());
            a.revision = s.revision.clone().or(a.revision.take());
            if let Some((_, Some(v))) = &s.client {
                a.version = Some(v.clone());
            }
            self.changed(&mut inner, key.clone());
            return key;
        }
        let n = self.serial.fetch_add(1, Ordering::SeqCst) + 1;
        let agent = Agent {
            id: format!("a-{n:04}"),
            named_by,
            version: s.client.as_ref().and_then(|(_, v)| v.clone()),
            revision: s.revision.clone(),
            user_agent: s.user_agent.clone(),
            remote: s.remote,
            sub: s.sub.clone(),
            first_seen: wall,
            last_seen: wall,
            seen_at: now,
            requests: 1,
            tool_calls: BTreeMap::new(),
            last_tool: None,
            in_flight: 0,
            refusals: 0,
            cancels: 0,
            faults: 0,
        };
        let view = agent.view(&key, now);
        inner.agents.insert(key.clone(), agent);
        while inner.agents.len() > KEPT_AGENTS {
            // The least recently seen goes, sparing any with a call still running.
            let old = inner
                .agents
                .iter()
                .min_by_key(|(_, a)| (a.in_flight > 0, a.seen_at))
                .map(|(k, _)| k.clone());
            let Some(old) = old else { break };
            inner.agents.remove(&old);
            inner.dirty.remove(&old);
        }
        let totals = self.totals(&inner, now);
        self.emit(json!({"kind": "agent", "agent": view, "totals": totals}));
        key
    }

    /// A request turned away because `/mcp` is off.
    pub fn refused(self: &Arc<Self>, key: &AgentKey) {
        let mut inner = self.lock();
        if let Some(a) = inner.agents.get_mut(key) {
            a.refusals += 1;
            self.changed(&mut inner, key.clone());
        }
    }

    /// A tool call is starting. `tool` is the name the agent asked for, or [`UNKNOWN_TOOL`].
    pub fn tool_started(self: &Arc<Self>, key: &AgentKey, tool: &str) {
        self.tool_calls.fetch_add(1, Ordering::SeqCst);
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        let mut inner = self.lock();
        if let Some(a) = inner.agents.get_mut(key) {
            *a.tool_calls.entry(tool.to_string()).or_default() += 1;
            a.last_tool = Some(tool.to_string());
            a.in_flight += 1;
            self.changed(&mut inner, key.clone());
        }
    }

    /// A tool call has ended, however it ended.
    pub fn tool_finished(self: &Arc<Self>, key: &AgentKey, outcome: &Outcome<Value>) {
        // Never below zero. A plain compare-and-swap: `fetch_update` is deprecated on newer
        // stable compilers and not yet on older ones.
        let mut n = self.in_flight.load(Ordering::SeqCst);
        while let Err(seen) = self.in_flight.compare_exchange_weak(
            n,
            n.saturating_sub(1),
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            n = seen;
        }
        let mut inner = self.lock();
        if let Some(a) = inner.agents.get_mut(key) {
            a.in_flight = a.in_flight.saturating_sub(1);
            match outcome {
                Outcome::Result { .. } => {}
                Outcome::Refusal(r) if r.policy.as_deref() == Some("cancelled") => a.cancels += 1,
                Outcome::Refusal(_) => a.refusals += 1,
                Outcome::Fault(_) => a.faults += 1,
            }
            self.changed(&mut inner, key.clone());
        }
    }

    /// Notes a change, and sends an update now or once the interval since the last is up.
    fn changed(self: &Arc<Self>, inner: &mut Inner, key: AgentKey) {
        inner.dirty.insert(key);
        if inner.pending {
            return;
        }
        let now = Instant::now();
        let wait = inner
            .last_update
            .map(|t| {
                self.interval
                    .saturating_sub(now.saturating_duration_since(t))
            })
            .unwrap_or_default();
        if wait.is_zero() {
            self.flush(inner, now);
            return;
        }
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => {
                inner.pending = true;
                let me = self.clone();
                rt.spawn(async move {
                    tokio::time::sleep(wait).await;
                    let mut inner = me.lock();
                    me.flush(&mut inner, Instant::now());
                });
            }
            Err(_) => self.flush(inner, now),
        }
    }

    fn flush(&self, inner: &mut Inner, now: Instant) {
        inner.pending = false;
        inner.last_update = Some(now);
        let dirty: Vec<AgentKey> = inner.dirty.drain().collect();
        let agents: Vec<Value> = dirty
            .iter()
            .filter_map(|k| inner.agents.get(k).map(|a| a.view(k, now)))
            .collect();
        if agents.is_empty() {
            return;
        }
        self.emit(json!({"kind": "update", "agents": agents, "totals": self.totals(inner, now)}));
    }

    fn totals(&self, inner: &Inner, now: Instant) -> Value {
        json!({
            "agents": inner.agents.len(),
            "active_5m": inner.agents.values().filter(|a| a.active(now)).count(),
            "requests": self.requests.load(Ordering::SeqCst),
            "tool_calls": self.tool_calls.load(Ordering::SeqCst),
            "in_flight": self.in_flight.load(Ordering::SeqCst),
        })
    }

    /// Exposure, the agents (most recently seen first) and the totals.
    pub fn snapshot(&self) -> Value {
        self.snapshot_at(Instant::now())
    }

    fn snapshot_at(&self, now: Instant) -> Value {
        let inner = self.lock();
        let mut list: Vec<(&AgentKey, &Agent)> = inner.agents.iter().collect();
        list.sort_by(|a, b| b.1.seen_at.cmp(&a.1.seen_at).then(b.1.id.cmp(&a.1.id)));
        let mut agents = vec![];
        let mut bytes = 0;
        for (k, a) in &list {
            let v = a.view(k, now);
            bytes += v.to_string().len();
            if bytes > LIST_BYTES {
                break;
            }
            agents.push(v);
        }
        json!({
            "exposed": self.exposed(),
            "agents": agents,
            "omitted": list.len() - agents.len(),
            "totals": self.totals(&inner, now),
        })
    }
}

/// How `/mcp` is set up at start.
#[derive(Debug, Clone, PartialEq)]
pub struct McpOptions {
    /// Served from the start; the switch can change it while the server runs.
    pub exposed: bool,
    /// The public `/mcp` URL, as an agent is told to reach it.
    pub url: String,
    pub rule: SwitchRule,
}

/// Who may switch `/mcp` off and on.
#[derive(Debug, Clone, PartialEq)]
pub enum SwitchRule {
    /// Logins off: a caller that reaches the server directly, by a loopback host name, from
    /// this machine or from one of these address ranges (`CONSOLE_MCP_SWITCH_FROM`).
    Loopback(Vec<Cidr>),
    /// Logins on: a token that carries this scope. None: nobody.
    Scope(Option<String>),
}

const RELAY_HEADERS: [&str; 3] = ["forwarded", "x-forwarded-for", "x-real-ip"];

impl SwitchRule {
    /// The rule for these settings. With logins on, the address ranges play no part.
    pub fn new(logins: bool, admin_scope: Option<String>, switch_from: Vec<Cidr>) -> SwitchRule {
        if logins {
            SwitchRule::Scope(admin_scope)
        } else {
            SwitchRule::Loopback(switch_from)
        }
    }

    pub fn describe(&self) -> String {
        match self {
            SwitchRule::Loopback(from) if from.is_empty() => {
                "a caller on this machine (loopback)".into()
            }
            SwitchRule::Loopback(from) => format!(
                "a caller on this machine (loopback) or from {} (CONSOLE_MCP_SWITCH_FROM)",
                ranges(from)
            ),
            SwitchRule::Scope(Some(s)) => format!("a login whose token carries the scope '{s}'"),
            SwitchRule::Scope(None) => {
                "nobody: logins are on and no admin scope is set (CONSOLE_MCP_ADMIN_SCOPE)".into()
            }
        }
    }

    pub fn cure(&self) -> String {
        match self {
            SwitchRule::Loopback(from) if from.is_empty() => {
                "switch it from the machine the console runs on, or list the caller's address range in CONSOLE_MCP_SWITCH_FROM and restart".into()
            }
            SwitchRule::Loopback(from) => format!(
                "switch it from the machine the console runs on or from an address in {}, directly (no proxy) and by a loopback host name such as localhost",
                ranges(from)
            ),
            SwitchRule::Scope(Some(s)) => format!("sign in with a token that carries '{s}'"),
            SwitchRule::Scope(None) => {
                "set CONSOLE_MCP_ADMIN_SCOPE, or set CONSOLE_MCP and restart".into()
            }
        }
    }

    /// Ok when this caller may switch `/mcp`; otherwise why not.
    pub fn check(
        &self,
        peer: Option<IpAddr>,
        headers: &HeaderMap,
        who: Option<&Who>,
    ) -> Result<(), String> {
        match self {
            SwitchRule::Loopback(from) => {
                let Some(peer) = peer else {
                    return Err("the server cannot tell where this request came from".into());
                };
                let peer = peer.to_canonical();
                if !peer.is_loopback() && !from.iter().any(|r| r.contains(peer)) {
                    return Err(if from.is_empty() {
                        format!(
                            "{peer} is not this machine: only a caller on loopback may switch /mcp"
                        )
                    } else {
                        format!(
                            "{peer} is neither this machine nor in CONSOLE_MCP_SWITCH_FROM ({}): only a caller on loopback or in those ranges may switch /mcp",
                            ranges(from)
                        )
                    });
                }
                let whom = if from.is_empty() {
                    "a caller on this machine"
                } else {
                    "a caller on this machine or in CONSOLE_MCP_SWITCH_FROM"
                };
                if RELAY_HEADERS.iter().any(|h| headers.contains_key(*h)) {
                    return Err(format!(
                        "this request was relayed by a proxy: only {whom} may switch /mcp"
                    ));
                }
                let host = headers
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .map(crate::server::http::host_name)
                    .unwrap_or_default();
                if !is_loopback(&host) {
                    return Err(format!(
                        "the request names the host '{host}': only {whom}, using a loopback name, may switch /mcp"
                    ));
                }
                Ok(())
            }
            SwitchRule::Scope(None) => Err(
                "logins are on and no admin scope is set, so nobody may switch /mcp while the server runs"
                    .into(),
            ),
            SwitchRule::Scope(Some(scope)) => match who {
                Some(w) if w.scopes.iter().any(|s| s == scope) => Ok(()),
                Some(_) => Err(format!(
                    "the token does not carry the scope '{scope}' that switching /mcp needs"
                )),
                None => Err("switching /mcp needs a login".into()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, Ipv6Addr};

    use axum::http::HeaderValue;

    use super::*;
    use crate::core::outcome::{Fault, Refusal};

    fn agents() -> (Arc<Agents>, broadcast::Receiver<(String, String)>) {
        let (tx, rx) = broadcast::channel(1024);
        (
            Agents::with_interval(tx, true, Duration::from_millis(60)),
            rx,
        )
    }

    fn from(ip: [u8; 4], ua: Option<&str>) -> Sighting {
        Sighting {
            remote: Some(IpAddr::V4(Ipv4Addr::from(ip))),
            user_agent: ua.map(str::to_string),
            ..Default::default()
        }
    }

    fn named(mut s: Sighting, name: &str, version: &str) -> Sighting {
        s.client = Some((name.into(), Some(version.into())));
        s
    }

    fn view(a: &Agents) -> Value {
        a.snapshot()
    }

    fn refusal(policy: &str) -> Outcome<Value> {
        Outcome::Refusal(Refusal {
            door: "d".into(),
            sqlstate: None,
            class: None,
            policy: Some(policy.into()),
            message: "m".into(),
            cure: None,
            detail: None,
            text: String::new(),
        })
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    #[test]
    fn a_client_is_named_by_initialize_and_its_later_requests_are_put_down_to_it() {
        let (a, _rx) = agents();
        let k1 = a.seen(&named(
            from([127, 0, 0, 1], Some("ua/1")),
            "claude-code",
            "2.1",
        ));
        let k2 = a.seen(&from([127, 0, 0, 1], Some("ua/1")));
        assert_eq!(k1, k2);
        let v = view(&a);
        assert_eq!(v["agents"].as_array().unwrap().len(), 1);
        let one = &v["agents"][0];
        assert_eq!(one["name"], json!("claude-code"));
        assert_eq!(one["named_by"], json!("clientInfo"));
        assert_eq!(one["version"], json!("2.1"));
        assert_eq!(one["requests"], json!(2));
        assert_eq!(one["remote"], json!("127.0.0.1"));
    }

    #[test]
    fn without_a_client_name_the_user_agent_stands_in_and_without_that_unknown() {
        let (a, _rx) = agents();
        a.seen(&from([127, 0, 0, 1], Some("curl/8")));
        a.seen(&from([127, 0, 0, 1], None));
        let v = view(&a);
        let names: HashSet<String> = v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| format!("{}|{}", x["name"], x["named_by"]))
            .collect();
        assert_eq!(
            names,
            HashSet::from([
                "\"curl/8\"|\"user-agent\"".to_string(),
                "\"unknown\"|\"unknown\"".to_string()
            ])
        );
    }

    #[test]
    fn agents_are_keyed_by_address_and_name_with_logins_off_and_by_subject_with_logins_on() {
        let (a, _rx) = agents();
        a.seen(&named(from([127, 0, 0, 1], None), "x", "1"));
        a.seen(&named(from([127, 0, 0, 2], None), "x", "1"));
        a.seen(&named(from([127, 0, 0, 1], None), "y", "1"));
        assert_eq!(view(&a)["totals"]["agents"], json!(3));

        let (b, _rx) = agents();
        let mut s = named(from([10, 0, 0, 1], None), "x", "1");
        s.sub = Some("user-1".into());
        let k1 = b.seen(&s);
        s.remote = Some(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2)));
        let k2 = b.seen(&s);
        assert_eq!(k1, k2, "one login from two addresses is one agent");
        let v = view(&b);
        assert_eq!(v["agents"][0]["sub"], json!("user-1"));
        assert_eq!(
            v["agents"][0]["remote"],
            json!("10.0.0.2"),
            "the last address"
        );
    }

    #[test]
    fn the_newest_256_agents_are_kept_and_one_with_a_call_running_is_spared() {
        let (a, _rx) = agents();
        let t0 = Instant::now();
        let wall = Utc::now();
        let first = a.seen_at(&named(from([127, 0, 0, 1], None), "busy", "1"), t0, wall);
        a.tool_started(&first, "pgrdf_query");
        for i in 0..300u32 {
            let s = named(from([127, 0, 0, 1], None), &format!("c{i}"), "1");
            a.seen_at(&s, t0 + Duration::from_millis(i as u64 + 1), wall);
        }
        let v = a.snapshot_at(t0 + Duration::from_secs(1));
        assert_eq!(v["totals"]["agents"], json!(KEPT_AGENTS));
        let names: Vec<String> = v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names[0], "c299", "most recently seen first");
        assert!(names.contains(&"busy".to_string()));
        assert!(!names.contains(&"c0".to_string()));
        assert_eq!(v["totals"]["requests"], json!(301), "counted since start");
    }

    #[test]
    fn counters_follow_each_call_to_its_end() {
        let (a, _rx) = agents();
        let k = a.seen(&named(from([127, 0, 0, 1], None), "x", "1"));
        for _ in 0..5 {
            a.tool_started(&k, "pgrdf_query");
        }
        a.tool_started(&k, "pgrdf_status");
        let v = view(&a);
        assert_eq!(v["agents"][0]["in_flight"], json!(6));
        assert_eq!(v["totals"]["in_flight"], json!(6));
        a.tool_finished(&k, &Outcome::result("d", json!(1)));
        a.tool_finished(&k, &refusal("cancelled"));
        a.tool_finished(&k, &refusal("budget"));
        a.tool_finished(
            &k,
            &Outcome::Fault(Fault {
                door: "d".into(),
                sqlstate: None,
                message: "m".into(),
                hint: None,
                detail: None,
                text: String::new(),
            }),
        );
        a.refused(&k);
        let one = &view(&a)["agents"][0];
        assert_eq!(
            one["tool_calls"],
            json!({"pgrdf_query": 5, "pgrdf_status": 1})
        );
        assert_eq!(one["tool_calls_total"], json!(6));
        assert_eq!(one["last_tool"], json!("pgrdf_status"));
        assert_eq!(one["in_flight"], json!(2));
        assert_eq!(
            (&one["cancels"], &one["refusals"], &one["faults"]),
            (&json!(1), &json!(2), &json!(1))
        );
        let v = view(&a);
        assert_eq!(v["totals"]["tool_calls"], json!(6));
        assert_eq!(v["totals"]["in_flight"], json!(2));
    }

    #[test]
    fn an_agent_not_seen_for_five_minutes_is_no_longer_active_unless_a_call_runs() {
        let (a, _rx) = agents();
        let t0 = Instant::now();
        let quiet = a.seen_at(&named(from([127, 0, 0, 1], None), "q", "1"), t0, Utc::now());
        let busy = a.seen_at(&named(from([127, 0, 0, 1], None), "b", "1"), t0, Utc::now());
        a.tool_started(&busy, "pgrdf_query");
        let _ = quiet;
        assert_eq!(a.snapshot_at(t0)["totals"]["active_5m"], json!(2));
        let later = a.snapshot_at(t0 + ACTIVE_WINDOW + Duration::from_secs(1));
        assert_eq!(later["totals"]["active_5m"], json!(1));
        assert_eq!(later["totals"]["agents"], json!(2));
    }

    #[test]
    fn what_a_client_says_about_itself_is_kept_short_and_printable() {
        let (a, _rx) = agents();
        let long = "n".repeat(500);
        let s = Sighting::read(
            &headers(&[("user-agent", &"u".repeat(500))]),
            None,
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            Some(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {"protocolVersion": "2025-11-25", "clientInfo": {"name": long, "version": "1\u{0007}2"}}})),
        );
        a.seen(&s);
        let one = &view(&a)["agents"][0];
        assert_eq!(one["name"].as_str().unwrap().chars().count(), NAME_MAX);
        assert_eq!(
            one["user_agent"].as_str().unwrap().chars().count(),
            USER_AGENT_MAX
        );
        assert_eq!(one["version"], json!("12"));
    }

    #[test]
    fn the_revision_comes_from_the_header_else_from_initialize_else_from_meta() {
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "clientInfo": {"name": "c", "version": "9"}}});
        let s = Sighting::read(&HeaderMap::new(), None, None, Some(&init));
        assert_eq!(s.revision.as_deref(), Some("2025-06-18"));
        assert_eq!(s.client, Some(("c".into(), Some("9".into()))));
        let s = Sighting::read(
            &headers(&[("mcp-protocol-version", "2025-11-25")]),
            None,
            None,
            Some(&init),
        );
        assert_eq!(s.revision.as_deref(), Some("2025-11-25"));
        let meta = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {"_meta": {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {"name": "m", "version": "3"}}}});
        let s = Sighting::read(&HeaderMap::new(), None, None, Some(&meta));
        assert_eq!(s.revision.as_deref(), Some("2026-07-28"));
        assert_eq!(s.client, Some(("m".into(), Some("3".into()))));
        let mapped = Sighting::read(
            &HeaderMap::new(),
            None,
            Some(IpAddr::V6(Ipv4Addr::LOCALHOST.to_ipv6_mapped())),
            None,
        );
        assert_eq!(mapped.remote, Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }

    #[test]
    fn a_login_is_kept_by_its_subject_alone_and_never_by_its_token() {
        let who = Who {
            sub: "user-1".into(),
            scopes: vec!["mcp:tools".into()],
        };
        let s = Sighting::read(
            &headers(&[("authorization", "Bearer secret-token")]),
            Some(&who),
            None,
            None,
        );
        let (a, _rx) = agents();
        a.seen(&s);
        let text = view(&a).to_string();
        assert!(text.contains("user-1"));
        assert!(!text.contains("secret-token"));
    }

    fn mcp_events(rx: &mut broadcast::Receiver<(String, String)>) -> Vec<Value> {
        let mut out = vec![];
        while let Ok((event, data)) = rx.try_recv() {
            assert_eq!(event, "mcp");
            out.push(serde_json::from_str(&data).unwrap());
        }
        out
    }

    #[tokio::test]
    async fn a_new_agent_and_a_flip_of_the_switch_are_announced_at_once() {
        let (a, mut rx) = agents();
        a.seen(&named(from([127, 0, 0, 1], None), "x", "1"));
        assert!(a.set_exposed(false));
        assert!(!a.set_exposed(false), "already off: nothing changes");
        let ev = mcp_events(&mut rx);
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert_eq!(ev[0]["kind"], json!("agent"));
        assert_eq!(ev[0]["agent"]["name"], json!("x"));
        assert_eq!(ev[0]["totals"]["agents"], json!(1));
        assert_eq!(ev[1], json!({"kind": "exposure", "exposed": false}));
        assert!(!a.exposed());
    }

    #[tokio::test]
    async fn counter_changes_reach_the_stream_at_most_once_per_interval_and_the_last_counts_arrive()
    {
        let (tx, mut rx) = broadcast::channel(1024);
        let a = Agents::with_interval(tx, true, Duration::from_millis(400));
        let k = a.seen(&named(from([127, 0, 0, 1], None), "x", "1"));
        mcp_events(&mut rx);
        let started = Instant::now();
        for _ in 0..50 {
            a.tool_started(&k, "pgrdf_query");
        }
        let first = mcp_events(&mut rx);
        assert_eq!(first.len(), 1, "the first change goes out at once");
        assert_eq!(first[0]["kind"], json!("update"));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            mcp_events(&mut rx).is_empty(),
            "the rest wait out the interval"
        );
        let mut later = vec![];
        while later.is_empty() && started.elapsed() < Duration::from_secs(3) {
            tokio::time::sleep(Duration::from_millis(20)).await;
            later = mcp_events(&mut rx);
        }
        assert!(started.elapsed() >= Duration::from_millis(400));
        assert_eq!(later.len(), 1, "{later:?}");
        assert_eq!(later[0]["agents"][0]["in_flight"], json!(50));
        assert_eq!(later[0]["totals"]["tool_calls"], json!(50));
    }

    #[test]
    fn with_logins_off_only_a_direct_caller_on_loopback_may_switch() {
        let rule = SwitchRule::Loopback(vec![]);
        let local = Some(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let host = headers(&[("host", "127.0.0.1:3301")]);
        assert!(rule.check(local, &host, None).is_ok());
        assert!(
            rule.check(
                Some(IpAddr::V6(Ipv6Addr::LOCALHOST)),
                &headers(&[("host", "[::1]:3301")]),
                None
            )
            .is_ok()
        );
        assert!(
            rule.check(Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 9))), &host, None)
                .is_err()
        );
        assert!(rule.check(None, &host, None).is_err(), "an unknown peer");
        let relayed = headers(&[
            ("host", "127.0.0.1:3301"),
            ("x-forwarded-for", "203.0.113.4"),
        ]);
        assert!(
            rule.check(local, &relayed, None).is_err(),
            "through a proxy"
        );
        let named = headers(&[("host", "console.local")]);
        assert!(
            rule.check(local, &named, None).is_err(),
            "a proxy's host name"
        );
    }

    #[test]
    fn with_logins_off_a_direct_caller_from_a_listed_range_may_switch_too() {
        let from = vec![
            Cidr::parse("172.17.0.0/16").unwrap(),
            Cidr::parse("fd00::/8").unwrap(),
        ];
        let rule = SwitchRule::Loopback(from.clone());
        let bridge = Some(IpAddr::V4(Ipv4Addr::new(172, 17, 0, 1)));
        let host = headers(&[("host", "localhost:3303")]);
        assert!(rule.check(bridge, &host, None).is_ok());
        assert!(
            rule.check(
                Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
                &headers(&[("host", "127.0.0.1:3303")]),
                None
            )
            .is_ok(),
            "loopback still may"
        );
        let mapped = Some(IpAddr::V6(
            Ipv4Addr::new(172, 17, 255, 255).to_ipv6_mapped(),
        ));
        assert!(rule.check(mapped, &host, None).is_ok(), "a v4-mapped peer");
        let v6 = Some(IpAddr::V6("fd12::7".parse().unwrap()));
        assert!(rule.check(v6, &host, None).is_ok());

        let relayed = headers(&[
            ("host", "localhost:3303"),
            ("x-forwarded-for", "172.17.0.9"),
        ]);
        let e = rule.check(bridge, &relayed, None).unwrap_err();
        assert!(e.contains("relayed by a proxy"), "{e}");
        for relay in ["forwarded", "x-real-ip"] {
            let h = headers(&[("host", "localhost:3303"), (relay, "for=172.17.0.9")]);
            assert!(rule.check(bridge, &h, None).is_err(), "{relay}");
        }
        let named = headers(&[("host", "console.local")]);
        let e = rule.check(bridge, &named, None).unwrap_err();
        assert!(e.contains("console.local"), "{e}");
        let by_address = headers(&[("host", "172.17.0.2:3303")]);
        assert!(
            rule.check(bridge, &by_address, None).is_err(),
            "the container's own address is not a loopback name"
        );

        for outside in [[172, 18, 0, 1], [172, 16, 255, 255], [192, 168, 1, 9]] {
            let e = rule
                .check(Some(IpAddr::V4(Ipv4Addr::from(outside))), &host, None)
                .unwrap_err();
            assert!(
                e.contains("172.17.0.0/16, fd00::/8") && e.contains("CONSOLE_MCP_SWITCH_FROM"),
                "{e}"
            );
        }
        assert!(rule.check(None, &host, None).is_err(), "an unknown peer");

        assert_eq!(
            rule.describe(),
            "a caller on this machine (loopback) or from 172.17.0.0/16, fd00::/8 (CONSOLE_MCP_SWITCH_FROM)"
        );
        assert!(
            rule.cure().contains("172.17.0.0/16, fd00::/8"),
            "{}",
            rule.cure()
        );
        let plain = SwitchRule::Loopback(vec![]);
        assert_eq!(plain.describe(), "a caller on this machine (loopback)");
        assert!(plain.cure().contains("CONSOLE_MCP_SWITCH_FROM"));
        assert!(
            plain.check(bridge, &host, None).is_err(),
            "without the setting the bridge may not"
        );
    }

    #[test]
    fn the_rule_follows_the_login_setting_and_logins_on_ignore_the_ranges() {
        let from = vec![Cidr::parse("172.17.0.0/16").unwrap()];
        assert_eq!(
            SwitchRule::new(false, Some("x".into()), from.clone()),
            SwitchRule::Loopback(from.clone())
        );
        let on = SwitchRule::new(true, Some("console:admin".into()), from);
        assert_eq!(on, SwitchRule::Scope(Some("console:admin".into())));
        let bridge = Some(IpAddr::V4(Ipv4Addr::new(172, 17, 0, 1)));
        assert!(
            on.check(bridge, &headers(&[("host", "localhost")]), None)
                .is_err()
        );
        assert!(!on.describe().contains("172.17"));
    }

    #[test]
    fn with_logins_on_the_token_must_carry_the_admin_scope_and_without_one_set_nobody_may() {
        let host = headers(&[("host", "127.0.0.1:3301")]);
        let local = Some(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let who = |scopes: &[&str]| Who {
            sub: "u".into(),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
        };
        let rule = SwitchRule::Scope(Some("console:admin".into()));
        assert!(
            rule.check(None, &host, Some(&who(&["mcp:tools", "console:admin"])))
                .is_ok()
        );
        let e = rule
            .check(local, &host, Some(&who(&["mcp:tools"])))
            .unwrap_err();
        assert!(e.contains("console:admin"), "{e}");
        assert!(rule.check(local, &host, None).is_err());
        let nobody = SwitchRule::Scope(None);
        assert!(
            nobody
                .check(local, &host, Some(&who(&["console:admin"])))
                .is_err(),
            "loopback is not enough with logins on"
        );
    }
}
