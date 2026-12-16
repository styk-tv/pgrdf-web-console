//! What the listener is told at start. Like the core's config, it reads a plain map,
//! never the process environment by itself.

use std::path::PathBuf;

use crate::core::config::{ConfigError, Env, Posture, var, whole_number};
use jsonwebtoken::Algorithm;

use crate::server::auth::{JwksSource, OAuthSettings};

#[derive(Debug, Clone, PartialEq)]
pub struct ServerSettings {
    pub host: String,
    pub port: u16,
    pub allowed_hosts: Vec<String>,
    pub shape_auto_max_triples: u64,
    /// Serve the UI from this folder instead of the files built into the binary.
    pub ui_dir: Option<PathBuf>,
    /// None: no login is asked for.
    pub auth: Option<OAuthSettings>,
    /// Where the console is reached from outside, without a trailing slash.
    pub public_url: String,
    /// `/mcp` is served from the start (`CONSOLE_MCP=on|off`, default on). It can be
    /// switched while the server runs; this is where a restart puts it back.
    pub mcp_exposed: bool,
    /// With logins on, the scope a token needs to switch `/mcp` (`CONSOLE_MCP_ADMIN_SCOPE`).
    /// None: nobody may switch it while logins are on.
    pub mcp_admin_scope: Option<String>,
}

pub fn is_loopback(host: &str) -> bool {
    let h = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if h == "localhost" || h == "::1" {
        return true;
    }
    let octets: Vec<&str> = h.split('.').collect();
    octets.len() == 4
        && octets[0] == "127"
        && octets
            .iter()
            .all(|o| !o.is_empty() && o.len() <= 3 && o.parse::<u8>().is_ok())
}

fn csv(env: &Env, name: &str) -> Vec<String> {
    var(env, name)
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn read_mcp(env: &Env) -> Result<(bool, Option<String>), ConfigError> {
    let exposed = match var(env, "CONSOLE_MCP")
        .unwrap_or("on")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "on" => true,
        "off" => false,
        other => {
            return Err(ConfigError(format!(
                "CONSOLE_MCP must be 'on' or 'off', got '{other}'"
            )));
        }
    };
    let scope = var(env, "CONSOLE_MCP_ADMIN_SCOPE")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(s) = scope
        && s.contains(char::is_whitespace)
    {
        return Err(ConfigError(format!(
            "CONSOLE_MCP_ADMIN_SCOPE names one scope, got '{s}'"
        )));
    }
    Ok((exposed, scope.map(str::to_string)))
}

/// The login settings, when `CONSOLE_AUTH=oauth`.
fn read_auth(env: &Env, public_url: &str) -> Result<Option<OAuthSettings>, ConfigError> {
    match var(env, "CONSOLE_AUTH")
        .unwrap_or("none")
        .to_ascii_lowercase()
        .as_str()
    {
        "none" => return Ok(None),
        "oauth" => {}
        other => {
            return Err(ConfigError(format!(
                "CONSOLE_AUTH must be 'none' or 'oauth', got '{other}'"
            )));
        }
    }
    let issuer = var(env, "CONSOLE_AUTH_ISSUER")
        .ok_or_else(|| {
            ConfigError(
                "CONSOLE_AUTH=oauth needs CONSOLE_AUTH_ISSUER: the issuer every token must name"
                    .into(),
            )
        })?
        .trim_end_matches('/')
        .to_string();
    let jwks = if let Some(doc) = var(env, "CONSOLE_AUTH_JWKS") {
        JwksSource::Document(doc.to_string())
    } else if let Some(file) = var(env, "CONSOLE_AUTH_JWKS_FILE") {
        JwksSource::File(PathBuf::from(file))
    } else if let Some(url) = var(env, "CONSOLE_AUTH_JWKS_URL") {
        JwksSource::Url(url.to_string())
    } else {
        return Err(ConfigError(
            "CONSOLE_AUTH=oauth needs the signing keys: CONSOLE_AUTH_JWKS (the document), CONSOLE_AUTH_JWKS_FILE or CONSOLE_AUTH_JWKS_URL".into(),
        ));
    };
    let audience = var(env, "CONSOLE_AUTH_AUDIENCE")
        .map(str::to_string)
        .unwrap_or_else(|| format!("{public_url}/mcp"));
    let scopes = csv(env, "CONSOLE_AUTH_SCOPES");
    let supported = csv(env, "CONSOLE_AUTH_SCOPES_SUPPORTED");
    let mut algorithms = vec![];
    let names = csv(env, "CONSOLE_AUTH_ALGORITHMS");
    let names = if names.is_empty() {
        vec!["RS256".into(), "ES256".into(), "EdDSA".into()]
    } else {
        names
    };
    for n in names {
        let alg: Algorithm = n.parse().map_err(|_| {
            ConfigError(format!(
                "CONSOLE_AUTH_ALGORITHMS: '{n}' is not a signature algorithm"
            ))
        })?;
        if matches!(alg, Algorithm::HS256 | Algorithm::HS384 | Algorithm::HS512) {
            return Err(ConfigError(format!(
                "CONSOLE_AUTH_ALGORITHMS: {n} is a shared-secret algorithm; a resource server checks public-key signatures only"
            )));
        }
        algorithms.push(alg);
    }
    Ok(Some(OAuthSettings {
        issuer,
        jwks,
        resource: audience.clone(),
        audience,
        scopes_supported: if supported.is_empty() {
            scopes.clone()
        } else {
            supported
        },
        scopes,
        algorithms,
        leeway_s: whole_number(env, "CONSOLE_AUTH_LEEWAY_S", 30, 0, 3600)?,
        client_id: var(env, "CONSOLE_AUTH_CLIENT_ID").map(str::to_string),
        metadata_url: format!("{public_url}/.well-known/oauth-protected-resource/mcp"),
    }))
}

/// The port the server listens on (`PORT`, default 3301). The health probe reads it too.
pub fn listen_port(env: &Env) -> Result<u16, ConfigError> {
    Ok(whole_number(env, "PORT", 3301, 1, 65535)? as u16)
}

pub fn read_server_settings(env: &Env, posture: Posture) -> Result<ServerSettings, ConfigError> {
    let host = var(env, "HOST").unwrap_or("127.0.0.1").to_string();
    let port = listen_port(env)?;
    let public_url = var(env, "CONSOLE_PUBLIC_URL")
        .map(|u| u.trim_end_matches('/').to_string())
        .unwrap_or_else(|| {
            if host.contains(':') {
                format!("http://[{host}]:{port}")
            } else {
                format!("http://{host}:{port}")
            }
        });
    let auth = read_auth(env, &public_url)?;
    let (mcp_exposed, mcp_admin_scope) = read_mcp(env)?;
    // Without a sign-in, a listener off loopback would hand the door to anyone who can
    // reach the port: allowed only for a door that cannot write, and only on purpose.
    if !is_loopback(&host)
        && auth.is_none()
        && !(posture == Posture::ReadOnly && var(env, "CONSOLE_ALLOW_REMOTE") == Some("1"))
    {
        return Err(ConfigError(format!(
            "HOST={host} is not a loopback address. Without a sign-in this server listens elsewhere only with PGRDF_POSTURE=read-only and CONSOLE_ALLOW_REMOTE=1 both set"
        )));
    }
    Ok(ServerSettings {
        host,
        port,
        allowed_hosts: var(env, "CONSOLE_ALLOWED_HOSTS")
            .unwrap_or_default()
            .split(',')
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect(),
        shape_auto_max_triples: whole_number(
            env,
            "CONSOLE_SHAPE_AUTO_MAX_TRIPLES",
            2_000_000,
            0,
            u64::MAX,
        )?,
        ui_dir: var(env, "CONSOLE_UI_DIR").map(PathBuf::from),
        auth,
        public_url,
        mcp_exposed,
        mcp_admin_scope,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn listens_on_loopback_port_3301_unless_told_otherwise() {
        let s = read_server_settings(&env(&[]), Posture::Full).unwrap();
        assert_eq!((s.host.as_str(), s.port), ("127.0.0.1", 3301));
        assert_eq!(s.ui_dir, None);
    }

    #[test]
    fn host_and_port_are_taken_as_given_when_the_host_is_a_loopback_address() {
        let s = read_server_settings(&env(&[("HOST", "::1"), ("PORT", "3302")]), Posture::Full)
            .unwrap();
        assert_eq!((s.host.as_str(), s.port), ("::1", 3302));
        assert!(read_server_settings(&env(&[("HOST", "localhost")]), Posture::Full).is_ok());
        assert!(read_server_settings(&env(&[("HOST", "127.0.0.5")]), Posture::Full).is_ok());
    }

    #[test]
    fn refuses_any_other_address_on_a_door_that_can_write() {
        let e = read_server_settings(
            &env(&[("HOST", "0.0.0.0"), ("CONSOLE_ALLOW_REMOTE", "1")]),
            Posture::Full,
        )
        .unwrap_err();
        assert!(e.0.contains("HOST=0.0.0.0"), "{e}");
    }

    #[test]
    fn refuses_any_other_address_on_a_read_only_door_too_unless_remote_use_is_switched_on() {
        assert!(read_server_settings(&env(&[("HOST", "0.0.0.0")]), Posture::ReadOnly).is_err());
        assert!(
            read_server_settings(
                &env(&[("HOST", "0.0.0.0"), ("CONSOLE_ALLOW_REMOTE", "1")]),
                Posture::ReadOnly
            )
            .is_ok()
        );
    }

    #[test]
    fn extra_host_names_come_as_a_comma_separated_list() {
        let s = read_server_settings(
            &env(&[("CONSOLE_ALLOWED_HOSTS", " a.local, B.local ,,")]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(s.allowed_hosts, ["a.local", "b.local"]);
    }

    #[test]
    fn the_size_above_which_a_shape_is_computed_only_on_request_can_be_set() {
        assert_eq!(
            read_server_settings(&env(&[]), Posture::Full)
                .unwrap()
                .shape_auto_max_triples,
            2_000_000
        );
        let s = read_server_settings(
            &env(&[("CONSOLE_SHAPE_AUTO_MAX_TRIPLES", "5")]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(s.shape_auto_max_triples, 5);
    }

    #[test]
    fn a_port_that_is_not_a_port_is_refused() {
        assert!(read_server_settings(&env(&[("PORT", "70000")]), Posture::Full).is_err());
        assert!(read_server_settings(&env(&[("PORT", "http")]), Posture::Full).is_err());
    }

    #[test]
    fn logins_are_off_unless_asked_for() {
        assert_eq!(
            read_server_settings(&env(&[]), Posture::Full).unwrap().auth,
            None
        );
        let e = read_server_settings(&env(&[("CONSOLE_AUTH", "sometimes")]), Posture::Full)
            .unwrap_err();
        assert!(e.0.contains("CONSOLE_AUTH"), "{e}");
    }

    #[test]
    fn oauth_needs_an_issuer_and_one_source_of_keys() {
        let e =
            read_server_settings(&env(&[("CONSOLE_AUTH", "oauth")]), Posture::Full).unwrap_err();
        assert!(e.0.contains("CONSOLE_AUTH_ISSUER"), "{e}");
        let e = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://id.example/r"),
            ]),
            Posture::Full,
        )
        .unwrap_err();
        assert!(e.0.contains("CONSOLE_AUTH_JWKS"), "{e}");
    }

    #[test]
    fn oauth_settings_take_their_defaults_from_the_public_url() {
        let s = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://id.example/r"),
                ("CONSOLE_AUTH_JWKS_URL", "https://id.example/r/certs"),
                ("CONSOLE_PUBLIC_URL", "https://console.example/"),
                ("CONSOLE_AUTH_SCOPES", "mcp:tools, console"),
                ("CONSOLE_AUTH_CLIENT_ID", "console-ui"),
            ]),
            Posture::Full,
        )
        .unwrap();
        let o = s.auth.unwrap();
        assert_eq!(
            o.jwks,
            crate::server::auth::JwksSource::Url("https://id.example/r/certs".into())
        );
        assert_eq!(o.audience, "https://console.example/mcp");
        assert_eq!(
            o.metadata_url,
            "https://console.example/.well-known/oauth-protected-resource/mcp"
        );
        assert_eq!(o.scopes, ["mcp:tools", "console"]);
        assert_eq!(o.scopes_supported, ["mcp:tools", "console"]);
        assert_eq!(o.leeway_s, 30);
        assert_eq!(o.client_id.as_deref(), Some("console-ui"));
        let local = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://i"),
                ("CONSOLE_AUTH_JWKS", "{}"),
                ("PORT", "3311"),
            ]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(local.auth.unwrap().audience, "http://127.0.0.1:3311/mcp");
    }

    #[test]
    fn a_symmetric_algorithm_is_never_accepted() {
        let e = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://i"),
                ("CONSOLE_AUTH_JWKS", "{}"),
                ("CONSOLE_AUTH_ALGORITHMS", "RS256,HS256"),
            ]),
            Posture::Full,
        )
        .unwrap_err();
        assert!(e.0.contains("HS256"), "{e}");
    }

    #[test]
    fn with_logins_on_the_server_may_listen_off_loopback_on_a_door_that_writes() {
        let s = read_server_settings(
            &env(&[
                ("HOST", "0.0.0.0"),
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://i"),
                ("CONSOLE_AUTH_JWKS", "{}"),
            ]),
            Posture::Full,
        );
        assert!(s.is_ok(), "{s:?}");
    }

    #[test]
    fn mcp_is_served_unless_switched_off_and_nothing_else_is_taken_for_a_setting() {
        let s = read_server_settings(&env(&[]), Posture::Full).unwrap();
        assert!(s.mcp_exposed);
        assert_eq!(s.mcp_admin_scope, None);
        for (v, on) in [("on", true), ("OFF", false), (" off ", false), ("", true)] {
            let s = read_server_settings(&env(&[("CONSOLE_MCP", v)]), Posture::Full).unwrap();
            assert_eq!(s.mcp_exposed, on, "{v:?}");
        }
        for v in ["yes", "1", "false"] {
            let e = read_server_settings(&env(&[("CONSOLE_MCP", v)]), Posture::Full).unwrap_err();
            assert!(e.0.contains("CONSOLE_MCP"), "{e}");
        }
    }

    #[test]
    fn the_admin_scope_is_one_scope_or_none() {
        let s = read_server_settings(
            &env(&[("CONSOLE_MCP_ADMIN_SCOPE", " console:admin ")]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(s.mcp_admin_scope.as_deref(), Some("console:admin"));
        let blank = read_server_settings(&env(&[("CONSOLE_MCP_ADMIN_SCOPE", "  ")]), Posture::Full)
            .unwrap();
        assert_eq!(blank.mcp_admin_scope, None);
        let e = read_server_settings(&env(&[("CONSOLE_MCP_ADMIN_SCOPE", "a b")]), Posture::Full)
            .unwrap_err();
        assert!(e.0.contains("CONSOLE_MCP_ADMIN_SCOPE"), "{e}");
    }

    #[test]
    fn the_public_url_is_kept_without_a_trailing_slash() {
        let s = read_server_settings(&env(&[("PORT", "3311")]), Posture::Full).unwrap();
        assert_eq!(s.public_url, "http://127.0.0.1:3311");
        let s = read_server_settings(
            &env(&[("CONSOLE_PUBLIC_URL", "https://console.example/")]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(s.public_url, "https://console.example");
    }

    #[test]
    fn the_ui_folder_can_be_named() {
        let s =
            read_server_settings(&env(&[("CONSOLE_UI_DIR", "/srv/ui")]), Posture::Full).unwrap();
        assert_eq!(s.ui_dir, Some(PathBuf::from("/srv/ui")));
    }
}
