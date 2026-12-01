//! The change-feed follower: asks the core what was committed since the last read and
//! reports which graphs it touched. It holds a cursor and the act ids of its last read,
//! and nothing else.

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use crate::core::gate::{Core, FeedRead};
use crate::core::outcome::Outcome;

#[async_trait]
pub trait FeedSource: Send + Sync {
    async fn feed(&self, cursor: Option<&str>) -> Outcome<FeedRead>;
}

#[async_trait]
impl FeedSource for Core {
    async fn feed(&self, cursor: Option<&str>) -> Outcome<FeedRead> {
        Core::feed(self, cursor, &CancellationToken::new()).await
    }
}

/// The graphs that changed, by name. `None`: the feed was lost for a while, so anything may have.
pub type OnChange = Arc<dyn Fn(Option<Vec<String>>) + Send + Sync>;

pub struct Follower {
    source: Arc<dyn FeedSource>,
    on_change: OnChange,
    cursor: Option<String>,
    // The feed repeats the acts at or above its cursor until the oldest open transaction
    // on the server ends. Only those can come twice, so only the last read's ids are kept.
    delivered: HashSet<i64>,
    lost: bool,
}

impl Follower {
    pub fn new(source: Arc<dyn FeedSource>, on_change: OnChange) -> Self {
        Self {
            source,
            on_change,
            cursor: None,
            delivered: HashSet::new(),
            lost: false,
        }
    }

    /// One read of the feed. Never fails.
    pub async fn poll(&mut self) {
        let read = match self.source.feed(self.cursor.as_deref()).await {
            Outcome::Result { data, .. } => data,
            _ => {
                // A cursor belongs to the server it was read from, and this one may be gone.
                // Start again from where the feed stands when it answers, and say that acts
                // were missed.
                self.cursor = None;
                self.delivered.clear();
                self.lost = true;
                return;
            }
        };
        let fresh: Vec<_> = read
            .acts
            .iter()
            .filter(|a| !self.delivered.contains(&a.act_id))
            .collect();
        let mut iris: Vec<String> = vec![];
        for a in fresh {
            if let Some(iri) = &a.graph_iri
                && !iris.contains(iri)
            {
                iris.push(iri.clone());
            }
        }
        if self.cursor.is_some() {
            self.delivered = read.acts.iter().map(|a| a.act_id).collect();
        }
        self.cursor = Some(read.cursor);
        if self.lost {
            self.lost = false;
            (self.on_change)(None);
            return;
        }
        if !iris.is_empty() {
            (self.on_change)(Some(iris));
        }
    }

    /// The next start is a new beginning: what happened in between was not followed.
    pub fn reset(&mut self) {
        self.cursor = None;
        self.delivered.clear();
        self.lost = false;
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use super::*;
    use crate::core::gate::FeedAct;
    use crate::core::outcome::{DbError, Failure, to_outcome};

    #[derive(Default)]
    struct Script {
        reads: Mutex<VecDeque<Outcome<FeedRead>>>,
        asked: Mutex<Vec<Option<String>>>,
    }
    #[async_trait]
    impl FeedSource for Script {
        async fn feed(&self, cursor: Option<&str>) -> Outcome<FeedRead> {
            self.asked.lock().unwrap().push(cursor.map(str::to_string));
            self.reads
                .lock()
                .unwrap()
                .pop_front()
                .expect("a scripted read")
        }
    }
    fn read(cursor: &str, acts: &[(i64, &str)]) -> Outcome<FeedRead> {
        Outcome::result(
            "d",
            FeedRead {
                cursor: cursor.into(),
                acts: acts
                    .iter()
                    .map(|(id, iri)| FeedAct {
                        act_id: *id,
                        graph_id: Some(1),
                        graph_iri: Some(iri.to_string()),
                        act: None,
                    })
                    .collect(),
            },
        )
    }
    type Seen = Arc<Mutex<Vec<Option<Vec<String>>>>>;

    fn follower(reads: Vec<Outcome<FeedRead>>) -> (Follower, Arc<Script>, Seen) {
        let script = Arc::new(Script {
            reads: Mutex::new(reads.into()),
            ..Default::default()
        });
        let seen = Arc::new(Mutex::new(vec![]));
        let s = seen.clone();
        let f = Follower::new(script.clone(), Arc::new(move |c| s.lock().unwrap().push(c)));
        (f, script, seen)
    }

    #[tokio::test]
    async fn the_first_poll_takes_the_cursor_and_reports_nothing() {
        let (mut f, script, seen) = follower(vec![read("900", &[])]);
        f.poll().await;
        assert_eq!(script.asked.lock().unwrap().clone(), vec![None]);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_act_committed_after_the_start_is_reported_by_graph_name_once_per_graph() {
        let (mut f, script, seen) = follower(vec![
            read("900", &[]),
            read("950", &[(7, "urn:a"), (8, "urn:a"), (9, "urn:b")]),
        ]);
        f.poll().await;
        f.poll().await;
        assert_eq!(script.asked.lock().unwrap()[1].as_deref(), Some("900"));
        assert_eq!(
            seen.lock().unwrap().clone(),
            vec![Some(vec!["urn:a".to_string(), "urn:b".to_string()])]
        );
    }

    #[tokio::test]
    async fn an_act_the_feed_repeats_while_its_cursor_waits_is_reported_once() {
        let (mut f, _, seen) = follower(vec![
            read("900", &[]),
            read("900", &[(7, "urn:a")]),
            read("900", &[(7, "urn:a")]),
        ]);
        f.poll().await;
        f.poll().await;
        f.poll().await;
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_poll_with_nothing_new_reports_nothing() {
        let (mut f, _, seen) = follower(vec![read("900", &[]), read("900", &[])]);
        f.poll().await;
        f.poll().await;
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn after_the_feed_could_not_be_read_everything_is_reported_as_possibly_changed_once() {
        let lost: Outcome<FeedRead> = to_outcome(
            &Failure::Db(DbError {
                message: "down".into(),
                ..Default::default()
            }),
            "d",
        );
        let (mut f, script, seen) = follower(vec![
            read("900", &[]),
            lost,
            read("990", &[(5, "urn:old")]),
            read("990", &[]),
        ]);
        for _ in 0..4 {
            f.poll().await;
        }
        assert_eq!(seen.lock().unwrap().clone(), vec![None]);
        assert_eq!(
            script.asked.lock().unwrap()[2],
            None,
            "starts again from where the feed stands"
        );
    }
}
