//! What every tool shares: JavaScript-compatible value handling (the replies must equal
//! pgrdf-mcp's), the emissions (every statement the tools send), the engine identity and
//! stable surface, the engine memory guard, and the wrapper a tool runs another tool in.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::super::call::{Args, BUDGET_LONG_S, Call, CallRecord, Surface};
use super::super::text::{as_number, js_string, num_f};
use super::super::{assert_bench, bench_check, overrun};
use crate::core::outcome::{DbError, Failure, PolicyRefusal};

pub(crate) type Run = for<'a> fn(&'a mut Call, &'a Args) -> BoxFuture<'a, Result<Value, Failure>>;

/// A tool body (an async fn of a call and its arguments) as the toolkit's `RunFn`.
macro_rules! tool {
    ($name:ident, $body:ident) => {
        pub(crate) fn $name<'a>(
            c: &'a mut Call,
            a: &'a Args,
        ) -> ::futures::future::BoxFuture<'a, Result<Value, Failure>> {
            Box::pin($body(c, a))
        }
    };
}
pub(crate) use tool;

// ── JavaScript values, as pgrdf-mcp computed them ────────────────────────────

/// An argument as given.
pub(crate) fn arg<'a>(a: &'a Args, k: &str) -> Option<&'a str> {
    a.get(k).map(String::as_str)
}

/// An argument that JS would find truthy: present and not empty.
pub(crate) fn given<'a>(a: &'a Args, k: &str) -> Option<&'a str> {
    arg(a, k).filter(|s| !s.is_empty())
}

/// `x === true || x === 'true'` on a text argument.
pub(crate) fn flag(a: &Args, k: &str) -> bool {
    arg(a, k) == Some("true")
}

/// `${a.k}`: the text, or `undefined` when it was not passed.
pub(crate) fn tpl_arg(a: &Args, k: &str) -> String {
    arg(a, k).unwrap_or("undefined").to_string()
}

/// `${v}` for a value that may be undefined (`None`).
pub(crate) fn tpl(v: Option<&Value>) -> String {
    v.map(js_string).unwrap_or_else(|| "undefined".into())
}

/// JS truthiness.
pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Truthiness of a value that may be undefined.
pub(crate) fn truthy_opt(v: Option<&Value>) -> bool {
    v.is_some_and(truthy)
}

/// `v?.a?.b`: None when any step is missing or not an object.
pub(crate) fn at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for k in path {
        cur = cur.as_object()?.get(*k)?;
    }
    Some(cur)
}

/// `x ?? …`: None for null as well as undefined.
pub(crate) fn defined(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null())
}

/// JS `Number(v)` for a value that may be undefined (`Number(undefined)` is NaN).
pub(crate) fn js_number(v: Option<&Value>) -> f64 {
    v.map(as_number).unwrap_or(f64::NAN)
}

/// A JS number as JSON writes it: integral values without a fraction, NaN as null.
pub(crate) fn jnum(n: f64) -> Value {
    if !n.is_finite() {
        return Value::Null;
    }
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        return json!(n as i64);
    }
    serde_json::Number::from_f64(n)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

/// JS `String(n)` for a number.
pub(crate) fn js_num(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        js_string(&jnum(n))
    }
}

/// `Number(v).toLocaleString('en-US')` for a value that may be undefined.
pub(crate) fn num_opt(v: Option<&Value>) -> String {
    num_f(js_number(v))
}

/// `Number.isInteger(n)`.
pub(crate) fn is_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

/// JS `a === b` for two JSON values: numbers by value, everything else as JSON.
pub(crate) fn js_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// JS `typeof` for a JSON value.
pub(crate) fn js_typeof(v: &Value) -> &'static str {
    match v {
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        _ => "object",
    }
}

/// Inserts the key only when the value is defined: JSON.stringify drops undefined.
pub(crate) fn put(m: &mut Map<String, Value>, k: &str, v: Option<Value>) {
    if let Some(v) = v {
        m.insert(k.to_string(), v);
    }
}

/// The map of an object value (an empty one for anything else).
pub(crate) fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// `x.k` where `x` may be null or undefined: JS throws a TypeError, which ends the call as
/// a fault with that message.
pub(crate) fn prop<'a>(v: Option<&'a Value>, k: &str) -> Result<Option<&'a Value>, Failure> {
    match v {
        None => Err(fault(format!(
            "Cannot read properties of undefined (reading '{k}')"
        ))),
        Some(Value::Null) => Err(fault(format!(
            "Cannot read properties of null (reading '{k}')"
        ))),
        Some(Value::Object(m)) => Ok(m.get(k)),
        Some(_) => Ok(None),
    }
}

/// String comparison as JS `<` makes it: by UTF-16 code unit.
pub(crate) fn js_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The first `n` UTF-16 code units of a string, as JS `slice(0, n)` cuts it.
pub(crate) fn js_slice(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for ch in s.chars() {
        units += ch.len_utf16();
        if units > n {
            break;
        }
        out.push(ch);
    }
    out
}

/// The CLDR root collation order of the ASCII characters that carry a primary weight
/// (whitespace, punctuation, symbols, currency, digits); letters follow, `a` and `A` equal
/// at the primary level. Other control characters are ignorable.
const COLLATION_ORDER: &str = "\t\n\u{b}\u{c}\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";

fn collation_key(c: char) -> Option<(u32, u8)> {
    if let Some(i) = COLLATION_ORDER.find(c) {
        return Some((i as u32, 0));
    }
    if c.is_ascii_alphabetic() {
        let base = 100 + (c.to_ascii_lowercase() as u32 - 'a' as u32);
        return Some((base, u8::from(c.is_ascii_uppercase())));
    }
    if c.is_ascii() {
        return None;
    }
    Some((1000 + c as u32, 0))
}

/// `a.localeCompare(b)` as Node computes it for ASCII text (ICU, root collation): primary
/// weights first (punctuation before digits before letters, case ignored), then case
/// (lower before upper). Text outside ASCII is placed after the letters, by code point.
pub(crate) fn locale_cmp(a: &str, b: &str) -> Ordering {
    let ka: Vec<(u32, u8)> = a.chars().filter_map(collation_key).collect();
    let kb: Vec<(u32, u8)> = b.chars().filter_map(collation_key).collect();
    let primary = ka.iter().map(|k| k.0).cmp(kb.iter().map(|k| k.0));
    if primary != Ordering::Equal {
        return primary;
    }
    ka.iter().map(|k| k.1).cmp(kb.iter().map(|k| k.1))
}

/// `String(iri).replace(/^urn:/, '')`.
pub(crate) fn no_urn(s: &str) -> String {
    s.strip_prefix("urn:").unwrap_or(s).to_string()
}

/// `String(e?.message || e).split('\n')[0]`.
pub(crate) fn first_line(s: &str) -> String {
    s.split('\n').next().unwrap_or_default().to_string()
}

pub(crate) fn message_of(f: &Failure) -> String {
    match f {
        Failure::Policy(p) => p.message.clone(),
        Failure::Db(d) => d.message.clone(),
    }
}

/// A failure that reached no verdict and carries no SQLSTATE (a fault).
pub(crate) fn fault(message: impl Into<String>) -> Failure {
    Failure::Db(DbError {
        code: None,
        message: message.into(),
        ..Default::default()
    })
}

/// `new Date().toISOString()`.
pub(crate) fn iso_now() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// `createHash('sha256').update(x).digest('hex')`.
pub(crate) fn sha_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The message Node gives a failed file system call, so a fault reads the same.
pub(crate) fn fs_error(e: &std::io::Error, syscall: &str, path: &str) -> Failure {
    use std::io::ErrorKind as K;
    let (code, text) = match e.kind() {
        K::NotFound => ("ENOENT", "no such file or directory"),
        K::PermissionDenied => ("EACCES", "permission denied"),
        K::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        K::NotADirectory => ("ENOTDIR", "not a directory"),
        K::AlreadyExists => ("EEXIST", "file already exists"),
        _ => return fault(format!("{e}, {syscall} '{path}'")),
    };
    fault(format!("{code}: {text}, {syscall} '{path}'"))
}

// ── HTTPS sources ────────────────────────────────────────────────────────────

pub(crate) enum Fetched {
    Body(Vec<u8>),
    /// The server answered, but not with 2xx.
    Status(u16),
}

/// One GET, bounded by `timeout`, as pgrdf-mcp's `fetch(url, { signal: AbortSignal.timeout })`.
/// A failure reads as Node's did. A cancelled call stops waiting at once.
pub(crate) async fn fetch(
    cancel: &tokio_util::sync::CancellationToken,
    url: &str,
    timeout: Duration,
) -> Result<Fetched, Failure> {
    let failed = |e: reqwest::Error| {
        fault(if e.is_timeout() {
            "The operation was aborted due to timeout"
        } else {
            "fetch failed"
        })
    };
    let get = async {
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .build()
            .map_err(failed)?;
        let r = client.get(url).send().await.map_err(failed)?;
        if !r.status().is_success() {
            return Ok(Fetched::Status(r.status().as_u16()));
        }
        Ok(Fetched::Body(r.bytes().await.map_err(failed)?.to_vec()))
    };
    tokio::select! {
        r = get => r,
        _ = cancel.cancelled() => Err(fault("fetch cancelled by the caller")),
    }
}

// ── U+0000 (pgRDF N1) ────────────────────────────────────────────────────────

/// The first U+0000 in a source, raw or escaped (an odd run of backslashes, then
/// `u0000` or `U00000000`): what it is and its line.
pub(crate) fn find_nul(text: &str) -> Option<(&'static str, usize)> {
    let raw = text.find('\0');
    let bytes = text.as_bytes();
    let mut esc = None;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i] == b'\\' {
            i += 1;
        }
        let run = i - start;
        let rest = &text[i..];
        if run % 2 == 1 && (rest.starts_with("u0000") || rest.starts_with("U00000000")) {
            esc = Some(i - 1);
            break;
        }
    }
    let at = match (raw, esc) {
        (None, None) => return None,
        (Some(r), None) => r,
        (None, Some(e)) => e,
        (Some(r), Some(e)) => r.min(e),
    };
    let kind = if Some(at) == raw {
        "a raw U+0000 byte"
    } else {
        "the escape \\u0000"
    };
    Some((kind, text[..at].matches('\n').count() + 1))
}

pub(crate) fn nul_warning(n: usize) -> String {
    format!(
        "{n} line(s) hold U+0000. The bytes match the engine's digest, but PostgreSQL text cannot hold U+0000, so this file will not import cleanly (pgRDF N1). Cure: reload the graph from a corrected source."
    )
}

// ── tools inside tools ───────────────────────────────────────────────────────

/// Runs another tool from inside this one, as pgrdf-mcp did by calling its wrapped
/// `TOOLS.x.run`: a fresh call record with that tool's default budget (every tool run this
/// way is a write, so the long one), the bench assertion, the door stamped on the reply.
///
/// pgrdf-mcp cleared its call record when the inner tool ended, so the outer tool's later
/// statements carried no budget of ours. They still carry none here, but the record stays,
/// so a cancel still reports what had committed (pgrdf-mcp kept its last record for that).
pub(crate) async fn nested(
    c: &mut Call,
    name: &str,
    run: Run,
    args: &Args,
) -> Result<Value, Failure> {
    let outer = c.record.take();
    c.record = Some(CallRecord {
        verb: name.to_string(),
        budget_s: BUDGET_LONG_S,
        budget_ms: (BUDGET_LONG_S * 1000.0) as u64,
        deadline: Instant::now() + Duration::from_secs_f64(BUDGET_LONG_S),
        source: "default",
        done: 0,
        writes: true,
        role_capped: false,
    });
    let r = async {
        bench_check(c).await?;
        assert_bench(c, name)?;
        let r = run(c, args).await;
        c.report(format!("{name} finished"));
        r
    }
    .await;
    match r {
        Ok(mut v) => {
            if let Value::Object(m) = &mut v {
                m.insert("_door".into(), json!(c.env.door));
            }
            let inner = c.record.take();
            c.record = outer.map(|mut o| {
                o.budget_ms = 0;
                o.done += inner.as_ref().map_or(0, |i| i.done);
                o.writes = true;
                o
            });
            Ok(v)
        }
        // The inner record stays: what the cancel or overrun report is about the inner call.
        Err(e) => Err(overrun(e, c)),
    }
}

/// The arguments of a nested call: only the ones that are defined.
pub(crate) fn args_of(pairs: &[(&str, Option<&str>)]) -> Args {
    pairs
        .iter()
        .filter_map(|(k, v)| v.map(|v| (k.to_string(), v.to_string())))
        .collect()
}

// ── the engine's identity and surface ────────────────────────────────────────

const IDENTITY: &str =
    "select json_build_object('version', pgrdf.version(), 'build_id', pgrdf.build_id(),
    'extversion', (select extversion from pg_extension where extname='pgrdf'),
    'backend', pg_backend_pid(), 'postmaster_start', pg_postmaster_start_time());";

/// The identity triple, read live every time: version, build_id, extversion, whether it
/// is citable, and the connection it was read on.
pub(crate) async fn identity(c: &mut Call) -> Result<Value, Failure> {
    bench_check(c).await?;
    let r = obj(c.q(IDENTITY, &[]).await?);
    let mut out = Map::new();
    for (k, v) in &r {
        if k != "backend" && k != "postmaster_start" {
            out.insert(k.clone(), v.clone());
        }
    }
    let version = tpl(out.get("version"));
    let citable = out.get("build_id") == Some(&Value::String(format!("v{version}")))
        && out.get("extversion") == out.get("version");
    out.insert("citable".into(), json!(citable));
    if !citable {
        let b = tpl(out.get("build_id"));
        out.insert(
            "not_citable".into(),
            json!(if b.contains("dirty") || b.contains("unknown") {
                "workstation build (build_id self-confesses)"
            } else {
                "identity triple mismatch"
            }),
        );
    }
    let mut conn = Map::new();
    put(&mut conn, "backend", r.get("backend").cloned());
    put(
        &mut conn,
        "postmaster_start",
        r.get("postmaster_start").cloned(),
    );
    out.insert("connection".into(), Value::Object(conn));
    Ok(Value::Object(out))
}

/// The stable surface, cached for the connection, server start and extension version it
/// was read under.
pub(crate) async fn surface_set(c: &mut Call, eng: &Value) -> Result<Surface, Failure> {
    let key = format!(
        "{}|{}|{}|{}",
        c.env.version,
        tpl(at(eng, &["connection", "backend"])),
        tpl(at(eng, &["connection", "postmaster_start"])),
        tpl(eng.get("extversion"))
    );
    if let Some(s) = c.shared.lock().ok().and_then(|s| s.surface.clone())
        && s.key == key
    {
        return Ok(s);
    }
    let rows = c
        .q(
            "select coalesce(json_agg(name), '[]'::json) from pgrdf.surface() where class = 'stable';",
            &[],
        )
        .await?;
    let list = rows.as_array().cloned().unwrap_or_default();
    let names: HashSet<String> = list.iter().map(js_string).collect();
    let s = Surface {
        key,
        names,
        rows: list.len(),
    };
    if let Ok(mut sh) = c.shared.lock() {
        sh.surface = Some(s.clone());
    }
    Ok(s)
}

// ── emissions: every statement the tools send ────────────────────────────────

/// graph_id() is NULL for an unknown IRI, and a STRICT function passes NULL through
/// silently: every IRI-to-id step is checked here (PL-2).
pub(crate) async fn gid_of(c: &mut Call, iri: &str, must: bool) -> Result<Value, Failure> {
    let gid = c
        .q("select to_json(pgrdf.graph_id(:'iri'));", &[("iri", iri)])
        .await?;
    if gid.is_null() && must {
        return Err(PolicyRefusal::new(
            format!("unknown graph <{iri}> — graph_id() returned NULL, and feeding NULL onward is the silent-refusal bypass (PL-2)"),
            "unknown graph",
        )
        .cure("create it with pgrdf_graph_create, or check the IRI for typos and case — two IRIs differing only in case are two graphs")
        .into());
    }
    Ok(gid)
}

pub(crate) async fn inventory(c: &mut Call) -> Result<Value, Failure> {
    c.q(
        "select coalesce(json_agg(row_to_json(t) order by t.graph_id), '[]'::json) from pgrdf.graph_inventory() t;",
        &[],
    )
    .await
}

pub(crate) async fn inventory_for(c: &mut Call, iri: &str) -> Result<Option<Value>, Failure> {
    let inv = inventory(c).await?;
    Ok(inv.as_array().and_then(|l| {
        l.iter()
            .find(|g| g.get("iri") == Some(&Value::String(iri.to_string())))
            .cloned()
    }))
}

pub(crate) async fn orphans(c: &mut Call) -> Result<Value, Failure> {
    c.q(
        "select coalesce(json_agg(x), '[]'::json) from pgrdf.orphan_partitions() x;",
        &[],
    )
    .await
}

pub(crate) async fn last_call(c: &mut Call) -> Result<Value, Failure> {
    c.q("select pgrdf.last_call_stats();", &[]).await
}

/// The disk guard is temp_file_limit, which only a superuser can set for a role.
pub(crate) async fn temp_guard(c: &mut Call) -> Result<Value, Failure> {
    c.q(
        "select json_build_object('temp_file_limit', current_setting('temp_file_limit'),
  'source', (select source from pg_settings where name = 'temp_file_limit'));",
        &[],
    )
    .await
}

/// May this role create graphs: the engine's own predicates when the surface lists them,
/// otherwise ownership of the quad storage (RESIDUAL-3).
pub(crate) async fn create_cap(c: &mut Call, create: bool, drop: bool) -> Result<Value, Failure> {
    if create {
        let sql = format!(
            "select json_build_object('create', pgrdf.can_create_graphs(){});",
            if drop {
                ", 'drop', pgrdf.can_drop_graphs()"
            } else {
                ""
            }
        );
        return c.q(&sql, &[]).await;
    }
    c.q(
        "select json_build_object('owner', pg_get_userbyid(c.relowner), 'is_owner', pg_has_role(current_user, c.relowner, 'USAGE'))
       from pg_class c where c.oid = to_regclass('pgrdf._pgrdf_quads');",
        &[],
    )
    .await
}

const STREAMING_SINCE: [f64; 3] = [0.0, 6.0, 41.0];

/// An extension version below the floor; an unreadable one counts as old.
pub(crate) fn ver_below(v: &Value, floor: [f64; 3]) -> bool {
    let text = if truthy(v) {
        js_string(v)
    } else {
        String::new()
    };
    let parts: Vec<f64> = text
        .split(['.', '-'])
        .take(3)
        .map(|p| as_number(&Value::String(p.to_string())))
        .collect();
    if parts.len() < 3 || parts.iter().any(|x| !x.is_finite()) {
        return true;
    }
    for i in 0..3 {
        if parts[i] != floor[i] {
            return parts[i] < floor[i];
        }
    }
    false
}

/// The engine's whole-graph functions held the entire graph in backend memory before
/// pgRDF 0.6.41. Past the database's memory one call was OOM-killed and every connection
/// reset, so on an older engine a graph above the guard is refused before it is sent.
pub(crate) async fn assert_digestable(c: &mut Call, gid: &str, what: &str) -> Result<(), Failure> {
    let max = c.env.digest_max;
    if max == 0 {
        return Ok(());
    }
    let ext = c
        .q(
            "select to_json((select extversion from pg_extension where extname = 'pgrdf'));",
            &[],
        )
        .await?;
    if !ver_below(&ext, STREAMING_SINCE) {
        return Ok(());
    }
    let n = as_number(
        &c.q(
            "select coalesce(max(t.asserted), 0) from pgrdf.graph_inventory() t where t.graph_id = :'g'::bigint;",
            &[("g", gid)],
        )
        .await?,
    );
    if n > max as f64 {
        return Err(PolicyRefusal::new(
            format!(
                "graph {gid} holds {} asserted triples, above {} — {what} was not sent. The engine's whole-graph functions (graph_manifest, graph_digest, structural_digest, export_graph) hold the entire graph in backend memory, about 1 GB per million triples (measured). Past the database's memory one call is OOM-killed, and PostgreSQL then resets EVERY connection on this database (measured 2026-11-21 at 11.9M triples).",
                num_f(n),
                num_f(max as f64)
            ),
            "engine memory bound",
        )
        .cure("raise PGRDF_DIGEST_MAX_TRIPLES in this door's registration once the database has the memory (about 1 GB per million triples, plus headroom). The guard is lifted when pgRDF streams these functions")
        .into());
    }
    Ok(())
}

pub(crate) async fn manifest_of(c: &mut Call, gid: &str) -> Result<Value, Failure> {
    assert_digestable(c, gid, "graph_manifest").await?;
    c.q("select pgrdf.graph_manifest(:'g'::bigint);", &[("g", gid)])
        .await
}

pub(crate) async fn integrity_of(c: &mut Call, gid: &str) -> Result<Value, Failure> {
    c.q("select pgrdf.graph_integrity(:'g'::bigint);", &[("g", gid)])
        .await
}

pub(crate) async fn digests_of(c: &mut Call, gid: &str) -> Result<Value, Failure> {
    assert_digestable(c, gid, "graph_digest + structural_digest").await?;
    c.q(
        "select json_build_object('structural', pgrdf.structural_digest(:'g'::bigint), 'identity', pgrdf.graph_digest(:'g'::bigint));",
        &[("g", gid)],
    )
    .await
}

pub(crate) async fn add_graph(c: &mut Call, iri: &str) -> Result<Value, Failure> {
    c.q("select to_json(pgrdf.add_graph(:'iri'));", &[("iri", iri)])
        .await
}

pub(crate) async fn clear_graph(c: &mut Call, iri: &str) -> Result<Value, Failure> {
    c.q(
        "select to_json(pgrdf.clear_graph(:'iri'::text));",
        &[("iri", iri)],
    )
    .await
}

pub(crate) async fn lock_graph(c: &mut Call, gid: &str, reason: &str) -> Result<Value, Failure> {
    c.q(
        "select to_json(pgrdf.lock_graph(:'g'::bigint, :'r'));",
        &[("g", gid), ("r", reason)],
    )
    .await
}

pub(crate) async fn unlock_graph(c: &mut Call, gid: &str, reason: &str) -> Result<Value, Failure> {
    c.q(
        "select to_json(pgrdf.unlock_graph(:'g'::bigint, :'r'));",
        &[("g", gid), ("r", reason)],
    )
    .await
}

pub(crate) async fn materialize_g(
    c: &mut Call,
    gid: &str,
    profile: &str,
) -> Result<Value, Failure> {
    c.q(
        "select to_json(pgrdf.materialize(:'g'::bigint, :'p'));",
        &[("g", gid), ("p", profile)],
    )
    .await
}

pub(crate) async fn validate_g(
    c: &mut Call,
    data: &str,
    shapes: &str,
    mode: &str,
    strict: bool,
) -> Result<Value, Failure> {
    let sql =
        format!("select to_json(pgrdf.validate(:'d'::bigint, :'s'::bigint, :'m', {strict}));");
    c.q(&sql, &[("d", data), ("s", shapes), ("m", mode)]).await
}

/// SPARQL rows ride json_agg; counts in bindings arrive as strings.
pub(crate) async fn sparql_rows(
    c: &mut Call,
    query: &str,
    func: &str,
    cap: f64,
    fail_closed: bool,
) -> Result<Value, Failure> {
    let sql = format!(
        "{}\n     select coalesce(json_agg(r.{func}),'[]'::json) from (select * from pgrdf.{func}(:'q') limit {}) r;",
        if fail_closed {
            "select set_config('pgrdf.on_path_truncation','error', true);"
        } else {
            ""
        },
        js_num(cap)
    );
    c.q(&sql, &[("q", query)]).await
}

/// `sparqlRows(q, { cap })[0] || {}`.
pub(crate) async fn sparql_first(c: &mut Call, query: &str, cap: f64) -> Result<Value, Failure> {
    let rows = sparql_rows(c, query, "sparql", cap, false).await?;
    Ok(rows
        .as_array()
        .and_then(|r| r.first())
        .filter(|v| truthy(v))
        .cloned()
        .unwrap_or_else(|| json!({})))
}

pub(crate) async fn sparql_update(c: &mut Call, update: &str) -> Result<Value, Failure> {
    c.q(
        "select coalesce(json_agg(x),'[]'::json) from pgrdf.sparql(:'q') x;",
        &[("q", update)],
    )
    .await
}

pub(crate) async fn parse_q(c: &mut Call, query: &str) -> Result<Value, Failure> {
    c.q("select to_json(pgrdf.sparql_parse(:'q'));", &[("q", query)])
        .await
}

pub(crate) async fn sql_q(c: &mut Call, query: &str) -> Result<Value, Failure> {
    c.q("select to_json(pgrdf.sparql_sql(:'q'));", &[("q", query)])
        .await
}

pub(crate) async fn parse_content(
    c: &mut Call,
    fmt: &str,
    content: &str,
    gid: &str,
    base: Option<&str>,
    strict: bool,
) -> Result<Value, Failure> {
    if fmt == "turtle" {
        return c
            .q(
                "select to_json(pgrdf.parse_turtle_verbose(:'c', :'g'::bigint, nullif(:'b','')));",
                &[("c", content), ("g", gid), ("b", base.unwrap_or(""))],
            )
            .await;
    }
    let sql = format!(
        "select to_json(pgrdf.{}(:'c', :'g'::bigint, {strict}));",
        if fmt == "nquads" {
            "parse_nquads"
        } else {
            "parse_trig"
        }
    );
    c.q(&sql, &[("c", content), ("g", gid)]).await
}

/// RESIDUAL-1: sh:in RDF lists, the one licensed private reach. rdf:rest*/rdf:first
/// refuses at execution through SPARQL on this engine.
pub(crate) async fn sh_in_lists(c: &mut Call, iri: &str) -> Result<Value, Failure> {
    c.q(
        "
  with t as (select s.lexical_value s, p.lexical_value p, o.lexical_value o, o.term_type ot
    from pgrdf._pgrdf_quads x
    join pgrdf._pgrdf_dictionary s on s.id=x.subject_id
    join pgrdf._pgrdf_dictionary p on p.id=x.predicate_id
    join pgrdf._pgrdf_dictionary o on o.id=x.object_id
    where x.graph_id = pgrdf.graph_id(:'iri')),
  w as (
    with recursive w(head, node, ot, val) as (
      select i.s, i.o, null::smallint, null::text from t i where i.p='http://www.w3.org/ns/shacl#in'
      union all
      select w.head, r.o, f.ot, f.o from w
      join t f on f.s=w.node and f.p='http://www.w3.org/1999/02/22-rdf-syntax-ns#first'
      join t r on r.s=w.node and r.p='http://www.w3.org/1999/02/22-rdf-syntax-ns#rest')
    select * from w)
  select coalesce(json_agg(row_to_json(s)), '[]'::json) from (
    select head, count(*) filter (where ot=1) iri_members, count(*) filter (where ot=3) literal_members
    from w where val is not null group by head) s;",
        &[("iri", iri)],
    )
    .await
}

/// RESIDUAL-2: put_construct_rows, licensed by stable construct()'s own note.
pub(crate) async fn derive_into(
    c: &mut Call,
    construct: &str,
    dst: &str,
) -> Result<Value, Failure> {
    c.q(
        "select to_json(coalesce((select pgrdf.put_construct_rows(array_agg(r), :'g'::bigint)
       from pgrdf.construct(:'q') r), 0));",
        &[("q", construct), ("g", dst)],
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_written_as_js_writes_them() {
        assert_eq!(jnum(90.0), json!(90));
        assert_eq!(jnum(1.5), json!(1.5));
        assert_eq!(jnum(f64::NAN), Value::Null);
        assert_eq!(js_num(500.0), "500");
        assert_eq!(js_num(f64::NAN), "NaN");
        assert_eq!(js_num(2.5), "2.5");
    }

    #[test]
    fn locale_order_puts_punctuation_before_digits_before_letters_and_lower_before_upper() {
        let mut v = vec![
            "urn:b", "urn:a", "urn:A", "urn-x", "urn:1", "Urn:a", "http://x",
        ];
        v.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(
            v,
            vec![
                "http://x", "urn-x", "urn:1", "urn:a", "urn:A", "Urn:a", "urn:b"
            ]
        );
        assert_eq!(
            locale_cmp("onto-model:file:5e3", "onto-model:file:c69"),
            Ordering::Less
        );
    }

    #[test]
    fn a_nul_is_found_raw_or_as_an_odd_escape_with_its_line() {
        assert_eq!(find_nul("a\nb\\u0000"), Some(("the escape \\u0000", 2)));
        assert_eq!(
            find_nul("a\\\\u0000"),
            None,
            "an even run is a backslash, then text"
        );
        assert_eq!(
            find_nul("a\\\\\\U00000000"),
            Some(("the escape \\u0000", 1))
        );
        assert_eq!(find_nul("x\n\n\0"), Some(("a raw U+0000 byte", 3)));
        assert_eq!(find_nul("plain"), None);
    }

    #[test]
    fn an_unreadable_or_old_version_is_below_the_streaming_floor() {
        assert!(ver_below(&json!("0.6.40"), STREAMING_SINCE));
        assert!(!ver_below(&json!("0.6.41"), STREAMING_SINCE));
        assert!(!ver_below(&json!("0.7.0"), STREAMING_SINCE));
        assert!(ver_below(&Value::Null, STREAMING_SINCE));
        assert!(ver_below(&json!("0.6"), STREAMING_SINCE));
    }

    #[test]
    fn js_slice_counts_utf16_units() {
        assert_eq!(js_slice("abcdef", 3), "abc");
        assert_eq!(js_slice("a😀b", 2), "a");
        assert_eq!(js_slice("a😀b", 3), "a😀");
    }
}
