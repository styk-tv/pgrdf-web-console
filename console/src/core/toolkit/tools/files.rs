//! The tools that move graphs to and from files: export, backup, sync. And the backup
//! cache: `<cache root>/<instance>/<graph_id>-<slug>/<stamp>/{graph.nt,manifest.json}`.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::super::call::{Args, Call, ToolEnv};
use super::super::classify;
use super::super::text::{as_number, js_string, num_f};
use super::common::*;
use super::ledger::{Extra, Ledger, ensure_ledger, graph_rows, ledger_set};
use super::load::{import, repo_label};
use super::render::graph_table;
use super::write::graph_create;
use crate::core::outcome::{Failure, PolicyRefusal};

tool!(export, export_run);
tool!(backup, backup_run);
tool!(sync, sync_run);

/// Lines per FETCH, as pgrdf-mcp fetched them: one value per line, so a graph's size
/// never reaches a single value.
const EXPORT_BATCH: u32 = 20000;
/// pgrdf_export's inline ceiling; files have none.
const INLINE_MAX_BYTES: usize = 64 * 1024 * 1024;

type OnBatch<'a> = dyn FnMut(Vec<String>) -> Result<(), Failure> + Send + 'a;

/// A graph's manifest and its lines, read in ONE repeatable-read read-only transaction so
/// the digest comparison is about one snapshot even while others write. The budget is
/// re-armed before every statement, and a cancel stops the next fetch.
async fn stream_export(
    c: &mut Call,
    gid: &Value,
    on_batch: &mut OnBatch<'_>,
) -> Result<Value, Failure> {
    let id = js_number(Some(gid));
    if !(is_integer(id) && id.abs() <= 9_007_199_254_740_991.0) {
        return Err(PolicyRefusal::new(
            format!("graph_id must be an integer, got '{}'", tpl(Some(gid))),
            "invalid argument",
        )
        .into());
    }
    let id = js_num(id);
    assert_digestable(c, &id, "graph_manifest + export_graph").await?;
    // pgrdf-mcp sent the stream's statements past its committed-statement counter.
    let counted = c.record.as_ref().map(|r| r.done);
    c.raw("begin isolation level repeatable read read only")
        .await?;
    let r = stream_in_snapshot(c, &id, on_batch).await;
    if let (Some(done), Some(rec)) = (counted, c.record.as_mut()) {
        rec.done = done;
    }
    if r.is_err() {
        // A dead connection rolls back by itself.
        let _ = c.raw("rollback").await;
    }
    r
}

async fn stream_in_snapshot(
    c: &mut Call,
    id: &str,
    on_batch: &mut OnBatch<'_>,
) -> Result<Value, Failure> {
    let man = c
        .q(
            &format!("select pgrdf.graph_manifest({id}::bigint) as m;"),
            &[],
        )
        .await?;
    c.q(
        &format!(
            "declare pgrdf_mcp_export no scroll cursor for
      select t.l from pgrdf.export_graph({id}::bigint) with ordinality t(l, ord) order by t.ord;"
        ),
        &[],
    )
    .await?;
    let mut exported = 0usize;
    loop {
        let rows = c
            .q_rows(&format!("fetch {EXPORT_BATCH} from pgrdf_mcp_export;"), &[])
            .await?;
        if rows.is_empty() {
            break;
        }
        exported += rows.len();
        on_batch(
            rows.into_iter()
                .map(|l| l.unwrap_or_else(|| "null".into()))
                .collect(),
        )?;
        c.report(format!("{exported} lines exported"));
    }
    c.raw("commit").await?;
    Ok(man)
}

// ── export ───────────────────────────────────────────────────────────────────

async fn export_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    let gid = gid_of(c, &iri, true).await?;
    let g = inventory_for(c, &iri).await?;
    let cap = as_number(&json!(given(a, "max_quads").unwrap_or("100000")));
    let count = |k: &str| {
        js_number(Some(
            g.as_ref()
                .and_then(|g| defined(g.get(k)))
                .unwrap_or(&json!(0)),
        ))
    };
    if count("asserted") > cap {
        return Err(PolicyRefusal::new(
            format!(
                "{} asserted quads exceeds max_quads={}",
                tpl(g.as_ref().and_then(|g| g.get("asserted"))),
                js_num(cap)
            ),
            "size cap",
        )
        .cure(format!("raise max_quads deliberately, or pgrdf_backup action=run iri={iri} for a verified file on disk (any size)"))
        .into());
    }
    // An inline reply is one JSON string: past INLINE_MAX_BYTES it is refused, never attempted.
    let mut nt = String::new();
    let (mut lines, mut bytes) = (0usize, 0usize);
    let mut nul: Vec<usize> = vec![];
    let man = stream_export(c, &gid, &mut |batch: Vec<String>| {
        let mut chunk = String::new();
        for l in batch {
            lines += 1;
            if l.contains('\0') {
                nul.push(lines);
            }
            chunk.push_str(&l);
            chunk.push('\n');
        }
        bytes += chunk.len();
        if bytes > INLINE_MAX_BYTES {
            return Err(PolicyRefusal::new(
                format!(
                    "<{iri}> passed {} bytes by line {} — too large to return inline. Nothing was returned.",
                    num_f(INLINE_MAX_BYTES as f64),
                    num_f(lines as f64)
                ),
                "inline size",
            )
            .cure(format!("pgrdf_backup action=run iri={iri} — streams the graph to a verified file in the cache, any size"))
            .into());
        }
        nt.push_str(&chunk);
        Ok(())
    })
    .await?;
    let local = sha_hex(nt.as_bytes());
    let mut out = Map::new();
    out.insert("iri".into(), json!(iri));
    out.insert("graph_id".into(), gid);
    out.insert("format".into(), json!("ntriples"));
    out.insert("asserted".into(), jnum(count("asserted")));
    out.insert("inferred_not_exported".into(), jnum(count("inferred")));
    out.insert("lines".into(), json!(lines));
    put(&mut out, "digests", prop(Some(&man), "digests")?.cloned());
    out.insert(
        "bytes_verified".into(),
        json!(at(&man, &["digests", "bytes", "value"]) == Some(&json!(local))),
    );
    out.insert("restorable".into(), json!(nul.is_empty()));
    if !nul.is_empty() {
        out.insert("nul_lines".into(), json!(nul));
        out.insert("WARNING_NUL".into(), json!(nul_warning(nul.len())));
    }
    out.insert("ntriples".into(), json!(nt));
    Ok(Value::Object(out))
}

// ── backup ───────────────────────────────────────────────────────────────────

fn write_file(path: &Path, text: &str) -> Result<(), Failure> {
    std::fs::write(path, text).map_err(|e| fs_error(&e, "open", &path.display().to_string()))
}

fn make_dir(path: &Path) -> Result<(), Failure> {
    std::fs::create_dir_all(path).map_err(|e| fs_error(&e, "mkdir", &path.display().to_string()))
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

/// The cache folder is bound to the explicit instance name (I17); the binding is
/// informational, because a bench re-initializes at will (I18).
fn bind_instance(env: &ToolEnv) -> Result<(String, &'static str), Failure> {
    let dir = cache_dir(env);
    make_dir(&dir)?;
    let file = dir.join("INSTANCE.json");
    let now = iso_now();
    let doc = if file.exists() {
        let text = std::fs::read_to_string(&file)
            .map_err(|e| fs_error(&e, "open", &file.display().to_string()))?;
        let prev: Value = serde_json::from_str(&text).map_err(|e| fault(e.to_string()))?;
        let mut m = obj(prev);
        m.insert("last_seen".into(), json!(now));
        m.insert("engine_port".into(), json!(env.port));
        Value::Object(m)
    } else {
        json!({"instance": instance(env), "instance_source": instance_source(env),
               "host": env.host, "port": env.port, "database": env.database,
               "first_seen": now, "last_seen": now})
    };
    write_file(&file, &pretty(&doc))?;
    Ok((instance(env), instance_source(env)))
}

fn stamp_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H%MZ").to_string()
}

struct Stamp {
    stamp: String,
    dir: PathBuf,
    graph_id: Value,
    manifest: Option<Value>,
}

/// Every backup ever taken of ONE IRI, across every graph_id it has had: a graph_id is not
/// a stable identity. Each stamp's own manifest is the authority, which also rules out two
/// IRIs whose slugs collide. Works with the graph absent from the store (I18).
fn stamps_for_iri(env: &ToolEnv, iri: &str) -> Vec<Stamp> {
    let root = cache_dir(env);
    let want = slug(iri);
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(&root) else {
        return out;
    };
    for entry in rd.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let digits = name.chars().take_while(char::is_ascii_digit).count();
        let Some(rest) = name[digits..].strip_prefix('-') else {
            continue;
        };
        if digits == 0 || rest.is_empty() || rest != want {
            continue;
        }
        let dir = root.join(&name);
        for s in stamps_of(&dir) {
            let manifest: Option<Value> =
                std::fs::read_to_string(dir.join(&s).join("manifest.json"))
                    .ok()
                    .and_then(|t| serde_json::from_str(&t).ok());
            let named = manifest
                .as_ref()
                .and_then(|m| at(m, &["engine_manifest", "iri"]))
                .filter(|v| truthy(v));
            if named.is_some_and(|n| n != &json!(iri)) {
                continue;
            }
            let graph_id = manifest
                .as_ref()
                .and_then(|m| defined(at(m, &["engine_manifest", "graph_id"])))
                .cloned()
                .unwrap_or_else(|| jnum(as_number(&json!(&name[..digits]))));
            out.push(Stamp {
                dir: dir.join(&s),
                stamp: s,
                graph_id,
                manifest,
            });
        }
    }
    out.sort_by(|a, b| {
        a.stamp.cmp(&b.stamp).then_with(|| {
            js_number(Some(&a.graph_id))
                .partial_cmp(&js_number(Some(&b.graph_id)))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
    });
    out
}

struct Exported {
    manifest: Value,
    sha256: String,
    lines: usize,
    bytes: usize,
    nul: Vec<usize>,
}

/// The graph, streamed to a file: sha256, line count and U+0000 lines are taken on the way
/// through, so nothing holds the whole graph in memory.
async fn export_to_file(c: &mut Call, gid: &Value, file: &Path) -> Result<Exported, Failure> {
    let path = file.display().to_string();
    let mut f = std::fs::File::create(file).map_err(|e| fs_error(&e, "open", &path))?;
    let mut h = Sha256::new();
    let (mut lines, mut bytes) = (0usize, 0usize);
    let mut nul = vec![];
    let manifest = stream_export(c, gid, &mut |batch: Vec<String>| {
        let mut chunk = String::new();
        for l in batch {
            lines += 1;
            if l.contains('\0') {
                nul.push(lines);
            }
            chunk.push_str(&l);
            chunk.push('\n');
        }
        f.write_all(chunk.as_bytes())
            .map_err(|e| fault(format!("{e}, write")))?;
        h.update(chunk.as_bytes());
        bytes += chunk.len();
        Ok(())
    })
    .await?;
    Ok(Exported {
        manifest,
        sha256: hex(&h.finalize()),
        lines,
        bytes,
        nul,
    })
}

/// sha256 of a file, read back in chunks: a backup is verified against what is ON DISK.
fn sha_file(path: &Path) -> Result<String, Failure> {
    let p = path.display().to_string();
    let mut f = std::fs::File::open(path).map_err(|e| fs_error(&e, "open", &p))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf).map_err(|e| fs_error(&e, "read", &p))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

/// One graph to one stamped backup: content through export_graph, record through
/// graph_manifest verbatim; the engine's bytes digest is the verification anchor.
async fn backup_one(c: &mut Call, g: &Value) -> Result<Value, Failure> {
    let env = c.env.clone();
    let iri = tpl(g.get("iri"));
    let gid = g.get("graph_id").cloned().unwrap_or(Value::Null);
    let stamp = stamp_now();
    let dir = graph_dir(&env, &gid, &iri).join(&stamp);
    // I11: a new stamp, never a rewrite. Checked before the export streams into it.
    if dir.exists() {
        return Err(PolicyRefusal::new(
            format!("a backup of <{iri}> already exists at stamp {stamp} — stamps are per minute and are never rewritten"),
            "I11 never rewrite",
        )
        .cure("run it again after the minute turns; the existing stamp is intact")
        .into());
    }
    make_dir(&dir)?;
    let file = dir.join("graph.nt");
    let export_started = iso_now();
    // A failed export removes the stamp it created: a folder without a manifest is not a
    // backup, and it would block the next run in this minute.
    let x = match export_to_file(c, &gid, &file).await {
        Ok(x) => x,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            if let Some(parent) = dir.parent() {
                let _ = std::fs::remove_dir(parent);
            }
            return Err(e);
        }
    };
    let man = &x.manifest;
    let engine_sha = at(man, &["digests", "bytes", "value"]).cloned();
    let asserted = js_number(Some(
        defined(at(man, &["counts", "asserted"])).unwrap_or(&json!(0)),
    ));
    let dropped = asserted - x.lines as f64;
    let local = json!(x.sha256);
    let matched = engine_sha.as_ref() == Some(&local);
    let mut content = Map::new();
    content.insert("file".into(), json!("graph.nt"));
    content.insert("sha256".into(), local.clone());
    content.insert("lines".into(), json!(x.lines));
    content.insert("bytes".into(), json!(x.bytes));
    content.insert("format".into(), json!("ntriples"));
    content.insert("asserted_only".into(), json!(true));
    put(&mut content, "engine_bytes_digest", engine_sha.clone());
    content.insert("digest_match".into(), json!(matched));
    content.insert(
        "snapshot".into(),
        json!("manifest and lines read in one REPEATABLE READ transaction"),
    );
    content.insert("restorable".into(), json!(x.nul.is_empty()));
    if !x.nul.is_empty() {
        content.insert("nul_lines".into(), json!(x.nul));
        content.insert("WARNING_NUL".into(), json!(nul_warning(x.nul.len())));
    }
    if dropped > 0.0 {
        content.insert("WARNING".into(), json!(format!("{} asserted quad(s) in the manifest count did not export — store-integrity signal, run pgrdf_profile", js_num(dropped))));
    }
    let mut lifecycle = Map::new();
    put(&mut lifecycle, "state", g.get("state").cloned());
    put(&mut lifecycle, "locked", g.get("locked").cloned());
    lifecycle.insert(
        "lock_reason".into(),
        g.get("lock_reason")
            .filter(|v| truthy(v))
            .cloned()
            .unwrap_or(Value::Null),
    );
    put(
        &mut lifecycle,
        "materialization",
        g.get("materialization").cloned(),
    );
    let mut record = Map::new();
    record.insert("schema".into(), json!("pgrdf-mcp/backup/2"));
    record.insert("instance".into(), json!(instance(&env)));
    record.insert("export_started_at".into(), json!(export_started));
    record.insert("captured_at".into(), json!(iso_now()));
    record.insert("engine_manifest".into(), man.clone());
    record.insert("lifecycle".into(), Value::Object(lifecycle));
    record.insert("content".into(), Value::Object(content));
    record.insert(
        "restore".into(),
        json!({"target_iri_pattern": format!("urn:bak:<space>:{}", no_urn(&iri)),
               "policy": "never overwrite; new namespace, new graph_id",
               "verify": format!("expect_sha256={}; post-restore graph_digest must equal engine_manifest.digests.identity", x.sha256)}),
    );
    write_file(&dir.join("manifest.json"), &pretty(&Value::Object(record)))?;
    let readback = sha_file(&file)?;
    let verified = readback == x.sha256 && matched;
    let mut out = Map::new();
    out.insert("iri".into(), json!(iri));
    out.insert("graph_id".into(), gid);
    out.insert("stamp".into(), json!(stamp));
    out.insert("asserted".into(), json!(x.lines));
    out.insert("bytes".into(), json!(x.bytes));
    out.insert("sha256".into(), local);
    put(&mut out, "engine_bytes_digest", engine_sha.clone());
    out.insert("dir".into(), json!(dir.display().to_string()));
    out.insert("verified".into(), json!(verified));
    out.insert("restorable".into(), json!(x.nul.is_empty()));
    if !x.nul.is_empty() {
        out.insert("nul_lines".into(), json!(x.nul));
    }
    out.insert("dropped_unserializable".into(), jnum(dropped.max(0.0)));
    if !verified {
        out.insert(
            "VERIFY_FAILED".into(),
            json!(format!(
                "local {} · engine {} · readback {}",
                &x.sha256[..12],
                js_slice(&tpl(engine_sha.as_ref()), 12),
                &readback[..12]
            )),
        );
    }
    Ok(Value::Object(out))
}

fn asserted(g: &Value) -> f64 {
    js_number(g.get("asserted"))
}

async fn backup_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let env = c.env.clone();
    let action = given(a, "action").unwrap_or("list");
    if action == "snapshot" || arg(a, "tier") == Some("db") {
        return Err(PolicyRefusal::new(
            format!(
                "'{}' was retired in v0.2.1 — it read private tables and CK-substrate schemas (I22), and this bench is disposable by contract (I18)",
                if action == "snapshot" { "snapshot" } else { "tier=db" }
            ),
            "retired surface",
        )
        .cure("use action=run for content backups; the shared-substrate forensic role belongs to a different registration")
        .into());
    }
    let (bound, bound_source) = bind_instance(&env)?;
    let rows = graph_rows(c, action == "restore").await?;
    let now = now_ms();
    let cache = cache_dir(&env).display().to_string();

    if action == "list" {
        let with_data: Vec<Value> = rows.iter().filter(|g| asserted(g) > 0.0).cloned().collect();
        let mut table = graph_table(&env, &with_data, now).into_iter();
        let header = table.next().unwrap_or_default();
        let covered = with_data
            .iter()
            .filter(|g| last_backup(&env, g).is_some())
            .count();
        let uncovered: f64 = with_data
            .iter()
            .filter(|g| last_backup(&env, g).is_none())
            .map(asserted)
            .sum();
        return Ok(json!({
            "header": header,
            "rows": table.collect::<Vec<_>>(),
            "totals": {"graphs": rows.len(), "with_data": with_data.len(), "covered": covered, "uncovered_asserted": jnum(uncovered)},
            "cache": cache, "instance": bound, "instance_source": bound_source,
            "note": "sizes are TRIPLES, not bytes",
        }));
    }

    if action == "versions" {
        let Some(iri) = given(a, "iri") else {
            return Err(PolicyRefusal::new("versions needs iri", "missing argument").into());
        };
        let g = rows.iter().find(|r| r.get("iri") == Some(&json!(iri)));
        let all = stamps_for_iri(&env, iri);
        if g.is_none() && all.is_empty() {
            return Err(PolicyRefusal::new(
                format!("no such graph and no backups of it: {iri}"),
                "unknown graph",
            )
            .into());
        }
        let content = |v: &Stamp, k: &str| {
            v.manifest
                .as_ref()
                .and_then(|m| defined(at(m, &["content", k])))
                .cloned()
                .unwrap_or(Value::Null)
        };
        let versions: Vec<Value> = all
            .iter()
            .rev()
            .map(|v| {
                json!({
                    "stamp": v.stamp,
                    "age": age_str(now - stamp_to_ms(&v.stamp)),
                    "graph_id": v.graph_id,
                    "current": g.is_some_and(|g| g.get("graph_id").is_some_and(|id| js_eq(&v.graph_id, id))),
                    "asserted": content(v, "lines"),
                    "sha256": content(v, "sha256"),
                    "digest_match": content(v, "digest_match"),
                })
            })
            .collect();
        let dir = match (all.last(), g) {
            (Some(last), _) => json!(last.dir.parent().unwrap_or(&last.dir).display().to_string()),
            (None, Some(g)) => json!(
                graph_dir(&env, g.get("graph_id").unwrap_or(&Value::Null), iri)
                    .display()
                    .to_string()
            ),
            (None, None) => Value::Null,
        };
        let mut out = Map::new();
        out.insert("iri".into(), json!(iri));
        out.insert(
            "graph_id".into(),
            g.and_then(|g| defined(g.get("graph_id")))
                .cloned()
                .unwrap_or(Value::Null),
        );
        out.insert("present".into(), json!(g.is_some()));
        out.insert("dir".into(), dir);
        out.insert("count".into(), json!(versions.len()));
        out.insert("versions".into(), Value::Array(versions));
        if g.is_none() {
            out.insert("note".into(), json!("the graph is ABSENT from the store — its backups are listed from the cache; restore lands beside it under urn:bak:<space>:…"));
        }
        let mut ids: Vec<Value> = vec![];
        for v in &all {
            if !ids.iter().any(|x| js_eq(x, &v.graph_id)) {
                ids.push(v.graph_id.clone());
            }
        }
        if ids.len() > 1 {
            out.insert("incarnations".into(), Value::Array(ids));
            out.insert("incarnations_note".into(), json!("this IRI has had more than one graph_id (dropped and re-created, or a wiped store) — every backup of the IRI is listed; `current` marks the live one"));
        }
        return Ok(Value::Object(out));
    }

    if action == "run" {
        let tier = given(a, "tier").unwrap_or("all");
        let mut targets: Vec<Value> = rows.iter().filter(|g| asserted(g) > 0.0).cloned().collect();
        let iri_of = |g: &Value| tpl(g.get("iri"));
        if let Some(list) = given(a, "iri") {
            let wanted: Vec<&str> = list.split(',').map(str::trim).collect();
            targets.retain(|g| wanted.contains(&iri_of(g).as_str()));
        } else {
            match tier {
                "all" => {}
                "kernel" => targets.retain(|g| iri_of(g).ends_with("/kernel/ck")),
                "instances" => targets.retain(|g| iri_of(g).ends_with("/instances")),
                "both" => targets.retain(|g| {
                    let i = iri_of(g);
                    i.ends_with("/kernel/ck") || i.ends_with("/instances")
                }),
                _ => {
                    return Err(PolicyRefusal::new(
                        format!("unknown tier '{tier}'"),
                        "invalid argument",
                    )
                    .cure("all | kernel | instances | both")
                    .into());
                }
            }
        }
        targets.sort_by(|x, y| {
            asserted(x)
                .partial_cmp(&asserted(y))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let started = iso_now();
        let (mut done, mut refused): (Vec<Value>, Vec<Value>) = (vec![], vec![]);
        // A refusal is about ONE graph, so the run records it and goes on. A fault stops
        // the run: the connection may be gone, and every graph after it would fail too.
        for (i, g) in targets.iter().enumerate() {
            let named = g.get("iri").map(js_string).unwrap_or_default();
            c.report(format!("graph {} of {}: {named}", i + 1, targets.len()));
            match backup_one(c, g).await {
                Ok(d) => done.push(d),
                Err(e) => {
                    let env_ = classify(&e);
                    if !env_.refusal {
                        return Err(e);
                    }
                    let mut r = Map::new();
                    put(&mut r, "iri", g.get("iri").cloned());
                    put(&mut r, "graph_id", g.get("graph_id").cloned());
                    put(&mut r, "asserted", g.get("asserted").cloned());
                    match &env_.sqlstate {
                        Some(s) => {
                            r.insert("sqlstate".into(), json!(s));
                            r.insert("class".into(), json!(env_.class));
                        }
                        None => {
                            r.insert("policy".into(), json!(env_.policy));
                        }
                    }
                    r.insert("error".into(), json!(env_.error));
                    if let Some(h) = &env_.hint {
                        r.insert("hint".into(), json!(h));
                    }
                    refused.push(Value::Object(r));
                }
            }
        }
        let run_stamp = done
            .first()
            .and_then(|d| d.get("stamp"))
            .filter(|v| truthy(v))
            .map(|v| tpl(Some(v)))
            .unwrap_or_else(stamp_now);
        let finished = iso_now();
        let engine = identity(c).await?;
        let sum = |k: &str| -> f64 { done.iter().map(|d| js_number(d.get(k))).sum() };
        let roster: Vec<Value> = rows
            .iter()
            .map(|g| {
                let mut m = Map::new();
                for k in ["graph_id", "iri", "asserted", "inferred", "state", "locked"] {
                    put(&mut m, k, g.get(k).cloned());
                }
                m.insert(
                    "backed_up".into(),
                    json!(done.iter().any(|d| d.get("iri") == g.get("iri"))),
                );
                Value::Object(m)
            })
            .collect();
        let inferred: f64 = rows.iter().map(|g| js_number(g.get("inferred"))).sum();
        let mut manifest = Map::new();
        manifest.insert("started_at".into(), json!(started));
        manifest.insert("finished_at".into(), json!(finished));
        manifest.insert("stamp".into(), json!(run_stamp));
        manifest.insert("tier".into(), json!(tier));
        manifest.insert("engine".into(), engine);
        manifest.insert("cache".into(), json!(cache));
        manifest.insert("graphs".into(), json!(done.len()));
        manifest.insert("triples".into(), jnum(sum("asserted")));
        manifest.insert("bytes".into(), jnum(sum("bytes")));
        manifest.insert("roster".into(), Value::Array(roster));
        manifest.insert("written".into(), Value::Array(done.clone()));
        manifest.insert("refused".into(), Value::Array(refused.clone()));
        manifest.insert("inferred_not_exported".into(), jnum(inferred));
        manifest.insert(
            "not_a_snapshot".into(),
            json!("each export is atomic; the set is not (I14)"),
        );
        let runs = cache_dir(&env).join("_runs");
        make_dir(&runs)?;
        let run_file = runs.join(format!("{run_stamp}.json"));
        write_file(&run_file, &pretty(&Value::Object(manifest.clone())))?;
        let failed = |d: &Value| d.get("verified") == Some(&json!(false));
        let mut out = manifest;
        out.shift_remove("roster");
        out.insert("run_manifest".into(), json!(run_file.display().to_string()));
        let written: Vec<Value> = done
            .iter()
            .map(|d| {
                let mut w = Map::new();
                for k in [
                    "iri",
                    "stamp",
                    "asserted",
                    "sha256",
                    "verified",
                    "restorable",
                ] {
                    put(&mut w, k, d.get(k).cloned());
                }
                if truthy_opt(d.get("nul_lines")) {
                    put(&mut w, "nul_lines", d.get("nul_lines").cloned());
                }
                if truthy_opt(d.get("dropped_unserializable")) {
                    put(
                        &mut w,
                        "dropped_unserializable",
                        d.get("dropped_unserializable").cloned(),
                    );
                }
                if failed(d) {
                    put(&mut w, "VERIFY_FAILED", d.get("VERIFY_FAILED").cloned());
                }
                Value::Object(w)
            })
            .collect();
        out.insert("written".into(), Value::Array(written));
        out.insert(
            "verify_failures".into(),
            json!(done.iter().filter(|d| failed(d)).count()),
        );
        out.insert("refused_count".into(), json!(refused.len()));
        out.insert(
            "unrestorable".into(),
            json!(
                done.iter()
                    .filter(|d| d.get("restorable") == Some(&json!(false)))
                    .count()
            ),
        );
        out.insert(
            "dropped_unserializable_total".into(),
            jnum(
                done.iter()
                    .map(|d| {
                        let x = d.get("dropped_unserializable").filter(|v| truthy(v));
                        x.map_or(0.0, |v| js_number(Some(v)))
                    })
                    .sum(),
            ),
        );
        return Ok(Value::Object(out));
    }

    if action == "restore" {
        let (Some(iri), Some(stamp), Some(space)) =
            (given(a, "iri"), given(a, "stamp"), given(a, "space"))
        else {
            return Err(PolicyRefusal::new(
                "restore needs iri, stamp and space",
                "missing argument",
            )
            .into());
        };
        // By IRI, across every graph_id it has had, with the source graph absent if need
        // be: restoring after a loss is the point.
        let hits: Vec<Stamp> = stamps_for_iri(&env, iri)
            .into_iter()
            .filter(|v| {
                v.stamp == stamp
                    && given(a, "graph_id").is_none_or(|want| tpl(Some(&v.graph_id)) == want)
            })
            .collect();
        if hits.is_empty() {
            return Err(PolicyRefusal::new(
                format!("no backup {stamp} for {iri}"),
                "unknown stamp",
            )
            .cure(format!(
                "pgrdf_backup versions iri={iri} — lists every stamp of this IRI"
            ))
            .into());
        }
        if hits.len() > 1 {
            let ids: Vec<String> = hits.iter().map(|h| tpl(Some(&h.graph_id))).collect();
            return Err(PolicyRefusal::new(
                format!(
                    "stamp {stamp} exists for {iri} under graph_ids {} — which one?",
                    ids.join(", ")
                ),
                "ambiguous stamp",
            )
            .cure(format!("add graph_id=<one of {}>", ids.join(" | ")))
            .into());
        }
        let hit = &hits[0];
        let Some(m) = hit.manifest.clone() else {
            return Err(PolicyRefusal::new(
                format!("backup {stamp} for {iri} has no readable manifest — refusing to restore unverified"),
                "unknown stamp",
            )
            .into());
        };
        let target = format!("urn:bak:{space}:{}", no_urn(iri));
        if target == iri {
            // I12
            return Err(PolicyRefusal::new(
                "restore_would_overwrite: target is the source",
                "restore policy",
            )
            .into());
        }
        if rows.iter().any(|r| r.get("iri") == Some(&json!(target))) {
            return Err(PolicyRefusal::new(
                format!("restore_target_exists: {target}"),
                "restore policy",
            )
            .into());
        }
        let expect = prop(m.get("content"), "sha256")?.cloned();
        nested(
            c,
            "pgrdf_graph_create",
            graph_create,
            &args_of(&[("iri", Some(&target))]),
        )
        .await?;
        let file = hit.dir.join("graph.nt").display().to_string();
        let expect_text = expect.as_ref().map(|v| tpl(Some(v)));
        let rep = nested(
            c,
            "pgrdf_import",
            import,
            &args_of(&[
                ("iri", Some(&target)),
                ("file", Some(&file)),
                ("format", Some("nquads")),
                ("expect_sha256", expect_text.as_deref()),
            ]),
        )
        .await?;
        // The lawful round-trip check (E3-1): identity survives the trip, bytes need not.
        let mut round_trip = Value::Null;
        if let Some(recorded) =
            at(&m, &["engine_manifest", "digests", "identity", "value"]).filter(|v| truthy(v))
        {
            let new_gid = gid_of(c, &target, true).await?;
            let d = digests_of(c, &js_string(&new_gid)).await?;
            let restored = d.get("identity").cloned();
            let same = restored.as_ref().is_some_and(|r| js_eq(r, recorded));
            let mut rt = Map::new();
            rt.insert("method".into(), json!("rdfc-1.0-sha256"));
            rt.insert("recorded".into(), recorded.clone());
            put(&mut rt, "restored", restored);
            rt.insert(
                "verdict".into(),
                json!(if same {
                    "IDENTITY_PROVEN"
                } else {
                    "DIFFERENT — the restored graph is NOT the recorded graph"
                }),
            );
            round_trip = Value::Object(rt);
        }
        let inferred = match defined(at(&m, &["engine_manifest", "counts", "inferred"])) {
            Some(v) => js_string(v),
            None => "?".into(),
        };
        let mut out = Map::new();
        out.insert(
            "restored_from".into(),
            json!({"iri": iri, "stamp": stamp, "graph_id": hit.graph_id}),
        );
        out.insert("target_iri".into(), json!(target));
        put(&mut out, "expect_sha256", expect);
        out.insert("import".into(), rep);
        out.insert("round_trip".into(), round_trip);
        out.insert(
            "lifecycle".into(),
            json!(format!("ingested — never locked. Re-materialize deliberately; inferred check value: {inferred}")),
        );
        return Ok(Value::Object(out));
    }
    Err(
        PolicyRefusal::new(format!("unknown action '{action}'"), "invalid argument")
            .cure("list | run | versions | restore")
            .into(),
    )
}

// ── sync ─────────────────────────────────────────────────────────────────────

struct Source {
    label: String,
    path: PathBuf,
    rel: String,
}

const SKIP: [&str; 5] = [".git", "node_modules", "target", "dist", ".bench-scratch"];

fn walk(dir: &Path, root: &Path, files: &mut Vec<Source>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if SKIP.contains(&name.as_str()) {
            continue;
        }
        let p = dir.join(&name);
        let Ok(st) = std::fs::metadata(&p) else {
            continue;
        };
        if st.is_dir() {
            walk(&p, root, files);
        } else if name.ends_with(".ttl") {
            files.push(Source {
                label: repo_label(root),
                rel: p
                    .strip_prefix(root)
                    .map(|r| r.display().to_string())
                    .unwrap_or_else(|_| p.display().to_string()),
                path: p,
            });
        }
    }
}

async fn sync_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let import_too = flag(a, "import");
    let ledger_state = ensure_ledger(c, import_too).await?;
    let mut files = vec![];
    for r in tpl_arg(a, "roots").split(':').filter(|s| !s.is_empty()) {
        walk(Path::new(r), Path::new(r), &mut files);
    }
    let max = as_number(&json!(given(a, "max_files").unwrap_or("200")));
    if files.len() as f64 > max {
        return Err(PolicyRefusal::new(
            format!(
                "{} .ttl files found, above max_files — narrow the roots",
                files.len()
            ),
            "size cap",
        )
        .into());
    }
    let ledger = if ledger_state == Ledger::Absent {
        json!({})
    } else {
        c.q(
            "select coalesce(json_object_agg(graph_iri, json_build_object('digest', source_digest, 'state', state)), '{}'::json) from pgrdf_mcp.ledger;",
            &[],
        )
        .await?
    };
    let (mut new, mut changed, mut unchanged, mut locked, mut imported, mut errors) =
        (vec![], vec![], vec![], vec![], vec![], vec![]);
    for f in &files {
        let iri = format!("urn:src:{}:{}", f.label, f.rel);
        let content = match std::fs::read(&f.path) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(e) => {
                errors.push(json!({"iri": iri, "error": message_of(&fs_error(&e, "open", &f.path.display().to_string()))}));
                continue;
            }
        };
        let digest = sha_hex(content.as_bytes());
        let known = ledger.get(&iri).filter(|v| truthy(v));
        let bucket = match known {
            None => "new",
            Some(k) if k.get("digest") == Some(&json!(digest)) => "unchanged",
            Some(_) => "changed",
        };
        if bucket == "unchanged" {
            unchanged.push(json!(iri));
            continue;
        }
        if known.and_then(|k| k.get("state")) == Some(&json!("locked")) {
            locked.push(json!({"iri": iri, "would_be": bucket}));
            continue;
        }
        let entry = json!({"iri": iri, "file": f.rel, "digest": &digest[..12]});
        if bucket == "new" {
            new.push(entry);
        } else {
            changed.push(entry);
        }
        if import_too {
            let r = async {
                let gid = add_graph(c, &iri).await?;
                clear_graph(c, &iri).await?;
                parse_content(c, "turtle", &content, &js_string(&gid), None, true).await?;
                ledger_set(
                    c,
                    &iri,
                    "ingested",
                    Extra {
                        source_digest: Some(digest.clone()),
                        ..Extra::default()
                    },
                )
                .await
            }
            .await;
            match r {
                Ok(_) => imported.push(json!(iri)),
                Err(e) => errors.push(json!({"iri": iri, "error": first_line(&message_of(&e))})),
            }
        }
    }
    let mut out = Map::new();
    out.insert("scanned".into(), json!(files.len()));
    let pending = !new.is_empty() || !changed.is_empty();
    out.insert("new".into(), Value::Array(new));
    out.insert("changed".into(), Value::Array(changed));
    out.insert("unchanged".into(), Value::Array(unchanged));
    out.insert("locked_skipped".into(), Value::Array(locked));
    out.insert("imported".into(), Value::Array(imported));
    out.insert("errors".into(), Value::Array(errors));
    if !import_too && pending {
        out.insert(
            "note".into(),
            json!("report only — pass import:true to load these"),
        );
    }
    Ok(Value::Object(out))
}

// ── the backup cache ─────────────────────────────────────────────────────────

/// The cache is keyed by the explicit instance name (I17).
pub(crate) fn instance(env: &ToolEnv) -> String {
    if env.instance.is_empty() {
        format!("{}-{}-{}", env.host, env.port, env.database)
    } else {
        env.instance.clone()
    }
}

pub(crate) fn instance_source(env: &ToolEnv) -> &'static str {
    if env.instance.is_empty() {
        "fallback host-port-db — set PGRDF_INSTANCE"
    } else {
        "PGRDF_INSTANCE (explicit)"
    }
}

pub(crate) fn cache_dir(env: &ToolEnv) -> PathBuf {
    env.cache_root.join(instance(env))
}

/// `urn:` off, lower case, every run of other characters one `-`, none at the ends.
pub(crate) fn slug(iri: &str) -> String {
    let lower = iri.strip_prefix("urn:").unwrap_or(iri).to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for ch in lower.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            out.push(ch);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

pub(crate) fn graph_dir(env: &ToolEnv, gid: &Value, iri: &str) -> PathBuf {
    cache_dir(env).join(format!("{}-{}", tpl(Some(gid)), slug(iri)))
}

/// `YYYY-MM-DDTHHMMZ`: a stamp has minute resolution.
pub(crate) fn is_stamp(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 16
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            10 => *c == b'T',
            15 => *c == b'Z',
            _ => c.is_ascii_digit(),
        })
}

/// The stamps in one graph's folder, oldest first.
pub(crate) fn stamps_of(dir: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return vec![];
    };
    let mut v: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_stamp(n))
        .collect();
    v.sort();
    v
}

/// The newest stamp of this incarnation of the graph (its graph_id and IRI).
pub(crate) fn last_backup(env: &ToolEnv, g: &Value) -> Option<String> {
    let gid = g.get("graph_id").cloned().unwrap_or(Value::Null);
    let dir = graph_dir(env, &gid, &tpl(g.get("iri")));
    stamps_of(&dir).pop()
}

pub(crate) fn now_ms() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64
}

/// The stamp's minute as epoch milliseconds (NaN when it is not a time).
pub(crate) fn stamp_to_ms(s: &str) -> f64 {
    if s.len() < 15 || !s.is_char_boundary(11) || !s.is_char_boundary(13) {
        return f64::NAN;
    }
    let text = format!("{}{}:{}:00Z", &s[..11], &s[11..13], &s[13..15]);
    chrono::DateTime::parse_from_rfc3339(&text)
        .map(|d| d.timestamp_millis() as f64)
        .unwrap_or(f64::NAN)
}

pub(crate) fn age_str(ms: f64) -> String {
    if !ms.is_finite() {
        return "—".into();
    }
    let m = (ms / 60000.0).floor();
    if m < 120.0 {
        return format!("{}m", m as i64);
    }
    let h = (m / 60.0).floor();
    if h < 48.0 {
        format!("{}h", h as i64)
    } else {
        format!("{}d", (h / 24.0).floor() as i64)
    }
}
