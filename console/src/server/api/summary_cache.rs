//! The summary cache: top classes and top predicates per graph, kept in memory only.
//!
//! An entry is trusted for exactly one set of triples. pgRDF names that set with three
//! facts of the graph's inventory row, read while its counts are verified: the graph id,
//! the stamp of when its count was last set anew, and its change sequence. The stamp is
//! what covers a restore from a dump and a graph id that is dropped and bound again, where
//! the change sequence starts over.

use std::collections::HashMap;

use serde::Serialize;

use crate::core::engine::{ClassMap, ShapePart};
use crate::core::gate::{ContentKey, FieldProfile};

pub type PartRows = Vec<(String, i64)>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CachedPart {
    pub rows: PartRows,
    pub computed_at: String,
    /// How many rows the read asked for. Not in the glance, which shows the first
    /// [`SHAPE_TOP`](crate::core::gate::SHAPE_TOP) whatever was read.
    #[serde(skip)]
    pub top: u32,
}

impl CachedPart {
    /// The read held fewer rows than it asked for: the graph has no more to list.
    pub fn complete(&self) -> bool {
        self.rows.len() < self.top as usize
    }

    /// This read answers a request for `top` rows without a new one: it asked for at least
    /// as many, or it already holds every row there is.
    pub fn answers(&self, top: u32) -> bool {
        top <= self.top || self.complete()
    }

    /// The first `top` rows, as a request for `top` rows would have read them.
    pub fn cut(&self, top: u32) -> CachedPart {
        CachedPart {
            rows: self.rows.iter().take(top as usize).cloned().collect(),
            computed_at: self.computed_at.clone(),
            top: top.min(self.top),
        }
    }

    /// Whether the first `top` rows are every row there is: fewer than asked for, or all
    /// of a read that already held every row.
    pub fn complete_at(&self, top: u32) -> bool {
        self.rows.len() < top as usize || (self.complete() && self.rows.len() <= top as usize)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CachedMap {
    pub map: ClassMap,
    pub computed_at: String,
}

/// How many types' field profiles one graph's entry holds; the oldest goes first.
pub const FIELDS_TYPES_MAX: usize = 64;

/// The field profile of one type, read with `top`.
#[derive(Debug, Clone, PartialEq)]
pub struct CachedFields {
    pub profile: FieldProfile,
    pub top: u32,
    pub computed_at: String,
    /// Insertion order is age: the smallest is the oldest.
    pub born: u64,
}

impl CachedFields {
    /// The read held fewer fields than it asked for: the type has no more.
    pub fn complete(&self) -> bool {
        self.profile.fields.len() < self.top as usize
    }

    /// Answers a request for `top` fields without a new read: it asked for at least as many,
    /// or it already holds every field there is.
    pub fn answers(&self, top: u32) -> bool {
        top <= self.top || self.complete()
    }

    /// The first `top` fields, as a request for `top` would have read them.
    pub fn cut(&self, top: u32) -> CachedFields {
        CachedFields {
            profile: FieldProfile {
                records: self.profile.records,
                fields: self
                    .profile
                    .fields
                    .iter()
                    .take(top as usize)
                    .cloned()
                    .collect(),
            },
            top: top.min(self.top),
            computed_at: self.computed_at.clone(),
            born: self.born,
        }
    }

    /// Whether the first `top` fields are every field there is.
    pub fn complete_at(&self, top: u32) -> bool {
        let n = self.profile.fields.len();
        n < top as usize || (self.complete() && n <= top as usize)
    }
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
    /// When the class map was computed, if it is held. The map itself is not in the summary:
    /// it is larger than a glance may be, and is asked for with `part=links`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links_computed_at: Option<String>,
}

impl Summary {
    pub fn part(&self, part: ShapePart) -> Option<&CachedPart> {
        match part {
            ShapePart::Classes => self.classes.as_ref(),
            ShapePart::Predicates => self.predicates.as_ref(),
        }
    }

    /// The summary as the glance shows it: each part cut to its first `top` rows, however
    /// many a larger read holds.
    pub fn cut(mut self, top: u32) -> Self {
        self.classes = self.classes.map(|p| p.cut(top));
        self.predicates = self.predicates.map(|p| p.cut(top));
        self
    }
}

struct Entry {
    counts_scanned_at: Option<String>,
    change_seq: i64,
    classes: Option<CachedPart>,
    predicates: Option<CachedPart>,
    links: Option<CachedMap>,
    /// Field profiles by type.
    fields: HashMap<String, CachedFields>,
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
                links_computed_at: None,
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
            links_computed_at: e.links.as_ref().map(|l| l.computed_at.clone()),
        }
    }

    /// The class map held for exactly this content, if any.
    pub fn links(&self, key: &ContentKey) -> Option<CachedMap> {
        let e = self.entries.get(&key.graph_id)?;
        (key.verified && Self::same(e, key))
            .then(|| e.links.clone())
            .flatten()
    }

    /// Returns false, and stores nothing, for a key that cannot be trusted.
    pub fn store_links(&mut self, key: &ContentKey, map: ClassMap, computed_at: &str) -> bool {
        if !key.verified {
            return false;
        }
        let e = self.entry_for(key);
        e.links = Some(CachedMap {
            map,
            computed_at: computed_at.to_string(),
        });
        self.trim();
        true
    }

    /// The field profile of `class` held for exactly this content, if any.
    pub fn fields(&self, key: &ContentKey, class: &str) -> Option<CachedFields> {
        let e = self.entries.get(&key.graph_id)?;
        (key.verified && Self::same(e, key))
            .then(|| e.fields.get(class).cloned())
            .flatten()
    }

    /// Keeps the profile of `class`, read with `top`, in place of what was held for it; at most
    /// [`FIELDS_TYPES_MAX`] types per graph, the oldest going first. Returns false, and stores
    /// nothing, for a key that cannot be trusted.
    pub fn store_fields(
        &mut self,
        key: &ContentKey,
        class: &str,
        profile: FieldProfile,
        top: u32,
        computed_at: &str,
    ) -> bool {
        if !key.verified {
            return false;
        }
        self.clock += 1;
        let born = self.clock;
        let e = self.entry_for(key);
        e.fields.insert(
            class.to_string(),
            CachedFields {
                profile,
                top,
                computed_at: computed_at.to_string(),
                born,
            },
        );
        while e.fields.len() > FIELDS_TYPES_MAX {
            let oldest = e
                .fields
                .iter()
                .min_by_key(|(_, f)| f.born)
                .map(|(c, _)| c.clone())
                .expect("not empty");
            e.fields.remove(&oldest);
        }
        self.trim();
        true
    }

    /// The entry for this content, made anew (dropping what was held for other content) if
    /// it differs from what is held.
    fn entry_for(&mut self, key: &ContentKey) -> &mut Entry {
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
                    links: None,
                    fields: HashMap::new(),
                    born: self.clock,
                },
            );
        }
        self.entries.get_mut(&key.graph_id).expect("just ensured")
    }

    fn trim(&mut self) {
        while self.entries.len() > self.max_entries {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.born)
                .map(|(id, _)| *id)
                .expect("not empty");
            self.entries.remove(&oldest);
        }
    }

    /// Keeps `rows`, read with `top`, in place of what was held for this part. Returns
    /// false, and stores nothing, for a key that cannot be trusted.
    pub fn store(
        &mut self,
        key: &ContentKey,
        part: ShapePart,
        rows: PartRows,
        top: u32,
        computed_at: &str,
    ) -> bool {
        if !key.verified {
            return false;
        }
        let e = self.entry_for(key);
        let cached = Some(CachedPart {
            rows,
            computed_at: computed_at.to_string(),
            top,
        });
        match part {
            ShapePart::Classes => e.classes = cached,
            ShapePart::Predicates => e.predicates = cached,
        }
        self.trim();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::engine::FieldCount;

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
        assert!(c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "now"));
        let s = c.lookup(&key(1, "t", 3, true));
        assert_eq!(s.state, "cached");
        assert_eq!(s.change_seq, Some(3));
        assert_eq!(s.classes.unwrap().rows, rows());
    }

    #[test]
    fn it_is_stale_and_still_shown_once_the_change_sequence_has_moved() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "now");
        let s = c.lookup(&key(1, "t", 4, true));
        assert_eq!(s.state, "stale");
        assert!(s.classes.is_some());
    }

    #[test]
    fn it_is_stale_once_the_count_stamp_differs() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "now");
        assert_eq!(c.lookup(&key(1, "t2", 3, true)).state, "stale");
    }

    #[test]
    fn it_is_never_cached_for_a_graph_whose_counts_are_not_verified() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "now");
        assert_eq!(c.lookup(&key(1, "t", 3, false)).state, "stale");
    }

    #[test]
    fn nothing_is_stored_under_an_unverified_key() {
        let mut c = SummaryCache::new(10);
        assert!(!c.store(&key(1, "t", 3, false), ShapePart::Classes, rows(), 5, "now"));
        assert_eq!(c.lookup(&key(1, "t", 3, true)).state, "absent");
    }

    #[test]
    fn both_parts_of_one_graph_sit_in_one_entry() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "a");
        c.store(
            &key(1, "t", 3, true),
            ShapePart::Predicates,
            vec![("urn:p".into(), 9)],
            5,
            "b",
        );
        let s = c.lookup(&key(1, "t", 3, true));
        assert!(s.classes.is_some() && s.predicates.is_some());
    }

    #[test]
    fn a_part_computed_for_newer_content_drops_what_was_computed_for_older_content() {
        let mut c = SummaryCache::new(10);
        c.store(&key(1, "t", 3, true), ShapePart::Classes, rows(), 5, "a");
        c.store(
            &key(1, "t", 4, true),
            ShapePart::Predicates,
            vec![("urn:p".into(), 9)],
            5,
            "b",
        );
        let s = c.lookup(&key(1, "t", 4, true));
        assert!(s.classes.is_none() && s.predicates.is_some());
    }

    #[test]
    fn a_part_answers_a_smaller_top_and_a_larger_one_only_when_it_held_every_row() {
        let part = |n: i64, top| CachedPart {
            rows: (0..n).map(|i| (format!("urn:C{i}"), 100 - i)).collect(),
            computed_at: "t".into(),
            top,
        };
        let full = part(60, 60);
        assert!(!full.complete());
        assert!(full.answers(10) && full.answers(60) && !full.answers(61));
        assert_eq!(full.cut(10).rows, full.rows[..10].to_vec());
        assert!(!full.complete_at(10) && !full.complete_at(60));

        let whole = part(30, 60);
        assert!(whole.complete() && whole.answers(200));
        assert!(whole.complete_at(30) && whole.complete_at(200) && !whole.complete_at(29));
    }

    #[test]
    fn the_summary_cut_keeps_the_first_rows_of_each_part_and_says_nothing_of_top() {
        let mut c = SummaryCache::new(10);
        let many: PartRows = (0..60).map(|i| (format!("urn:C{i}"), 100 - i)).collect();
        c.store(
            &key(1, "t", 3, true),
            ShapePart::Classes,
            many.clone(),
            60,
            "a",
        );
        let s = c.lookup(&key(1, "t", 3, true));
        assert_eq!(
            s.classes.as_ref().unwrap().rows.len(),
            60,
            "the cache keeps the whole read"
        );
        let cut = s.cut(5);
        assert_eq!(cut.classes.as_ref().unwrap().rows, many[..5].to_vec());
        assert!(!serde_json::to_string(&cut).unwrap().contains("\"top\""));
    }

    fn map() -> ClassMap {
        ClassMap {
            links: vec![("urn:A".into(), "urn:p".into(), "urn:B".into(), 3)],
            ..Default::default()
        }
    }

    #[test]
    fn the_class_map_is_held_for_its_content_and_the_summary_says_when_it_was_computed() {
        let mut c = SummaryCache::new(10);
        assert!(c.store_links(&key(1, "t", 3, true), map(), "then"));
        assert_eq!(c.links(&key(1, "t", 3, true)).unwrap().map, map());
        let s = c.lookup(&key(1, "t", 3, true));
        assert_eq!(s.links_computed_at.as_deref(), Some("then"));
        assert!(
            !serde_json::to_string(&s).unwrap().contains("urn:A"),
            "the map itself stays out of the summary"
        );
    }

    #[test]
    fn the_class_map_is_not_given_for_other_content_nor_stored_under_an_unverified_key() {
        let mut c = SummaryCache::new(10);
        c.store_links(&key(1, "t", 3, true), map(), "then");
        assert!(c.links(&key(1, "t", 4, true)).is_none());
        assert!(c.links(&key(1, "t", 3, false)).is_none());
        assert!(!c.store_links(&key(2, "t", 0, false), map(), "then"));
        c.store(&key(1, "t", 4, true), ShapePart::Classes, rows(), 5, "b");
        assert!(
            c.links(&key(1, "t", 4, true)).is_none(),
            "newer content dropped the map read for older content"
        );
    }

    fn profile(n: i64) -> FieldProfile {
        FieldProfile {
            records: n,
            fields: vec![FieldCount {
                property: "urn:p".into(),
                records: n,
                values: n,
            }],
        }
    }

    #[test]
    fn fields_are_held_per_type_for_their_content() {
        let mut c = SummaryCache::new(10);
        assert!(c.store_fields(&key(1, "t", 3, true), "urn:T", profile(3), 60, "then"));
        let held = c.fields(&key(1, "t", 3, true), "urn:T").unwrap();
        assert_eq!((held.profile, held.top), (profile(3), 60));
        assert_eq!(held.computed_at, "then");
        assert!(c.fields(&key(1, "t", 3, true), "urn:U").is_none());
    }

    #[test]
    fn fields_for_other_content_are_not_given() {
        let mut c = SummaryCache::new(10);
        c.store_fields(&key(1, "t", 3, true), "urn:T", profile(3), 60, "then");
        assert!(c.fields(&key(1, "t", 4, true), "urn:T").is_none());
        assert!(c.fields(&key(1, "t2", 3, true), "urn:T").is_none());
        assert!(c.fields(&key(1, "t", 3, false), "urn:T").is_none());
        c.store(&key(1, "t", 4, true), ShapePart::Classes, rows(), 5, "b");
        assert!(
            c.fields(&key(1, "t", 4, true), "urn:T").is_none(),
            "newer content dropped the fields read for older content"
        );
    }

    #[test]
    fn no_fields_are_stored_under_an_unverified_key() {
        let mut c = SummaryCache::new(10);
        assert!(!c.store_fields(&key(1, "t", 3, false), "urn:T", profile(3), 60, "then"));
        assert!(c.fields(&key(1, "t", 3, true), "urn:T").is_none());
        assert_eq!(c.lookup(&key(1, "t", 3, true)).state, "absent");
    }

    #[test]
    fn an_entry_holds_at_most_64_types_and_lets_the_oldest_go() {
        let mut c = SummaryCache::new(10);
        let k = key(1, "t", 3, true);
        for i in 0..=64 {
            c.store_fields(&k, &format!("urn:T{i}"), profile(i), 60, "then");
        }
        assert!(c.fields(&k, "urn:T0").is_none(), "the oldest went");
        assert!(c.fields(&k, "urn:T1").is_some());
        assert!(c.fields(&k, "urn:T64").is_some());
        // Storing a held type again makes it the newest, not a second copy.
        c.store_fields(&k, "urn:T1", profile(1), 60, "again");
        c.store_fields(&k, "urn:T65", profile(65), 60, "then");
        assert!(c.fields(&k, "urn:T1").is_some());
        assert!(c.fields(&k, "urn:T2").is_none());
    }

    #[test]
    fn held_fields_answer_a_smaller_top_and_a_larger_one_only_when_they_held_every_field() {
        let held = |n: i64, top| CachedFields {
            profile: FieldProfile {
                records: 100,
                fields: (0..n)
                    .map(|i| FieldCount {
                        property: format!("urn:p{i}"),
                        records: 100 - i,
                        values: 100 - i,
                    })
                    .collect(),
            },
            top,
            computed_at: "t".into(),
            born: 0,
        };
        let full = held(60, 60);
        assert!(full.answers(10) && full.answers(60) && !full.answers(61));
        let cut = full.cut(10);
        assert_eq!(cut.profile.fields, full.profile.fields[..10].to_vec());
        assert_eq!((cut.top, cut.profile.records), (10, 100));
        assert!(!full.complete_at(60) && !full.complete_at(10));
        let whole = held(30, 60);
        assert!(whole.answers(200) && whole.complete_at(200) && whole.complete_at(30));
        assert!(!whole.complete_at(29));
    }

    #[test]
    fn the_cache_holds_a_bounded_number_of_graphs_and_lets_the_oldest_go() {
        let mut c = SummaryCache::new(2);
        for id in 1..=3 {
            c.store(&key(id, "t", 0, true), ShapePart::Classes, rows(), 5, "a");
        }
        assert_eq!(c.lookup(&key(1, "t", 0, true)).state, "absent");
        assert_eq!(c.lookup(&key(3, "t", 0, true)).state, "cached");
    }
}
