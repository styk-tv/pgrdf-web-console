//! What the console says about its database when it starts.
//!
//! One line at once. A console may start before its PostgreSQL does (a bundle starts both
//! together), so the first try can fail though nothing is wrong. The server stays up, the
//! reason is said once, and the console keeps asking, calmly, until the database answers as
//! this door's own; then it says that too. Without that second line a log would end on an
//! error that is no longer true.

use std::future::Future;
use std::time::Duration;

use crate::core::gate::Identity;
use crate::core::outcome::Outcome;

/// What one try learned.
#[derive(Debug, Clone, PartialEq)]
pub enum Word {
    /// The database answered and the door is its own: the line to say.
    Ready(String),
    /// Not yet (unreachable, or it answered with a refusal): the reason to say.
    NotYet(String),
}

/// The start line for one answer about the database.
pub fn word(o: &Outcome<Identity>) -> Word {
    match o {
        Outcome::Result { data: id, .. } => Word::Ready(format!(
            "database: pgRDF {} ({}) · role {} {}{}",
            id.engine.version,
            if id.engine.citable {
                "citable"
            } else {
                "NOT CITABLE"
            },
            id.role.connected_as,
            id.role.verdict,
            if id.floor.met {
                String::new()
            } else {
                format!(
                    " · the graph list and the glance need pgRDF {} and are refused; the tools run",
                    id.floor.required
                )
            }
        )),
        Outcome::Refusal(r) => Word::NotYet(format!("database: {}", r.message)),
        Outcome::Fault(f) => Word::NotYet(format!("database: {}", f.message)),
    }
}

/// How long to wait after the `tries`-th try that got no answer.
pub fn pause(tries: u32) -> Duration {
    Duration::from_secs(match tries {
        0 | 1 => 1,
        2 => 2,
        3 => 4,
        4 => 8,
        5 => 15,
        _ => 30,
    })
}

/// Ask until the database answers as this door's own, and say what was learned: the answer,
/// and before it each reason once (again only when it changes).
pub async fn announce<A, F, S, P>(mut ask: A, mut say: S, pause: P)
where
    A: FnMut() -> F,
    F: Future<Output = Word>,
    S: FnMut(&str),
    P: Fn(u32) -> Duration,
{
    let mut tries = 0u32;
    let mut last: Option<String> = None;
    loop {
        tries = tries.saturating_add(1);
        match ask().await {
            Word::Ready(line) if tries == 1 => return say(&line),
            Word::Ready(line) => return say(&format!("{line} · answered on try {tries}")),
            Word::NotYet(why) => {
                if last.is_none() {
                    say(&format!("{why} · asking again until it answers"));
                } else if last.as_deref() != Some(why.as_str()) {
                    say(&why);
                }
                last = Some(why);
            }
        }
        tokio::time::sleep(pause(tries)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::gate::{CoreInfo, EngineInfo, FloorInfo, RoleInfo};
    use crate::core::outcome::Fault;
    use std::cell::RefCell;
    use std::collections::VecDeque;

    /// Runs `announce` over a scripted list of answers; returns the lines said, the number
    /// of tries, and the pauses asked for (by try number).
    async fn run(script: Vec<Word>) -> (Vec<String>, u32, Vec<u32>) {
        let answers = RefCell::new(VecDeque::from(script));
        let tries = RefCell::new(0u32);
        let said = RefCell::new(Vec::new());
        let pauses = RefCell::new(Vec::new());
        announce(
            || {
                *tries.borrow_mut() += 1;
                let next = answers
                    .borrow_mut()
                    .pop_front()
                    .expect("asked again after the database answered");
                async move { next }
            },
            |line| said.borrow_mut().push(line.to_string()),
            |n| {
                pauses.borrow_mut().push(n);
                Duration::ZERO
            },
        )
        .await;
        (said.into_inner(), tries.into_inner(), pauses.into_inner())
    }

    fn not_yet(why: &str) -> Word {
        Word::NotYet(format!("database: {why}"))
    }

    fn ready() -> Word {
        Word::Ready("database: pgRDF 0.6.44 (citable) · role r confirmed".into())
    }

    #[tokio::test]
    async fn a_database_that_answers_at_once_gets_one_line_and_one_try() {
        let (said, tries, pauses) = run(vec![ready()]).await;
        assert_eq!(
            said,
            vec!["database: pgRDF 0.6.44 (citable) · role r confirmed"]
        );
        assert_eq!(tries, 1);
        assert!(pauses.is_empty(), "nothing to wait for");
    }

    #[tokio::test]
    async fn a_console_started_before_its_database_says_so_once_then_says_when_it_answers() {
        let down = "error connecting to server";
        let (said, tries, pauses) =
            run(vec![not_yet(down), not_yet(down), not_yet(down), ready()]).await;
        assert_eq!(
            said,
            vec![
                "database: error connecting to server · asking again until it answers",
                "database: pgRDF 0.6.44 (citable) · role r confirmed · answered on try 4",
            ],
            "the same reason is said once, and the log does not end on it"
        );
        assert_eq!(tries, 4);
        assert_eq!(
            pauses,
            vec![1, 2, 3],
            "it waits between tries, and not after the answer"
        );
    }

    #[tokio::test]
    async fn a_reason_that_changes_is_said_again() {
        let (said, _, _) = run(vec![
            not_yet("error connecting to server"),
            not_yet("the database system is starting up"),
            not_yet("the database system is starting up"),
            ready(),
        ])
        .await;
        assert_eq!(
            said,
            vec![
                "database: error connecting to server · asking again until it answers",
                "database: the database system is starting up",
                "database: pgRDF 0.6.44 (citable) · role r confirmed · answered on try 4",
            ]
        );
    }

    #[test]
    fn the_wait_starts_short_and_settles_at_half_a_minute() {
        assert_eq!(pause(1), Duration::from_secs(1));
        assert_eq!(pause(2), Duration::from_secs(2));
        assert_eq!(pause(3), Duration::from_secs(4));
        assert!(pause(4) < pause(6));
        assert_eq!(pause(6), Duration::from_secs(30));
        assert_eq!(pause(600), Duration::from_secs(30));
        assert_eq!(
            pause(u32::MAX),
            Duration::from_secs(30),
            "no overflow, ever"
        );
    }

    fn identity(citable: bool, floor_met: bool) -> Identity {
        Identity {
            door: "bench.door".into(),
            posture: "read-only".into(),
            core: CoreInfo {
                name: "pgrdf-web-console".into(),
                version: "0.5.4".into(),
            },
            engine: EngineInfo {
                version: "0.6.44".into(),
                build_id: "v0.6.44".into(),
                extversion: Some("0.6.44".into()),
                citable,
                not_citable: None,
            },
            postgres: "18".into(),
            role: RoleInfo {
                connected_as: "pgrdf_mcp__bench".into(),
                expected: "pgrdf_mcp__bench".into(),
                verdict: "confirmed".into(),
            },
            floor: FloorInfo {
                required: "0.6.42".into(),
                met: floor_met,
            },
        }
    }

    #[test]
    fn only_an_answer_from_the_database_as_this_doors_own_is_ready() {
        assert_eq!(
            word(&Outcome::result("bench.door", identity(true, true))),
            Word::Ready(
                "database: pgRDF 0.6.44 (citable) · role pgrdf_mcp__bench confirmed".into()
            )
        );
        let Word::Ready(below) = word(&Outcome::result("bench.door", identity(false, false)))
        else {
            panic!("an engine below the floor still answered");
        };
        assert!(below.contains("NOT CITABLE"), "{below}");
        assert!(below.contains("need pgRDF 0.6.42"), "{below}");
        let fault = Fault {
            door: "bench.door".into(),
            sqlstate: None,
            message: "error connecting to server".into(),
            hint: None,
            detail: None,
            text: String::new(),
        };
        assert_eq!(
            word(&Outcome::Fault(fault)),
            Word::NotYet("database: error connecting to server".into())
        );
    }
}
