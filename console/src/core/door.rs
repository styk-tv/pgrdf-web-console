//! The door: the one place a statement leaves for the database.
//!
//! Each call takes its own connection from the pool and gives it back when it ends, so
//! calls run side by side and none shares state with another. A statement is sent as one
//! batch with its budget in front. A batch is one implicit transaction: `set local` holds
//! for exactly that batch, an error rolls all of it back, and no connection is ever left
//! idle inside a transaction.
//!
//! A cancel goes over PostgreSQL's own cancel request, on a socket of its own, and only
//! while this call still holds the connection and its statement has not answered. The
//! connection is then closed rather than given back, so a cancel that lands late can never
//! reach a statement that belongs to another call (SPEC v0.4, R-42).

use std::sync::Arc;
use std::time::Instant;

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::db::{Answer, Backend, Checkout};
use super::outcome::{DbError, Failure, PolicyRefusal};

#[derive(Clone)]
pub struct RunOpts {
    /// Enforced by the database on the statement, not by a timer here.
    pub budget_ms: u64,
    /// Cancelling stops the running statement on its backend.
    pub cancel: CancellationToken,
}

impl RunOpts {
    pub fn new(budget_ms: u64, cancel: &CancellationToken) -> Self {
        Self {
            budget_ms,
            cancel: cancel.clone(),
        }
    }
}

pub type Vars<'a> = &'a [(&'a str, &'a str)];

pub fn cancelled() -> Failure {
    PolicyRefusal::new(
        "cancelled by the caller: the running statement was stopped and rolled back. Nothing this call ran had committed.",
        "cancelled",
    )
    .into()
}

fn busy() -> Failure {
    PolicyRefusal::new(
        "every database connection stayed busy for as long as a call may wait for one, so this call never started",
        "busy",
    )
    .cure("ask again in a moment; if it persists, fewer calls at once, or a larger CONSOLE_POOL_READS")
    .into()
}

/// `:'name'` in the SQL becomes the named value as a quoted literal, quotes doubled.
pub fn interpolate(sql: &str, vars: Vars) -> Result<String, Failure> {
    let mut out = String::with_capacity(sql.len());
    let mut rest = sql;
    while let Some(at) = rest.find(":'") {
        out.push_str(&rest[..at]);
        let after = &rest[at + 2..];
        let name_len = after
            .char_indices()
            .take_while(|&(i, c)| {
                c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit())
            })
            .count();
        if name_len > 0 && after[name_len..].starts_with('\'') {
            let name = &after[..name_len];
            let Some((_, v)) = vars.iter().find(|(k, _)| *k == name) else {
                return Err(PolicyRefusal::new(
                    format!("the statement names :'{name}' but no such value was passed"),
                    "internal argument wiring",
                )
                .into());
            };
            out.push('\'');
            out.push_str(&v.replace('\'', "''"));
            out.push('\'');
            rest = &after[name_len + 1..];
        } else {
            out.push_str(":'");
            rest = after;
        }
    }
    out.push_str(rest);
    Ok(out)
}

/// The value a batch answered with: JSON when it parses as JSON, text otherwise.
pub fn value_of(answer: Answer) -> Value {
    match answer {
        None | Some(None) => Value::Null,
        Some(Some(text)) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
    }
}

fn lost(e: &DbError) -> bool {
    e.code.is_none()
}

#[derive(Clone)]
pub struct Door {
    backend: Arc<dyn Backend>,
}

impl Door {
    pub fn new(backend: Arc<dyn Backend>) -> Self {
        Self { backend }
    }

    pub async fn run(&self, sql: &str, vars: Vars<'_>, o: &RunOpts) -> Result<Value, Failure> {
        if o.cancel.is_cancelled() {
            return Err(cancelled());
        }
        let text = format!(
            "set local statement_timeout = {};\n{}",
            o.budget_ms.max(1),
            interpolate(sql, vars)?
        );
        match self.once(&text, o).await {
            Ok(v) => Ok(v),
            // A verdict, ours or the engine's, is final. Only a lost connection is tried
            // again, once: the door sends reads only, and a read can be asked twice.
            Err(Failure::Db(e)) if lost(&e) && !o.cancel.is_cancelled() => {
                self.once(&text, o).await
            }
            Err(Failure::Db(e)) if lost(&e) => Err(cancelled()),
            Err(f) => Err(f),
        }
    }

    async fn once(&self, text: &str, o: &RunOpts) -> Result<Value, Failure> {
        let mut session = tokio::select! {
            got = self.backend.checkout() => match got {
                Ok(s) => s,
                Err(Checkout::Busy) => return Err(busy()),
                Err(Checkout::Failed(e)) => return Err(e.into()),
            },
            _ = o.cancel.cancelled() => return Err(cancelled()),
        };
        let started = Instant::now();
        let canceller = session.canceller();
        let mut sent_cancel = false;
        let answered = {
            let statement = session.batch(text);
            tokio::pin!(statement);
            tokio::select! {
                r = &mut statement => r,
                _ = o.cancel.cancelled() => {
                    // The statement has not answered and this call still holds its
                    // connection: the cancel can reach only this statement.
                    canceller.cancel().await;
                    sent_cancel = true;
                    statement.await
                }
            }
        };
        match answered {
            Ok(answer) => {
                if sent_cancel {
                    session.discard();
                }
                Ok(value_of(answer))
            }
            Err(e) => {
                // No SQLSTATE means the connection itself failed; after a cancel, its state
                // is not worth trusting either. Neither goes back into the pool.
                if lost(&e) || sent_cancel {
                    session.discard();
                } else {
                    drop(session);
                }
                if e.code.as_deref() == Some("57014") {
                    if sent_cancel {
                        return Err(cancelled());
                    }
                    // The database's own timer fired. A cancel that arrives inside the
                    // budget came from somewhere else and is no verdict: passed on as it is.
                    if started.elapsed().as_millis() as f64 >= o.budget_ms as f64 * 0.95 {
                        return Err(PolicyRefusal::new(
                            format!(
                                "ran past its {} ms budget: the database stopped the running statement and rolled it back. Nothing this call ran had committed.",
                                o.budget_ms
                            ),
                            "call budget",
                        )
                        .cure("narrow the request, or ask again with a larger budget")
                        .into());
                    }
                }
                Err(e.into())
            }
        }
    }

    pub fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>) {
        self.backend.on_new_connection(f);
    }

    pub async fn close(&self) {
        self.backend.close().await;
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use serde_json::json;

    use super::*;
    use crate::core::testing::{FakeBackend, Step, sql_error, value};

    fn door(b: &FakeBackend) -> Door {
        Door::new(Arc::new(b.clone()))
    }
    fn opts(ms: u64) -> RunOpts {
        RunOpts::new(ms, &CancellationToken::new())
    }
    fn policy(f: Failure) -> PolicyRefusal {
        match f {
            Failure::Policy(p) => p,
            other => panic!("expected a policy refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn run_returns_the_value_of_the_last_statement_parsed_from_json() {
        let b = FakeBackend::new([
            value(r#"{"a":[1,2]}"#),
            Step::Value(Some("plain text".into())),
            Step::Value(None),
            Step::NoRows,
        ]);
        let d = door(&b);
        assert_eq!(
            d.run("select 1", &[], &opts(1000)).await.unwrap(),
            json!({"a": [1, 2]})
        );
        assert_eq!(
            d.run("select 1", &[], &opts(1000)).await.unwrap(),
            json!("plain text")
        );
        assert_eq!(
            d.run("select 1", &[], &opts(1000)).await.unwrap(),
            Value::Null
        );
        assert_eq!(
            d.run("select 1", &[], &opts(1000)).await.unwrap(),
            Value::Null
        );
    }

    #[tokio::test]
    async fn every_statement_is_sent_with_its_budget_in_front_in_one_batch() {
        let b = FakeBackend::new([value("1")]);
        door(&b)
            .run("select to_json(:'x')", &[("x", "it's")], &opts(1500))
            .await
            .unwrap();
        assert_eq!(
            b.sent(),
            vec!["set local statement_timeout = 1500;\nselect to_json('it''s')".to_string()]
        );
    }

    #[tokio::test]
    async fn a_statement_that_names_a_value_nobody_passed_is_refused_before_it_is_sent() {
        let b = FakeBackend::new([]);
        let p = policy(
            door(&b)
                .run("select :'missing'", &[], &opts(1000))
                .await
                .unwrap_err(),
        );
        assert_eq!(p.policy, "internal argument wiring");
        assert!(b.sent().is_empty());
    }

    #[tokio::test]
    async fn the_connection_goes_back_to_the_pool_after_an_answer() {
        let b = FakeBackend::new([value("1")]);
        door(&b).run("select 1", &[], &opts(1000)).await.unwrap();
        assert_eq!(
            (b.count(|c| &c.returned), b.count(|c| &c.discarded)),
            (1, 0)
        );
    }

    #[tokio::test]
    async fn an_engine_verdict_is_passed_on_untouched_and_the_connection_is_kept() {
        let b = FakeBackend::new([sql_error("42501", "permission denied")]);
        let f = door(&b)
            .run("select 1", &[], &opts(1000))
            .await
            .unwrap_err();
        assert_eq!(f.sqlstate(), Some("42501"));
        assert_eq!(b.sent().len(), 1, "a verdict is never retried");
        assert_eq!(
            (b.count(|c| &c.returned), b.count(|c| &c.discarded)),
            (1, 0)
        );
    }

    #[tokio::test]
    async fn a_read_that_loses_its_connection_is_tried_once_more_on_a_fresh_one() {
        let b = FakeBackend::new([Step::Lost, value("7")]);
        assert_eq!(
            door(&b).run("select 1", &[], &opts(1000)).await.unwrap(),
            json!(7)
        );
        assert_eq!(b.count(|c| &c.checkouts), 2);
        assert_eq!(
            b.count(|c| &c.discarded),
            1,
            "the broken connection is discarded"
        );
    }

    #[tokio::test]
    async fn a_second_lost_connection_is_a_fault_not_a_third_try() {
        let b = FakeBackend::new([Step::Lost, Step::Lost, value("7")]);
        let f = door(&b)
            .run("select 1", &[], &opts(1000))
            .await
            .unwrap_err();
        assert!(matches!(f, Failure::Db(DbError { code: None, .. })));
        assert_eq!(b.count(|c| &c.checkouts), 2);
    }

    #[tokio::test]
    async fn a_statement_the_database_stops_at_its_budget_is_a_call_budget_refusal() {
        let timeout = DbError {
            code: Some("57014".into()),
            message: "canceling statement due to statement timeout".into(),
            ..Default::default()
        };
        let b = FakeBackend::new([Step::FailAfter(Duration::from_millis(30), timeout)]);
        let p = policy(door(&b).run("select 1", &[], &opts(25)).await.unwrap_err());
        assert_eq!(p.policy, "call budget");
        assert_eq!(b.sent().len(), 1, "a verdict is never retried");
    }

    #[tokio::test]
    async fn a_statement_stopped_from_outside_inside_its_budget_stays_a_57014_with_no_verdict() {
        let b = FakeBackend::new([sql_error(
            "57014",
            "canceling statement due to user request",
        )]);
        let f = door(&b)
            .run("select 1", &[], &opts(60_000))
            .await
            .unwrap_err();
        assert_eq!(f.sqlstate(), Some("57014"));
    }

    #[tokio::test]
    async fn a_call_that_is_already_cancelled_never_reaches_the_database() {
        let b = FakeBackend::new([value("1")]);
        let ct = CancellationToken::new();
        ct.cancel();
        let p = policy(
            door(&b)
                .run("select 1", &[], &RunOpts::new(1000, &ct))
                .await
                .unwrap_err(),
        );
        assert_eq!(p.policy, "cancelled");
        assert!(b.sent().is_empty());
    }

    #[tokio::test]
    async fn a_cancel_stops_the_running_statement_over_its_own_canceller_and_the_connection_is_closed()
     {
        let b = FakeBackend::new([Step::UntilCancelled]);
        let ct = CancellationToken::new();
        let d = door(&b);
        let o = RunOpts::new(60_000, &ct);
        let run = tokio::spawn(async move { d.run("select pg_sleep(60)", &[], &o).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        ct.cancel();
        let p = policy(run.await.unwrap().unwrap_err());
        assert_eq!(p.policy, "cancelled");
        assert_eq!(b.count(|c| &c.cancels), 1);
        assert_eq!(
            b.count(|c| &c.checkouts),
            1,
            "the cancel never takes a pooled connection"
        );
        assert_eq!(
            (b.count(|c| &c.returned), b.count(|c| &c.discarded)),
            (0, 1)
        );
        assert_eq!(b.sent().len(), 1, "a cancelled call is not tried again");
    }

    #[tokio::test]
    async fn a_cancel_after_the_answer_sends_nothing() {
        let b = FakeBackend::new([value("1")]);
        let ct = CancellationToken::new();
        door(&b)
            .run("select 1", &[], &RunOpts::new(1000, &ct))
            .await
            .unwrap();
        ct.cancel();
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(b.count(|c| &c.cancels), 0);
        assert_eq!(b.count(|c| &c.returned), 1);
    }

    #[tokio::test]
    async fn a_pool_that_stays_busy_is_a_busy_refusal_not_a_hang() {
        let b = FakeBackend::new([value("1")]);
        b.set_busy(true);
        let p = policy(
            door(&b)
                .run("select 1", &[], &opts(1000))
                .await
                .unwrap_err(),
        );
        assert_eq!(p.policy, "busy");
        assert!(b.sent().is_empty());
    }

    #[tokio::test]
    async fn the_door_tells_its_listeners_when_a_new_backend_connection_is_made() {
        let b = FakeBackend::new([]);
        let seen = Arc::new(AtomicUsize::new(0));
        let s = seen.clone();
        door(&b).on_new_connection(Arc::new(move || {
            s.fetch_add(1, Ordering::SeqCst);
        }));
        b.connect_new();
        assert_eq!(seen.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn close_ends_the_pool() {
        let b = FakeBackend::new([]);
        door(&b).close().await;
        assert_eq!(b.count(|c| &c.closed), 1);
    }

    #[test]
    fn interpolation_quotes_every_value_and_leaves_the_rest() {
        assert_eq!(
            interpolate("a :'x' b :'y' :'x'", &[("x", "1"), ("y", "o'k")]).unwrap(),
            "a '1' b 'o''k' '1'"
        );
        assert_eq!(
            interpolate("no :vars here ::text", &[]).unwrap(),
            "no :vars here ::text"
        );
    }
}
