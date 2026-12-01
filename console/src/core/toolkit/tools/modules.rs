//! The modules tool: an index of the CKP ontology modules, from a local CK-org publishing
//! folder or the published site. Three digest planes, never interchanged (I23): the file
//! (source sha256), the copy (the loaded bytes) and the law (the engine's structural fd1).

use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::super::call::{Args, Call};
use super::super::text::js_string;
use super::common::*;
use super::ledger::{Extra, ledger_get, ledger_set};
use crate::core::outcome::Failure;

tool!(modules, modules_run);

const KNOWN: [&str; 3] = ["core.ttl", "modules/wave.ttl", "modules/lexicon.ttl"];

struct Entry {
    rel: String,
    content: Result<String, String>,
    /// (file name, the first word of its text)
    sidecars: Vec<(String, String)>,
}

/// Node's `path.basename(p, ext)`: the extension is cut unless it is the whole name.
fn basename_without(rel: &str, ext: &str) -> String {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    match name.strip_suffix(ext) {
        Some(stem) if !stem.is_empty() => stem.to_string(),
        _ => name.to_string(),
    }
}

/// The local folder's `.ttl` files and `modules/*.ttl`, each with its `.sha256` sidecars.
fn read_local(root: &Path, entries: &mut Vec<Entry>) -> std::io::Result<()> {
    let mut rels = vec![];
    for e in std::fs::read_dir(root)? {
        let name = e?.file_name().to_string_lossy().into_owned();
        if name.ends_with(".ttl") {
            rels.push(name);
        }
    }
    if let Ok(rd) = std::fs::read_dir(root.join("modules")) {
        for e in rd.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".ttl") {
                rels.push(format!("modules/{name}"));
            }
        }
    }
    rels.sort_by(|a, b| js_cmp(a, b));
    for rel in rels {
        let p = root.join(&rel);
        let content = String::from_utf8_lossy(&std::fs::read(&p)?).into_owned();
        let dir = p.parent().unwrap_or(root);
        let file = rel.rsplit('/').next().unwrap_or(&rel).to_string();
        let mut sidecars = vec![];
        for e in std::fs::read_dir(dir)? {
            let f = e?.file_name().to_string_lossy().into_owned();
            if !(f.starts_with(&file) && f.ends_with(".sha256")) {
                continue;
            }
            if let Ok(text) = std::fs::read_to_string(dir.join(&f)) {
                let sha = text
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .to_string();
                sidecars.push((f, sha));
            }
        }
        entries.push(Entry {
            rel,
            content: Ok(content),
            sidecars,
        });
    }
    Ok(())
}

async fn modules_run(c: &mut Call, a: &Args) -> Result<Value, Failure> {
    let ver = given(a, "version").unwrap_or("v3.11").to_string();
    let load = flag(a, "load");
    let mut entries: Vec<Entry> = vec![];
    let mut source = "remote";
    if let Some(root) = c.env.ckorg.as_ref().map(|p| p.join(&ver))
        && std::fs::metadata(&root).is_ok()
    {
        source = "local";
        // pgrdf-mcp fell back to the site on any failure here, keeping what it had read.
        if read_local(&root, &mut entries).is_err() {
            source = "remote";
        }
    }
    if source == "remote" {
        let cancel = c.cancel.clone();
        for rel in KNOWN {
            let url = format!("https://conceptkernel.org/ontology/{ver}/{rel}");
            let content = match fetch(&cancel, &url, Duration::from_secs(8)).await {
                // Response#text() decodes UTF-8 leniently and drops a leading BOM.
                Ok(Fetched::Body(b)) => {
                    let t = String::from_utf8_lossy(&b).into_owned();
                    Ok(t.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(t))
                }
                Ok(Fetched::Status(s)) => Err(format!("HTTP {s}")),
                Err(e) => Err(message_of(&e)),
            };
            entries.push(Entry {
                rel: rel.to_string(),
                content,
                sidecars: vec![],
            });
        }
    }
    let (mut modules, mut actions): (Vec<Map<String, Value>>, Vec<Value>) = (vec![], vec![]);
    for e in &entries {
        let name = if e.rel == "core.ttl" {
            "core".to_string()
        } else {
            basename_without(&e.rel, ".ttl")
        };
        let graph_iri = if name == "core" {
            format!("urn:ckp:core/{ver}")
        } else {
            format!("urn:ckp:module/{name}/{ver}")
        };
        let content = match &e.content {
            Ok(t) => t,
            Err(error) => {
                let mut m = Map::new();
                m.insert("name".into(), json!(name));
                m.insert("rel".into(), json!(e.rel));
                m.insert("graph_iri".into(), json!(graph_iri));
                m.insert("error".into(), json!(error));
                modules.push(m);
                continue;
            }
        };
        let digest = sha_hex(content.as_bytes());
        let l = ledger_get(c, &graph_iri, load).await?;
        let current = l.get("source_digest") == Some(&json!(digest));
        let mut m = Map::new();
        m.insert("name".into(), json!(name));
        m.insert("rel".into(), json!(e.rel));
        m.insert("graph_iri".into(), json!(graph_iri));
        m.insert("file_digest".into(), json!(&digest[..12]));
        m.insert(
            "sidecar_match".into(),
            if e.sidecars.is_empty() {
                Value::Null
            } else {
                json!(e.sidecars.iter().any(|s| s.1 == digest))
            },
        );
        m.insert(
            "sidecar_note".into(),
            json!(if e.sidecars.is_empty() {
                "no sidecar — a state, not a fault"
            } else {
                "file-plane transport check only — never law"
            }),
        );
        m.insert("loaded".into(), json!(truthy(&l)));
        m.insert(
            "state".into(),
            l.get("state")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| json!("not-loaded")),
        );
        m.insert("current".into(), json!(current));
        if load && !current {
            if l.get("state") == Some(&json!("locked")) {
                actions.push(json!({"graph_iri": graph_iri, "skipped": "locked"}));
                modules.push(m);
                continue;
            }
            let r = async {
                let gid = js_string(&add_graph(c, &graph_iri).await?);
                clear_graph(c, &graph_iri).await?;
                parse_content(c, "turtle", content, &gid, None, true).await?;
                let extra = || Extra {
                    source_digest: Some(digest.clone()),
                    ..Extra::default()
                };
                ledger_set(c, &graph_iri, "ingested", extra()).await?;
                materialize_g(c, &gid, "owl-rl").await?;
                ledger_set(c, &graph_iri, "materialized", extra()).await
            }
            .await;
            match r {
                Ok(_) => {
                    m.insert("state".into(), json!("materialized"));
                    m.insert("current".into(), json!(true));
                    actions.push(json!({"graph_iri": graph_iri,
                        "action": if truthy(&l) { "reloaded" } else { "loaded" },
                        "file_digest": &digest[..12]}));
                }
                Err(err) => actions
                    .push(json!({"graph_iri": graph_iri, "error": first_line(&message_of(&err))})),
            }
        }
        if truthy_opt(m.get("loaded")) || truthy_opt(m.get("current")) {
            // The law digest is additive: its absence is reported by omission.
            let law = async {
                let gid = gid_of(c, &graph_iri, false).await?;
                if gid.is_null() {
                    return Ok(None);
                }
                let d = digests_of(c, &js_string(&gid)).await?;
                Ok::<_, Failure>(Some(d))
            }
            .await;
            if let Ok(Some(d)) = law {
                let mut ld = Map::new();
                put(&mut ld, "value", d.get("structural").cloned());
                ld.insert("method".into(), json!("pgrdf-fd1-sha256"));
                ld.insert(
                    "note".into(),
                    json!("survives reload; compare against published pins, cited by digest"),
                );
                m.insert("law_digest".into(), Value::Object(ld));
            }
        }
        modules.push(m);
    }
    let all_current = modules
        .iter()
        .all(|m| truthy_opt(m.get("current")) || truthy_opt(m.get("error")));
    let mut out = Map::new();
    out.insert("version".into(), json!(ver));
    out.insert("source".into(), json!(source));
    if source != "local" {
        out.insert(
            "note".into(),
            json!("local CK-org folder not configured/found (PGRDF_CKORG) — using remote"),
        );
    }
    out.insert("planes".into(), json!("file (source sha) · copy (loaded bytes, moves on reload) · law (structural fd1, survives reload) — never interchanged"));
    out.insert(
        "modules".into(),
        Value::Array(modules.into_iter().map(Value::Object).collect()),
    );
    if !actions.is_empty() {
        out.insert("actions".into(), Value::Array(actions));
    }
    out.insert("all_current".into(), json!(all_current));
    Ok(Value::Object(out))
}
