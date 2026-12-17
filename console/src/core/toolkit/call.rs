//! One call's state, as the tool code sees it: its connection (one per call, taken on
//! first use), its budget record, its notices, its cancel token. And `S`, what the whole
//! door shares between calls: facts about the database, never about a call.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::core::config::Posture;
use crate::core::db::{Backend, Checkout, Notice, Session};
use crate::core::door::{interpolate, value_of};
use crate::core::outcome::{DbError, Failure, PolicyRefusal};

/// A tool's arguments, each as text.
pub type Args = BTreeMap<String, String>;

/// Where a long call reports its steps: (step, total if known, what was just done).
pub type Progress = Arc<dyn Fn(f64, Option<f64>, String) + Send + Sync>;

pub const BUDGET_READ_S: f64 = 90.0;
pub const BUDGET_LONG_S: f64 = 600.0;
const NOTICES_KEPT: usize = 50;

/// What the door was told at start. Nothing in the tools reads the environment.
#[derive(Debug, Clone)]
pub struct ToolEnv {
    pub door: String,
    pub instance: String,
    pub posture: Posture,
    /// This server's version, as the status tool reports it.
    pub version: String,
    /// PGRDF_DIGEST_MAX_TRIPLES: 0 = no guard.
    pub digest_max: u64,
    /// PGRDF_CKORG: a local CK-org checkout for the modules tool.
    pub ckorg: Option<PathBuf>,
    /// Where backups are kept: `<cache root>/<instance>/…`.
    pub cache_root: PathBuf,
    /// Server folders a host-local source may be read from.
    pub file_roots: Vec<PathBuf>,
    pub host: String,
    pub port: u16,
    pub database: String,
}

impl ToolEnv {
    pub fn read_only(&self) -> bool {
        self.posture == Posture::ReadOnly
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Bench {
    pub named: String,
    pub expected: Option<String>,
    /// `confirmed`, `MISMATCH` or `unasserted`.
    pub verdict: String,
}

#[derive(Debug, Clone)]
pub struct Surface {
    pub key: String,
    pub names: HashSet<String>,
    pub rows: usize,
}

/// What the door shares between calls. Forgotten when a new backend connection is made.
#[derive(Debug, Default)]
pub struct Shared {
    pub bench: Option<Bench>,
    pub surface: Option<Surface>,
    pub ledger_ready: bool,
    /// None: not asked yet. Some(None): asked, unavailable.
    pub conn_check: Option<Option<String>>,
    pub role_timeout_ms: Option<u64>,
}

/// The state of the verb that is running, as pgrdf-mcp kept it in `C.call`.
#[derive(Debug, Clone)]
pub struct CallRecord {
    pub verb: String,
    pub budget_s: f64,
    pub budget_ms: u64,
    pub deadline: Instant,
    /// `default` or `timeout_s`.
    pub source: &'static str,
    /// Statements of this call that have committed.
    pub done: u32,
    pub writes: bool,
    pub role_capped: bool,
}

pub struct Call {
    backend: Arc<dyn Backend>,
    session: Option<Box<dyn Session>>,
    pub shared: Arc<Mutex<Shared>>,
    pub env: Arc<ToolEnv>,
    pub record: Option<CallRecord>,
    pub notices: Vec<Notice>,
    pub cancel: CancellationToken,
    sent_cancel: bool,
    /// Set when the caller asked to hear each step.
    pub progress: Option<Progress>,
    steps: f64,
    /// Who the caller is, when logins are on: the token's subject. Declared to the engine
    /// on a writing call, so its acts name it.
    pub agent: Option<String>,
}

/// The longest declared-identity value pgRDF takes (`pgrdf.harness` and its four siblings).
pub const DECLARED_MAX_BYTES: usize = 128;

/// Whether pgRDF would take this as a declared-identity value: at most 128 bytes, no
/// control characters. A value it would refuse is not sent: the write would fail with it.
pub fn declarable(v: &str) -> bool {
    v.len() <= DECLARED_MAX_BYTES && !v.chars().any(char::is_control)
}

pub fn invalid(message: impl Into<String>) -> PolicyRefusal {
    PolicyRefusal::new(message, "invalid argument")
}

impl Call {
    pub fn new(
        backend: Arc<dyn Backend>,
        shared: Arc<Mutex<Shared>>,
        env: Arc<ToolEnv>,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            backend,
            session: None,
            shared,
            env,
            record: None,
            notices: vec![],
            cancel,
            sent_cancel: false,
            progress: None,
            steps: 0.0,
            agent: None,
        }
    }

    /// On a writing call, the declared identity pgRDF copies into the record of every act
    /// the statement makes (LIB 0.6.44 §1.8, §10): this console as the harness, the caller's
    /// subject as the agent when logins are on. All five are set on every transaction, as the
    /// engine asks of a server whose connections serve many callers. `set local` lasts for the
    /// statement's own transaction; nothing is left on the pooled connection. A read sets
    /// nothing: it records no act. Engines before 0.6.41 take the names as plain settings and
    /// ignore them.
    pub fn declared_prefix(&self) -> String {
        if !self.record.as_ref().is_some_and(|r| r.writes) {
            return String::new();
        }
        let quote = |v: &str| format!("'{}'", v.replace('\'', "''"));
        let harness = format!("{}/{}", crate::core::gate::CORE_NAME, self.env.version);
        let harness = if declarable(&harness) {
            harness
        } else {
            String::new()
        };
        let agent = self
            .agent
            .as_deref()
            .filter(|a| declarable(a))
            .unwrap_or("");
        format!(
            "set local pgrdf.harness = {};\nset local pgrdf.agent = {};\nset local pgrdf.workspace = '';\nset local pgrdf.thread = '';\nset local pgrdf.on_behalf_of = '';\n",
            quote(&harness),
            quote(agent)
        )
    }

    /// Tells a caller that asked for progress what was just done. Each report is the next
    /// step, so the count only ever rises.
    pub fn report(&mut self, message: impl Into<String>) {
        if let Some(p) = &self.progress {
            self.steps += 1.0;
            p(self.steps, None, message.into());
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    pub fn take_notices(&mut self) -> Vec<Notice> {
        self.collect_notices();
        std::mem::take(&mut self.notices)
    }

    fn collect_notices(&mut self) {
        if let Some(s) = self.session.as_mut() {
            for n in s.take_notices() {
                if self.notices.len() >= NOTICES_KEPT {
                    self.notices.remove(0);
                }
                self.notices.push(n);
            }
        }
    }

    /// The prefix for the next statement of the current call, or a refusal if the call was
    /// cancelled or its budget is already spent between statements.
    pub fn budget_prefix(&mut self) -> Result<String, Failure> {
        let role_timeout = self
            .shared
            .lock()
            .ok()
            .and_then(|s| s.role_timeout_ms)
            .unwrap_or(0);
        let cancelled = self.is_cancelled();
        let Some(c) = self.record.as_mut() else {
            return Ok(String::new());
        };
        if cancelled {
            return Err(Failure::Db(DbError {
                code: Some("57014".into()),
                message: format!(
                    "{} cancelled by the client before its next statement — no verdict",
                    c.verb
                ),
                ..Default::default()
            }));
        }
        if c.budget_ms == 0 {
            return Ok(String::new());
        }
        let left = c.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(PolicyRefusal::new(
                format!(
                    "{} spent its {} s call budget between statements — nothing further was sent",
                    c.verb, c.budget_s
                ),
                "call budget",
            )
            .cure("re-run with timeout_s=<seconds> (0 = unbounded), or narrow the request")
            .into());
        }
        let left_ms = left.as_millis() as u64;
        let cap = if c.source == "default" && role_timeout > 0 {
            role_timeout
        } else {
            u64::MAX
        };
        c.role_capped = cap < left_ms;
        Ok(format!(
            "set local statement_timeout = {};\n",
            left_ms.min(cap).max(1)
        ))
    }

    async fn ensure_session(&mut self) -> Result<(), Failure> {
        if self.session.is_some() {
            return Ok(());
        }
        let got = tokio::select! {
            got = self.backend.checkout() => got,
            _ = self.cancel.cancelled() => return Err(self.cancelled_before_start()),
        };
        match got {
            Ok(s) => {
                self.session = Some(s);
                Ok(())
            }
            Err(Checkout::Busy) => Err(PolicyRefusal::new(
                "every database connection stayed busy for as long as a call may wait for one, so this call never started",
                "busy",
            )
            .cure("ask again in a moment; if it persists, fewer calls at once, or a larger CONSOLE_POOL_READS")
            .into()),
            Err(Checkout::Failed(e)) => Err(e.into()),
        }
    }

    fn cancelled_before_start(&self) -> Failure {
        let verb = self
            .record
            .as_ref()
            .map(|r| r.verb.clone())
            .unwrap_or_else(|| "call".into());
        Failure::Db(DbError {
            code: Some("57014".into()),
            message: format!(
                "{verb} cancelled by the client before its next statement — no verdict"
            ),
            ..Default::default()
        })
    }

    /// One statement batch on this call's connection: the value of its last row-bearing
    /// statement, as JSON when it parses. Engine errors come back unwrapped, so the caller
    /// can read their SQLSTATE; a lost connection is tried once more on a fresh one.
    pub async fn q(&mut self, sql: &str, vars: &[(&str, &str)]) -> Result<Value, Failure> {
        let text = format!(
            "{}{}{}",
            self.budget_prefix()?,
            self.declared_prefix(),
            interpolate(sql, vars)?
        );
        for attempt in 0..2 {
            self.ensure_session().await?;
            let session = self.session.as_mut().expect("just ensured");
            let canceller = session.canceller();
            let mut sent = false;
            let answered = {
                let statement = session.batch(&text);
                tokio::pin!(statement);
                tokio::select! {
                    r = &mut statement => r,
                    _ = self.cancel.cancelled() => {
                        // The statement has not answered and this call holds its connection:
                        // the cancel can reach only this statement.
                        canceller.cancel().await;
                        sent = true;
                        statement.await
                    }
                }
            };
            self.sent_cancel |= sent;
            self.collect_notices();
            match answered {
                Ok(a) => {
                    if let Some(r) = self.record.as_mut() {
                        r.done += 1;
                    }
                    return Ok(value_of(a));
                }
                Err(e) if e.code.is_some() => return Err(e.into()),
                Err(e) => {
                    // A connection that broke is dropped, never given back.
                    if let Some(s) = self.session.take() {
                        s.discard();
                    }
                    if attempt == 0 && !self.is_cancelled() {
                        continue;
                    }
                    return Err(e.into());
                }
            }
        }
        unreachable!("the loop returns on its second pass")
    }

    /// One statement batch whose last statement answers with many rows (a FETCH). It is
    /// never tried again on a fresh connection: it runs inside an open transaction, which a
    /// fresh connection would not hold.
    pub async fn q_rows(
        &mut self,
        sql: &str,
        vars: &[(&str, &str)],
    ) -> Result<Vec<Option<String>>, Failure> {
        let text = format!(
            "{}{}{}",
            self.budget_prefix()?,
            self.declared_prefix(),
            interpolate(sql, vars)?
        );
        self.ensure_session().await?;
        let session = self.session.as_mut().expect("just ensured");
        let canceller = session.canceller();
        let mut sent = false;
        let answered = {
            let statement = session.rows(&text);
            tokio::pin!(statement);
            tokio::select! {
                r = &mut statement => r,
                _ = self.cancel.cancelled() => {
                    canceller.cancel().await;
                    sent = true;
                    statement.await
                }
            }
        };
        self.sent_cancel |= sent;
        self.collect_notices();
        match answered {
            Ok(rows) => Ok(rows),
            Err(e) => {
                if e.code.is_none()
                    && let Some(s) = self.session.take()
                {
                    s.discard();
                }
                Err(e.into())
            }
        }
    }

    /// Runs `sql` on this call's connection without the budget prefix (transaction control).
    pub async fn raw(&mut self, sql: &str) -> Result<Value, Failure> {
        self.ensure_session().await?;
        let session = self.session.as_mut().expect("just ensured");
        session
            .batch(sql)
            .await
            .map(value_of)
            .map_err(Failure::from)
    }

    /// Gives the connection back: rolled back first if the call failed, closed instead of
    /// returned if a cancel was sent on it.
    pub async fn finish(&mut self, failed: bool) {
        let Some(mut s) = self.session.take() else {
            return;
        };
        if self.sent_cancel {
            s.discard();
            return;
        }
        if failed {
            let ok = tokio::time::timeout(Duration::from_secs(5), s.batch("rollback"))
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false);
            if !ok {
                s.discard();
                return;
            }
        }
        drop(s);
    }
}
