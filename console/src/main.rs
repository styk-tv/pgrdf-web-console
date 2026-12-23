//! The entry point: read the settings, open the core, listen.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use pgrdf_console::core::config::read_config;
use pgrdf_console::core::db::Backend;
use pgrdf_console::core::door::Door;
use pgrdf_console::core::emissions::Emissions;
use pgrdf_console::core::gate::{CORE_NAME, CORE_VERSION, Core};
use pgrdf_console::core::outcome::Outcome;
use pgrdf_console::core::pg::PgBackend;
use pgrdf_console::core::toolkit::call::ToolEnv;
use pgrdf_console::core::toolkit::{Toolkit, tools};
use pgrdf_console::server::api::agents::SwitchRule;
use pgrdf_console::server::auth::OAuth;
use pgrdf_console::server::health;
use pgrdf_console::server::http::{ServerOptions, app};
use pgrdf_console::server::settings::read_server_settings;
use tokio_util::sync::CancellationToken;

fn say(line: &str) {
    eprintln!("[console] {line}");
}

#[tokio::main]
async fn main() -> ExitCode {
    // `--version`: the name and version, then exit. A release gate compares it with the tag,
    // so it needs no settings and starts nothing.
    if matches!(std::env::args().nth(1).as_deref(), Some("--version" | "-V")) {
        println!("{CORE_NAME} {CORE_VERSION}");
        return ExitCode::SUCCESS;
    }
    let env: HashMap<String, String> = std::env::vars().collect();
    // `--health`: ask the running server whether it is up, then exit (container health checks).
    if std::env::args().nth(1).as_deref() == Some("--health") {
        return ExitCode::from(health::run(&env).await);
    }
    let config = match read_config(&env) {
        Ok(c) => c,
        Err(e) => {
            say(&format!("refusing to start: {e}"));
            return ExitCode::from(2);
        }
    };
    let settings = match read_server_settings(&env, config.posture) {
        Ok(s) => s,
        Err(e) => {
            say(&format!("refusing to start: {e}"));
            return ExitCode::from(2);
        }
    };
    let backend = match PgBackend::open(&config) {
        Ok(b) => b,
        Err(e) => {
            say(&format!("refusing to start: {e}"));
            return ExitCode::from(2);
        }
    };
    let backend: Arc<dyn Backend> = Arc::new(backend);
    let engine = Emissions::new(Door::new(backend.clone()), config.posture);
    let door = config.door.clone();
    let posture = config.posture;
    let tool_env = ToolEnv {
        door: config.door.clone(),
        instance: config.instance.clone(),
        posture: config.posture,
        version: CORE_VERSION.to_string(),
        digest_max: env
            .get("PGRDF_DIGEST_MAX_TRIPLES")
            .and_then(|v| v.parse().ok())
            .unwrap_or(5_600_000),
        ckorg: env
            .get("PGRDF_CKORG")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from),
        cache_root: std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(".cache")
            .join("pgrdf-mcp"),
        file_roots: env
            .get("CONSOLE_FILE_ROOTS")
            .map(|v| {
                v.split(':')
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .collect()
            })
            .unwrap_or_default(),
        host: config.pg.host.clone(),
        port: config.pg.port,
        database: config.pg.database.clone(),
    };
    let toolkit = Toolkit::new(backend, tool_env, tools::all());
    let core = Core::with_toolkit(config, Arc::new(engine), Some(toolkit));

    // Logins: off, or checked against the configured issuer's keys. Keys that cannot be
    // loaded stop the start: a door that should ask for a login never opens without one.
    let auth = match settings.auth.clone() {
        None => None,
        Some(o) => match OAuth::open(o).await {
            Ok(o) => Some(o),
            Err(e) => {
                say(&format!(
                    "refusing to start: logins are on (CONSOLE_AUTH=oauth) but {e}"
                ));
                return ExitCode::from(2);
            }
        },
    };
    let router = app(ServerOptions {
        core: core.clone(),
        allowed_hosts: settings.allowed_hosts.clone(),
        feed_interval_ms: 2_000,
        activity_interval_ms: 5_000,
        shape_auto_max_triples: settings.shape_auto_max_triples,
        ui_dir: settings.ui_dir.clone(),
        auth: auth.clone(),
        public_url: settings.public_url.clone(),
        mcp_exposed: settings.mcp_exposed,
        mcp_admin_scope: settings.mcp_admin_scope.clone(),
        mcp_switch_from: settings.mcp_switch_from.clone(),
    });
    let at = if settings.host.contains(':') {
        format!("[{}]", settings.host)
    } else {
        settings.host.clone()
    };
    let listener =
        match tokio::net::TcpListener::bind((settings.host.as_str(), settings.port)).await {
            Ok(l) => l,
            Err(e) => {
                say(&format!(
                    "refusing to start: cannot listen on {at}:{}: {e}",
                    settings.port
                ));
                return ExitCode::from(2);
            }
        };
    say(&match &auth {
        None => "logins: off (CONSOLE_AUTH=none)".to_string(),
        Some(o) => format!(
            "logins: oauth · issuer {} · audience {} · scopes {}",
            o.settings.issuer,
            o.settings.audience,
            if o.settings.scopes.is_empty() {
                "(none required)".to_string()
            } else {
                o.settings.scopes.join(",")
            }
        ),
    });
    say(&format!(
        "{CORE_NAME} {CORE_VERSION} · door {door} · {} · http://{at}:{}/",
        posture.as_str(),
        settings.port
    ));
    say(&format!(
        "mcp: {} at {}/mcp · may be switched by {}",
        if settings.mcp_exposed {
            "on"
        } else {
            "off (CONSOLE_MCP=off)"
        },
        settings.public_url,
        SwitchRule::new(
            auth.is_some(),
            settings.mcp_admin_scope.clone(),
            settings.mcp_switch_from.clone(),
        )
        .describe()
    ));
    if let Some(note) = settings.switch_from_ignored() {
        say(&format!("mcp: {note}"));
    }

    // Say at once what this door faces. The server stays up either way: the page shows the same.
    let c = core.clone();
    tokio::spawn(async move {
        match c.identity(&CancellationToken::new()).await {
            Outcome::Result { data: id, .. } => say(&format!(
                "database: pgRDF {} ({}) · role {} {}{}",
                id.engine.version,
                if id.engine.citable {
                    "citable"
                } else {
                    "NOT CITABLE"
                },
                id.role.connected_as,
                id.role.verdict,
                if id.floor.met {
                    String::new()
                } else {
                    format!(
                        " · the graph list and the glance need pgRDF {} and are refused; the tools run",
                        id.floor.required
                    )
                }
            )),
            Outcome::Refusal(r) => say(&format!("database: {}", r.message)),
            Outcome::Fault(f) => say(&format!("database: {}", f.message)),
        }
    });

    let shutdown = async {
        let ctrl_c = tokio::signal::ctrl_c();
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("a signal handler");
            tokio::select! {
                _ = ctrl_c => {}
                _ = term.recv() => {}
            }
        }
        #[cfg(not(unix))]
        let _ = ctrl_c.await;
    };
    // The peer's address is kept with each request: the MCP registry shows it, and only a
    // caller on this machine may switch /mcp while logins are off.
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(e) = axum::serve(listener, service)
        .with_graceful_shutdown(shutdown)
        .await
    {
        say(&format!("the listener failed: {e}"));
        return ExitCode::FAILURE;
    }
    core.close().await;
    ExitCode::SUCCESS
}
