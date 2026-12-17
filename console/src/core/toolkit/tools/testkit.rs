//! What the tools' tests share: the 22 tools in a toolkit on a fake database.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::super::Toolkit;
use super::super::call::ToolEnv;
use super::super::tests::{env, opening};
use crate::core::config::Posture;
use crate::core::outcome::{Fault, Outcome, Refusal};
use crate::core::testing::{FakeBackend, Step, value};

/// The engine answers with this JSON value.
pub(crate) fn v(j: Value) -> Step {
    value(&j.to_string())
}

/// The ledger exists (the first ledger use on a full door asks once).
pub(crate) fn ledger_seen() -> Step {
    v(json!({"schema": true, "table": true}))
}

pub(crate) fn full() -> ToolEnv {
    env(Posture::Full)
}

pub(crate) fn read_only() -> ToolEnv {
    env(Posture::ReadOnly)
}

pub(crate) fn kit_on(e: ToolEnv, steps: Vec<Step>) -> (Arc<Toolkit>, FakeBackend) {
    let mut all = opening("pgrdf_mcp__bench");
    all.extend(steps);
    let b = FakeBackend::new(all);
    (Toolkit::new(Arc::new(b.clone()), e, super::all()), b)
}

pub(crate) fn kit(steps: Vec<Step>) -> (Arc<Toolkit>, FakeBackend) {
    kit_on(full(), steps)
}

pub(crate) async fn call(k: &Toolkit, name: &str, a: Value) -> Outcome<Value> {
    k.call(
        name,
        a.as_object().expect("arguments are an object"),
        &CancellationToken::new(),
    )
    .await
}

/// The statements the tool sent, after the door's three opening ones, without the budget
/// and the declared identity a write carries (`set local` lines in front).
pub(crate) fn statements(b: &FakeBackend) -> Vec<String> {
    b.sent()
        .into_iter()
        .skip(3)
        .map(|s| {
            let mut rest = s.as_str();
            while rest.starts_with("set local ")
                && let Some((_, after)) = rest.split_once(";\n")
            {
                rest = after;
            }
            rest.to_string()
        })
        .collect()
}

/// Asserts that each fragment appears in its statement, in order, one statement each.
#[track_caller]
pub(crate) fn sent_in_order(b: &FakeBackend, fragments: &[&str]) {
    let st = statements(b);
    assert_eq!(
        st.len(),
        fragments.len(),
        "statements sent:\n{}",
        st.join("\n---\n")
    );
    for (i, (s, f)) in st.iter().zip(fragments).enumerate() {
        assert!(s.contains(f), "statement {i} lacks {f:?}:\n{s}");
    }
}

#[track_caller]
pub(crate) fn data(o: &Outcome<Value>) -> Value {
    match o {
        Outcome::Result { data, .. } => data.clone(),
        other => panic!("expected a result, got {other:?}"),
    }
}

#[track_caller]
pub(crate) fn text(o: &Outcome<Value>) -> String {
    match o {
        Outcome::Result { text, .. } => text.clone().expect("a rendered text"),
        other => panic!("expected a result, got {other:?}"),
    }
}

#[track_caller]
pub(crate) fn no_text(o: &Outcome<Value>) {
    match o {
        Outcome::Result { text, .. } => assert_eq!(text, &None),
        other => panic!("expected a result, got {other:?}"),
    }
}

#[track_caller]
pub(crate) fn refused(o: Outcome<Value>) -> Refusal {
    match o {
        Outcome::Refusal(r) => r,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[track_caller]
pub(crate) fn faulted(o: Outcome<Value>) -> Fault {
    match o {
        Outcome::Fault(f) => f,
        other => panic!("expected a fault, got {other:?}"),
    }
}

/// A fresh, empty folder of this test's own.
pub(crate) fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("pgrdf-console-tools-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).expect("a temp folder");
    d
}
