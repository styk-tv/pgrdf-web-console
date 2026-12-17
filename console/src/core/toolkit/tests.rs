//! The toolkit's rules, with small test tools on a fake database.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::call::{Args, Call, ToolEnv};
use super::text::L;
use super::{ToolDef, Toolkit, Writes, no_next, no_render};
use crate::core::config::Posture;
use crate::core::outcome::{Failure, Outcome, Refusal};
use crate::core::testing::{FakeBackend, Step, sql_error, value};

pub(crate) fn env(posture: Posture) -> ToolEnv {
    ToolEnv {
        door: "bench.door".into(),
        instance: "bench".into(),
        posture,
        version: "0.4.0-test".into(),
        digest_max: 0,
        ckorg: None,
        cache_root: PathBuf::from("/nonexistent"),
        file_roots: vec![PathBuf::from("/srv/sources")],
        host: "h".into(),
        port: 1,
        database: "d".into(),
    }
}

fn echo<'a>(
    c: &'a mut Call,
    a: &'a Args,
) -> futures::future::BoxFuture<'a, Result<Value, Failure>> {
    Box::pin(async move {
        let v = c
            .q(
                "select to_json(:'t'::text);",
                &[("t", a.get("text").map(String::as_str).unwrap_or(""))],
            )
            .await?;
        Ok(json!({"echo": v}))
    })
}
fn two<'a>(
    c: &'a mut Call,
    _a: &'a Args,
) -> futures::future::BoxFuture<'a, Result<Value, Failure>> {
    Box::pin(async move {
        c.q("select 1;", &[]).await?;
        c.report("statement 1 of 2");
        c.q("select 2;", &[]).await?;
        c.report("statement 2 of 2");
        Ok(json!({"ok": true}))
    })
}
fn render_echo(_: &ToolEnv, a: &Args, _: &Value) -> Option<String> {
    Some(L("ECHO", a.get("text").map(String::as_str).unwrap_or("")))
}
fn next_echo(_: &Args, _: &Value) -> Option<String> {
    Some("pgrdf_two — and then some".into())
}

pub(crate) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "pgrdf_echo",
            desc: "Says it back.",
            args: &[("text", "what to say (required)"), ("n", "a number")],
            req: &["text"],
            writes: Writes::No,
            long: false,
            run: echo,
            render: render_echo,
            next: next_echo,
        },
        ToolDef {
            name: "pgrdf_two",
            desc: "Two statements.",
            args: &[],
            req: &[],
            writes: Writes::No,
            long: false,
            run: two,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_write",
            desc: "Writes.",
            args: &[
                ("url", "a source URL"),
                ("file", "a host file"),
                ("version", "a module version"),
            ],
            req: &[],
            writes: Writes::Yes,
            long: true,
            run: two,
            render: no_render,
            next: no_next,
        },
        ToolDef {
            name: "pgrdf_sometimes",
            desc: "Writes when load=true.",
            args: &[("load", "write it")],
            req: &[],
            writes: Writes::When(|a| a.get("load").map(String::as_str) == Some("true")),
            long: true,
            run: two,
            render: no_render,
            next: no_next,
        },
    ]
}

/// The three statements a door's first call sends before the tool's own: who am I, the
/// dead-caller check, the role's own statement timeout.
pub(crate) fn opening(role: &str) -> Vec<Step> {
    vec![value(&format!("\"{role}\"")), value("true"), value("0")]
}

fn kit(posture: Posture, steps: Vec<Step>) -> (Arc<Toolkit>, FakeBackend) {
    let mut all = opening("pgrdf_mcp__bench");
    all.extend(steps);
    let b = FakeBackend::new(all);
    (Toolkit::new(Arc::new(b.clone()), env(posture), tools()), b)
}

fn args(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn refused(o: Outcome<Value>) -> Refusal {
    match o {
        Outcome::Refusal(r) => r,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

async fn run(k: &Toolkit, name: &str, a: Value) -> Outcome<Value> {
    k.call(name, &args(a), &CancellationToken::new()).await
}

#[tokio::test]
async fn capabilities_list_every_tool_with_its_class_budget_and_arguments() {
    let (k, _) = kit(Posture::Full, vec![]);
    let caps = k.capabilities();
    assert_eq!(
        caps.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        ["echo", "two", "write", "sometimes"]
    );
    let e = &caps[0];
    assert_eq!(
        (
            e.tool.as_str(),
            e.class.as_str(),
            e.long,
            e.budget_s,
            e.available
        ),
        ("pgrdf_echo", "read", false, 90, true)
    );
    assert_eq!(
        e.args
            .iter()
            .map(|a| (a.name.as_str(), a.required))
            .collect::<Vec<_>>(),
        [("text", true), ("n", false), ("timeout_s", false)]
    );
    assert_eq!((caps[2].class.as_str(), caps[2].budget_s), ("write", 600));
    assert_eq!(caps[3].class, "read or write");
}

#[tokio::test]
async fn on_a_read_only_door_write_tools_are_listed_as_unavailable() {
    let (k, _) = kit(Posture::ReadOnly, vec![]);
    let caps = k.capabilities();
    assert!(caps[0].available);
    assert!(!caps[2].available);
    assert_eq!(caps[2].reason.as_deref(), Some("read-only posture"));
    assert!(
        caps[3].available,
        "a tool that writes only on request stays available"
    );
}

#[tokio::test]
async fn a_result_carries_the_door_and_text_with_its_next_step() {
    let (k, _) = kit(Posture::Full, vec![value("\"hi\"")]);
    match run(&k, "echo", json!({"text": "hi"})).await {
        Outcome::Result { data, text, door } => {
            assert_eq!(door, "bench.door");
            assert_eq!(data, json!({"echo": "hi", "_door": "bench.door"}));
            assert_eq!(
                text.unwrap(),
                "ECHO          hi\ndoor          bench.door\n\nnext          pgrdf_two — and then some\n\n"
            );
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn the_bench_role_is_checked_once_and_remembered() {
    let (k, b) = kit(
        Posture::Full,
        vec![value("1"), value("2"), value("1"), value("2")],
    );
    assert!(run(&k, "two", json!({})).await.is_result());
    assert!(run(&k, "two", json!({})).await.is_result());
    let current_user = b
        .sent()
        .iter()
        .filter(|s| s.contains("current_user"))
        .count();
    assert_eq!(current_user, 1);
}

#[tokio::test]
async fn on_the_wrong_role_every_verb_is_refused() {
    let mut steps = opening("someone_else");
    steps.push(value("1"));
    let b = FakeBackend::new(steps);
    let k = Toolkit::new(Arc::new(b.clone()), env(Posture::Full), tools());
    let r = refused(run(&k, "two", json!({})).await);
    assert_eq!(r.policy.as_deref(), Some("bench assertion (current_user)"));
}

#[tokio::test]
async fn an_unknown_capability_is_refused_by_name() {
    let (k, _) = kit(Posture::Full, vec![]);
    let r = refused(run(&k, "pgrdf_nosuch", json!({})).await);
    assert_eq!(r.policy.as_deref(), Some("unknown capability"));
    assert!(r.message.contains("pgrdf_nosuch"));
}

#[tokio::test]
async fn arguments_are_checked_before_anything_is_sent() {
    let (k, b) = kit(Posture::Full, vec![]);
    let r = refused(run(&k, "echo", json!({"text": "x", "nope": 1})).await);
    assert_eq!(r.policy.as_deref(), Some("invalid argument"));
    assert_eq!(
        r.cure.as_deref(),
        Some("its arguments are: text, n, timeout_s")
    );
    let r = refused(run(&k, "echo", json!({})).await);
    assert!(
        r.message.contains("needs the argument 'text'"),
        "{}",
        r.message
    );
    let r = refused(run(&k, "echo", json!({"text": ["a"]})).await);
    assert!(
        r.message.contains("must be a text value, got a list"),
        "{}",
        r.message
    );
    assert!(b.sent().is_empty());
}

#[tokio::test]
async fn a_number_or_a_boolean_is_taken_as_its_text() {
    let (k, b) = kit(Posture::Full, vec![value("\"7\"")]);
    assert!(
        run(&k, "echo", json!({"text": 7, "n": true}))
            .await
            .is_result()
    );
    assert!(b.sent().last().unwrap().contains("to_json('7'::text)"));
}

#[tokio::test]
async fn every_statement_carries_what_is_left_of_the_budget() {
    let (k, b) = kit(Posture::Full, vec![value("\"x\"")]);
    run(&k, "echo", json!({"text": "x"})).await;
    let last = b.sent().last().unwrap().clone();
    let ms: u64 = last
        .strip_prefix("set local statement_timeout = ")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(ms > 89_000 && ms <= 90_000, "{ms}");
}

#[tokio::test]
async fn timeout_s_sets_the_budget_and_zero_sets_none_of_ours() {
    let (k, b) = kit(Posture::Full, vec![value("\"x\""), value("\"x\"")]);
    run(&k, "echo", json!({"text": "x", "timeout_s": "2"})).await;
    assert!(
        b.sent()
            .last()
            .unwrap()
            .starts_with("set local statement_timeout = 2000;")
            || b.sent()
                .last()
                .unwrap()
                .starts_with("set local statement_timeout = 19")
    );
    run(&k, "echo", json!({"text": "x", "timeout_s": 0})).await;
    assert!(
        b.sent().last().unwrap().starts_with("select to_json("),
        "{}",
        b.sent().last().unwrap()
    );
    let r = refused(run(&k, "echo", json!({"text": "x", "timeout_s": "soon"})).await);
    assert_eq!(r.policy.as_deref(), Some("invalid argument"));
}

#[tokio::test]
async fn an_engine_refusal_is_rendered_with_its_sqlstate_and_the_connection_is_rolled_back() {
    let (k, b) = kit(
        Posture::Full,
        vec![sql_error("42501", "permission denied for function x")],
    );
    let r = refused(run(&k, "two", json!({})).await);
    assert_eq!(
        (r.sqlstate.as_deref(), r.class.as_deref()),
        (Some("42501"), Some("insufficient_privilege"))
    );
    assert_eq!(
        r.text,
        "REFUSED       42501 · insufficient_privilege\npermission denied for function x\ndoor          bench.door"
    );
    assert_eq!(b.sent().last().unwrap(), "rollback");
}

#[tokio::test]
async fn a_fault_says_no_verdict_was_reached_and_never_to_retry_a_write_blindly() {
    let (k, _) = kit(Posture::Full, vec![sql_error("XX000", "internal error")]);
    match run(&k, "two", json!({})).await {
        Outcome::Fault(f) => {
            assert_eq!(f.sqlstate.as_deref(), Some("XX000"));
            assert!(f.text.starts_with("FAULT         no verdict was reached (XX000) — not a judgment on the request\ninternal error\n"));
            assert!(
                f.text
                    .contains("rule          never auto-retry a write after a timeout")
            );
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_statement_stopped_at_the_budget_is_a_call_budget_refusal() {
    let (k, _) = kit(
        Posture::Full,
        vec![sql_error(
            "57014",
            "canceling statement due to statement timeout",
        )],
    );
    let r = refused(run(&k, "two", json!({})).await);
    assert_eq!(r.policy.as_deref(), Some("call budget"));
    assert!(
        r.message.contains("Nothing this call ran had committed"),
        "{}",
        r.message
    );
}

#[tokio::test]
async fn a_write_on_a_read_only_door_is_refused() {
    let (k, b) = kit(Posture::ReadOnly, vec![]);
    let r = refused(run(&k, "write", json!({})).await);
    assert_eq!(r.policy.as_deref(), Some("read-only posture"));
    assert!(!b.sent().iter().any(|s| s.contains("select 1")));
    let (k, _) = kit(Posture::ReadOnly, vec![value("1"), value("2")]);
    assert!(
        run(&k, "sometimes", json!({})).await.is_result(),
        "reads through a sometimes-write tool are fine"
    );
}

#[tokio::test]
async fn cancelling_a_running_call_stops_its_statement_and_says_what_had_committed() {
    let (k, b) = kit(Posture::Full, vec![value("1"), Step::UntilCancelled]);
    let ct = CancellationToken::new();
    let (k2, ct2) = (k.clone(), ct.clone());
    let pending = tokio::spawn(async move { k2.call("two", &Map::new(), &ct2).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    ct.cancel();
    let r = refused(pending.await.unwrap());
    assert_eq!(r.policy.as_deref(), Some("cancelled"));
    assert!(
        r.message.contains(
            "1 earlier statement(s) of this call had already committed (reads: nothing changed)"
        ),
        "{}",
        r.message
    );
    assert_eq!(b.count(|c| &c.cancels), 1);
    assert_eq!(
        b.count(|c| &c.discarded),
        1,
        "the connection a cancel was sent on is closed"
    );
}

#[tokio::test]
async fn long_calls_run_one_at_a_time_and_one_cancelled_in_the_queue_never_starts() {
    let (k, b) = kit(Posture::Full, vec![Step::UntilCancelled]);
    let first_ct = CancellationToken::new();
    let (k1, c1) = (k.clone(), first_ct.clone());
    let first = tokio::spawn(async move { k1.call("write", &Map::new(), &c1).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    let second_ct = CancellationToken::new();
    let (k2, c2) = (k.clone(), second_ct.clone());
    let second = tokio::spawn(async move { k2.call("write", &Map::new(), &c2).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    second_ct.cancel();
    let r = refused(second.await.unwrap());
    assert_eq!(r.policy.as_deref(), Some("cancelled"));
    assert!(r.message.contains("waited its turn"), "{}", r.message);
    first_ct.cancel();
    let _ = first.await;
    assert_eq!(
        b.sent().iter().filter(|s| s.contains("select 1;")).count(),
        1,
        "only the first call ever sent its statement"
    );
}

#[tokio::test]
async fn a_source_must_be_an_https_url_or_a_file_inside_an_allowed_folder() {
    let (k, _) = kit(Posture::Full, vec![]);
    let r = refused(run(&k, "write", json!({"url": "http://example.org/x.ttl"})).await);
    assert!(r.message.contains("must be an https URL"), "{}", r.message);
    let r = refused(run(&k, "write", json!({"file": "/etc/passwd"})).await);
    assert!(
        r.message
            .contains("is not inside a folder this server may read"),
        "{}",
        r.message
    );
    let r = refused(
        run(
            &k,
            "write",
            json!({"file": "/srv/sources/../../etc/passwd"}),
        )
        .await,
    );
    assert!(r.message.contains("is not inside"), "{}", r.message);
    let r = refused(run(&k, "write", json!({"version": "../v3"})).await);
    assert!(
        r.message.contains("a version is a plain name"),
        "{}",
        r.message
    );
}

fn many<'a>(
    c: &'a mut Call,
    _a: &'a Args,
) -> futures::future::BoxFuture<'a, Result<Value, Failure>> {
    Box::pin(async move {
        let rows = c.q_rows("fetch 3 from cur;", &[]).await?;
        Ok(json!(rows))
    })
}

fn kit_with(tool: ToolDef, steps: Vec<Step>) -> (Arc<Toolkit>, FakeBackend) {
    let mut all = opening("pgrdf_mcp__bench");
    all.extend(steps);
    let b = FakeBackend::new(all);
    (
        Toolkit::new(Arc::new(b.clone()), env(Posture::Full), vec![tool]),
        b,
    )
}

fn many_tool() -> ToolDef {
    ToolDef {
        name: "pgrdf_many",
        desc: "Many rows.",
        args: &[],
        req: &[],
        writes: Writes::No,
        long: false,
        run: many,
        render: no_render,
        next: no_next,
    }
}

#[tokio::test]
async fn one_statement_can_answer_with_many_rows_under_the_budget() {
    let (k, b) = kit_with(
        many_tool(),
        vec![Step::Rows(vec![Some("a".into()), None, Some("c".into())])],
    );
    match run(&k, "many", json!({})).await {
        Outcome::Result { data, .. } => assert_eq!(data, json!(["a", null, "c"])),
        other => panic!("{other:?}"),
    }
    assert!(
        b.sent()
            .last()
            .unwrap()
            .starts_with("set local statement_timeout = ")
    );
    assert!(b.sent().last().unwrap().ends_with("fetch 3 from cur;"));
}

#[tokio::test]
async fn a_many_rows_statement_is_never_tried_again_on_a_fresh_connection() {
    // It runs inside an open transaction (a cursor): a fresh connection holds neither.
    let (k, b) = kit_with(
        many_tool(),
        vec![Step::Lost, Step::Rows(vec![Some("a".into())])],
    );
    assert!(matches!(
        run(&k, "many", json!({})).await,
        Outcome::Fault(_)
    ));
    assert_eq!(b.sent().iter().filter(|s| s.contains("fetch 3")).count(), 1);
}

#[tokio::test]
async fn a_tool_reports_each_step_to_a_caller_that_asked_for_progress() {
    let (k, _) = kit(Posture::Full, vec![value("1"), value("2")]);
    let seen = Arc::new(std::sync::Mutex::new(vec![]));
    let s = seen.clone();
    let progress: super::call::Progress =
        Arc::new(move |p, total, m| s.lock().unwrap().push((p, total, m)));
    let o = k
        .call_with(
            "two",
            &Map::new(),
            &CancellationToken::new(),
            Some(progress),
        )
        .await;
    assert!(o.is_result());
    assert_eq!(
        seen.lock().unwrap().clone(),
        vec![
            (1.0, None, "statement 1 of 2".to_string()),
            (2.0, None, "statement 2 of 2".to_string())
        ]
    );
}

// ── declared identity on writes (pgRDF LIB 0.6.44 §1.8) ─────────────────────

#[tokio::test]
async fn a_writing_call_declares_this_console_as_the_harness_on_every_statement() {
    let (k, b) = kit(Posture::Full, vec![value("1"), value("2")]);
    k.call("pgrdf_write", &Map::new(), &CancellationToken::new())
        .await;
    // Every statement of the call, the door's opening reads with the tool's own: a `set
    // local` on a statement that records no act costs nothing.
    let sent = b.sent();
    assert_eq!(sent.len(), 5);
    for s in &sent {
        for part in [
            "set local pgrdf.harness = 'pgrdf-web-console/0.4.0-test';\n",
            "set local pgrdf.agent = '';\n",
            "set local pgrdf.workspace = '';\n",
            "set local pgrdf.thread = '';\n",
            "set local pgrdf.on_behalf_of = '';\n",
        ] {
            assert!(s.contains(part), "{part} missing from {s}");
        }
        assert!(
            s.starts_with("set local statement_timeout = "),
            "the budget stays first: {s}"
        );
    }
}

#[tokio::test]
async fn a_read_declares_nothing_and_a_call_that_writes_only_on_request_declares_only_then() {
    let (k, b) = kit(
        Posture::Full,
        vec![
            value("1"),
            value("2"),
            value("1"),
            value("2"),
            value("\"x\""),
        ],
    );
    let ct = CancellationToken::new();
    k.call("pgrdf_sometimes", &Map::new(), &ct).await;
    k.call("pgrdf_sometimes", &args(json!({"load": "true"})), &ct)
        .await;
    k.call("pgrdf_echo", &args(json!({"text": "x"})), &ct).await;
    let sent = b.sent();
    let declares: Vec<bool> = sent[3..]
        .iter()
        .map(|s| s.contains("pgrdf.harness"))
        .collect();
    assert_eq!(declares, [false, false, true, true, false]);
}

#[tokio::test]
async fn with_logins_on_a_write_declares_the_callers_subject_as_the_agent() {
    let (k, b) = kit(Posture::Full, vec![value("1"), value("2")]);
    k.call_as(
        "pgrdf_write",
        &Map::new(),
        &CancellationToken::new(),
        None,
        Some("o'brien@example".into()),
    )
    .await;
    assert!(
        b.sent()[3].contains("set local pgrdf.agent = 'o''brien@example';\n"),
        "{}",
        b.sent()[3]
    );
}

#[tokio::test]
async fn a_subject_the_engine_would_refuse_is_not_declared_so_the_write_still_runs() {
    for bad in ["x".repeat(129), "line\nbreak".to_string()] {
        let (k, b) = kit(Posture::Full, vec![value("1"), value("2")]);
        let o = k
            .call_as(
                "pgrdf_write",
                &Map::new(),
                &CancellationToken::new(),
                None,
                Some(bad.clone()),
            )
            .await;
        assert!(o.is_result(), "{o:?}");
        assert!(
            b.sent()[3].contains("set local pgrdf.agent = '';\n"),
            "{bad:?}"
        );
    }
    assert!(
        super::call::declarable(&"é".repeat(64)),
        "128 bytes is the limit, not 128 chars"
    );
    assert!(!super::call::declarable(&"é".repeat(65)));
}
