//! The listener: one process, three mounts.
//!   /mcp     the MCP endpoint for agents
//!   /api/…   the JSON API
//!   /        the UI's static files, served as they are
//! The UI shares no code with this server. It is a folder of files that reaches /api/ over HTTP.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::any;
use rust_embed::RustEmbed;

use super::api::agents::{McpOptions, SwitchRule};
use super::api::routes::{Api, handle, refuse};
use crate::core::gate::Core;
use crate::server::auth::{AuthError, OAuth};
use crate::server::settings::Cidr;

/// The built UI (`npm run build` in `web/`). A build without it still starts and says how to
/// make one.
#[derive(RustEmbed)]
#[folder = "../web/dist/"]
#[allow_missing = true]
struct Ui;

/// Served at `/` when there is no built UI.
const NO_UI_PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>pgRDF Console</title></head>\
<body style=\"font-family:ui-monospace,monospace;padding:2rem\"><h1>pgRDF Console</h1>\
<p>The API and <code>/mcp</code> are up, but this build carries no UI.</p>\
<p>Build it with <code>npm ci &amp;&amp; npm run build</code> in <code>web/</code>, then restart, \
or point <code>CONSOLE_UI_DIR</code> at a built folder.</p></body></html>";

pub struct ServerOptions {
    pub core: Arc<Core>,
    /// Host names answered to besides the loopback names, for use behind a local reverse proxy.
    pub allowed_hosts: Vec<String>,
    pub feed_interval_ms: u64,
    /// How often, while somebody listens to events, the engine is asked who is acting.
    pub activity_interval_ms: u64,
    pub shape_auto_max_triples: u64,
    /// Serve the UI from this folder instead of the files built into the binary.
    pub ui_dir: Option<PathBuf>,
    /// None: no login is asked for.
    pub auth: Option<Arc<crate::server::auth::OAuth>>,
    /// Where the console is reached from outside, without a trailing slash.
    pub public_url: String,
    /// `/mcp` is served from the start. It can be switched while the server runs.
    pub mcp_exposed: bool,
    /// With logins on, the scope a token needs to switch `/mcp`. None: nobody may.
    pub mcp_admin_scope: Option<String>,
    /// With logins off, address ranges that may switch `/mcp` besides loopback.
    /// Ignored with logins on.
    pub mcp_switch_from: Vec<Cidr>,
}

const LOOPBACK: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

/// The page may load and call only its own origin.
const PAGE_HEADERS: [(&str, &str); 4] = [
    (
        "content-security-policy",
        "default-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ),
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "no-referrer"),
    ("cache-control", "no-cache"),
];

fn content_type(path: &str) -> &'static str {
    match path
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("txt") | Some("jsx") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// `host:port`, `[::1]:port` or a bare name → the name, lower case.
pub(crate) fn host_name(header: &str) -> String {
    let h = header.trim().to_ascii_lowercase();
    if let Some(rest) = h.strip_prefix('[') {
        return rest.split(']').next().unwrap_or_default().to_string();
    }
    match h.rsplit_once(':') {
        Some((name, _)) => name.to_string(),
        None => h,
    }
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[derive(Clone)]
struct Front {
    allowed: Arc<HashSet<String>>,
    door: String,
    auth: Option<Arc<OAuth>>,
}

/// What needs a login when logins are on: the API (but for health and the login settings)
/// and `/mcp`. The page itself and the metadata stay public, so a person can sign in.
fn needs_login(path: &str) -> bool {
    path == "/mcp"
        || ((path == "/api" || path.starts_with("/api/"))
            && path != "/api/health"
            && path != "/api/auth")
}

/// A page on another site can make a browser call a loopback port under any name it likes.
/// Answering only to our own names is what stops that.
async fn front(State(f): State<Front>, mut req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    if !f.allowed.contains(&host_name(&host)) {
        return refuse(
            StatusCode::FORBIDDEN,
            &f.door,
            "host not allowed",
            &format!("this server does not answer to the host name '{host}'"),
            Some("use a loopback name, or list the name in CONSOLE_ALLOWED_HOSTS"),
        );
    }
    // An agent's request to /mcp may come from this origin or from none (a non-browser
    // client sends no Origin). A page on another site is turned away.
    if req.uri().path() == "/mcp"
        && let Some(origin) = req
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
    {
        let authority = origin
            .split_once("://")
            .map(|(_, rest)| rest.trim_end_matches('/'))
            .unwrap_or("");
        if authority.is_empty() || !authority.eq_ignore_ascii_case(&host) {
            return refuse(
                StatusCode::FORBIDDEN,
                &f.door,
                "origin not allowed",
                &format!("requests from {origin} are not served"),
                None,
            );
        }
    }
    if let Some(oauth) = &f.auth
        && needs_login(req.uri().path())
    {
        let header = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let challenge = |res: &mut Response, value: String| {
            if let Ok(v) = HeaderValue::from_str(&value) {
                res.headers_mut().insert(header::WWW_AUTHENTICATE, v);
            }
        };
        match oauth.verify(header.as_deref()).await {
            Ok(who) => {
                req.extensions_mut().insert(who);
            }
            Err(AuthError::Missing) => {
                let mut res = refuse(
                    StatusCode::UNAUTHORIZED,
                    &f.door,
                    "login required",
                    "this door asks for a login: send Authorization: Bearer <token>",
                    Some("sign in with the issuer the protected-resource metadata names"),
                );
                challenge(&mut res, oauth.challenge());
                return res;
            }
            Err(AuthError::Invalid(why)) => {
                let mut res = refuse(
                    StatusCode::UNAUTHORIZED,
                    &f.door,
                    "login refused",
                    &format!("the token was refused: {why}"),
                    Some("sign in again"),
                );
                challenge(&mut res, oauth.challenge());
                return res;
            }
            Err(AuthError::Scope(scope)) => {
                let mut res = refuse(
                    StatusCode::FORBIDDEN,
                    &f.door,
                    "insufficient scope",
                    &format!("the token does not grant the scope '{scope}'"),
                    Some("sign in with that scope"),
                );
                challenge(
                    &mut res,
                    format!(
                        "Bearer error=\"insufficient_scope\", scope=\"{scope}\", resource_metadata=\"{}\"",
                        oauth.settings.metadata_url
                    ),
                );
                return res;
            }
        }
    }
    next.run(req).await
}

fn not_found() -> Response {
    let mut res = Response::new(Body::from("not found\n"));
    *res.status_mut() = StatusCode::NOT_FOUND;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res
}

#[derive(Clone)]
struct Files {
    ui_dir: Option<Arc<PathBuf>>,
    /// The page's content policy. With logins on it may also reach the issuer, for the
    /// sign-in's discovery document and token exchange.
    csp: Arc<String>,
}

/// The page's content policy: its own origin only, plus the issuer's when logins are on.
fn content_policy(issuer: Option<&str>) -> String {
    let connect = issuer
        .and_then(|i| {
            let (scheme, rest) = i.split_once("://")?;
            let host = rest.split('/').next()?;
            Some(format!("connect-src 'self' {scheme}://{host}; "))
        })
        .unwrap_or_default();
    format!(
        "default-src 'self'; {connect}script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )
}

async fn serve_file(State(files): State<Files>, req: Request) -> Response {
    let ui_dir = files.ui_dir.clone();
    if req.method() != Method::GET && req.method() != Method::HEAD {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        res.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return res;
    }
    let Some(mut path) = percent_decode(req.uri().path()) else {
        return not_found();
    };
    if path == "/" {
        path = "/index.html".into();
    }
    let rel = path.trim_start_matches('/');
    // Nothing outside the UI folder is ever served, however the path is spelled.
    if rel.is_empty()
        || rel.contains('\\')
        || rel.contains('\0')
        || rel
            .split('/')
            .any(|seg| seg == ".." || seg == "." || seg.is_empty())
    {
        return not_found();
    }
    let bytes: Vec<u8> = match &ui_dir {
        Some(dir) => match tokio::fs::read(dir.join(rel)).await {
            Ok(b) => b,
            Err(_) => return not_found(),
        },
        None => match Ui::get(rel) {
            Some(f) => f.data.into_owned(),
            None if rel == "index.html" => NO_UI_PAGE.as_bytes().to_vec(),
            None => return not_found(),
        },
    };
    let len = bytes.len();
    let mut res = Response::new(if req.method() == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    let h = res.headers_mut();
    for (k, v) in PAGE_HEADERS {
        h.insert(k, HeaderValue::from_static(v));
    }
    if let Ok(v) = HeaderValue::from_str(&files.csp) {
        h.insert("content-security-policy", v);
    }
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type(rel)),
    );
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    res
}

pub fn app(opts: ServerOptions) -> Router {
    let api = Api::new(
        opts.core.clone(),
        opts.feed_interval_ms,
        opts.activity_interval_ms,
        opts.shape_auto_max_triples,
        McpOptions {
            exposed: opts.mcp_exposed,
            url: format!("{}/mcp", opts.public_url.trim_end_matches('/')),
            rule: SwitchRule::new(
                opts.auth.is_some(),
                opts.mcp_admin_scope.clone(),
                opts.mcp_switch_from.clone(),
            ),
        },
    );
    let allowed: HashSet<String> = LOOPBACK
        .iter()
        .map(|s| s.to_string())
        .chain(opts.allowed_hosts.iter().map(|h| h.to_ascii_lowercase()))
        .collect();
    let front_state = Front {
        allowed: Arc::new(allowed),
        door: opts.core.door().to_string(),
        auth: opts.auth.clone(),
    };
    let auth_info = match &opts.auth {
        None => serde_json::json!({"mode": "none"}),
        Some(o) => serde_json::json!({
            "mode": "oauth",
            "issuer": o.settings.issuer,
            "client_id": o.settings.client_id,
            "scopes": o.settings.scopes,
            "resource": o.settings.resource,
        }),
    };
    let metadata = opts.auth.as_ref().map(|o| o.metadata().to_string());
    let well_known = move || {
        let metadata = metadata.clone();
        async move {
            match metadata {
                Some(m) => super::api::routes::json_response(StatusCode::OK, m, &[]),
                None => not_found(),
            }
        }
    };
    let files = Router::new().fallback(serve_file).with_state(Files {
        ui_dir: opts.ui_dir.map(Arc::new),
        csp: Arc::new(content_policy(
            opts.auth.as_ref().map(|o| o.settings.issuer.as_str()),
        )),
    });
    let mcp = super::mcp::router(api.clone(), opts.allowed_hosts.clone());
    Router::new()
        .merge(mcp)
        .route(
            "/api/auth",
            axum::routing::get(move || {
                let info = auth_info.to_string();
                async move { super::api::routes::json_response(StatusCode::OK, info, &[]) }
            }),
        )
        .route(
            "/.well-known/oauth-protected-resource",
            axum::routing::get(well_known.clone()),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            axum::routing::get(well_known),
        )
        .route("/api", any(handle))
        .route("/api/{*rest}", any(handle))
        .with_state(api)
        .merge(files)
        .layer(middleware::from_fn_with_state(front_state, front))
}
