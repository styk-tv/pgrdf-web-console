//! `/mcp` against pgrdf-mcp. An agent must see the same surface at either door, so the
//! console's tools, their descriptions and schemas, its instructions, the tool list's cache
//! hints and its (absent) prompts and resources are held to pgrdf-mcp's own answers,
//! captured over stdio into `tests/fixtures/pgrdf-mcp-<version>.surface.json`.
//!
//! Offline: no node, no database. To move to a newer pgrdf-mcp, capture its answers into a
//! new fixture, point `FIXTURE` at it, set `PGRDF_MCP_VERSION`, and let this test name every
//! difference.

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::http::app;
use super::http_tests::{bench, options};
use super::mcp::PGRDF_MCP_VERSION;
use crate::core::config::Posture;
use crate::core::gate::{CORE_NAME, CORE_VERSION, Core};
use crate::core::testing::FakeBackend;
use crate::core::toolkit::Toolkit;
use crate::core::toolkit::tests::{env, opening};
use crate::core::toolkit::tools;

const FIXTURE: &str = include_str!("../../tests/fixtures/pgrdf-mcp-0.3.9.surface.json");

/// Where the console differs from pgrdf-mcp on purpose: tool, field, and why. Anything not
/// listed must be equal, and anything listed must really differ (or it comes off the list).
/// A listed field covers its sub-fields too (`inputSchema` covers `inputSchema.properties…`).
const ADAPTED: &[(&str, &str, &str)] = &[
    (
        "pgrdf_reload",
        "description",
        "pgrdf-mcp hot-swaps its Node module in place; a compiled binary cannot, so the text says what this tool does here",
    ),
    (
        "pgrdf_shapes",
        "description",
        "pgrdf-mcp says list traversal refuses through SPARQL; on the engines this console serves, rdf:rest*/rdf:first walks a list (without its order), so the text says that",
    ),
    (
        "pgrdf_validate",
        "description",
        "the console offers the owner a second way: validate as loaded (as_loaded=true), whose answer says whether the derived facts were worked out",
    ),
    (
        "pgrdf_validate",
        "inputSchema",
        "the as_loaded argument (optional, default false: pgrdf-mcp's behaviour)",
    ),
];

/// The door the test server names (`options`).
const DOOR: &str = "test.door";

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("the fixture is JSON")
}

/// The console with all its tools, on a fake engine. Only `pgrdf_reload` is called here; it
/// runs the wrapper's opening reads and nothing else.
fn console() -> Router {
    let b = FakeBackend::new(opening("pgrdf_mcp__bench"));
    let k = Toolkit::new(Arc::new(b), env(Posture::Full), tools::all());
    let mut o = options(&bench());
    o.core = Core::with_toolkit(o.core.config().clone(), Arc::new(bench()), Some(k));
    app(o)
}

/// One JSON-RPC request at `revision`. From 2026-07-28 on a request says its method in a
/// header and its revision, client and capabilities in `_meta`.
async fn rpc(app: &Router, revision: &str, method: &str, params: Value) -> (StatusCode, Value) {
    let mut params = params;
    let mut req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    if method != "initialize" {
        req = req.header("mcp-protocol-version", revision);
    }
    if revision >= "2026-07-28" {
        req = req.header("mcp-method", method);
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": revision,
            "io.modelcontextprotocol/clientInfo": {"name": "surface-test", "version": "0"},
            "io.modelcontextprotocol/clientCapabilities": {},
        });
    }
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // A JSON answer, or the last data line of an event stream.
    let json_text = text
        .lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .map(str::trim)
        .rfind(|l| l.starts_with('{'))
        .map_or(text.clone(), str::to_string);
    let j = serde_json::from_str(&json_text).unwrap_or_else(|e| panic!("not JSON ({e}): {text}"));
    (status, j)
}

async fn initialize(app: &Router) -> Value {
    let (status, j) = rpc(
        app,
        "2025-11-25",
        "initialize",
        json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "surface-test", "version": "0"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{j}");
    j["result"].clone()
}

async fn tools_list(app: &Router, revision: &str) -> Value {
    let (status, j) = rpc(app, revision, "tools/list", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{j}");
    j["result"].clone()
}

fn adapted(tool: &str, field: &str) -> bool {
    ADAPTED.iter().any(|(t, f, _)| {
        *t == tool
            && field
                .strip_prefix(f)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(['.', ' ']))
    })
}

/// Every place one tool differs from pgrdf-mcp's, as `tool.field: pgrdf-mcp … / console …`.
fn tool_drift(name: &str, theirs: &Value, ours: &Value, drift: &mut Vec<String>) {
    let mut differs = |field: &str, a: &Value, b: &Value| {
        if a != b && !adapted(name, field) {
            drift.push(format!(
                "{name}.{field}\n    pgrdf-mcp {PGRDF_MCP_VERSION}: {a}\n    console:         {b}"
            ));
        }
    };
    let keys = |v: &Value| -> Value {
        json!(v.as_object().map(|m| m.keys().cloned().collect::<Vec<_>>()))
    };
    differs("(fields)", &keys(theirs), &keys(ours));
    differs("description", &theirs["description"], &ours["description"]);
    let (ts, os) = (&theirs["inputSchema"], &ours["inputSchema"]);
    differs("inputSchema (fields)", &keys(ts), &keys(os));
    for f in ["type", "required", "additionalProperties"] {
        differs(&format!("inputSchema.{f}"), &ts[f], &os[f]);
    }
    differs(
        "inputSchema.properties (names, in order)",
        &keys(&ts["properties"]),
        &keys(&os["properties"]),
    );
    if let Some(props) = ts["properties"].as_object() {
        for (arg, theirs) in props {
            let ours = &os["properties"][arg];
            if ours.is_null() {
                continue; // named above
            }
            differs(&format!("inputSchema.properties.{arg}"), theirs, ours);
        }
    }
}

#[tokio::test]
async fn the_tools_are_pgrdf_mcps_names_descriptions_and_schemas_in_its_order() {
    let reference = fixture();
    assert_eq!(
        reference["serverInfo"]["version"],
        json!(PGRDF_MCP_VERSION),
        "the fixture and PGRDF_MCP_VERSION name different pgrdf-mcp releases"
    );
    let theirs = reference["tools"]
        .as_array()
        .expect("the fixture lists tools");
    let ours = tools_list(&console(), "2025-11-25").await;
    let ours = ours["tools"].as_array().expect("tools/list lists tools");

    let names = |l: &[Value]| -> Vec<String> {
        l.iter()
            .map(|t| t["name"].as_str().unwrap_or_default().to_string())
            .collect()
    };
    let (their_names, our_names) = (names(theirs), names(ours));
    let missing: Vec<&String> = their_names
        .iter()
        .filter(|n| !our_names.contains(n))
        .collect();
    let extra: Vec<&String> = our_names
        .iter()
        .filter(|n| !their_names.contains(n))
        .collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "the tool set drifted from pgrdf-mcp {PGRDF_MCP_VERSION}: missing {missing:?}, not in pgrdf-mcp {extra:?}"
    );
    assert_eq!(
        our_names, their_names,
        "the tools are pgrdf-mcp {PGRDF_MCP_VERSION}'s, but in another order"
    );

    let mut drift = vec![];
    for (theirs, ours) in theirs.iter().zip(ours) {
        tool_drift(theirs["name"].as_str().unwrap(), theirs, ours, &mut drift);
    }
    assert!(
        drift.is_empty(),
        "/mcp drifted from pgrdf-mcp {PGRDF_MCP_VERSION} in {} place(s) (fix the tool, or list a deliberate difference in ADAPTED with its reason):\n  {}",
        drift.len(),
        drift.join("\n  ")
    );

    // An exemption that no longer differs is stale.
    for (tool, field, why) in ADAPTED {
        let field_of = |l: &[Value]| {
            l.iter()
                .find(|t| t["name"] == json!(tool))
                .map(|t| t[*field].clone())
                .unwrap_or(Value::Null)
        };
        assert_ne!(
            field_of(theirs),
            field_of(ours),
            "{tool}.{field} is listed in ADAPTED ({why}) but now equals pgrdf-mcp's: take it off the list"
        );
    }
}

#[tokio::test]
async fn the_instructions_are_pgrdf_mcps_under_this_servers_name_with_its_door() {
    let reference = fixture();
    let theirs = reference["instructions"].as_str().unwrap();
    // The only changes: this server's name and version for pgrdf-mcp's, and after the
    // contract, the door served and the pgrdf-mcp release matched.
    let (their_name, our_name) = (
        format!("pgrdf-mcp {PGRDF_MCP_VERSION} — "),
        format!("{CORE_NAME} {CORE_VERSION} — "),
    );
    let (their_contract, our_contract) = (
        "under the door contract. ",
        format!(
            "under the door contract, served for door {DOOR}; its tools match pgrdf-mcp {PGRDF_MCP_VERSION}. "
        ),
    );
    assert!(
        theirs.starts_with(&their_name) && theirs.contains(their_contract),
        "pgrdf-mcp's instructions no longer read as this test expects; restate the two changes:\n{theirs}"
    );
    let expected =
        theirs
            .replacen(&their_name, &our_name, 1)
            .replacen(their_contract, &our_contract, 1);

    let app = console();
    let init = initialize(&app).await;
    assert_eq!(
        init["instructions"].as_str(),
        Some(expected.as_str()),
        "initialize's instructions drifted from pgrdf-mcp {PGRDF_MCP_VERSION}'s"
    );
    let (_, discover) = rpc(&app, "2026-07-28", "server/discover", json!({})).await;
    assert_eq!(
        discover["result"]["instructions"].as_str(),
        Some(expected.as_str()),
        "server/discover's instructions drifted from pgrdf-mcp {PGRDF_MCP_VERSION}'s: {discover}"
    );
    // The name is this server's own; the version it reports is its own too.
    assert_eq!(
        init["serverInfo"],
        json!({"name": CORE_NAME, "version": CORE_VERSION})
    );
}

#[tokio::test]
async fn it_offers_tools_only_as_pgrdf_mcp_does_no_prompts_and_no_resources() {
    let reference = fixture();
    let app = console();
    let init = initialize(&app).await;
    assert_eq!(
        init["capabilities"], reference["capabilities"],
        "the capabilities drifted from pgrdf-mcp {PGRDF_MCP_VERSION}'s"
    );
    for (method, theirs) in [
        ("prompts/list", &reference["prompts"]),
        ("resources/list", &reference["resources"]),
    ] {
        let (_, j) = rpc(&app, "2025-11-25", method, json!({})).await;
        assert_eq!(
            j["error"]["code"], theirs["error"]["code"],
            "pgrdf-mcp {PGRDF_MCP_VERSION} answers {method} with {theirs}; the console with {j}"
        );
    }
}

#[tokio::test]
async fn the_tool_list_carries_pgrdf_mcps_cache_hints_to_a_client_that_reads_them() {
    let reference = fixture();
    let list = tools_list(&console(), "2026-07-28").await;
    assert_eq!(
        list["ttlMs"], reference["toolsListCache"]["ttlMs"],
        "{list}"
    );
    assert_eq!(
        list["cacheScope"], reference["toolsListCache"]["cacheScope"],
        "{list}"
    );
    // An older client never had them, and rmcp leaves them out.
    let old = tools_list(&console(), "2025-11-25").await;
    assert!(old.get("ttlMs").is_none(), "{old}");
}

async fn call(app: &Router, name: &str, args: Value) -> Value {
    let (status, j) = rpc(
        app,
        "2025-11-25",
        "tools/call",
        json!({"name": name, "arguments": args}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{j}");
    j["result"].clone()
}

#[tokio::test]
async fn a_tool_it_does_not_list_gets_pgrdf_mcps_answer_and_short_names_are_not_tools() {
    let app = console();
    for name in ["pgrdf_nope", "query"] {
        let r = call(&app, name, json!({})).await;
        assert_eq!(
            r,
            json!({"content": [{"type": "text", "text": format!("unknown tool '{name}' — call tools/list")}], "isError": true}),
        );
    }
}

#[tokio::test]
async fn reload_refuses_with_the_reload_check_and_takes_no_budget() {
    let app = console();
    let r = call(&app, "pgrdf_reload", json!({})).await;
    assert_eq!(r["isError"], json!(true), "{r}");
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(
        text.starts_with("REFUSED       policy · reload check\npgrdf-web-console 0.4.0-test is one compiled binary"),
        "{text}"
    );
    let doc: Value = serde_json::from_str(r["content"][1]["text"].as_str().unwrap()).unwrap();
    assert_eq!(doc["policy"], json!("reload check"));

    // Turned away before it ran, a call reads as every refusal of pgrdf-mcp's does.
    let r = call(&app, "pgrdf_reload", json!({"timeout_s": "5"})).await;
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(
        text.starts_with(
            "REFUSED       policy · invalid argument\nreload has no argument 'timeout_s'\n"
        ),
        "{text}"
    );
}
