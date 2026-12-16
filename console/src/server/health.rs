//! `pgrdf-console --health`: one request to the running server's `/api/health`, for a
//! container health check (the image has no shell and no curl). It reads the same HOST and
//! PORT as the server, needs no database settings, and exits 0 only on a 200 answer.

use std::time::Duration;

use crate::core::config::{ConfigError, Env, var};
use crate::server::settings::listen_port;

/// How long the probe waits for the whole answer.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// The address the probe asks: the listener's own, or loopback when it listens on every
/// address.
pub fn probe_url(env: &Env) -> Result<String, ConfigError> {
    let port = listen_port(env)?;
    let host = var(env, "HOST")
        .unwrap_or("127.0.0.1")
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    let target = match host {
        "0.0.0.0" => "127.0.0.1".to_string(),
        "::" => "[::1]".to_string(),
        h if h.contains(':') => format!("[{h}]"),
        h => h.to_string(),
    };
    Ok(format!("http://{target}:{port}/api/health"))
}

/// Asks once. The Host header is `localhost`, a name the server always answers to, so the
/// probe passes the host check whatever address the listener has. No proxy is used.
pub async fn probe(url: &str, timeout: Duration) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let r = client
        .get(url)
        .header(reqwest::header::HOST, "localhost")
        .send()
        .await
        .map_err(|e| format!("{url}: {e}"))?;
    if r.status() == reqwest::StatusCode::OK {
        Ok(())
    } else {
        Err(format!("{url}: answered {}", r.status()))
    }
}

/// What `--health` does. Exit code 0 healthy, 1 not; never 2, which container health
/// checks reserve.
pub async fn run(env: &Env) -> u8 {
    let checked = match probe_url(env) {
        Ok(url) => probe(&url, PROBE_TIMEOUT).await,
        Err(e) => Err(e.to_string()),
    };
    match checked {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("[console] health: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::{HeaderMap, StatusCode, header};
    use axum::routing::get;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn the_probe_asks_the_listeners_own_address_or_loopback_for_every_address() {
        let url = |pairs: &[(&str, &str)]| probe_url(&env(pairs)).unwrap();
        assert_eq!(url(&[]), "http://127.0.0.1:3301/api/health");
        assert_eq!(
            url(&[("HOST", "0.0.0.0"), ("PORT", "3303")]),
            "http://127.0.0.1:3303/api/health"
        );
        assert_eq!(url(&[("HOST", "::")]), "http://[::1]:3301/api/health");
        assert_eq!(url(&[("HOST", "[::]")]), "http://[::1]:3301/api/health");
        assert_eq!(url(&[("HOST", "::1")]), "http://[::1]:3301/api/health");
        assert_eq!(
            url(&[("HOST", "localhost")]),
            "http://localhost:3301/api/health"
        );
        assert_eq!(
            url(&[("HOST", "10.1.2.3"), ("PORT", "8080")]),
            "http://10.1.2.3:8080/api/health"
        );
        assert!(probe_url(&env(&[("PORT", "http")])).is_err());
        assert!(probe_url(&env(&[("PORT", "70000")])).is_err());
    }

    /// A stand-in for the server: health answers only to the name `localhost`, the way the
    /// real front layer answers only to its own names.
    async fn stand_in() -> u16 {
        let app = Router::new()
            .route(
                "/api/health",
                get(|h: HeaderMap| async move {
                    match h.get(header::HOST).and_then(|v| v.to_str().ok()) {
                        Some("localhost") => StatusCode::OK,
                        _ => StatusCode::FORBIDDEN,
                    }
                }),
            )
            .route("/down", get(|| async { StatusCode::SERVICE_UNAVAILABLE }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });
        port
    }

    #[tokio::test]
    async fn healthy_only_on_a_200_from_the_server() {
        let port = stand_in().await;
        let t = Duration::from_secs(2);
        assert_eq!(
            probe(&format!("http://127.0.0.1:{port}/api/health"), t).await,
            Ok(())
        );
        let e = probe(&format!("http://127.0.0.1:{port}/down"), t)
            .await
            .unwrap_err();
        assert!(e.contains("503"), "{e}");
    }

    #[tokio::test]
    async fn unhealthy_when_nothing_listens_or_nothing_answers_in_time() {
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        assert!(
            probe(
                &format!("http://127.0.0.1:{closed}/api/health"),
                Duration::from_secs(2)
            )
            .await
            .is_err()
        );
        // Accepts the connection and never answers.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = silent.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = vec![];
            while let Ok((s, _)) = silent.accept().await {
                held.push(s);
            }
        });
        let started = std::time::Instant::now();
        assert!(
            probe(
                &format!("http://127.0.0.1:{port}/api/health"),
                Duration::from_millis(300)
            )
            .await
            .is_err()
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
