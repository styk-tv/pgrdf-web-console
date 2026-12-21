//! The reply contract: every call ends as a result, a refusal or a fault.
//!   refusal — a verdict: the engine (a declared SQLSTATE class) or a named rule of ours said no.
//!   fault   — no verdict was reached. Never a judgment about the data.
//! Which one it is comes from structure only: the SQLSTATE, or the rule's name. Message
//! text is never inspected.

use serde::Serialize;

/// A refusal of ours: an ordering rule, an argument check, a budget. Carries the rule's name.
#[derive(Debug, Clone, PartialEq)]
pub struct PolicyRefusal {
    pub message: String,
    pub policy: String,
    pub cure: Option<String>,
}

impl PolicyRefusal {
    pub fn new(message: impl Into<String>, policy: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            policy: policy.into(),
            cure: None,
        }
    }
    pub fn cure(mut self, cure: impl Into<String>) -> Self {
        self.cure = Some(cure.into());
        self
    }
}

/// What the database said, as the driver reported it. `code` is the SQLSTATE when there is one.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct DbError {
    pub code: Option<String>,
    pub message: String,
    pub hint: Option<String>,
    pub detail: Option<String>,
}

/// Why a call did not end in a result.
#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    Policy(PolicyRefusal),
    Db(DbError),
}

impl From<PolicyRefusal> for Failure {
    fn from(p: PolicyRefusal) -> Self {
        Failure::Policy(p)
    }
}
impl From<DbError> for Failure {
    fn from(e: DbError) -> Self {
        Failure::Db(e)
    }
}

impl Failure {
    /// The SQLSTATE, when the failure carries a well-formed one.
    pub fn sqlstate(&self) -> Option<&str> {
        match self {
            Failure::Db(e) => e.code.as_deref().filter(|c| is_sqlstate(c)),
            Failure::Policy(_) => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    pub door: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sqlstate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cure: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fault {
    pub door: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sqlstate: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "outcome", rename_all = "lowercase")]
pub enum Outcome<T> {
    Result {
        door: String,
        data: T,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    Refusal(Refusal),
    Fault(Fault),
}

impl<T> Outcome<T> {
    pub fn result(door: &str, data: T) -> Self {
        Outcome::Result {
            door: door.to_string(),
            data,
            text: None,
        }
    }
    pub fn is_result(&self) -> bool {
        matches!(self, Outcome::Result { .. })
    }
    pub fn data(&self) -> Option<&T> {
        match self {
            Outcome::Result { data, .. } => Some(data),
            _ => None,
        }
    }
    /// The same refusal or fault, for a result of another type.
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Outcome<U> {
        match self {
            Outcome::Result { door, data, text } => Outcome::Result {
                door,
                data: f(data),
                text,
            },
            Outcome::Refusal(r) => Outcome::Refusal(r),
            Outcome::Fault(x) => Outcome::Fault(x),
        }
    }
    /// A fault with no SQLSTATE never reached a database that could answer.
    pub fn unreachable(&self) -> bool {
        matches!(self, Outcome::Fault(f) if f.sqlstate.is_none())
    }
}

pub fn is_sqlstate(code: &str) -> bool {
    code.len() == 5
        && code
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
}

/// The SQLSTATE classes that are verdicts. Every other class, and XX, is a fault.
fn class_label(class: &str) -> Option<&'static str> {
    Some(match class {
        "0A" => "feature_not_supported",
        "22" => "invalid_input",
        "2B" => "dependent_objects",
        "42" => "undefined_or_conflict",
        "54" => "limit_exceeded",
        "55" => "prerequisite_state",
        _ => return None,
    })
}

/// Code-level labels where the class label would mislead.
fn code_label(code: &str) -> Option<&'static str> {
    Some(match code {
        "42501" => "insufficient_privilege",
        "42704" => "undefined_object",
        "42710" => "duplicate_object",
        "55P03" => "lock_not_available",
        "54000" => "program_limit_exceeded",
        "0A000" => "feature_not_supported",
        "22023" => "invalid_parameter_value",
        "22021" => "character_not_in_repertoire",
        "22P05" => "untranslatable_character",
        _ => return None,
    })
}

/// Deliberate refusals that pgRDF still raises as XX000, by the start of their message (and,
/// where the message names a graph in the middle, a part it always holds). The engine's guide
/// (chapter 8, "XX000 means a defect, with named exceptions") lists six and says to treat
/// them as refusals and any other XX000 as a defect; validate's strict refusal of an
/// unenforced constraint component is raised the same way and is not listed yet (0.6.44).
const XX000_REFUSALS: &[(&str, Option<&str>, &str)] = &[
    ("load_turtle: turtle parse error", None, "parse_error"),
    ("parse_trig: quad parse error", None, "parse_error"),
    ("parse_nquads: quad parse error", None, "parse_error"),
    ("load_turtle: failed to open", None, "file_not_opened"),
    (
        "validate: shapes graph ",
        Some("declares no SHACL target"),
        "no_shacl_target",
    ),
    (
        "validate: unenforced constraint component",
        None,
        "unenforced_constraint",
    ),
    (
        "pgrdf staged loader requires pgrdf in shared_preload_libraries",
        None,
        "loader_not_preloaded",
    ),
    (
        "pgRDF#117: canonicalization budget exceeded",
        None,
        "canonicalization_budget",
    ),
];

/// The label of an XX000 that is one of the engine's deliberate refusals; None for a defect.
fn deliberate_xx000(message: &str) -> Option<&'static str> {
    XX000_REFUSALS
        .iter()
        .find(|(start, holds, _)| {
            message.starts_with(start) && holds.is_none_or(|h| message.contains(h))
        })
        .map(|(_, _, label)| *label)
}

fn line(key: &str, value: Option<&str>) -> String {
    match value {
        Some(v) if !v.is_empty() => format!("{key:<10}{v}\n"),
        _ => String::new(),
    }
}

fn nonempty(v: &Option<String>) -> Option<String> {
    v.as_ref().filter(|s| !s.is_empty()).cloned()
}

/// A refusal or a fault, from whatever stopped the call.
pub fn to_outcome<T>(failure: &Failure, door: &str) -> Outcome<T> {
    match failure {
        Failure::Policy(p) => Outcome::Refusal(Refusal {
            door: door.to_string(),
            sqlstate: None,
            class: None,
            policy: Some(p.policy.clone()),
            message: p.message.clone(),
            cure: nonempty(&p.cure),
            detail: None,
            text: format!(
                "REFUSED   {}\n{}\n{}{}",
                p.policy,
                p.message,
                line("cure", p.cure.as_deref()),
                line("door", Some(door))
            ),
        }),
        Failure::Db(e) => {
            let code = e.code.as_deref().filter(|c| is_sqlstate(c));
            let hint = nonempty(&e.hint);
            let detail = nonempty(&e.detail);
            let label = code.and_then(|c| {
                if c == "XX000" {
                    return deliberate_xx000(&e.message);
                }
                let class = &c[..2];
                if class == "XX" {
                    None
                } else {
                    class_label(class).map(|l| code_label(c).unwrap_or(l))
                }
            });
            if let (Some(code), Some(label)) = (code, label) {
                return Outcome::Refusal(Refusal {
                    door: door.to_string(),
                    sqlstate: Some(code.to_string()),
                    class: Some(label.to_string()),
                    policy: None,
                    message: e.message.clone(),
                    text: format!(
                        "REFUSED   {label} · SQLSTATE {code}\n{}\n{}{}{}",
                        e.message,
                        line("detail", detail.as_deref()),
                        line("cure", hint.as_deref()),
                        line("door", Some(door))
                    ),
                    cure: hint,
                    detail,
                });
            }
            Outcome::Fault(Fault {
                door: door.to_string(),
                sqlstate: code.map(str::to_string),
                message: e.message.clone(),
                text: format!(
                    "FAULT     no verdict was reached{}\n{}\n{}{}{}",
                    code.map(|c| format!(" · SQLSTATE {c}")).unwrap_or_default(),
                    e.message,
                    line("detail", detail.as_deref()),
                    line("hint", hint.as_deref()),
                    line("door", Some(door))
                ),
                hint,
                detail,
            })
        }
    }
}

/// The outcome of a fallible step: its value as a result, or what stopped it.
pub fn answer<T>(door: &str, r: Result<T, Failure>) -> Outcome<T> {
    match r {
        Ok(data) => Outcome::result(door, data),
        Err(f) => to_outcome(&f, door),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db(code: &str, message: &str) -> Failure {
        Failure::Db(DbError {
            code: Some(code.into()),
            message: message.into(),
            ..Default::default()
        })
    }
    fn refusal(o: Outcome<()>) -> Refusal {
        match o {
            Outcome::Refusal(r) => r,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }
    fn fault(o: Outcome<()>) -> Fault {
        match o {
            Outcome::Fault(f) => f,
            other => panic!("expected a fault, got {other:?}"),
        }
    }

    #[test]
    fn a_policy_refusal_carries_its_rule_and_its_cure_and_no_sqlstate() {
        let p = PolicyRefusal::new("graph is locked", "ordering").cure("unlock it first");
        let r = refusal(to_outcome(&Failure::Policy(p), "bench"));
        assert_eq!(r.policy.as_deref(), Some("ordering"));
        assert_eq!(r.cure.as_deref(), Some("unlock it first"));
        assert_eq!(r.sqlstate, None);
        assert_eq!(r.message, "graph is locked");
    }

    #[test]
    fn a_declared_engine_class_is_a_refusal_with_the_sqlstate_and_the_hint_as_its_cure() {
        let f = Failure::Db(DbError {
            code: Some("42501".into()),
            message: "permission denied".into(),
            hint: Some("ask the owner".into()),
            detail: Some("role x".into()),
        });
        let r = refusal(to_outcome(&f, "bench"));
        assert_eq!(r.sqlstate.as_deref(), Some("42501"));
        assert_eq!(r.class.as_deref(), Some("insufficient_privilege"));
        assert_eq!(r.cure.as_deref(), Some("ask the owner"));
        assert_eq!(r.detail.as_deref(), Some("role x"));
    }

    #[test]
    fn a_class_without_a_code_level_label_uses_the_class_label() {
        let r = refusal(to_outcome(&db("22P02", "bad input"), "bench"));
        assert_eq!(r.class.as_deref(), Some("invalid_input"));
        let r = refusal(to_outcome(&db("55006", "in use"), "bench"));
        assert_eq!(r.class.as_deref(), Some("prerequisite_state"));
    }

    #[test]
    fn class_xx_is_a_fault() {
        let f = fault(to_outcome(&db("XX000", "internal error"), "bench"));
        assert_eq!(f.sqlstate.as_deref(), Some("XX000"));
    }

    /// pgRDF's guide names the XX000s that are refusals; measured on 0.6.44 through
    /// pgrdf_validate, the no-target one arrived as a fault ("no verdict was reached").
    #[test]
    fn an_xx000_the_engine_names_as_a_refusal_is_one_and_any_other_stays_a_fault() {
        let no_target = "validate: shapes graph 126030 declares no SHACL target (6 triples). Nothing would be selected, so a verdict would be vacuous — a missing or wrong graph id reports the same `conforms:true` as a clean validation. Re-run with strict => false to accept a vacuous pass.";
        let r = refusal(to_outcome(&db("XX000", no_target), "bench"));
        assert_eq!(
            (r.sqlstate.as_deref(), r.class.as_deref()),
            (Some("XX000"), Some("no_shacl_target"))
        );
        assert!(
            r.text
                .starts_with("REFUSED   no_shacl_target · SQLSTATE XX000\n")
        );
        for (message, label) in [
            ("load_turtle: turtle parse error at line 3", "parse_error"),
            ("parse_nquads: quad parse error: bad IRI", "parse_error"),
            ("load_turtle: failed to open /x.ttl", "file_not_opened"),
            (
                "validate: unenforced constraint component sh:sparql",
                "unenforced_constraint",
            ),
            (
                "pgRDF#117: canonicalization budget exceeded (n=9)",
                "canonicalization_budget",
            ),
        ] {
            let r = refusal(to_outcome(&db("XX000", message), "bench"));
            assert_eq!(r.class.as_deref(), Some(label), "{message}");
        }
        // The same words anywhere but the start, or the start without its part, are a defect.
        for message in [
            "internal: validate: shapes graph 1 declares no SHACL target",
            "validate: shapes graph 1 could not be read",
            "load_turtle: unexpected state",
        ] {
            fault(to_outcome(&db("XX000", message), "bench"));
        }
        // Only XX000: another code in class XX is a fault whatever it says.
        fault(to_outcome(
            &db("XX001", "load_turtle: turtle parse error"),
            "bench",
        ));
    }

    #[test]
    fn an_error_with_no_sqlstate_is_a_fault() {
        let e = Failure::Db(DbError {
            code: None,
            message: "connection refused".into(),
            ..Default::default()
        });
        let f = fault(to_outcome(&e, "bench"));
        assert_eq!(f.sqlstate, None);
        assert_eq!(f.message, "connection refused");
    }

    #[test]
    fn an_undeclared_class_is_a_fault() {
        // 57014 (query canceled) is class 57, which is not a verdict class.
        let f = fault(to_outcome(
            &db("57014", "canceling statement due to user request"),
            "bench",
        ));
        assert_eq!(f.sqlstate.as_deref(), Some("57014"));
    }

    #[test]
    fn the_outcome_is_decided_by_the_sqlstate_never_by_the_message() {
        let a = refusal(to_outcome(&db("42704", "fatal internal error"), "d"));
        assert_eq!(a.class.as_deref(), Some("undefined_object"));
        let b = fault(to_outcome(&db("XX000", "permission denied"), "d"));
        assert_eq!(b.sqlstate.as_deref(), Some("XX000"));
    }

    #[test]
    fn every_outcome_has_a_plain_text_form_that_names_the_door() {
        let p = refusal(to_outcome(
            &Failure::Policy(PolicyRefusal::new("no", "rule").cure("fix")),
            "bench.a",
        ));
        assert_eq!(
            p.text,
            "REFUSED   rule\nno\ncure      fix\ndoor      bench.a\n"
        );
        let e = refusal(to_outcome(&db("42501", "denied"), "bench.a"));
        assert_eq!(
            e.text,
            "REFUSED   insufficient_privilege · SQLSTATE 42501\ndenied\ndoor      bench.a\n"
        );
        let f = fault(to_outcome(&db("XX000", "boom"), "bench.a"));
        assert_eq!(
            f.text,
            "FAULT     no verdict was reached · SQLSTATE XX000\nboom\ndoor      bench.a\n"
        );
    }

    #[test]
    fn a_result_serialises_with_its_outcome_first() {
        let o: Outcome<u32> = Outcome::result("d", 7);
        assert_eq!(
            serde_json::to_string(&o).unwrap(),
            r#"{"outcome":"result","door":"d","data":7}"#
        );
        let r: Outcome<u32> = to_outcome(&Failure::Policy(PolicyRefusal::new("m", "p")), "d");
        assert_eq!(
            serde_json::to_value(&r).unwrap(),
            serde_json::json!({"outcome":"refusal","door":"d","policy":"p","message":"m","text":"REFUSED   p\nm\ndoor      d\n"})
        );
    }
}
