//! `/mcp`: the official MCP SDK (rmcp) serves the wire; the console serves the tools.
//!
//! rmcp owns version negotiation, `initialize` (and its absence in 2026-07-28), the
//! `Accept` rules, SSE framing and cancel on disconnect. Tools are reached through
//! `Core::call` and nothing else, so an agent here and a person in the UI get the same
//! outcome for the same call, and both show in one call registry.
//!
//! The server is stateless, so a `notifications/cancelled` arrives on a request of its own
//! and rmcp cannot match it to the call. The console keeps its own in-flight registry for
//! that: a cancel stops the call with that request id when exactly one call in flight has it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use rmcp::ErrorData;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    Annotations, CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock,
    Implementation, ListToolsResult, PaginatedRequestParams, ProgressNotificationParam, Role,
    ServerCapabilities, ServerConfig, TextContent, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

use super::api::routes::Api;
use crate::core::gate::{CORE_NAME, CORE_VERSION};
use crate::core::outcome::Outcome;
use crate::core::toolkit::call::Progress;

type InFlight = Arc<Mutex<HashMap<String, Vec<(u64, CancellationToken)>>>>;

#[derive(Clone)]
pub struct ConsoleMcp {
    api: Arc<Api>,
    in_flight: InFlight,
}

fn user_text(text: String) -> ContentBlock {
    ContentBlock::Text(
        TextContent::new(text).with_annotations(
            Annotations::default()
                .with_audience(vec![Role::User])
                .with_priority(1.0),
        ),
    )
}

fn agent_doc(doc: &Value) -> ContentBlock {
    ContentBlock::Text(
        TextContent::new(serde_json::to_string_pretty(doc).unwrap_or_default()).with_annotations(
            Annotations::default()
                .with_audience(vec![Role::Assistant])
                .with_priority(0.3),
        ),
    )
}

/// The two text blocks of a tool result: the plain text for a person, the document for the agent.
pub fn tool_result(o: &Outcome<Value>) -> CallToolResult {
    match o {
        Outcome::Result { data, text, .. } => {
            let mut content = vec![];
            if let Some(t) = text {
                content.push(user_text(t.clone()));
            }
            content.push(agent_doc(data));
            CallToolResult::success(content)
        }
        Outcome::Refusal(r) => {
            let mut doc = json!({"ok": false, "refused": true, "outcome": "refusal"});
            if let Some(p) = &r.policy {
                doc["policy"] = json!(p);
            }
            if let Some(s) = &r.sqlstate {
                doc["sqlstate"] = json!(s);
            }
            if let Some(c) = &r.class {
                doc["class"] = json!(c);
            }
            doc["error"] = json!(r.message);
            if let Some(c) = &r.cure {
                doc["hint"] = json!(c);
            }
            if let Some(d) = &r.detail {
                doc["detail"] = json!(d);
            }
            CallToolResult::error(vec![user_text(format!("{}\n\n", r.text)), agent_doc(&doc)])
        }
        Outcome::Fault(f) => {
            let mut doc = json!({"ok": false, "fault": true, "outcome": "fault"});
            if let Some(s) = &f.sqlstate {
                doc["sqlstate"] = json!(s);
            }
            doc["error"] = json!(f.message);
            if let Some(h) = &f.hint {
                doc["hint"] = json!(h);
            }
            if let Some(d) = &f.detail {
                doc["detail"] = json!(d);
            }
            CallToolResult::error(vec![user_text(format!("{}\n\n", f.text)), agent_doc(&doc)])
        }
    }
}

impl ConsoleMcp {
    pub fn new(api: Arc<Api>) -> Self {
        Self {
            api,
            in_flight: InFlight::default(),
        }
    }

    fn instructions(&self) -> String {
        format!(
            "{CORE_NAME} {CORE_VERSION}: the pgRDF stable surface under the door contract, served for door {}. Order: import → materialize → validate → checkpoint. Refusals are typed (SQLSTATE and cure); faults are never judgments; empty is an answer.",
            self.api.door()
        )
    }

    fn tools(&self) -> Vec<Tool> {
        self.api
            .core()
            .capabilities()
            .into_iter()
            .map(|c| {
                let props: Map<String, Value> =
                    c.args.iter().map(|a| (a.name.clone(), json!({"type": "string", "description": a.description}))).collect();
                let required: Vec<&str> = c.args.iter().filter(|a| a.required).map(|a| a.name.as_str()).collect();
                let schema = json!({"type": "object", "properties": props, "required": required, "additionalProperties": false});
                let Value::Object(schema) = schema else { unreachable!() };
                Tool::new(c.tool, c.description, Arc::new(schema))
            })
            .collect()
    }
}

impl ServerHandler for ConsoleMcp {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(CORE_NAME, CORE_VERSION))
            .with_instructions(self.instructions())
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult {
            tools: self.tools(),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let name = request.name.to_string();
        let who = context
            .extensions
            .get::<axum::http::request::Parts>()
            .and_then(|p| p.extensions.get::<crate::server::auth::Who>())
            .map(|w| w.sub.clone());
        let args = request.arguments.unwrap_or_default();
        let cap = self
            .api
            .core()
            .capabilities()
            .into_iter()
            .find(|c| c.name == name || c.tool == name);
        let (n, _id, token) = self.api.calls.start(
            cap.as_ref().map_or(name.as_str(), |c| c.name.as_str()),
            cap.as_ref().map(|c| c.budget_s),
            "mcp",
            who,
        );

        // Either way of cancelling reaches the same token: rmcp's (the client went away)
        // and the registry's (a cancel notification for this request id).
        let request_id = context.id.to_string();
        if let Ok(mut m) = self.in_flight.lock() {
            m.entry(request_id.clone())
                .or_default()
                .push((n, token.clone()));
        }
        let link = {
            let (from, to) = (context.ct.clone(), token.clone());
            tokio::spawn(async move {
                tokio::select! {
                    _ = from.cancelled() => to.cancel(),
                    _ = to.cancelled() => {}
                }
            })
        };
        // A caller that sent a progress token hears each step the tool reports, in order.
        let mut forwarder = None;
        let progress: Option<Progress> = context.meta.get_progress_token().map(|token| {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(f64, Option<f64>, String)>();
            let peer = context.peer.clone();
            forwarder = Some(tokio::spawn(async move {
                while let Some((step, total, message)) = rx.recv().await {
                    let mut p = ProgressNotificationParam::new(token.clone(), step);
                    if let Some(t) = total {
                        p = p.with_total(t);
                    }
                    p.message = Some(message);
                    let _ = peer.notify_progress(p).await;
                }
            }));
            Arc::new(move |step, total, message| {
                let _ = tx.send((step, total, message));
            }) as Progress
        });
        // The call runs in a task of its own: dropping this future (the client left) must not
        // drop the statement half way, it must cancel it.
        let (api, t) = (self.api.clone(), token.clone());
        let task = tokio::spawn(async move {
            let outcome = api.core().call_with(&name, &args, &t, progress).await;
            api.calls.finish(n, outcome.clone());
            outcome
        });
        let guard = token.clone().drop_guard();
        let outcome = task.await;
        guard.disarm();
        // Every step reaches the caller before the result does. The sender went with the
        // call, so the forwarder ends once it has sent what is queued.
        if let Some(f) = forwarder {
            let _ = f.await;
        }
        link.abort();
        if let Ok(mut m) = self.in_flight.lock()
            && let Some(list) = m.get_mut(&request_id)
        {
            list.retain(|(serial, _)| *serial != n);
            if list.is_empty() {
                m.remove(&request_id);
            }
        }
        match outcome {
            Ok(o) => Ok(CallToolResponse::Complete(tool_result(&o))),
            Err(_) => Err(ErrorData::internal_error(
                "the server failed to answer",
                None,
            )),
        }
    }
}

#[derive(Clone)]
struct Front {
    service: StreamableHttpService<ConsoleMcp, NeverSessionManager>,
    in_flight: InFlight,
}

/// The most one MCP message may hold.
const MCP_BODY_CEILING: usize = 4 * 1024 * 1024;

/// In front of rmcp: a `notifications/cancelled` stops the call in flight with that request
/// id when exactly one has it (two callers with one id: neither is guessed at). rmcp's
/// stateless mode ignores notifications, so this is the only place one can be honoured.
/// Every message, this one included, then goes on to rmcp unchanged.
async fn front(State(f): State<Front>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, MCP_BODY_CEILING).await {
        Ok(b) => b,
        Err(_) => {
            let mut res = Response::new(axum::body::Body::from(
                "the request body is larger than this server takes",
            ));
            *res.status_mut() = StatusCode::PAYLOAD_TOO_LARGE;
            return res;
        }
    };
    if let Ok(msg) = serde_json::from_slice::<Value>(&bytes)
        && msg.get("id").is_none_or(Value::is_null)
        && msg.get("method").and_then(Value::as_str) == Some("notifications/cancelled")
        && let Some(id) = msg.pointer("/params/requestId").map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        && let Ok(m) = f.in_flight.lock()
        && let Some(list) = m.get(&id)
        && list.len() == 1
    {
        list[0].1.cancel();
    }
    let req = Request::from_parts(parts, axum::body::Body::from(bytes));
    match f.service.oneshot(req).await {
        Ok(res) => res.into_response(),
        Err(never) => match never {},
    }
}

/// `/mcp`. Host checks are the front layer's; rmcp keeps its own as a second fence.
pub fn router<S: Clone + Send + Sync + 'static>(
    api: Arc<Api>,
    allowed_hosts: Vec<String>,
) -> Router<S> {
    let mcp = ConsoleMcp::new(api);
    let in_flight = mcp.in_flight.clone();
    let mut hosts: Vec<String> = vec!["localhost".into(), "127.0.0.1".into(), "::1".into()];
    hosts.extend(allowed_hosts);
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(hosts);
    let service = StreamableHttpService::new(
        move || Ok(mcp.clone()),
        Arc::new(NeverSessionManager::default()),
        config,
    );
    Router::new()
        .route("/mcp", any(front))
        .with_state(Front { service, in_flight })
}
