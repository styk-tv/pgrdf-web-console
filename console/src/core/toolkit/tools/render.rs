//! The tools' plain text, as pgrdf-mcp's `render()` and `nextFor()` wrote it: three lines,
//! then a plain aligned body. Where pgrdf-mcp's renderer would have thrown on a missing
//! value, there is no text (it caught that and gave none); a missing leaf reads `undefined`.

use serde_json::Value;

use super::super::call::{Args, ToolEnv};
use super::super::text::{L, num, num_f, pad, rpad, table};
use super::common::{at, js_number, js_slice, no_urn, num_opt, tpl, truthy, truthy_opt};
use super::files::{age_str, last_backup, now_ms, stamp_to_ms};

const GRAPH_COLS: [(&str, char); 7] = [
    ("ID", 'l'),
    ("GRAPH", 'l'),
    ("ASSERT", 'r'),
    ("INFER", 'r'),
    ("STATE", 'l'),
    ("MAT", 'l'),
    ("BACKUP", 'r'),
];

/// The graph table, header first. The BACKUP column is the age of this incarnation's
/// newest stamp in the backup cache.
pub(crate) fn graph_table(env: &ToolEnv, graphs: &[Value], now: f64) -> Vec<String> {
    let rows: Vec<Vec<String>> = graphs
        .iter()
        .map(|g| {
            let state = if truthy_opt(g.get("locked")) {
                "LOCKED".to_string()
            } else if truthy_opt(g.get("state")) {
                tpl(g.get("state"))
            } else {
                "untracked".to_string()
            };
            let mat = if truthy_opt(g.get("materialization")) {
                tpl(g.get("materialization"))
            } else {
                "—".to_string()
            };
            let backup = last_backup(env, g)
                .map(|s| age_str(now - stamp_to_ms(&s)))
                .unwrap_or_else(|| "—".to_string());
            vec![
                tpl(g.get("graph_id")),
                no_urn(&tpl(g.get("iri"))),
                num_opt(g.get("asserted")),
                num_opt(g.get("inferred")),
                state,
                mat,
                backup,
            ]
        })
        .collect();
    table(&GRAPH_COLS, &rows)
}

fn with_data(graphs: &[Value]) -> Vec<Value> {
    graphs
        .iter()
        .filter(|g| js_number(g.get("asserted")) > 0.0)
        .cloned()
        .collect()
}

/// `x ?? d` in a template.
fn or(v: Option<&Value>, d: &str) -> String {
    match v {
        Some(x) if !x.is_null() => tpl(Some(x)),
        _ => d.to_string(),
    }
}

pub(crate) fn status(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    let s = r.get("stats").filter(|s| truthy(s))?;
    let empty = Value::Object(Default::default());
    let lcs = r
        .get("last_call_stats")
        .filter(|v| truthy(v))
        .unwrap_or(&empty);
    let budget = |k: &str| at(r, &["guards", "budget", k]);
    let session = budget("session_statement_timeout_s");
    let can = at(r, &["can_create_graphs", "can"]).and_then(Value::as_str);
    let mut lines = vec![
        L(
            "STATUS",
            &format!(
                "pgRDF {} · build {} · ext {} · server {}",
                tpl(r.get("version")),
                tpl(r.get("build_id")),
                tpl(r.get("extversion")),
                tpl(r.get("server"))
            ),
        ),
        L(
            "identity",
            &format!(
                "{} · read live on backend {}",
                if truthy_opt(r.get("citable")) {
                    "triple EQUAL — measurements citable".to_string()
                } else {
                    format!("NOT CITABLE — {}", tpl(r.get("not_citable")))
                },
                or(at(r, &["connection", "backend"]), "?")
            ),
        ),
        L(
            "bench",
            &format!(
                "{} · {} · posture {}",
                if truthy_opt(at(r, &["bench", "named"])) {
                    tpl(at(r, &["bench", "named"]))
                } else {
                    "(unnamed)".into()
                },
                tpl(at(r, &["bench", "verdict"])),
                tpl(r.get("posture"))
            ),
        ),
        L(
            "guard",
            &if truthy_opt(at(r, &["guard", "verdict"])) {
                tpl(at(r, &["guard", "verdict"]))
            } else {
                "—".into()
            },
        ),
        L(
            "surface",
            &format!(
                "{} stable rows · {} names (asked, not probed)",
                or(at(r, &["stable_surface", "rows"]), "?"),
                or(at(r, &["stable_surface", "names"]), "?")
            ),
        ),
        L(
            "budget",
            &format!(
                "{} s reads · {} s graph-moving verbs · timeout_s raises (database-enforced){}",
                tpl(budget("read_s")),
                tpl(budget("long_s")),
                if truthy_opt(session) {
                    format!(" · session default {} s caps the defaults", tpl(session))
                } else {
                    String::new()
                }
            ),
        ),
        L(
            "temp",
            &if at(r, &["guards", "temp", "verdict"]).and_then(Value::as_str) == Some("UNGUARDED") {
                "UNGUARDED — temp_file_limit -1: a runaway can fill the disk (set it on this role; superuser)".to_string()
            } else {
                format!(
                    "guarded — temp_file_limit {} ({})",
                    tpl(at(r, &["guards", "temp", "temp_file_limit"])),
                    tpl(at(r, &["guards", "temp", "source"]))
                )
            },
        ),
        L(
            "create",
            &format!(
                "{} — {}",
                match can {
                    Some("yes") => "yes",
                    Some("no") => "NO",
                    _ => "unknown",
                },
                tpl(at(r, &["can_create_graphs", "by"]))
            ),
        ),
    ];
    let cancel = at(r, &["guards", "cancel"]).filter(|v| truthy(v));
    if cancel.is_some_and(|c| tpl(Some(c)).starts_with("NOT ACTIVE")) {
        lines.push(L("cancel", &tpl(cancel)));
    }
    if let Some(lc) = at(r, &["guards", "last_cancel"]).filter(|v| truthy(v)) {
        lines.push(L(
            "last cancel",
            &format!(
                "{} · pid {} · {} · {}",
                tpl(lc.get("verb")),
                tpl(lc.get("pid")),
                if truthy_opt(lc.get("signalled")) {
                    "signalled"
                } else {
                    "NOT signalled"
                },
                tpl(lc.get("at"))
            ),
        ));
    }
    lines.push(L(
        "last call",
        &format!(
            "truncations {} · filters {} (per-call, session-local)",
            or(lcs.get("path_depth_truncations"), "—"),
            or(lcs.get("filter_clauses_dropped"), "—")
        ),
    ));
    lines.push(L(
        "global",
        &if truthy_opt(s.get("not_granted")) {
            "not granted — instance-wide counters are withheld from this role (correct for a tenant)".to_string()
        } else {
            format!(
                "truncations {} · shmem {} (instance health, never a verdict)",
                tpl(s.get("path_depth_truncations")),
                if truthy_opt(s.get("shmem_ready")) {
                    "ready"
                } else {
                    "NOT PRELOADED"
                }
            )
        },
    ));
    Some(lines.join("\n"))
}

pub(crate) fn graphs(e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    let graphs = r.get("graphs")?.as_array()?;
    let data = with_data(graphs);
    let orphans = r
        .get("orphan_partitions")
        .filter(|v| truthy(v))
        .map_or(0, |v| v.as_array().map_or(0, Vec::len));
    let mut lines = vec![
        L(
            "GRAPHS",
            &format!("{} total · {} with data", graphs.len(), data.len()),
        ),
        L(
            "orphans",
            &format!("{orphans} partitions, unreachable by SPARQL and by backup"),
        ),
        L(
            "note",
            "sizes are triples · MAT is the ENGINE's materialization freshness",
        ),
        String::new(),
    ];
    lines.extend(graph_table(e, &data, now_ms()));
    Some(lines.join("\n"))
}

pub(crate) fn query(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    let count = r.get("row_count")?;
    let figure = |k: &str| {
        let v = at(r, &["last_call_stats", k]).filter(|v| !v.is_null());
        v.map_or(-1.0, |x| js_number(Some(x)))
    };
    let (t, f) = (
        figure("path_depth_truncations"),
        figure("filter_clauses_dropped"),
    );
    let first = r
        .get("rows")
        .and_then(|rows| rows.get(0))
        .filter(|v| truthy(v))
        .map_or_else(
            || "—".to_string(),
            |row| js_slice(&serde_json::to_string(row).unwrap_or_default(), 60),
        );
    let (key, body) = if t == 0.0 && f == 0.0 {
        (
            "complete",
            "last_call_stats 0/0 — the whole answer for THIS call".to_string(),
        )
    } else if t < 0.0 {
        (
            "UNKNOWN",
            "per-call figures unavailable — never reported as complete".to_string(),
        )
    } else {
        (
            "INCOMPLETE",
            format!(
                "THIS call: truncations {} · filters {} — the answer is short",
                super::common::js_num(t),
                super::common::js_num(f)
            ),
        )
    };
    Some(
        [
            L(
                "QUERY",
                &format!(
                    "{} rows{}",
                    num(count),
                    if truthy_opt(r.get("capped")) {
                        " · CAPPED at limit_rows"
                    } else {
                        ""
                    }
                ),
            ),
            L("first", &first),
            L(key, &body),
        ]
        .join("\n"),
    )
}

/// `v?.slice(0, 16)` in a template.
fn head16(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => js_slice(s, 16),
        other => tpl(other),
    }
}

pub(crate) fn export(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    let nt = r.get("ntriples")?;
    let bytes = match nt {
        Value::String(s) => s.len(),
        other => tpl(Some(other)).len(),
    };
    let mut lines = vec![
        L(
            "EXPORT",
            &format!(
                "{} · {} triples · {} bytes",
                no_urn(&tpl(r.get("iri"))),
                num_opt(r.get("lines")),
                num_f(bytes as f64)
            ),
        ),
        L(
            "inferred",
            &format!(
                "{} not exported (engine posture: they re-derive)",
                num_opt(r.get("inferred_not_exported"))
            ),
        ),
        L(
            "bytes",
            &format!(
                "{}…  {} ({})",
                head16(at(r, &["digests", "bytes", "value"])),
                if truthy_opt(r.get("bytes_verified")) {
                    "VERIFIED against export"
                } else {
                    "✗ MISMATCH vs export"
                },
                tpl(at(r, &["digests", "bytes", "method"]))
            ),
        ),
        L(
            "identity",
            &format!(
                "{}…  ({})",
                head16(at(r, &["digests", "identity", "value"])),
                tpl(at(r, &["digests", "identity", "method"]))
            ),
        ),
    ];
    if let Some(nul) = r.get("nul_lines").filter(|v| truthy(v)) {
        let list = nul.as_array()?;
        let shown: Vec<String> = list.iter().take(5).map(|x| tpl(Some(x))).collect();
        lines.push(L(
            "U+0000",
            &format!(
                "NOT RESTORABLE: {} line(s) hold U+0000 (line {}{}). The bytes match, but the file will not import cleanly (pgRDF N1)",
                list.len(),
                shown.join(", "),
                if list.len() > 5 { ", …" } else { "" }
            ),
        ));
    }
    Some(lines.join("\n"))
}

/// `x.digests.<k>.value`: None where JS would have thrown.
fn digest<'a>(x: &'a Value, k: &str) -> Option<&'a Value> {
    let d = x.get("digests").filter(|v| !v.is_null())?;
    d.get(k).filter(|v| !v.is_null())
}

pub(crate) fn fingerprint(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    if truthy_opt(r.get("verdict")) {
        let pin = r.get("fleet_pin").filter(|v| !v.is_null())?;
        let mut rows = vec![];
        for x in [r.get("a")?, r.get("b")?] {
            let cut = |k: &str| -> Option<String> {
                match digest(x, k)?.get("value")? {
                    Value::String(s) => Some(format!("{}…", js_slice(s, 16))),
                    _ => None,
                }
            };
            rows.push(vec![
                no_urn(&tpl(x.get("iri"))),
                cut("identity")?,
                cut("structure")?,
            ]);
        }
        let mut lines = vec![
            L("FINGERPRINT", &tpl(r.get("verdict"))),
            L("means", &tpl(r.get("means"))),
            L(
                "fleet pin",
                &format!(
                    "fd1 {}",
                    if truthy_opt(pin.get("equal")) {
                        "SAME (evidence only)"
                    } else {
                        "DIFFERENT (conclusive)"
                    }
                ),
            ),
            String::new(),
        ];
        lines.extend(table(
            &[
                ("GRAPH", 'l'),
                ("IDENTITY (rdfc-1.0)", 'l'),
                ("STRUCTURE (fd1)", 'l'),
            ],
            &rows,
        ));
        return Some(lines.join("\n"));
    }
    if truthy_opt(r.get("digests")) {
        let (b, i, s) = (
            digest(r, "bytes")?,
            digest(r, "identity")?,
            digest(r, "structure")?,
        );
        return Some(
            [
                L(
                    "FINGERPRINT",
                    &format!(
                        "{} · {} asserted",
                        no_urn(&tpl(r.get("iri"))),
                        num_f(js_number(
                            at(r, &["counts", "asserted"])
                                .filter(|v| !v.is_null())
                                .or(Some(&Value::from(0)))
                        ))
                    ),
                ),
                L(
                    "bytes",
                    &format!(
                        "{}  ({} — this copy)",
                        tpl(b.get("value")),
                        tpl(b.get("method"))
                    ),
                ),
                L(
                    "identity",
                    &format!(
                        "{}  ({} — conclusive both ways)",
                        tpl(i.get("value")),
                        tpl(i.get("method"))
                    ),
                ),
                L(
                    "structure",
                    &format!(
                        "{}  ({} — fleet pin; SAME is evidence)",
                        tpl(s.get("value")),
                        tpl(s.get("method"))
                    ),
                ),
            ]
            .join("\n"),
        );
    }
    None
}

pub(crate) fn backup(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    if truthy_opt(r.get("rows")) && truthy_opt(r.get("totals")) {
        let t = r.get("totals")?;
        let n = |k: &str| js_number(t.get(k));
        let mut lines = vec![
            L(
                "BACKUP",
                &format!(
                    "{} graphs with data · {} covered · {} total",
                    tpl(t.get("with_data")),
                    tpl(t.get("covered")),
                    tpl(t.get("graphs"))
                ),
            ),
            L(
                "uncovered",
                &format!(
                    "{} asserted across {} graphs",
                    num_opt(t.get("uncovered_asserted")),
                    super::common::js_num(n("with_data") - n("covered"))
                ),
            ),
            L(
                "instance",
                &format!(
                    "{}  ·  {}",
                    tpl(r.get("instance")),
                    tpl(r.get("instance_source"))
                ),
            ),
            L("cache", &tpl(r.get("cache"))),
            String::new(),
            tpl(r.get("header")),
        ];
        lines.extend(r.get("rows")?.as_array()?.iter().map(|x| tpl(Some(x))));
        return Some(lines.join("\n"));
    }
    if let Some(written) = r.get("written").filter(|v| truthy(v)) {
        let written = written.as_array()?;
        let bad = written
            .iter()
            .filter(|w| w.get("verified") == Some(&Value::Bool(false)))
            .count();
        let mut lines = vec![
            L(
                "BACKUP RUN",
                &format!(
                    "{} graphs · {} triples · {} bytes",
                    tpl(r.get("graphs")),
                    num_opt(r.get("triples")),
                    num_opt(r.get("bytes"))
                ),
            ),
            L(
                "window",
                &format!(
                    "{} to {}",
                    tpl(r.get("started_at")),
                    tpl(r.get("finished_at"))
                ),
            ),
            L(
                "verify",
                &if bad > 0 {
                    format!("{bad} file(s) FAILED verification — treat the run as incomplete")
                } else {
                    "every file verified against the ENGINE's bytes digest".to_string()
                },
            ),
        ];
        if let Some(refused) = r
            .get("refused")
            .and_then(Value::as_array)
            .filter(|l| !l.is_empty())
        {
            lines.push(L(
                "REFUSED",
                &format!(
                    "{} graph(s) NOT backed up — the run went on without them",
                    refused.len()
                ),
            ));
            for x in refused {
                let why = if truthy_opt(x.get("sqlstate")) {
                    format!("{} {}", tpl(x.get("sqlstate")), tpl(x.get("class")))
                } else {
                    format!("policy · {}", tpl(x.get("policy")))
                };
                let error = tpl(x.get("error"));
                let first = error.split('\n').next().unwrap_or_default();
                let hint = if truthy_opt(x.get("hint")) {
                    format!("\n    cure: {}", tpl(x.get("hint")))
                } else {
                    String::new()
                };
                lines.push(format!(
                    "  {} · {} asserted · {why}\n    {first}{hint}",
                    no_urn(&tpl(x.get("iri"))),
                    num_opt(x.get("asserted"))
                ));
            }
        }
        if truthy_opt(r.get("dropped_unserializable_total")) {
            lines.push(L(
                "DROPPED",
                &format!(
                    "{} quad(s) counted but not exported — store-integrity signal",
                    tpl(r.get("dropped_unserializable_total"))
                ),
            ));
        }
        if truthy_opt(r.get("unrestorable")) {
            lines.push(L("UNRESTORABLE", &format!("{} file(s) hold U+0000. Their bytes match the engine, but they will not import cleanly (pgRDF N1). Reload those graphs from a corrected source", tpl(r.get("unrestorable")))));
        }
        lines.push(String::new());
        let rows: Vec<Vec<String>> = written
            .iter()
            .rev()
            .map(|w| {
                let sha = match w.get("sha256") {
                    Some(Value::String(s)) => js_slice(s, 8),
                    other => js_slice(&tpl(other), 8),
                };
                let flags: Vec<&str> = [
                    (w.get("verified") == Some(&Value::Bool(false))).then_some("✗ VERIFY FAILED"),
                    (w.get("restorable") == Some(&Value::Bool(false))).then_some("✗ U+0000 (N1)"),
                ]
                .into_iter()
                .flatten()
                .collect();
                vec![
                    num_opt(w.get("asserted")),
                    no_urn(&tpl(w.get("iri"))),
                    sha,
                    tpl(w.get("stamp")),
                    flags.join(" · "),
                ]
            })
            .collect();
        lines.extend(table(
            &[
                ("ASSERTED", 'r'),
                ("GRAPH", 'l'),
                ("SHA", 'l'),
                ("STAMP", 'l'),
                ("", 'l'),
            ],
            &rows,
        ));
        return Some(lines.join("\n"));
    }
    if let Some(versions) = r.get("versions").filter(|v| truthy(v)) {
        let versions = versions.as_array()?;
        let mut lines = vec![
            L(
                "VERSIONS",
                &format!(
                    "{} · {} backup(s){}",
                    no_urn(&tpl(r.get("iri"))),
                    tpl(r.get("count")),
                    if truthy_opt(r.get("present")) {
                        ""
                    } else {
                        " · graph ABSENT from the store — restorable from the cache"
                    }
                ),
            ),
            L(
                "newest",
                &match versions.first().filter(|v| truthy(v)) {
                    Some(v) => format!("{}  {} ago", tpl(v.get("stamp")), tpl(v.get("age"))),
                    None => "none".to_string(),
                },
            ),
            L("dir", &tpl(r.get("dir"))),
            String::new(),
            "STAMP              AGE   ASSERTED  DIGEST-MATCH  SHA       GRAPH_ID".to_string(),
        ];
        for v in versions {
            let asserted = v
                .get("asserted")
                .filter(|x| !x.is_null())
                .cloned()
                .unwrap_or(Value::from(0));
            let matched = match v.get("digest_match") {
                Some(Value::Bool(true)) => "engine✓",
                Some(Value::Bool(false)) => "✗",
                _ => "—",
            };
            let sha = if truthy_opt(v.get("sha256")) {
                tpl(v.get("sha256"))
            } else {
                String::new()
            };
            lines.push(format!(
                "{}{}{}  {}{}{}{}",
                pad(&tpl(v.get("stamp")), 19),
                rpad(&tpl(v.get("age")), 4),
                rpad(&num(&asserted), 10),
                pad(matched, 13),
                pad(&js_slice(&sha, 8), 10),
                or(v.get("graph_id"), "?"),
                if truthy_opt(v.get("current")) {
                    " (live)"
                } else {
                    ""
                }
            ));
        }
        return Some(lines.join("\n"));
    }
    if truthy_opt(r.get("target_iri")) {
        return Some(
            [
                L(
                    "RESTORE",
                    &format!(
                        "{} triples into a new graph, beside the original",
                        or(at(r, &["import", "report", "triples"]), "?")
                    ),
                ),
                L("target", &tpl(r.get("target_iri"))),
                L(
                    "admitted",
                    &format!(
                        "expect_sha256 {}… accepted",
                        js_slice(&tpl(r.get("expect_sha256")), 16)
                    ),
                ),
                L(
                    "round trip",
                    &match r.get("round_trip").filter(|v| truthy(v)) {
                        Some(rt) => {
                            format!("{} ({})", tpl(rt.get("verdict")), tpl(rt.get("method")))
                        }
                        None => "no identity digest recorded in this stamp".to_string(),
                    },
                ),
            ]
            .join("\n"),
        );
    }
    None
}

pub(crate) fn validate(_e: &ToolEnv, _a: &Args, r: &Value) -> Option<String> {
    let verdict = r.get("verdict").filter(|v| truthy(v))?.as_str()?;
    let results = match at(r, &["report", "results"]).filter(|v| truthy(v)) {
        Some(Value::Array(l)) => l.len().to_string(),
        Some(Value::String(s)) => s.encode_utf16().count().to_string(),
        Some(_) => "undefined".to_string(),
        None => "0".to_string(),
    };
    let as_loaded = r.get("as_loaded").is_some_and(truthy);
    let mut lines = vec![
        L("VALIDATE", &verdict.to_uppercase()),
        L(
            "focus",
            &format!(
                "{} focus nodes · {} target classes",
                num_opt(r.get("focus_node_count")),
                num_opt(r.get("target_classes"))
            ),
        ),
    ];
    match verdict {
        // An as-loaded pass is not a step towards checkpoint: the lifecycle did not move.
        "conforms" if as_loaded => {}
        "conforms" => lines.push(L("next", "pgrdf_checkpoint — freeze and lock")),
        "VACUOUS" => lines.push(L(
            "note",
            "zero focus nodes — nothing was checked; NOT a pass",
        )),
        _ => lines.push(L(
            "note",
            &format!("{results} result(s) — each names the failing path"),
        )),
    }
    if as_loaded {
        let m = tpl(r.get("materialization"));
        lines.push(L(
            "scope",
            &if m == "current" {
                "as loaded — derived facts current; not advanced".to_string()
            } else {
                format!(
                    "as loaded — derived facts not worked out (materialization '{m}'); not advanced"
                )
            },
        ));
    }
    Some(lines.join("\n"))
}

// ── the "next" hints ─────────────────────────────────────────────────────────

pub(crate) fn next_status(_a: &Args, _r: &Value) -> Option<String> {
    Some("pgrdf_graphs — the graph table with engine freshness".into())
}

pub(crate) fn next_graphs(_a: &Args, _r: &Value) -> Option<String> {
    Some("pgrdf_backup list — same table, plus what is saved and how long ago".into())
}

pub(crate) fn next_backup(_a: &Args, r: &Value) -> Option<String> {
    if let Some(t) = r.get("totals").filter(|v| truthy(v)) {
        let (covered, with) = (js_number(t.get("covered")), js_number(t.get("with_data")));
        return Some(if covered < with {
            format!(
                "pgrdf_backup run — {} triples across {} graphs uncovered",
                num_opt(t.get("uncovered_asserted")),
                super::common::js_num(with - covered)
            )
        } else {
            "pgrdf_backup versions iri=<graph> — every stamp held for one graph".to_string()
        });
    }
    if let Some(big) = r
        .get("written")
        .and_then(Value::as_array)
        .and_then(|w| w.last())
    {
        return Some(format!(
            "pgrdf_backup restore iri={} stamp={} space=v1 — lands beside it, never over it",
            tpl(big.get("iri")),
            tpl(big.get("stamp"))
        ));
    }
    if let Some(first) = r
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|v| v.first())
    {
        return Some(format!(
            "pgrdf_backup restore iri={} stamp={} space=v1",
            tpl(r.get("iri")),
            tpl(first.get("stamp"))
        ));
    }
    if truthy_opt(r.get("target_iri")) {
        return Some(format!(
            "pgrdf_profile iri={} — compare cardinality against the source",
            tpl(r.get("target_iri"))
        ));
    }
    None
}

pub(crate) fn next_query(_a: &Args, r: &Value) -> Option<String> {
    let t = at(r, &["last_call_stats", "path_depth_truncations"])
        .filter(|v| truthy(v))
        .map_or(0.0, |v| js_number(Some(v)));
    (t != 0.0 && !t.is_nan()).then(|| {
        "pgrdf_query complete=true — turn silent truncation into a typed 54000 refusal".into()
    })
}

pub(crate) fn next_import(_a: &Args, r: &Value) -> Option<String> {
    r.get("next").filter(|v| truthy(v)).map(|n| {
        format!(
            "{} iri=<graph> — the lifecycle step this dirtied",
            tpl(Some(n))
        )
    })
}

pub(crate) fn next_validate(_a: &Args, r: &Value) -> Option<String> {
    (r.get("verdict").and_then(Value::as_str) == Some("VACUOUS"))
        .then(|| "pgrdf_profile iri=<graph> — nothing was targeted; check term positions".into())
}

pub(crate) fn next_export(_a: &Args, _r: &Value) -> Option<String> {
    Some("pgrdf_backup run iri=<graph> — export, manifest and verify in one call".into())
}
