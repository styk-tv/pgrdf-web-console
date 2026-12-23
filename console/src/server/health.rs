//! `pgrdf-console --health`: one request to the running server's `/api/health`, for a
//! container health check (the image has no shell and no curl). It reads the same HOST and
//! PORT as the server, needs no database settings, and exits 0 only on a 200 answer.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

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

/// `http://host:port/path` → where to connect (`host:port`) and what to ask (`/path`).
/// Plain http only: the probe asks this machine.
pub fn target(url: &str) -> Result<(String, String), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("{url}: the health probe speaks plain http only"))?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err(format!("{url}: no host to ask"));
    }
    Ok((authority.to_string(), path.to_string()))
}

/// Asks once. The Host header is `localhost`, a name the server always answers to, so the
/// probe passes the host check whatever address the listener has.
///
/// It speaks HTTP over a plain TCP connection and builds no HTTP client: a client that can
/// do TLS loads the certificate store when it is built, and fails where there is none (an
/// image with no CA certificates). A loopback health check must not depend on that.
pub async fn probe(url: &str, timeout: Duration) -> Result<(), String> {
    let (authority, path) = target(url)?;
    let ask = async {
        let mut s = TcpStream::connect(authority.as_str()).await?;
        s.write_all(
            format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await?;
        // The status line is all the probe reads.
        let mut head = Vec::with_capacity(64);
        let mut chunk = [0u8; 64];
        while !head.contains(&b'\n') && head.len() < 1024 {
            let n = s.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            head.extend_from_slice(&chunk[..n]);
        }
        Ok::<_, std::io::Error>(head)
    };
    let head = tokio::time::timeout(timeout, ask)
        .await
        .map_err(|_| format!("{url}: no answer in {} ms", timeout.as_millis()))?
        .map_err(|e| format!("{url}: {e}"))?;
    let line = String::from_utf8_lossy(&head);
    let line = line.lines().next().unwrap_or_default();
    let mut parts = line.split_whitespace();
    let http = parts.next().unwrap_or_default().starts_with("HTTP/");
    match parts.next() {
        Some("200") if http => Ok(()),
        Some(code) if http => Err(format!("{url}: answered {code}")),
        _ => Err(format!("{url}: answered something that is not HTTP")),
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

    /// An image with no CA certificates (a scratch final stage) must still pass its health
    /// check. A TLS-capable client fails to build there, so the probe speaks plain TCP.
    #[test]
    fn the_probe_builds_no_tls_client_so_an_image_without_ca_certificates_passes() {
        let code = include_str!("health.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        assert!(
            !code.contains("reqwest"),
            "the health probe must not build an HTTP client that loads a certificate store"
        );
    }

    #[test]
    fn the_probe_reads_where_to_connect_and_what_to_ask_from_its_address() {
        let t = |u: &str| target(u).unwrap();
        assert_eq!(
            t("http://127.0.0.1:3303/api/health"),
            ("127.0.0.1:3303".to_string(), "/api/health".to_string())
        );
        assert_eq!(
            t("http://[::1]:3301/api/health"),
            ("[::1]:3301".to_string(), "/api/health".to_string())
        );
        assert_eq!(
            t("http://localhost:8080"),
            ("localhost:8080".to_string(), "/".to_string())
        );
        // Plain http only: the probe asks this machine, never a remote name over TLS.
        assert!(target("https://127.0.0.1:3303/api/health").is_err());
        assert!(target("http:///api/health").is_err());
        assert!(target("127.0.0.1:3303/api/health").is_err());
    }

    #[tokio::test]
    async fn an_answer_that_is_not_http_is_unhealthy() {
        let odd = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = odd.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            while let Ok((mut s, _)) = odd.accept().await {
                let _ = s.write_all(b"200 hello\r\n\r\n").await;
            }
        });
        let e = probe(
            &format!("http://127.0.0.1:{port}/api/health"),
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        assert!(e.contains("answered"), "{e}");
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
