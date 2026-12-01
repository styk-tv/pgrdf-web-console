//! The call registry: every capability call from either face, `/api` or `/mcp`, by id.
//! Finished calls are kept in memory for a while. The database is the record; this server
//! is not.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use serde_json::{Map, Value, json};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::core::outcome::Outcome;

const KEPT_CALLS: usize = 100;

pub struct Entry {
    pub id: String,
    pub capability: String,
    /// `api` or `mcp`.
    pub via: &'static str,
    /// The login's subject, when logins are on.
    pub who: Option<String>,
    pub state: &'static str,
    started: Instant,
    elapsed_ms: u64,
    budget_s: Option<u64>,
    pub token: CancellationToken,
    pub outcome: Option<Outcome<Value>>,
}

pub struct Calls {
    entries: Mutex<BTreeMap<u64, Entry>>,
    serial: AtomicU64,
    events: broadcast::Sender<(String, String)>,
}

impl Calls {
    pub fn new(events: broadcast::Sender<(String, String)>) -> Self {
        Self {
            entries: Mutex::default(),
            serial: AtomicU64::new(0),
            events,
        }
    }

    fn view(e: &Entry) -> Value {
        let elapsed = if e.state == "running" {
            e.started.elapsed().as_millis() as u64
        } else {
            e.elapsed_ms
        };
        let mut v = json!({"id": e.id, "capability": e.capability, "via": e.via, "state": e.state, "elapsed_ms": elapsed, "budget_s": e.budget_s});
        if let Some(w) = &e.who {
            v["who"] = json!(w);
        }
        v
    }

    fn announce(&self, e: &Entry) {
        let mut v = json!({"id": e.id, "capability": e.capability, "via": e.via, "state": e.state});
        if let Some(o) = &e.outcome {
            v["outcome"] = json!(match o {
                Outcome::Result { .. } => "result",
                Outcome::Refusal(_) => "refusal",
                Outcome::Fault(_) => "fault",
            });
        }
        v["elapsed_ms"] = Self::view(e)["elapsed_ms"].clone();
        let _ = self.events.send(("call".into(), v.to_string()));
    }

    /// Registers a call that is starting. Its token cancels it.
    pub fn start(
        &self,
        capability: &str,
        budget_s: Option<u64>,
        via: &'static str,
        who: Option<String>,
    ) -> (u64, String, CancellationToken) {
        let n = self.serial.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("c-{n:04}");
        let token = CancellationToken::new();
        let e = Entry {
            id: id.clone(),
            capability: capability.to_string(),
            via,
            who,
            state: "running",
            started: Instant::now(),
            elapsed_ms: 0,
            budget_s,
            token: token.clone(),
            outcome: None,
        };
        self.announce(&e);
        if let Ok(mut m) = self.entries.lock() {
            m.insert(n, e);
        }
        (n, id, token)
    }

    /// Records how a call ended, and returns its envelope.
    pub fn finish(&self, n: u64, outcome: Outcome<Value>) -> Value {
        let mut m = self.entries.lock().expect("not poisoned");
        let Some(e) = m.get_mut(&n) else {
            return Value::Null;
        };
        e.elapsed_ms = e.started.elapsed().as_millis() as u64;
        e.state = match &outcome {
            Outcome::Refusal(r) if r.policy.as_deref() == Some("cancelled") => "cancelled",
            _ => "finished",
        };
        eprintln!(
            "[console] call {} {} via {} by {} · {} · {} ms",
            e.id,
            e.capability,
            e.via,
            e.who.as_deref().unwrap_or("anonymous"),
            match &outcome {
                Outcome::Result { .. } => "result".to_string(),
                Outcome::Refusal(r) => format!(
                    "refusal {}",
                    r.policy.as_deref().or(r.sqlstate.as_deref()).unwrap_or("")
                ),
                Outcome::Fault(f) => format!("fault {}", f.sqlstate.as_deref().unwrap_or("")),
            },
            e.elapsed_ms
        );
        e.outcome = Some(outcome);
        self.announce(e);
        let envelope = Self::envelope(e);
        while m.len() > KEPT_CALLS {
            let Some(old) = m
                .iter()
                .find(|(_, e)| e.state != "running")
                .map(|(k, _)| *k)
            else {
                break;
            };
            m.remove(&old);
        }
        envelope
    }

    /// The call, the door, then the outcome's own fields.
    fn envelope(e: &Entry) -> Value {
        let mut out = Map::new();
        out.insert("call".into(), Self::view(e));
        let Some(o) = &e.outcome else {
            return Value::Object(out);
        };
        let Value::Object(fields) = serde_json::to_value(o).unwrap_or_default() else {
            return Value::Object(out);
        };
        out.insert(
            "door".into(),
            fields.get("door").cloned().unwrap_or(Value::Null),
        );
        for (k, v) in fields {
            if k != "door" {
                out.insert(k, v);
            }
        }
        Value::Object(out)
    }

    /// Newest first.
    pub fn list(&self) -> Vec<Value> {
        self.entries
            .lock()
            .map(|m| m.values().rev().map(Self::view).collect())
            .unwrap_or_default()
    }

    fn find<T>(&self, id: &str, f: impl FnOnce(&Entry) -> T) -> Option<T> {
        self.entries
            .lock()
            .ok()?
            .values()
            .find(|e| e.id == id)
            .map(f)
    }

    /// The envelope of a finished call, or the call alone while it runs.
    pub fn get(&self, id: &str, door: &str) -> Option<Value> {
        self.find(id, |e| {
            if e.outcome.is_some() {
                Self::envelope(e)
            } else {
                json!({"call": Self::view(e), "door": door})
            }
        })
    }

    pub fn cancel(&self, id: &str, door: &str) -> Option<Value> {
        self.find(id, |e| {
            e.token.cancel();
            json!({"call": Self::view(e), "door": door})
        })
    }
}
