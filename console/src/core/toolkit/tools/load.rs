//! The loading tools: import (content, a server file, or an https URL), carve, and admit
//! (one source through import, materialize, validate and checkpoint).

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::super::call::{Args, Call};
use super::super::text::{js_string, num_f};
use super::common::*;
use super::ledger::{Extra, ledger_set};
use super::write;
use crate::core::outcome::{Failure, PolicyRefusal};

tool!(import, import_run);
tool!(carve, carve_run);
tool!(admit, admit_run);

/// The longest text one JS string holds: pgrdf-mcp could not carry a larger source.
const STRING_MAX: usize = 0x1fff_ffe8;

async fn import_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let iri = tpl_arg(a, "iri");
    // The digest is taken over BYTES, never a decoded string, so expect_sha256 means what
    // the producer's sha256sum means. The decode is strict: a lenient one would admit bytes
    // X and import content Y.
    let mut content = given(a, "content").map(str::to_string);
    let mut bytes: Option<Vec<u8>> = None;
    if content.is_none()
        && let Some(f) = given(a, "file")
    {
        bytes = Some(std::fs::read(f).map_err(|e| fs_error(&e, "open", f))?);
    }
    if content.is_none()
        && bytes.is_none()
        && let Some(url) = given(a, "url")
    {
        match fetch(&c.cancel.clone(), url, Duration::from_secs(15)).await? {
            Fetched::Body(b) => bytes = Some(b),
            Fetched::Status(s) => {
                return Err(PolicyRefusal::new(
                    format!("fetch {url} → HTTP {s} — nothing was imported"),
                    "source unreachable",
                )
                .into());
            }
        }
    }
    if content.is_none() && bytes.as_ref().is_none_or(Vec::is_empty) {
        return Err(PolicyRefusal::new(
            "pgrdf_import needs one of: content, file, url",
            "missing source",
        )
        .into());
    }
    let source_digest = match &bytes {
        Some(b) => sha_hex(b),
        None => sha_hex(content.as_deref().unwrap_or_default().as_bytes()),
    };
    if let Some(expect) = given(a, "expect_sha256")
        && source_digest != expect.to_lowercase().trim()
    {
        return Err(PolicyRefusal::new(
            format!(
                "content digest mismatch — nothing was imported.\n  expected {expect}\n  actual   {source_digest}"
            ),
            "content-addressed admission",
        )
        .cure("the source is not the signed-off artifact")
        .into());
    }
    if let Some(b) = &bytes {
        let decoded = String::from_utf8(b.clone()).map_err(|_| {
            Failure::from(
                PolicyRefusal::new(
                    format!("source is not valid UTF-8 — nothing was imported. Decoding it would substitute U+FFFD, and the graph would no longer be the bytes that were admitted (sha256 {source_digest})."),
                    "invalid UTF-8",
                )
                .cure("fix the source encoding at the producer — the database stores UTF-8 text only"),
            )
        })?;
        if b.len() > STRING_MAX && decoded.encode_utf16().count() > STRING_MAX {
            return Err(PolicyRefusal::new(
                format!(
                    "source is {} bytes — more than one import can carry. An import is one statement built from one string (at most {} characters). Nothing was imported.",
                    num_f(b.len() as f64),
                    num_f(STRING_MAX as f64)
                ),
                "source size",
            )
            .cure("split the source at line boundaries (N-Triples and N-Quads are line-based) and import the parts into the same graph")
            .into());
        }
        content = Some(decoded);
    }
    let content = content.unwrap_or_default();
    // N1: refused before anything is written, so a refused import leaves no empty graph.
    if let Some((kind, line)) = find_nul(&content) {
        return Err(PolicyRefusal::new(
            format!("source holds {kind} at line {line} — nothing was imported. PostgreSQL text cannot hold U+0000: pgRDF stores it raw on some routes and every later read of that term fails 22P05 (pgRDF N1)."),
            "U+0000 term (pgRDF N1)",
        )
        .cure("correct the source (drop or replace the U+0000 literal), then import again")
        .into());
    }
    let fmt = given(a, "format").unwrap_or("turtle");
    if !["turtle", "ntriples", "nquads", "trig"].contains(&fmt) {
        return Err(
            PolicyRefusal::new(format!("unknown format '{fmt}'"), "invalid argument")
                .cure("turtle | ntriples | nquads | trig")
                .into(),
        );
    }
    let strict = arg(a, "strict") != Some("false");
    let gid = add_graph(c, &iri).await?;
    if flag(a, "replace") {
        clear_graph(c, &iri).await?;
    }
    let t0 = Instant::now();
    c.report(format!(
        "source read: {} bytes; the engine is parsing it",
        content.len()
    ));
    let report = parse_content(
        c,
        if fmt == "ntriples" { "nquads" } else { fmt },
        &content,
        &js_string(&gid),
        given(a, "base_iri"),
        strict,
    )
    .await?;
    let elapsed_ms = t0.elapsed().as_millis() as u64;
    let l = ledger_set(
        c,
        &iri,
        "ingested",
        Extra {
            source_digest: Some(source_digest.clone()),
            ..Extra::default()
        },
    )
    .await?;
    let mut out = Map::new();
    out.insert("report".into(), report);
    out.insert("source_digest".into(), json!(source_digest));
    out.insert(
        "source_bytes".into(),
        json!(bytes.as_ref().map_or(content.len(), Vec::len)),
    );
    out.insert("format".into(), json!(fmt));
    out.insert(
        "parser".into(),
        json!(match fmt {
            "turtle" => "parse_turtle_verbose",
            "trig" => "parse_trig",
            _ => "parse_nquads",
        }),
    );
    out.insert("elapsed_ms".into(), json!(elapsed_ms));
    put(&mut out, "state", prop(Some(&l), "state")?.cloned());
    out.insert("next".into(), json!("pgrdf_materialize"));
    Ok(Value::Object(out))
}

async fn carve_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let (src, dst) = (tpl_arg(a, "src"), tpl_arg(a, "dst"));
    let src_gid = js_string(&gid_of(c, &src, true).await?);
    let dst_gid = js_string(&gid_of(c, &dst, true).await?);
    if flag(a, "replace") {
        clear_graph(c, &dst).await?;
    }
    let n = if let Some(p) = given(a, "predicate") {
        c.q(
            "select to_json(pgrdf.carve_graph(:'s'::bigint, :'p', :'d'::bigint));",
            &[("s", &src_gid), ("p", p), ("d", &dst_gid)],
        )
        .await?
    } else if let Some(seeds) = given(a, "seeds") {
        let seeds: Vec<&str> = seeds
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        c.q(
            "select to_json(pgrdf.carve_graph(:'s'::bigint, string_to_array(:'seeds', chr(31)), :'d'::bigint, :'h'::int));",
            &[
                ("s", &src_gid),
                ("seeds", &seeds.join("\u{1f}")),
                ("d", &dst_gid),
                ("h", given(a, "max_hops").unwrap_or("2")),
            ],
        )
        .await?
    } else {
        return Err(
            PolicyRefusal::new("pgrdf_carve needs predicate or seeds", "missing argument").into(),
        );
    };
    let l = ledger_set(c, &dst, "ingested", Extra::default()).await?;
    Ok(
        json!({"carved": n, "src": src, "dst": dst, "state": prop(Some(&l), "state")?, "next": "pgrdf_materialize"}),
    )
}

/// Node's `path.basename`.
pub(crate) fn basename(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The name of the git repository a folder is in (the folder's own name outside one).
pub(crate) fn repo_label(root: &Path) -> String {
    let mut d = root.to_path_buf();
    loop {
        if std::fs::metadata(d.join(".git")).is_ok() {
            return basename(&d);
        }
        match d.parent() {
            Some(up) if up != d => d = up.to_path_buf(),
            _ => return basename(root),
        }
    }
}

/// The default IRI of an admitted source: `urn:src:<repo>:<file>` or `urn:src:<host>:<path>`.
pub(crate) fn admit_iri(file: Option<&str>, url: Option<&str>) -> Result<String, Failure> {
    if let Some(f) = file {
        let p = Path::new(f);
        let dir = p.parent().unwrap_or(p);
        return Ok(format!("urn:src:{}:{}", repo_label(dir), basename(p)));
    }
    let u = reqwest::Url::parse(url.unwrap_or_default()).map_err(|_| fault("Invalid URL"))?;
    Ok(format!(
        "urn:src:{}:{}",
        u.host_str().unwrap_or_default(),
        u.path()
    ))
}

async fn admit_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let (file, url) = (given(a, "file"), given(a, "url"));
    if file.is_none() && url.is_none() {
        return Err(PolicyRefusal::new("pgrdf_admit needs file or url", "missing source").into());
    }
    let shapes = given(a, "shapes")
        .unwrap_or("urn:ckp:core/v3.11")
        .to_string();
    let iri = match given(a, "iri") {
        Some(i) => i.to_string(),
        None => admit_iri(file, url)?,
    };
    let one = args_of(&[("iri", Some(&iri))]);
    nested(c, "pgrdf_graph_create", write::graph_create, &one).await?;
    let mut stages = Map::new();
    let imported = nested(
        c,
        "pgrdf_import",
        import,
        &args_of(&[
            ("iri", Some(&iri)),
            ("file", arg(a, "file")),
            ("url", arg(a, "url")),
            ("expect_sha256", arg(a, "expect_sha256")),
            ("replace", Some("true")),
        ]),
    )
    .await?;
    stages.insert("import".into(), imported);
    let mat = nested(c, "pgrdf_materialize", write::materialize, &one).await?;
    put(&mut stages, "materialize", mat.get("report").cloned());
    let v = nested(
        c,
        "pgrdf_validate",
        write::validate,
        &args_of(&[("data", Some(&iri)), ("shapes", Some(&shapes))]),
    )
    .await?;
    let verdict = v.get("verdict").cloned();
    let mut st = Map::new();
    put(&mut st, "verdict", verdict.clone());
    put(
        &mut st,
        "focus_node_count",
        v.get("focus_node_count").cloned(),
    );
    if truthy_opt(v.get("WARNING")) {
        put(&mut st, "WARNING", v.get("WARNING").cloned());
    }
    if verdict == Some(json!("violations")) {
        put(
            &mut st,
            "violations",
            at(&v, &["report", "results"]).cloned(),
        );
    }
    stages.insert("validate".into(), Value::Object(st));
    if verdict != Some(json!("conforms")) {
        let reason = if verdict == Some(json!("VACUOUS")) {
            "conforms:true but ZERO focus nodes — the shapes never saw this data; nothing to admit"
        } else {
            "violations — fix the data (each result names the missing path) and re-admit"
        };
        return Ok(
            json!({"admitted": false, "iri": iri, "shapes": shapes, "stages": stages,
                         "stopped_at": "validate", "reason": reason}),
        );
    }
    if arg(a, "checkpoint") == Some("false") {
        return Ok(
            json!({"admitted": true, "locked": false, "iri": iri, "shapes": shapes, "stages": stages}),
        );
    }
    let cp = nested(c, "pgrdf_checkpoint", write::checkpoint, &one).await?;
    let mut out = Map::new();
    out.insert("admitted".into(), json!(true));
    out.insert("locked".into(), json!(true));
    out.insert("iri".into(), json!(iri));
    out.insert("shapes".into(), json!(shapes));
    out.insert("stages".into(), Value::Object(stages));
    put(&mut out, "checkpoint", cp.get("checkpoint").cloned());
    Ok(Value::Object(out))
}
