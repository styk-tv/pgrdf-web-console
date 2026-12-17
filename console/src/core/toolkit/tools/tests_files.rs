//! The file tools on a fake database and a temporary cache: export, backup (list, versions,
//! run, restore), sync, modules.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::super::call::ToolEnv;
use super::common::sha_hex;
use super::testkit::*;
use crate::core::testing::{Step, sql_error, value};

fn row(iri: &str, state: &str) -> Step {
    v(json!({"graph_iri": iri, "state": state}))
}

fn nothing() -> Step {
    Step::NoRows
}

/// One FETCH's answer: one row per line.
fn lines(l: &[&str]) -> Step {
    Step::Rows(l.iter().map(|s| Some(s.to_string())).collect())
}

/// A door whose backup cache and source folders are this test's own.
fn env_in(dir: &Path) -> ToolEnv {
    let mut e = full();
    e.cache_root = dir.join("cache");
    e.file_roots = vec![dir.to_path_buf()];
    e
}

fn stamp_ago(minutes: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::minutes(minutes))
        .format("%Y-%m-%dT%H%MZ")
        .to_string()
}

fn manifest_for(iri: &str, gid: i64, nt: &str) -> Value {
    json!({"iri": iri, "graph_id": gid, "counts": {"asserted": nt.lines().count(), "inferred": 1},
           "digests": {"bytes": {"value": sha_hex(nt.as_bytes()), "method": "sha256-ntriples-bytes"},
                       "identity": {"value": "idv0123456789abcdef", "method": "rdfc-1.0-sha256"},
                       "structure": {"value": "fd1", "method": "pgrdf-fd1-sha256"}}})
}

// ── export ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn export_streams_the_graph_in_one_snapshot_and_verifies_its_bytes() {
    let nt = "l1\nl2\nl3\n";
    let man = manifest_for("urn:g", 5, nt);
    let (k, b) = kit(vec![
        v(json!(5)),
        v(json!([{"graph_id": 5, "iri": "urn:g", "asserted": 3, "inferred": 1}])),
        nothing(),
        v(man.clone()),
        nothing(),
        lines(&["l1", "l2"]),
        lines(&["l3"]),
        nothing(),
        nothing(),
    ]);
    let o = call(&k, "export", json!({"iri": "urn:g"})).await;
    sent_in_order(
        &b,
        &[
            "pgrdf.graph_id('urn:g')",
            "pgrdf.graph_inventory()",
            "begin isolation level repeatable read read only",
            "select pgrdf.graph_manifest(5::bigint) as m;",
            "declare pgrdf_mcp_export no scroll cursor for\n      select t.l from pgrdf.export_graph(5::bigint) with ordinality t(l, ord) order by t.ord;",
            "fetch 20000 from pgrdf_mcp_export;",
            "fetch 20000 from pgrdf_mcp_export;",
            "fetch 20000 from pgrdf_mcp_export;",
            "commit",
        ],
    );
    let raw = b.sent();
    assert_eq!(
        raw[5], "begin isolation level repeatable read read only",
        "transaction control carries no budget"
    );
    assert!(raw[6].starts_with("set local statement_timeout = "));
    assert_eq!(
        data(&o),
        json!({"iri": "urn:g", "graph_id": 5, "format": "ntriples", "asserted": 3, "inferred_not_exported": 1,
               "lines": 3, "digests": man["digests"], "bytes_verified": true, "restorable": true,
               "ntriples": nt, "_door": "bench.door"})
    );
    let sha = sha_hex(nt.as_bytes());
    assert_eq!(
        text(&o),
        format!(
            "EXPORT        g · 3 triples · 9 bytes
inferred      1 not exported (engine posture: they re-derive)
bytes         {}…  VERIFIED against export (sha256-ntriples-bytes)
identity      idv0123456789abc…  (rdfc-1.0-sha256)
door          bench.door

next          pgrdf_backup run iri=<graph> — export, manifest and verify in one call

",
            &sha[..16]
        )
    );
}

#[tokio::test]
async fn export_counts_u0000_lines_and_says_the_file_will_not_restore() {
    let (k, _) = kit(vec![
        v(json!(5)),
        v(json!([{"iri": "urn:g", "asserted": 2, "inferred": 0}])),
        nothing(),
        v(
            json!({"digests": {"bytes": {"value": "x", "method": "m"}, "identity": {"value": "y", "method": "n"}}}),
        ),
        nothing(),
        lines(&["ok", "a\u{0}b"]),
        nothing(),
        nothing(),
    ]);
    let o = call(&k, "export", json!({"iri": "urn:g"})).await;
    let d = data(&o);
    assert_eq!(
        (&d["restorable"], &d["nul_lines"], &d["bytes_verified"]),
        (&json!(false), &json!([2]), &json!(false))
    );
    assert_eq!(
        d["WARNING_NUL"],
        json!(
            "1 line(s) hold U+0000. The bytes match the engine's digest, but PostgreSQL text cannot hold U+0000, so this file will not import cleanly (pgRDF N1). Cure: reload the graph from a corrected source."
        )
    );
    assert!(text(&o).contains("bytes         x…  ✗ MISMATCH vs export (m)\n"));
    assert!(text(&o).contains("U+0000        NOT RESTORABLE: 1 line(s) hold U+0000 (line 2). The bytes match, but the file will not import cleanly (pgRDF N1)"));
}

#[tokio::test]
async fn export_refuses_above_max_quads_and_rolls_back_a_failed_stream() {
    let (k, b) = kit(vec![
        v(json!(5)),
        v(json!([{"iri": "urn:g", "asserted": 200, "inferred": 0}])),
    ]);
    let r = refused(call(&k, "export", json!({"iri": "urn:g", "max_quads": 100})).await);
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (Some("size cap"), "200 asserted quads exceeds max_quads=100")
    );
    assert_eq!(
        r.cure.as_deref(),
        Some(
            "raise max_quads deliberately, or pgrdf_backup action=run iri=urn:g for a verified file on disk (any size)"
        )
    );
    assert!(!statements(&b).iter().any(|s| s.starts_with("begin")));

    let (k, b) = kit(vec![
        v(json!(5)),
        v(json!([{"iri": "urn:g", "asserted": 2, "inferred": 0}])),
        nothing(),
        v(json!({})),
        nothing(),
        sql_error("XX000", "export_graph failed"),
        nothing(),
    ]);
    let f = faulted(call(&k, "export", json!({"iri": "urn:g"})).await);
    assert_eq!(f.message, "export_graph failed");
    let st = statements(&b);
    assert_eq!(st[st.len() - 2..], ["rollback", "rollback"]);
}

// ── backup: the cache ────────────────────────────────────────────────────────

/// A stamp folder with a manifest and a graph file, as a run leaves it.
fn put_backup(e: &ToolEnv, gid: i64, iri: &str, stamp: &str, nt: &str) -> PathBuf {
    let dir = e
        .cache_root
        .join("bench")
        .join(format!("{gid}-{}", super::files::slug(iri)))
        .join(stamp);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("graph.nt"), nt).unwrap();
    let m = json!({"schema": "pgrdf-mcp/backup/2",
                   "engine_manifest": {"iri": iri, "graph_id": gid, "digests": {"identity": {"value": "idv"}}, "counts": {"inferred": 1}},
                   "content": {"sha256": sha_hex(nt.as_bytes()), "lines": nt.lines().count(), "digest_match": true}});
    std::fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&m).unwrap(),
    )
    .unwrap();
    dir
}

#[test]
fn a_slug_is_lower_case_words_joined_by_dashes() {
    use super::files::slug;
    assert_eq!(slug("urn:ckp:core/v3.11"), "ckp-core-v3-11");
    assert_eq!(slug("http://Example.org/A__B/"), "http-example-org-a-b");
    assert_eq!(slug("urn:--x--"), "x");
}

#[test]
fn ages_read_in_minutes_hours_then_days() {
    use super::files::age_str;
    assert_eq!(age_str(59.0 * 60_000.0), "59m");
    assert_eq!(age_str(119.9 * 60_000.0), "119m");
    assert_eq!(age_str(180.0 * 60_000.0), "3h");
    assert_eq!(age_str(49.0 * 3_600_000.0), "2d");
    assert_eq!(age_str(f64::NAN), "—");
}

fn graphs3() -> Value {
    json!([
        {"graph_id": 1, "iri": "urn:big", "asserted": 10, "inferred": 0, "locked": false, "lock_reason": null, "materialization": "never"},
        {"graph_id": 2, "iri": "urn:small", "asserted": 5, "inferred": 0, "locked": false, "lock_reason": null, "materialization": "never"},
        {"graph_id": 3, "iri": "urn:zero", "asserted": 0, "inferred": 0, "locked": false, "lock_reason": null, "materialization": "never"}
    ])
}

#[tokio::test]
async fn backup_list_is_the_graph_table_with_backup_ages_and_binds_the_instance() {
    let dir = temp_dir("backup-list");
    let e = env_in(&dir);
    put_backup(&e, 1, "urn:big", &stamp_ago(180), "x\n");
    let (k, b) = kit_on(e.clone(), vec![ledger_seen(), v(graphs3()), v(json!({}))]);
    let o = call(&k, "backup", json!({})).await;
    sent_in_order(
        &b,
        &[
            "to_regclass",
            "pgrdf.graph_inventory()",
            "from pgrdf_mcp.ledger l;",
        ],
    );
    let cache = e.cache_root.join("bench");
    assert_eq!(
        data(&o),
        json!({
            "header": "ID  GRAPH  ASSERT  INFER  STATE      MAT    BACKUP",
            "rows": ["1   big        10      0  untracked  never      3h",
                     "2   small       5      0  untracked  never       —"],
            "totals": {"graphs": 3, "with_data": 2, "covered": 1, "uncovered_asserted": 5},
            "cache": cache.to_str().unwrap(), "instance": "bench", "instance_source": "PGRDF_INSTANCE (explicit)",
            "note": "sizes are TRIPLES, not bytes", "_door": "bench.door"
        })
    );
    assert_eq!(
        text(&o),
        format!(
            "BACKUP        2 graphs with data · 1 covered · 3 total
uncovered     5 asserted across 1 graphs
instance      bench  ·  PGRDF_INSTANCE (explicit)
cache         {}

ID  GRAPH  ASSERT  INFER  STATE      MAT    BACKUP
1   big        10      0  untracked  never      3h
2   small       5      0  untracked  never       —
door          bench.door

next          pgrdf_backup run — 5 triples across 1 graphs uncovered

",
            cache.display()
        )
    );
    let bound: Value =
        serde_json::from_str(&std::fs::read_to_string(cache.join("INSTANCE.json")).unwrap())
            .unwrap();
    assert_eq!(
        (
            &bound["instance"],
            &bound["instance_source"],
            &bound["host"],
            &bound["port"],
            &bound["database"]
        ),
        (
            &json!("bench"),
            &json!("PGRDF_INSTANCE (explicit)"),
            &json!("h"),
            &json!(1),
            &json!("d")
        )
    );
    assert_eq!(bound["first_seen"], bound["last_seen"]);
}

#[tokio::test]
async fn backup_versions_lists_every_stamp_of_one_iri_across_its_graph_ids() {
    let dir = temp_dir("backup-versions");
    let e = env_in(&dir);
    let (s1, s2, s3) = (stamp_ago(3000), stamp_ago(200), stamp_ago(125));
    put_backup(&e, 1, "urn:big", &s1, "a\n");
    put_backup(&e, 7, "urn:big", &s2, "a\nb\n");
    put_backup(&e, 7, "urn:big", &s3, "a\nb\nc\n");
    // A slug that collides, under another IRI: never listed.
    put_backup(&e, 9, "urn:BIG", &s3, "z\n");
    let (k, _) = kit_on(e.clone(), vec![ledger_seen(), v(graphs3()), v(json!({}))]);
    let o = call(
        &k,
        "backup",
        json!({"action": "versions", "iri": "urn:big"}),
    )
    .await;
    let d = data(&o);
    assert_eq!(
        d["versions"],
        json!([
            {"stamp": s3, "age": "2h", "graph_id": 7, "current": false, "asserted": 3, "sha256": sha_hex(b"a\nb\nc\n"), "digest_match": true},
            {"stamp": s2, "age": "3h", "graph_id": 7, "current": false, "asserted": 2, "sha256": sha_hex(b"a\nb\n"), "digest_match": true},
            {"stamp": s1, "age": "2d", "graph_id": 1, "current": true, "asserted": 1, "sha256": sha_hex(b"a\n"), "digest_match": true}
        ])
    );
    assert_eq!(
        (&d["graph_id"], &d["present"], &d["count"]),
        (&json!(1), &json!(true), &json!(3))
    );
    assert_eq!(
        d["dir"],
        json!(e.cache_root.join("bench").join("7-big").to_str().unwrap())
    );
    assert_eq!(d["incarnations"], json!([1, 7]));
    let t = text(&o);
    assert!(t.starts_with(&format!(
        "VERSIONS      big · 3 backup(s)\nnewest        {s3}  2h ago\n"
    )));
    assert!(t.contains("STAMP              AGE   ASSERTED  DIGEST-MATCH  SHA       GRAPH_ID\n"));
    assert!(t.contains(&format!(
        "{s1}     2d         1  engine✓      {}  1 (live)",
        &sha_hex(b"a\n")[..8]
    )));
    assert!(t.ends_with(&format!(
        "next          pgrdf_backup restore iri=urn:big stamp={s3} space=v1\n\n"
    )));

    let (k, _) = kit_on(e, vec![ledger_seen(), v(graphs3()), v(json!({}))]);
    let r = refused(
        call(
            &k,
            "backup",
            json!({"action": "versions", "iri": "urn:gone"}),
        )
        .await,
    );
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("unknown graph"),
            "no such graph and no backups of it: urn:gone"
        )
    );
}

#[tokio::test]
async fn backup_run_writes_a_verified_stamp_and_a_run_manifest() {
    let dir = temp_dir("backup-run");
    let e = env_in(&dir);
    let nt = "l1\nl2\nl3\n";
    let one = json!([{"graph_id": 4, "iri": "urn:g", "asserted": 3, "inferred": 1, "locked": false, "lock_reason": null, "materialization": "never"}]);
    let (k, b) = kit_on(
        e.clone(),
        vec![
            ledger_seen(),
            v(one),
            v(json!({})),
            nothing(),
            v(manifest_for("urn:g", 4, nt)),
            nothing(),
            lines(&["l1", "l2", "l3"]),
            nothing(),
            nothing(),
            v(
                json!({"version": "0.6.44", "build_id": "v0.6.44", "extversion": "0.6.44", "backend": 1, "postmaster_start": "t"}),
            ),
        ],
    );
    let o = call(&k, "backup", json!({"action": "run"})).await;
    assert!(statements(&b).last().unwrap().contains("pgrdf.version()"));
    let d = data(&o);
    let sha = sha_hex(nt.as_bytes());
    let stamp = d["stamp"].as_str().unwrap().to_string();
    let stamp_dir = e.cache_root.join("bench").join("4-g").join(&stamp);
    assert_eq!(
        std::fs::read_to_string(stamp_dir.join("graph.nt")).unwrap(),
        nt
    );
    let m: Value =
        serde_json::from_str(&std::fs::read_to_string(stamp_dir.join("manifest.json")).unwrap())
            .unwrap();
    assert_eq!(m["schema"], json!("pgrdf-mcp/backup/2"));
    assert_eq!(
        m["content"],
        json!({"file": "graph.nt", "sha256": sha, "lines": 3, "bytes": 9, "format": "ntriples", "asserted_only": true,
               "engine_bytes_digest": sha, "digest_match": true,
               "snapshot": "manifest and lines read in one REPEATABLE READ transaction", "restorable": true})
    );
    assert_eq!(
        m["lifecycle"],
        json!({"state": "untracked", "locked": false, "lock_reason": null, "materialization": "never"})
    );
    assert_eq!(
        m["restore"],
        json!({"target_iri_pattern": "urn:bak:<space>:g", "policy": "never overwrite; new namespace, new graph_id",
               "verify": format!("expect_sha256={sha}; post-restore graph_digest must equal engine_manifest.digests.identity")})
    );
    assert_eq!(
        d["written"],
        json!([{"iri": "urn:g", "stamp": stamp, "asserted": 3, "sha256": sha, "verified": true, "restorable": true}])
    );
    assert_eq!(
        (&d["graphs"], &d["triples"], &d["bytes"], &d["tier"]),
        (&json!(1), &json!(3), &json!(9), &json!("all"))
    );
    assert_eq!(
        (
            &d["verify_failures"],
            &d["refused_count"],
            &d["unrestorable"],
            &d["dropped_unserializable_total"],
            &d["inferred_not_exported"]
        ),
        (&json!(0), &json!(0), &json!(0), &json!(0), &json!(1))
    );
    assert!(d.get("roster").is_none());
    assert_eq!(d["engine"]["citable"], json!(true));
    let run_file = PathBuf::from(d["run_manifest"].as_str().unwrap());
    let run: Value = serde_json::from_str(&std::fs::read_to_string(&run_file).unwrap()).unwrap();
    assert_eq!(run["roster"][0]["backed_up"], json!(true));
    let t = text(&o);
    assert!(t.starts_with("BACKUP RUN    1 graphs · 3 triples · 9 bytes\nwindow        "));
    assert!(t.contains("verify        every file verified against the ENGINE's bytes digest\n\nASSERTED  GRAPH  SHA       STAMP\n"));
    assert!(t.contains(&format!("       3  g      {}  {stamp}\n", &sha[..8])));
    assert!(t.ends_with(&format!(
        "next          pgrdf_backup restore iri=urn:g stamp={stamp} space=v1 — lands beside it, never over it\n\n"
    )));
}

#[tokio::test]
async fn a_refused_graph_is_recorded_and_the_run_goes_on_leaving_no_empty_stamp() {
    let dir = temp_dir("backup-refused");
    let mut e = env_in(&dir);
    e.digest_max = 2;
    let two = json!([
        {"graph_id": 4, "iri": "urn:big", "asserted": 3, "inferred": 0, "locked": false, "materialization": "never"},
        {"graph_id": 5, "iri": "urn:ok", "asserted": 1, "inferred": 0, "locked": false, "materialization": "never"}
    ]);
    let (k, _) = kit_on(
        e.clone(),
        vec![
            ledger_seen(),
            v(two),
            v(json!({})),
            // urn:ok first (smallest first): under the guard
            v(json!("0.6.40")),
            value("1"),
            nothing(),
            v(manifest_for("urn:ok", 5, "x\n")),
            nothing(),
            v(json!(["x"])),
            nothing(),
            nothing(),
            // urn:big: above the guard
            v(json!("0.6.40")),
            value("3"),
            v(
                json!({"version": "0.6.40", "build_id": "v0.6.40", "extversion": "0.6.40", "backend": 1, "postmaster_start": "t"}),
            ),
        ],
    );
    let o = call(&k, "backup", json!({"action": "run"})).await;
    let d = data(&o);
    assert_eq!(d["graphs"], json!(1));
    assert_eq!(d["refused_count"], json!(1));
    assert_eq!(d["refused"][0]["iri"], json!("urn:big"));
    assert_eq!(d["refused"][0]["policy"], json!("engine memory bound"));
    assert!(
        d["refused"][0]["hint"]
            .as_str()
            .unwrap()
            .starts_with("raise PGRDF_DIGEST_MAX_TRIPLES")
    );
    assert!(
        !e.cache_root.join("bench").join("4-big").exists(),
        "the refused graph's empty folder is gone"
    );
    assert!(text(&o).contains(
        "REFUSED       1 graph(s) NOT backed up — the run went on without them\n  big · 3 asserted · policy · engine memory bound\n    graph 4 holds 3 asserted triples, above 2 — graph_manifest + export_graph was not sent."
    ));
}

#[tokio::test]
async fn backup_refuses_retired_and_unknown_actions() {
    let dir = temp_dir("backup-actions");
    let (k, _) = kit_on(env_in(&dir), vec![]);
    let r = refused(call(&k, "backup", json!({"action": "snapshot"})).await);
    assert_eq!(r.policy.as_deref(), Some("retired surface"));
    assert!(r.message.starts_with("'snapshot' was retired in v0.2.1"));
    let r = refused(call(&k, "backup", json!({"tier": "db"})).await);
    assert!(r.message.starts_with("'tier=db' was retired in v0.2.1"));

    let (k, _) = kit_on(
        env_in(&dir),
        vec![ledger_seen(), v(graphs3()), v(json!({}))],
    );
    let r = refused(call(&k, "backup", json!({"action": "explode"})).await);
    assert_eq!(
        (r.message.as_str(), r.cure.as_deref()),
        (
            "unknown action 'explode'",
            Some("list | run | versions | restore")
        )
    );
    let (k, _) = kit_on(
        env_in(&dir),
        vec![ledger_seen(), v(graphs3()), v(json!({}))],
    );
    let r = refused(call(&k, "backup", json!({"action": "run", "tier": "x"})).await);
    assert_eq!(r.message, "unknown tier 'x'");
}

#[tokio::test]
async fn restore_lands_beside_the_original_and_proves_its_identity() {
    let dir = temp_dir("backup-restore");
    let e = env_in(&dir);
    let nt = "<urn:a> <urn:b> <urn:c> .\n";
    let stamp = stamp_ago(60);
    put_backup(&e, 4, "urn:g", &stamp, nt);
    let target = "urn:bak:v1:g";
    let (k, b) = kit_on(
        e,
        vec![
            ledger_seen(),
            v(json!([])),
            v(json!({})),
            // graph_create
            v(json!(9)),
            value("null"),
            v(json!([])),
            row(target, "ingested"),
            // import
            v(json!(9)),
            v(json!({"triples": 1})),
            v(json!([])),
            row(target, "ingested"),
            // round trip
            v(json!(9)),
            v(json!({"structural": "s", "identity": "idv"})),
        ],
    );
    let o = call(
        &k,
        "backup",
        json!({"action": "restore", "iri": "urn:g", "stamp": stamp, "space": "v1"}),
    )
    .await;
    let st = statements(&b);
    assert_eq!(st[3], "select to_json(pgrdf.add_graph('urn:bak:v1:g'));");
    assert!(st[8].starts_with(
        "select to_json(pgrdf.parse_nquads('<urn:a> <urn:b> <urn:c> .\n', '9'::bigint, true));"
    ));
    // After a nested call pgrdf-mcp sent its statements without a budget of its own. The
    // call writes, so they still declare who is acting.
    let raw = b.sent();
    let last = &raw[raw.len() - 2];
    assert!(
        last.ends_with("\nselect to_json(pgrdf.graph_id('urn:bak:v1:g'));")
            && !last.contains("statement_timeout")
            && last.starts_with("set local pgrdf.harness = "),
        "{last}"
    );
    let d = data(&o);
    let sha = sha_hex(nt.as_bytes());
    assert_eq!(
        d["restored_from"],
        json!({"iri": "urn:g", "stamp": stamp, "graph_id": 4})
    );
    assert_eq!(
        (&d["target_iri"], &d["expect_sha256"]),
        (&json!(target), &json!(sha))
    );
    assert_eq!(d["import"]["_door"], json!("bench.door"));
    assert_eq!(
        d["round_trip"],
        json!({"method": "rdfc-1.0-sha256", "recorded": "idv", "restored": "idv", "verdict": "IDENTITY_PROVEN"})
    );
    assert_eq!(
        d["lifecycle"],
        json!("ingested — never locked. Re-materialize deliberately; inferred check value: 1")
    );
    assert_eq!(
        text(&o),
        format!(
            "RESTORE       1 triples into a new graph, beside the original
target        urn:bak:v1:g
admitted      expect_sha256 {}… accepted
round trip    IDENTITY_PROVEN (rdfc-1.0-sha256)
door          bench.door

next          pgrdf_profile iri=urn:bak:v1:g — compare cardinality against the source

",
            &sha[..16]
        )
    );
}

#[tokio::test]
async fn restore_refuses_what_it_cannot_do_safely() {
    let dir = temp_dir("backup-restore-refusals");
    let e = env_in(&dir);
    let stamp = stamp_ago(60);
    put_backup(&e, 4, "urn:g", &stamp, "x\n");
    put_backup(&e, 6, "urn:g", &stamp, "y\n");
    let steps = || {
        vec![
            ledger_seen(),
            v(json!([{"graph_id": 3, "iri": "urn:bak:v1:g", "asserted": 1}])),
            v(json!({})),
        ]
    };
    let cases = [
        (
            json!({"action": "restore", "iri": "urn:g"}),
            "missing argument",
            "restore needs iri, stamp and space".to_string(),
        ),
        (
            json!({"action": "restore", "iri": "urn:g", "stamp": "2020-01-01T0000Z", "space": "v1"}),
            "unknown stamp",
            "no backup 2020-01-01T0000Z for urn:g".to_string(),
        ),
        (
            json!({"action": "restore", "iri": "urn:g", "stamp": stamp, "space": "v1"}),
            "ambiguous stamp",
            format!("stamp {stamp} exists for urn:g under graph_ids 4, 6 — which one?"),
        ),
        (
            json!({"action": "restore", "iri": "urn:g", "stamp": stamp, "space": "v1", "graph_id": 6}),
            "restore policy",
            "restore_target_exists: urn:bak:v1:g".to_string(),
        ),
    ];
    for (a, policy, message) in cases {
        let (k, _) = kit_on(e.clone(), steps());
        let r = refused(call(&k, "backup", a).await);
        assert_eq!(
            (r.policy.as_deref(), r.message.as_str()),
            (Some(policy), message.as_str())
        );
    }
}

// ── sync ─────────────────────────────────────────────────────────────────────

fn sources(name: &str) -> (PathBuf, PathBuf) {
    let dir = temp_dir(name);
    let root = dir.join("repo");
    for d in [".git", "sub", "node_modules"] {
        std::fs::create_dir_all(root.join(d)).unwrap();
    }
    std::fs::write(root.join("a.ttl"), "A").unwrap();
    std::fs::write(root.join("sub").join("b.ttl"), "B").unwrap();
    std::fs::write(root.join("e.ttl"), "E").unwrap();
    std::fs::write(root.join("node_modules").join("c.ttl"), "C").unwrap();
    std::fs::write(root.join(".git").join("d.ttl"), "D").unwrap();
    std::fs::write(root.join("notes.txt"), "N").unwrap();
    (dir, root)
}

#[tokio::test]
async fn sync_reports_new_changed_unchanged_and_locked_sources() {
    let (dir, root) = sources("sync-report");
    let (k, b) = kit_on(
        env_in(&dir),
        vec![
            ledger_seen(),
            v(json!({
                "urn:src:repo:a.ttl": {"digest": sha_hex(b"A"), "state": "ingested"},
                "urn:src:repo:sub/b.ttl": {"digest": "old", "state": "locked"}
            })),
        ],
    );
    let o = call(&k, "sync", json!({"roots": root.to_str().unwrap()})).await;
    sent_in_order(
        &b,
        &[
            "to_regclass",
            "select coalesce(json_object_agg(graph_iri, json_build_object('digest', source_digest, 'state', state)), '{}'::json) from pgrdf_mcp.ledger;",
        ],
    );
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({"scanned": 3,
               "new": [{"iri": "urn:src:repo:e.ttl", "file": "e.ttl", "digest": &sha_hex(b"E")[..12]}],
               "changed": [], "unchanged": ["urn:src:repo:a.ttl"],
               "locked_skipped": [{"iri": "urn:src:repo:sub/b.ttl", "would_be": "changed"}],
               "imported": [], "errors": [],
               "note": "report only — pass import:true to load these", "_door": "bench.door"})
    );
}

#[tokio::test]
async fn sync_with_import_reloads_what_changed_and_records_what_failed() {
    let (dir, root) = sources("sync-import");
    std::fs::remove_file(root.join("e.ttl")).unwrap();
    let (k, b) = kit_on(
        env_in(&dir),
        vec![
            ledger_seen(),
            v(json!({
                "urn:src:repo:a.ttl": {"digest": "old", "state": "ingested"},
                "urn:src:repo:sub/b.ttl": {"digest": sha_hex(b"B"), "state": "ingested"}
            })),
            v(json!(8)),
            v(json!(0)),
            v(json!({"triples": 0})),
            v(json!([])),
            row("urn:src:repo:a.ttl", "ingested"),
        ],
    );
    let d = data(
        &call(
            &k,
            "sync",
            json!({"roots": root.to_str().unwrap(), "import": true}),
        )
        .await,
    );
    let st = statements(&b);
    assert_eq!(
        st[2],
        "select to_json(pgrdf.add_graph('urn:src:repo:a.ttl'));"
    );
    assert_eq!(
        st[3],
        "select to_json(pgrdf.clear_graph('urn:src:repo:a.ttl'::text));"
    );
    assert_eq!(
        st[4],
        "select to_json(pgrdf.parse_turtle_verbose('A', '8'::bigint, nullif('','')));"
    );
    assert_eq!(d["imported"], json!(["urn:src:repo:a.ttl"]));
    assert_eq!(d["changed"][0]["iri"], json!("urn:src:repo:a.ttl"));
    assert!(d.get("note").is_none());

    let (dir, root) = sources("sync-import-fails");
    std::fs::remove_file(root.join("e.ttl")).unwrap();
    std::fs::remove_file(root.join("sub").join("b.ttl")).unwrap();
    let (k, _) = kit_on(
        env_in(&dir),
        vec![
            ledger_seen(),
            v(json!({})),
            sql_error("42501", "permission denied for table x\nline two"),
        ],
    );
    let d = data(
        &call(
            &k,
            "sync",
            json!({"roots": root.to_str().unwrap(), "import": "true"}),
        )
        .await,
    );
    assert_eq!(
        d["errors"],
        json!([{"iri": "urn:src:repo:a.ttl", "error": "permission denied for table x"}])
    );
}

#[tokio::test]
async fn sync_refuses_too_many_files_and_never_creates_the_ledger_for_a_report() {
    let (dir, root) = sources("sync-cap");
    let (k, _) = kit_on(env_in(&dir), vec![ledger_seen()]);
    let r = refused(
        call(
            &k,
            "sync",
            json!({"roots": root.to_str().unwrap(), "max_files": 2}),
        )
        .await,
    );
    assert_eq!(
        (r.policy.as_deref(), r.message.as_str()),
        (
            Some("size cap"),
            "3 .ttl files found, above max_files — narrow the roots"
        )
    );
    let (k, b) = kit_on(
        env_in(&dir),
        vec![v(json!({"schema": false, "table": false}))],
    );
    let d = data(&call(&k, "sync", json!({"roots": root.to_str().unwrap()})).await);
    assert_eq!(statements(&b).len(), 1, "no ledger read, no ledger created");
    assert_eq!(d["new"].as_array().unwrap().len(), 3);
}

// ── modules ──────────────────────────────────────────────────────────────────

fn ckorg(name: &str) -> (PathBuf, String, String) {
    let dir = temp_dir(name);
    let v = dir.join("v3.11");
    std::fs::create_dir_all(v.join("modules")).unwrap();
    let core = "@prefix ckp: <urn:ckp:> .\n";
    let wave = "@prefix w: <urn:w:> .\n";
    std::fs::write(v.join("core.ttl"), core).unwrap();
    std::fs::write(
        v.join("core.ttl.sha256"),
        format!("{}  core.ttl\n", sha_hex(core.as_bytes())),
    )
    .unwrap();
    std::fs::write(v.join("README.md"), "x").unwrap();
    std::fs::write(v.join("modules").join("wave.ttl"), wave).unwrap();
    (dir, sha_hex(core.as_bytes()), sha_hex(wave.as_bytes()))
}

fn env_ckorg(dir: &Path) -> ToolEnv {
    let mut e = full();
    e.ckorg = Some(dir.to_path_buf());
    e
}

#[tokio::test]
async fn modules_indexes_the_local_folder_on_three_planes() {
    let (dir, core_sha, wave_sha) = ckorg("modules-local");
    let (k, b) = kit_on(
        env_ckorg(&dir),
        vec![
            ledger_seen(),
            v(
                json!({"graph_iri": "urn:ckp:core/v3.11", "state": "materialized", "source_digest": core_sha}),
            ),
            v(json!(4)),
            v(json!({"structural": "fd1-core", "identity": "i"})),
            value("null"),
        ],
    );
    let o = call(&k, "modules", json!({})).await;
    sent_in_order(
        &b,
        &[
            "to_regclass",
            "where graph_iri = 'urn:ckp:core/v3.11') l;",
            "pgrdf.graph_id('urn:ckp:core/v3.11')",
            "select json_build_object('structural', pgrdf.structural_digest('4'::bigint), 'identity', pgrdf.graph_digest('4'::bigint));",
            "where graph_iri = 'urn:ckp:module/wave/v3.11') l;",
        ],
    );
    no_text(&o);
    assert_eq!(
        data(&o),
        json!({
            "version": "v3.11", "source": "local",
            "planes": "file (source sha) · copy (loaded bytes, moves on reload) · law (structural fd1, survives reload) — never interchanged",
            "modules": [
                {"name": "core", "rel": "core.ttl", "graph_iri": "urn:ckp:core/v3.11", "file_digest": &core_sha[..12],
                 "sidecar_match": true, "sidecar_note": "file-plane transport check only — never law",
                 "loaded": true, "state": "materialized", "current": true,
                 "law_digest": {"value": "fd1-core", "method": "pgrdf-fd1-sha256", "note": "survives reload; compare against published pins, cited by digest"}},
                {"name": "wave", "rel": "modules/wave.ttl", "graph_iri": "urn:ckp:module/wave/v3.11", "file_digest": &wave_sha[..12],
                 "sidecar_match": null, "sidecar_note": "no sidecar — a state, not a fault",
                 "loaded": false, "state": "not-loaded", "current": false}
            ],
            "all_current": false, "_door": "bench.door"
        })
    );
}

#[tokio::test]
async fn modules_load_imports_and_materializes_what_is_missing_and_skips_a_locked_one() {
    let (dir, core_sha, wave_sha) = ckorg("modules-load");
    let wave = "urn:ckp:module/wave/v3.11";
    let (k, b) = kit_on(
        env_ckorg(&dir),
        vec![
            ledger_seen(),
            v(
                json!({"graph_iri": "urn:ckp:core/v3.11", "state": "locked", "source_digest": "old"}),
            ),
            // core is locked: skipped, and no law digest is read for it
            value("null"),
            v(json!(6)),
            v(json!(0)),
            v(json!({"triples": 1})),
            v(json!([])),
            row(wave, "ingested"),
            v(json!({"inferred": 0})),
            v(json!([])),
            row(wave, "materialized"),
            v(json!(6)),
            v(json!({"structural": "fd1-wave", "identity": "i"})),
        ],
    );
    let d = data(&call(&k, "modules", json!({"load": true})).await);
    let st = statements(&b);
    assert_eq!(st[3], format!("select to_json(pgrdf.add_graph('{wave}'));"));
    assert_eq!(
        st[4],
        format!("select to_json(pgrdf.clear_graph('{wave}'::text));")
    );
    assert_eq!(
        st[5],
        "select to_json(pgrdf.parse_turtle_verbose('@prefix w: <urn:w:> .\n', '6'::bigint, nullif('','')));"
    );
    assert!(st[7].contains(&format!("nullif('{wave_sha}','')")));
    assert_eq!(
        st[8],
        "select to_json(pgrdf.materialize('6'::bigint, 'owl-rl'));"
    );
    assert!(st[10].contains("'materialized'"));
    assert_eq!(
        d["actions"],
        json!([
            {"graph_iri": "urn:ckp:core/v3.11", "skipped": "locked"},
            {"graph_iri": wave, "action": "loaded", "file_digest": &wave_sha[..12]}
        ])
    );
    assert_eq!(
        (&d["modules"][1]["state"], &d["modules"][1]["current"]),
        (&json!("materialized"), &json!(true))
    );
    assert_eq!(d["modules"][1]["law_digest"]["value"], json!("fd1-wave"));
    assert!(d["modules"][0].get("law_digest").is_none());
    assert_eq!(d["modules"][0]["file_digest"], json!(&core_sha[..12]));
}

#[tokio::test]
async fn export_reports_each_batch_to_a_caller_that_asked_for_progress() {
    let nt = "l1\nl2\nl3\n";
    let (k, _) = kit(vec![
        v(json!(5)),
        v(json!([{"graph_id": 5, "iri": "urn:g", "asserted": 3, "inferred": 1}])),
        nothing(),
        v(manifest_for("urn:g", 5, nt)),
        nothing(),
        lines(&["l1", "l2"]),
        lines(&["l3"]),
        nothing(),
        nothing(),
    ]);
    let seen = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
    let s = seen.clone();
    let progress: crate::core::toolkit::call::Progress =
        std::sync::Arc::new(move |_, _, m| s.lock().unwrap().push(m));
    let a = json!({"iri": "urn:g"});
    let o = k
        .call_with(
            "export",
            a.as_object().unwrap(),
            &tokio_util::sync::CancellationToken::new(),
            Some(progress),
        )
        .await;
    assert!(o.is_result(), "{o:?}");
    assert_eq!(
        seen.lock().unwrap().clone(),
        vec!["2 lines exported", "3 lines exported"]
    );
}
