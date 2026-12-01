//! The summary cache: top classes and top predicates per graph, kept in memory only.
//!
//! An entry is trusted for exactly one set of triples. pgRDF names that set with three
//! facts of the graph's inventory row, read while its counts are verified: the graph id,
//! the stamp of when its count was last set anew, and its change sequence. The stamp is
//! what covers a restore from a dump and a graph id that is dropped and bound again, where
//! the change sequence starts over.

use std::collections::HashMap;

use serde::Serialize;

use crate::core::engine::ShapePart;
use crate::core::gate::ContentKey;

pub type PartRows = Vec<(String, i64)>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CachedPart {
    pub rows: PartRows,
    pub computed_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Summary {
    /// `cached`, `stale`, `absent`, or (set by the API) `computing`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classes: Option<CachedPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub predicates: Option<CachedPart>,
}

impl Summary {
    pub fn part(&self, part: ShapePart) -> Option<&CachedPart> {
        match part {
            ShapePart::Classes => self.classes.as_ref(),
            ShapePart::Predicates => self.predicates.as_ref(),
        }
    }
}

struct Entry {
    counts_scanned_at: Option<String>,
    change_seq: i64,
    classes: Option<CachedPart>,
    predicates: Option<CachedPart>,
    /// Insertion order is age: the smallest is the oldest.
    born: u64,
}

pub struct SummaryCache {
    entries: HashMap<i64, Entry>,
    max_entries: usize,
    clock: u64,
}

impl SummaryCache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries,
            clock: 0,
        }
    }

    fn same(e: &Entry, k: &ContentKey) -> bool {
        e.counts_scanned_at == k.counts_scanned_at && e.change_seq == k.change_seq
    }

    pub fn lookup(&self, key: &ContentKey) -> Summary {
        let Some(e) = self.entries.get(&key.graph_id) else {
            return Summary {
                state: "absent".into(),
                change_seq: None,
                classes: None,
                predicates: None,
            };
        };
        Summary {
            state: if key.verified && Self::same(e, key) {
                "cached"
            } else {
                "stale"
            }
            .into(),
            change_seq: Some(e.change_seq),
            classes: e.classes.clone(),
            predicates: e.predicates.clone(),
        }
    }

    /// Returns false, and stores nothing, for a key that cannot be trusted.
    pub fn store(
        &mut self,
        key: &ContentKey,
        part: ShapePart,
        rows: PartRows,
        computed_at: &str,
    ) -> bool {
        if !key.verified {
            return false;
        }
        let fresh = !matches!(self.entries.get(&key.graph_id), Some(e) if Self::same(e, key));
        if fresh {
            // Other content than what is held: nothing computed for the old content stays beside it.
            self.clock += 1;
            self.entries.insert(
                key.graph_id,
                Entry {
                    counts_scanned_at: key.counts_scanned_at.clone(),
                    change_seq: key.change_seq,
                    classes: None,
                    predicates: None,
                    born: self.clock,
                },
            );
        }
        let e = self.entries.get_mut(&key.graph_id).expect("just ensured");
        let cached = Some(CachedPart {
            rows,
            computed_at: computed_at.to_string(),
        });
        match part {
            ShapePart::Classes => e.classes = cached,
            ShapePart::Predicates => e.predicates = cached,
        }
        while self.entries.len() > self.max_entries {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.born)
                .map(|(id, _)| *id)
                .expect("not empty");
            self.entries.remove(&oldest);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(id: i64, stamp: &str, seq: i64, verified: bool) -> ContentKey {
        ContentKey {
            graph_id: id,
            counts_scanned_at: Some(stamp.into()),
            change_seq: seq,
            verified,
        }
    }
    fn rows() -> PartRows {
        vec![("urn:C".into(), 4)]
    }

    #[test]
    fn a_graph_nothing_was_computed_for_is_absent() {
        assert_eq!(
            SummaryCache::new(10).lookup(&key(1, "t", 0, true)).state,
            "absent"
        );
    }

    #[test]
    fn a_part_is_cached_while_the_graph_id_the_count_stamp_and_the_change_sequence_match() {
        let mut c = SummaryCache::new(10);
        assert!(c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "now"));
        let s = c.lookup(&key(1, "t", 3, true));
        assert_eq!(s.state, "cached");
        assert_eq!(s.change_seq, Some(3));
        assert_eq!(s.classes.unwrap().rows, rows());
    }

    #[test]
    fn it_is_stale_and_still_shown_once_the_change_sequence_has_moved() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "now");
        let s = c.lookup(&key(1, "t", 4, true));
        assert_eq!(s.state, "stale");
        assert!(s.classes.is_some());
    }

    #[test]
    fn it_is_stale_once_the_count_stamp_differs() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "now");
        assert_eq!(c.lookup(&key(1, "t2", 3, true)).state, "stale");
    }

    #[test]
    fn it_is_never_cached_for_a_graph_whose_counts_are_not_verified() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "now");
        assert_eq!(c.lookup(&key(1, "t", 3, false)).state, "stale");
    }

    #[test]
    fn nothing_is_stored_under_an_unverified_key() {
        let mut c = SummaryCache::new(10);
        assert!(!c.store(&key(1, "t", 3, false), ShapePart::Classes, rows(), "now"));
        assert_eq!(c.lookup(&key(1, "t", 3, true)).state, "absent");
    }

    #[test]
    fn both_parts_of_one_graph_sit_in_one_entry() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "a");
        c.store(
            &key(1, "t", 3, true),
            ShapePart::Predicates,
            vec![("urn:p".into(), 9)],
            "b",
        );
        let s = c.lookup(&key(1, "t", 3, true));
        assert!(s.classes.is_some() && s.predicates.is_some());
    }

    #[test]
    fn a_part_computed_for_newer_content_drops_what_was_computed_for_older_content() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), "a");
        c.store(
            &key(1, "t", 4, true),
            ShapePart::Predicates,
            vec![("urn:p".into(), 9)],
            "b",
        );
        let s = c.lookup(&key(1, "t", 4, true));
        assert!(s.classes.is_none() && s.predicates.is_some());
    }

    #[test]
    fn the_cache_holds_a_bounded_number_of_graphs_and_lets_the_oldest_go() {
        let mut c = SummaryCache::new(2);
        for id in 1..=3 {
            c.store(&key(id, "t", 0, true), ShapePart::Classes, rows(), "a");
        }
        assert_eq!(c.lookup(&key(1, "t", 0, true)).state, "absent");
        assert_eq!(c.lookup(&key(3, "t", 0, true)).state, "cached");
    }
}
