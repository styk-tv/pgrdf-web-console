//! The relations cache: each graph's relations to other graphs (validated against, carved,
//! copied or moved from), read from the engine's act record and kept in memory only.
//!
//! An entry is trusted while the graph's newest act, as the inventory reports it, is the one
//! it was read under. The act ids come from a sequence, not from commit order, so an act that
//! commits after a newer one can slip under that check. Two things cover it: the change feed
//! marks a graph dirty whenever an act on it commits (while somebody listens to events), and
//! no entry is trusted for longer than `MAX_AGE`.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use crate::core::gate::{ActHead, GraphRelations};

pub const MAX_AGE: Duration = Duration::from_secs(600);

struct Entry {
    last_act_id: Option<i64>,
    relations: GraphRelations,
    at: Instant,
}

#[derive(Default)]
pub struct RelationsCache {
    entries: HashMap<i64, Entry>,
    /// Graphs, by name, an act has committed on since their entry was read.
    dirty: HashSet<String>,
    /// The feed was lost for a while: anything may have changed.
    all_dirty: bool,
}

impl RelationsCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// The change feed's report: these graphs changed, or (None) any may have.
    pub fn changed(&mut self, iris: Option<&[String]>) {
        match iris {
            Some(list) => self.dirty.extend(list.iter().cloned()),
            None => self.all_dirty = true,
        }
    }

    /// The graphs whose relations must be read again. A graph that has never had an act has
    /// no relations: it is answered here and never asked of the engine.
    pub fn stale(&mut self, heads: &[ActHead], now: Instant) -> Vec<i64> {
        let mut out = vec![];
        for h in heads {
            let fresh = self.entries.get(&h.graph_id).is_some_and(|e| {
                e.last_act_id == h.last_act_id
                    && now.duration_since(e.at) < MAX_AGE
                    && !self.all_dirty
                    && !self.dirty.contains(&h.iri)
            });
            if fresh {
                continue;
            }
            if h.last_act_id.is_none() {
                self.entries.insert(
                    h.graph_id,
                    Entry {
                        last_act_id: None,
                        relations: GraphRelations {
                            graph_id: h.graph_id,
                            verdict: None,
                            relations: vec![],
                        },
                        at: now,
                    },
                );
                self.dirty.remove(&h.iri);
                continue;
            }
            out.push(h.graph_id);
        }
        out
    }

    /// Keeps what was read for these heads. Entries of graphs no longer listed are let go.
    pub fn store(&mut self, heads: &[ActHead], read: Vec<GraphRelations>, now: Instant) {
        let by_id: HashMap<i64, &ActHead> = heads.iter().map(|h| (h.graph_id, h)).collect();
        for r in read {
            let Some(h) = by_id.get(&r.graph_id) else {
                continue;
            };
            self.dirty.remove(&h.iri);
            self.entries.insert(
                r.graph_id,
                Entry {
                    last_act_id: h.last_act_id,
                    relations: r,
                    at: now,
                },
            );
        }
        self.entries.retain(|id, _| by_id.contains_key(id));
        self.all_dirty = false;
    }

    pub fn get(&self, graph_id: i64) -> Option<&GraphRelations> {
        self.entries.get(&graph_id).map(|e| &e.relations)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(id: i64, iri: &str, last: Option<i64>) -> ActHead {
        ActHead {
            graph_id: id,
            iri: iri.into(),
            last_act_id: last,
        }
    }
    fn rel(id: i64) -> GraphRelations {
        GraphRelations {
            graph_id: id,
            verdict: None,
            relations: vec![serde_json::json!({"kind": "carved"})],
        }
    }

    #[test]
    fn a_graph_that_never_had_an_act_is_answered_without_asking_the_engine() {
        let mut c = RelationsCache::new();
        let now = Instant::now();
        let heads = [head(1, "urn:a", None), head(2, "urn:b", Some(9))];
        assert_eq!(c.stale(&heads, now), vec![2]);
        assert_eq!(c.get(1).unwrap().relations.len(), 0);
    }

    #[test]
    fn an_entry_is_kept_while_the_graphs_newest_act_is_the_same() {
        let mut c = RelationsCache::new();
        let now = Instant::now();
        let heads = [head(2, "urn:b", Some(9))];
        c.stale(&heads, now);
        c.store(&heads, vec![rel(2)], now);
        assert!(c.stale(&heads, now).is_empty());
        assert!(c.stale(&[head(2, "urn:b", Some(10))], now) == vec![2]);
    }

    #[test]
    fn an_act_the_feed_reports_makes_the_graph_stale_even_under_the_same_newest_act() {
        let mut c = RelationsCache::new();
        let now = Instant::now();
        let heads = [head(2, "urn:b", Some(9)), head(3, "urn:c", Some(4))];
        c.store(&heads, vec![rel(2), rel(3)], now);
        c.changed(Some(&["urn:b".to_string()]));
        assert_eq!(c.stale(&heads, now), vec![2]);
        c.store(&heads, vec![rel(2)], now);
        assert!(c.stale(&heads, now).is_empty());
    }

    #[test]
    fn a_lost_feed_makes_every_graph_stale_once() {
        let mut c = RelationsCache::new();
        let now = Instant::now();
        let heads = [head(2, "urn:b", Some(9)), head(3, "urn:c", Some(4))];
        c.store(&heads, vec![rel(2), rel(3)], now);
        c.changed(None);
        assert_eq!(c.stale(&heads, now), vec![2, 3]);
        c.store(&heads, vec![rel(2), rel(3)], now);
        assert!(c.stale(&heads, now).is_empty());
    }

    #[test]
    fn no_entry_is_trusted_past_its_age() {
        let mut c = RelationsCache::new();
        let then = Instant::now();
        let heads = [head(2, "urn:b", Some(9))];
        c.store(&heads, vec![rel(2)], then);
        assert_eq!(c.stale(&heads, then + MAX_AGE), vec![2]);
    }

    #[test]
    fn a_graph_no_longer_listed_is_let_go() {
        let mut c = RelationsCache::new();
        let now = Instant::now();
        c.store(
            &[head(2, "urn:b", Some(9)), head(3, "urn:c", Some(4))],
            vec![rel(2), rel(3)],
            now,
        );
        c.store(&[head(2, "urn:b", Some(9))], vec![], now);
        assert!(c.get(3).is_none() && c.get(2).is_some());
    }
}
