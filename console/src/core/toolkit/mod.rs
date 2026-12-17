//! The toolkit: runs the tools that came from pgrdf-mcp inside this server.
//!
//! pgrdf-mcp served one caller over stdio, one call at a time, on one connection. Here
//! every call gets its own state and its own connection, so calls from two faces cannot
//! touch each other. Reads run side by side. Calls with the long budget, which are every
//! write plus backup and export, run one at a time in the order they came.

pub mod call;
pub mod text;
pub mod tools;

#[cfg(test)]
pub(crate) mod tests;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use self::call::{Args, BUDGET_LONG_S, BUDGET_READ_S, Call, CallRecord, Shared, ToolEnv, invalid};
use self::text::{L, pad};
use crate::core::db::Backend;
use crate::core::outcome::{
    DbError, Failure, Fault, Outcome, PolicyRefusal, Refusal, is_sqlstate, to_outcome,
};

pub const PREFIX: &str = "pgrdf_";

pub type RunFn = for<'a> fn(&'a mut Call, &'a Args) -> BoxFuture<'a, Result<Value, Failure>>;
pub type RenderFn = fn(&ToolEnv, &Args, &Value) -> Option<String>;
pub type NextFn = fn(&Args, &Value) -> Option<String>;

/// Which verbs write: the guard's scope. Reads are never blocked.
#[derive(Clone, Copy)]
pub enum Writes {
    No,
    Yes,
    /// Writes only with these arguments (modules load=true, sync import=true, backup restore).
    When(fn(&Args) -> bool),
}

#[derive(Clone)]
pub struct ToolDef {
    pub name: &'static str,
    pub desc: &'static str,
    /// Each argument and its description. `timeout_s` is added to every tool.
    pub args: &'static [(&'static str, &'static str)],
    pub req: &'static [&'static str],
    pub writes: Writes,
    /// Takes the long budget: every write, plus backup and export.
    pub long: bool,
    pub run: RunFn,
    pub render: RenderFn,
    pub next: NextFn,
}

pub fn no_render(_: &ToolEnv, _: &Args, _: &Value) -> Option<String> {
    None
}
pub fn no_next(_: &Args, _: &Value) -> Option<String> {
    None
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ArgDescriptor {
    pub name: String,
    pub description: String,
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Capability {
    /// Without the `pgrdf_` prefix: `query`.
    pub name: String,
    /// As MCP lists it: `pgrdf_query`.
    pub tool: String,
    pub description: String,
    /// `read`, `write` or `read or write`.
    pub class: String,
    pub long: bool,
    /// Whole seconds, as v0.3 and pgrdf-mcp wrote them.
    pub budget_s: u64,
    pub args: Vec<ArgDescriptor>,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub struct Toolkit {
    backend: Arc<dyn Backend>,
    env: Arc<ToolEnv>,
    tools: Vec<ToolDef>,
    shared: Mutex<Arc<Mutex<Shared>>>,
    /// The long-call lane: one at a time, in the order they came (tokio's mutex is fair).
    long_lane: tokio::sync::Mutex<()>,
}

fn short(tool: &str) -> &str {
    tool.strip_prefix(PREFIX).unwrap_or(tool)
}

/// Whether a tool takes a call budget (`timeout_s`). pgrdf-mcp gives every tool one but
/// `pgrdf_reload`, which runs no statement of its own.
fn budgeted(t: &ToolDef) -> bool {
    t.name != "pgrdf_reload"
}

fn timeout_desc(long: bool) -> String {
    format!(
        "call budget in seconds, enforced by the database on every statement (default {}; 0 = unbounded)",
        if long { BUDGET_LONG_S } else { BUDGET_READ_S }
    )
}

impl Toolkit {
    pub fn new(backend: Arc<dyn Backend>, env: ToolEnv, tools: Vec<ToolDef>) -> Arc<Self> {
        tools::reload::mark_started();
        Arc::new(Self {
            backend,
            env: Arc::new(env),
            tools,
            shared: Mutex::new(Arc::default()),
            long_lane: tokio::sync::Mutex::new(()),
        })
    }

    pub fn env(&self) -> &ToolEnv {
        &self.env
    }

    /// A new backend may face another engine: what was learned about the old one is forgotten.
    pub fn forget(&self) {
        if let Ok(mut s) = self.shared.lock() {
            *s = Arc::default();
        }
    }

    fn find(&self, name: &str) -> Option<&ToolDef> {
        self.tools
            .iter()
            .find(|t| t.name == name || short(t.name) == name)
    }

    pub fn capabilities(&self) -> Vec<Capability> {
        self.tools
            .iter()
            .map(|t| {
                let class = match t.writes {
                    Writes::No => "read",
                    Writes::Yes => "write",
                    Writes::When(_) => "read or write",
                };
                let blocked = self.env.read_only() && matches!(t.writes, Writes::Yes);
                let mut args: Vec<ArgDescriptor> = t
                    .args
                    .iter()
                    .map(|(n, d)| ArgDescriptor {
                        name: n.to_string(),
                        description: d.to_string(),
                        required: t.req.contains(n),
                    })
                    .collect();
                if budgeted(t) {
                    args.push(ArgDescriptor {
                        name: "timeout_s".into(),
                        description: timeout_desc(t.long),
                        required: false,
                    });
                }
                Capability {
                    name: short(t.name).to_string(),
                    tool: t.name.to_string(),
                    description: t.desc.to_string(),
                    class: class.into(),
                    long: t.long,
                    budget_s: if t.long {
                        BUDGET_LONG_S as u64
                    } else {
                        BUDGET_READ_S as u64
                    },
                    args,
                    available: !blocked,
                    reason: blocked.then(|| "read-only posture".to_string()),
                }
            })
            .collect()
    }

    /// Arguments are text. A number or a boolean is taken as its text.
    fn clean(&self, t: &ToolDef, raw: &Map<String, Value>) -> Result<Args, Failure> {
        let mut args = Args::new();
        for (k, v) in raw {
            if v.is_null() {
                continue;
            }
            let budget = budgeted(t).then_some("timeout_s");
            if !t.args.iter().any(|(n, _)| n == k) && Some(k.as_str()) != budget {
                let names: Vec<&str> = t.args.iter().map(|(n, _)| *n).chain(budget).collect();
                let cure = if names.is_empty() {
                    "it takes no arguments".to_string()
                } else {
                    format!("its arguments are: {}", names.join(", "))
                };
                return Err(invalid(format!("{} has no argument '{k}'", short(t.name)))
                    .cure(cure)
                    .into());
            }
            let text = match v {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                Value::Array(_) => {
                    return Err(invalid(format!(
                        "the argument '{k}' must be a text value, got a list"
                    ))
                    .into());
                }
                _ => {
                    return Err(invalid(format!(
                        "the argument '{k}' must be a text value, got object"
                    ))
                    .into());
                }
            };
            args.insert(k.clone(), text);
        }
        for k in t.req {
            if args.get(*k).is_none_or(|v| v.is_empty()) {
                return Err(invalid(format!("{} needs the argument '{k}'", short(t.name))).into());
            }
        }
        Ok(args)
    }

    /// What a caller may point the server at. pgrdf-mcp ran as its user's own process and
    /// checked none of this; a served door has callers who are not the server.
    fn fences(&self, args: &Args) -> Result<(), Failure> {
        if let Some(url) = args.get("url")
            && !url.starts_with("https://")
        {
            return Err(invalid(format!("a url source must be an https URL, got '{url}'")).into());
        }
        let roots = &self.env.file_roots;
        let inside = |p: &str| {
            let path = Path::new(p);
            path.is_absolute()
                && !path.components().any(|c| {
                    matches!(
                        c,
                        std::path::Component::ParentDir | std::path::Component::CurDir
                    )
                })
                && roots.iter().any(|r| path == r || path.starts_with(r))
        };
        for name in ["file", "roots"] {
            let Some(v) = args.get(name) else { continue };
            let list: Vec<&str> = if name == "roots" {
                v.split(':')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect()
            } else {
                vec![v.as_str()]
            };
            for p in list {
                if !inside(p) {
                    let cure = if roots.is_empty() {
                        "no folder is allowed: the server's operator lists them in CONSOLE_FILE_ROOTS".to_string()
                    } else {
                        format!(
                            "use an absolute path under one of: {}",
                            roots
                                .iter()
                                .map(|r| r.display().to_string())
                                .collect::<Vec<_>>()
                                .join(", ")
                        )
                    };
                    return Err(invalid(format!(
                        "'{p}' is not inside a folder this server may read"
                    ))
                    .cure(cure)
                    .into());
                }
            }
        }
        if let Some(v) = args.get("version") {
            let ok = v.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
                && v.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
            if !ok {
                return Err(invalid(format!(
                    "a version is a plain name such as v3.11, got '{v}'"
                ))
                .into());
            }
        }
        Ok(())
    }

    /// Runs one capability. `/mcp` and `/api/` both reach the tools through this.
    pub async fn call(
        &self,
        name: &str,
        raw: &Map<String, Value>,
        ct: &CancellationToken,
    ) -> Outcome<Value> {
        self.call_with(name, raw, ct, None).await
    }

    /// As `call`, telling `progress` each step the tool reports.
    pub async fn call_with(
        &self,
        name: &str,
        raw: &Map<String, Value>,
        ct: &CancellationToken,
        progress: Option<call::Progress>,
    ) -> Outcome<Value> {
        self.call_as(name, raw, ct, progress, None).await
    }

    /// As `call_with`, for `agent` (a token's subject): a write declares it to the engine.
    pub async fn call_as(
        &self,
        name: &str,
        raw: &Map<String, Value>,
        ct: &CancellationToken,
        progress: Option<call::Progress>,
        agent: Option<String>,
    ) -> Outcome<Value> {
        let Some(t) = self.find(name).cloned() else {
            return self.envelope(
                &PolicyRefusal::new(
                    format!("no capability is named '{name}'"),
                    "unknown capability",
                )
                .cure("the registry lists every capability and its arguments")
                .into(),
            );
        };
        let args = match self.clean(&t, raw).and_then(|a| self.fences(&a).map(|_| a)) {
            Ok(a) => a,
            Err(f) => return self.envelope(&f),
        };
        if !t.long {
            return self.run(&t, &args, ct, progress, agent).await;
        }
        let _turn = tokio::select! {
            turn = self.long_lane.lock() => turn,
            _ = ct.cancelled() => {
                return self.envelope(
                    &PolicyRefusal::new("cancelled by the caller while it waited its turn: it never started, and nothing ran", "cancelled").into(),
                );
            }
        };
        self.run(&t, &args, ct, progress, agent).await
    }

    async fn run(
        &self,
        t: &ToolDef,
        args: &Args,
        ct: &CancellationToken,
        progress: Option<call::Progress>,
        agent: Option<String>,
    ) -> Outcome<Value> {
        let shared = self.shared.lock().map(|s| s.clone()).unwrap_or_default();
        let mut call = Call::new(self.backend.clone(), shared, self.env.clone(), ct.clone());
        call.progress = progress;
        call.agent = agent;
        let r = self.guarded(t, args, &mut call).await;
        let failed = r.is_err();
        let (done, writes) = call
            .record
            .as_ref()
            .map(|c| (c.done, c.writes))
            .unwrap_or((0, false));
        call.finish(failed).await;
        match r {
            Ok(mut v) => {
                if let Value::Object(m) = &mut v {
                    m.insert("_door".into(), json!(self.env.door));
                }
                let text = (t.render)(&self.env, args, &v).map(|body| {
                    let body = format!("{body}\n{}", L("door", &self.env.door));
                    match (t.next)(args, &v) {
                        Some(next) => format!("{body}\n\n{}{next}\n\n", pad("next", 14)),
                        None => format!("{body}\n\n"),
                    }
                });
                Outcome::Result {
                    door: self.env.door.clone(),
                    data: v,
                    text,
                }
            }
            Err(_) if ct.is_cancelled() => {
                let committed = if done > 0 {
                    format!(
                        "{done} earlier statement(s) of this call had already committed{}",
                        if writes {
                            ". This verb writes, so state may have changed: read before any retry"
                        } else {
                            " (reads: nothing changed)"
                        }
                    )
                } else {
                    "Nothing this call ran had committed".to_string()
                };
                self.envelope(
                    &PolicyRefusal::new(
                        format!("{} was cancelled by the caller: its running statement was stopped and rolled back. {committed}.", short(t.name)),
                        "cancelled",
                    )
                    .into(),
                )
            }
            Err(f) => self.envelope(&f),
        }
    }

    /// The wrapper every tool runs in: its budget, the bench assertion, the session
    /// settings, the read-only guard. A 57014 is turned into what it means.
    async fn guarded(&self, t: &ToolDef, args: &Args, call: &mut Call) -> Result<Value, Failure> {
        let (budget_s, source) = budget_of(t.long, args)?;
        let writes = match t.writes {
            Writes::No => false,
            Writes::Yes => true,
            Writes::When(f) => f(args),
        };
        call.record = Some(CallRecord {
            verb: t.name.to_string(),
            budget_s,
            budget_ms: (budget_s * 1000.0) as u64,
            deadline: Instant::now() + Duration::from_secs_f64(budget_s.min(1e9)),
            source,
            done: 0,
            writes,
            role_capped: false,
        });
        let r = async {
            bench_check(call).await?;
            assert_bench(call, t.name)?;
            upgrade_session(call).await?;
            // The setup reads above are not the tool's: only its own statements are counted
            // when a cancel or an overrun reports what had committed.
            if let Some(r) = call.record.as_mut() {
                r.done = 0;
            }
            if writes && self.env.read_only() {
                return Err(PolicyRefusal::new(
                    format!(
                        "{} refused: {} is a read-only door.\nThis database belongs to another application, which manages its own writes; pgRDF access here is SELECT so you can read and compare. A write through pgRDF carries no identity — it would land unattributed in a kernel-governed substrate (I22).",
                        t.name, self.env.door
                    ),
                    "read-only posture",
                )
                .cure("read and compare here; write through a full-posture door, or seal through the pgCK door where the act gets an identity")
                .into());
            }
            (t.run)(call, args).await
        }
        .await;
        r.map_err(|e| overrun(e, call))
    }

    /// A refusal or a fault, with the plain text pgrdf-mcp gave it.
    fn envelope(&self, f: &Failure) -> Outcome<Value> {
        envelope(f, &self.env.door)
    }
}

/// A refusal or a fault on `door`, with the plain text pgrdf-mcp gave it: every outcome of
/// a tool call that is not a result, including those turned away before the tool ran.
pub fn envelope(f: &Failure, door: &str) -> Outcome<Value> {
    let env = classify(f);
    let text = format!("{}\n{}", render_error(&env), L("door", door));
    if env.refusal {
        Outcome::Refusal(Refusal {
            door: door.to_string(),
            sqlstate: env.sqlstate,
            class: env.class,
            policy: env.policy,
            message: env.error,
            cure: env.hint,
            detail: env.detail,
            text,
        })
    } else {
        Outcome::Fault(Fault {
            door: door.to_string(),
            sqlstate: env.sqlstate,
            message: env.error,
            hint: env.hint,
            detail: env.detail,
            text,
        })
    }
}

/// The budget of one call, from `timeout_s` or the default.
fn budget_of(long: bool, args: &Args) -> Result<(f64, &'static str), Failure> {
    let dflt = if long { BUDGET_LONG_S } else { BUDGET_READ_S };
    let Some(raw) = args.get("timeout_s").filter(|s| !s.is_empty()) else {
        return Ok((dflt, "default"));
    };
    match raw.trim().parse::<f64>() {
        Ok(s) if s.is_finite() && s >= 0.0 => Ok((s, "timeout_s")),
        _ => Err(invalid(format!(
            "timeout_s must be a number of seconds ≥ 0, got '{raw}'"
        ))
        .cure(format!(
            "omit it for the default ({dflt} s), or pass 0 for unbounded"
        ))
        .into()),
    }
}

/// Connect protocol steps 1+2: who this connection is, asked once per door and cached.
/// The role name is the bench assertion: `pgrdf_mcp__<instance>`.
pub async fn bench_check(call: &mut Call) -> Result<call::Bench, Failure> {
    if let Some(b) = call.shared.lock().ok().and_then(|s| s.bench.clone()) {
        return Ok(b);
    }
    let named = call.q("select to_json(current_user);", &[]).await?;
    let named = named.as_str().unwrap_or_default().to_string();
    let expected = (!call.env.instance.is_empty())
        .then(|| format!("pgrdf_mcp__{}", call.env.instance.replace('-', "_")));
    let verdict = match &expected {
        None => "unasserted",
        Some(e) if *e == named => "confirmed",
        Some(_) => "MISMATCH",
    };
    let b = call::Bench {
        named,
        expected,
        verdict: verdict.into(),
    };
    if let Ok(mut s) = call.shared.lock() {
        s.bench = Some(b.clone());
    }
    Ok(b)
}

fn assert_bench(call: &Call, verb: &str) -> Result<(), Failure> {
    let Some(b) = call.shared.lock().ok().and_then(|s| s.bench.clone()) else {
        return Ok(());
    };
    if b.verdict != "MISMATCH" {
        return Ok(());
    }
    Err(PolicyRefusal::new(
        format!(
            "{verb} refused: this connection is not authenticated as this bench's own role.\n  registration expects  {}\n  connected as          {}\nThe role name IS the bench assertion: a role exists only on its own bench, so a wrong door fails at authentication — this refusal means PGRDF_USER and PGRDF_INSTANCE in the registration disagree with each other.",
            b.expected.unwrap_or_default(),
            b.named
        ),
        "bench assertion (current_user)",
    )
    .cure("align PGRDF_USER with pgrdf_mcp__<instance underscores> in the registration, then reconnect /mcp")
    .into())
}

/// The session facts read once per door: the dead-caller check and the role's own
/// statement timeout (its login default, unaffected by any SET LOCAL).
async fn upgrade_session(call: &mut Call) -> Result<(), Failure> {
    let (asked_check, asked_timeout) = call
        .shared
        .lock()
        .map(|s| (s.conn_check.is_some(), s.role_timeout_ms.is_some()))
        .unwrap_or((true, true));
    if !asked_check {
        let v = call
            .q(
                "set client_connection_check_interval = '10s'; select to_json(true);",
                &[],
            )
            .await;
        if let Ok(mut s) = call.shared.lock() {
            s.conn_check = Some(v.ok().map(|_| "10s".to_string()));
        }
    }
    if !asked_timeout {
        let v = call.q("select to_json(reset_val::bigint) from pg_settings where name = 'statement_timeout';", &[]).await;
        let ms = v.ok().and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as u64;
        if let Ok(mut s) = call.shared.lock() {
            s.role_timeout_ms = Some(ms);
        }
    }
    Ok(())
}

/// A 57014 means three different things; only one of them is a verdict.
fn overrun(e: Failure, call: &Call) -> Failure {
    let Failure::Db(d) = &e else { return e };
    if d.code.as_deref() != Some("57014") {
        return e;
    }
    let Some(c) = call.record.as_ref() else {
        return e;
    };
    if d.message.to_ascii_lowercase().contains("statement timeout") {
        let after = if c.done > 0 {
            format!(
                "\n{} earlier statement(s) of this call had already committed{}",
                c.done,
                if c.writes {
                    " — this verb writes, so state may have changed: query before any retry (I21)"
                } else {
                    " (reads — nothing changed)"
                }
            )
        } else {
            "\nNothing this call ran had committed.".to_string()
        };
        let role_timeout = call
            .shared
            .lock()
            .ok()
            .and_then(|s| s.role_timeout_ms)
            .unwrap_or(0);
        let limit = if c.budget_ms == 0 || c.role_capped {
            format!(
                "this role's own statement_timeout ({} s, set by the operator)",
                role_timeout as f64 / 1000.0
            )
        } else {
            format!("its {} s call budget ({})", c.budget_s, c.source)
        };
        return PolicyRefusal::new(
            format!("{} ran past {limit} — the database cancelled the running statement and rolled it back.{after}", c.verb),
            "call budget",
        )
        .cure("re-run with timeout_s=<seconds> — an explicit budget is the caller's own word and overrides the default and the role's — or narrow the query; the overrun is the information")
        .into();
    }
    Failure::Db(DbError {
        code: Some("57014".into()),
        message: if call.is_cancelled() {
            format!(
                "{} cancelled by the client (notifications/cancelled) — its backend was signalled; no verdict was reached",
                c.verb
            )
        } else {
            format!(
                "{} was cancelled from OUTSIDE this server (another session's pg_cancel_backend?) — no verdict was reached; query before any retry",
                c.verb
            )
        },
        ..Default::default()
    })
}

/// pgrdf-mcp's error envelope (its spec section 5).
#[derive(Debug, Clone, PartialEq)]
pub struct Envelope {
    pub refusal: bool,
    pub policy: Option<String>,
    pub sqlstate: Option<String>,
    pub class: Option<String>,
    pub error: String,
    pub hint: Option<String>,
    pub detail: Option<String>,
}

pub fn classify(f: &Failure) -> Envelope {
    match f {
        Failure::Policy(p) => Envelope {
            refusal: true,
            policy: Some(p.policy.clone()),
            sqlstate: None,
            class: None,
            error: p.message.clone(),
            hint: p.cure.clone().filter(|s| !s.is_empty()),
            detail: None,
        },
        Failure::Db(e) => {
            let code = e.code.clone().filter(|c| is_sqlstate(c));
            let hint = e.hint.clone().filter(|s| !s.is_empty());
            let detail = e.detail.clone().filter(|s| !s.is_empty());
            // The same labels as the core's outcome (they came from the same table).
            if let Some(c) = &code
                && let Outcome::<()>::Refusal(r) = to_outcome(f, "")
            {
                return Envelope {
                    refusal: true,
                    policy: None,
                    sqlstate: Some(c.clone()),
                    class: r.class,
                    error: e.message.clone(),
                    hint,
                    detail,
                };
            }
            Envelope {
                refusal: false,
                policy: None,
                sqlstate: code,
                class: None,
                error: e.message.clone(),
                hint,
                detail,
            }
        }
    }
}

/// The error path's text: refusal or fault, visibly.
pub fn render_error(env: &Envelope) -> String {
    let mut lines = vec![];
    if env.refusal {
        lines.push(L(
            "REFUSED",
            &match &env.sqlstate {
                Some(s) => format!("{s} · {}", env.class.clone().unwrap_or_default()),
                None => format!("policy · {}", env.policy.clone().unwrap_or_default()),
            },
        ));
        lines.push(env.error.clone());
        if let Some(h) = &env.hint {
            lines.push(L("cure", h));
        }
        if let Some(d) = &env.detail {
            lines.push(L("detail", d));
        }
    } else {
        lines.push(L(
            "FAULT",
            &format!(
                "no verdict was reached{} — not a judgment on the request",
                env.sqlstate
                    .as_ref()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            ),
        ));
        lines.push(env.error.clone());
        if let Some(h) = &env.hint {
            lines.push(L("hint", h));
        }
        if let Some(d) = &env.detail {
            lines.push(L("detail", d));
        }
        lines.push(L("rule", "never auto-retry a write after a timeout — query for what you attempted, then decide (I21)"));
    }
    lines.join("\n")
}
