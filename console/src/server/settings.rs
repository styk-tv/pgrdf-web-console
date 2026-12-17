//! What the listener is told at start. Like the core's config, it reads a plain map,
//! never the process environment by itself.

use std::fmt;
use std::net::IpAddr;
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
    /// With logins off, address ranges that may switch `/mcp` besides loopback
    /// (`CONSOLE_MCP_SWITCH_FROM`), e.g. a container bridge. Ignored with logins on.
    pub mcp_switch_from: Vec<Cidr>,
}

impl ServerSettings {
    /// The start-log line for `CONSOLE_MCP_SWITCH_FROM` when it is set but has no effect.
    pub fn switch_from_ignored(&self) -> Option<String> {
        (self.auth.is_some() && !self.mcp_switch_from.is_empty()).then(|| {
            format!(
                "CONSOLE_MCP_SWITCH_FROM ({}) is ignored: logins are on (CONSOLE_AUTH=oauth), so switching /mcp needs a token carrying CONSOLE_MCP_ADMIN_SCOPE, wherever the caller is",
                ranges(&self.mcp_switch_from)
            )
        })
    }
}

/// An address range: `172.17.0.0/16`, `fd00::/8`, or one address (a /32 or /128).
/// An IPv4-mapped IPv6 range (`::ffff:10.0.0.0/104`) is kept as the IPv4 range it names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cidr {
    net: IpAddr,
    bits: u8,
}

fn mask32(bits: u8) -> u32 {
    u32::MAX.checked_shl(32 - u32::from(bits)).unwrap_or(0)
}

fn mask128(bits: u8) -> u128 {
    u128::MAX.checked_shl(128 - u32::from(bits)).unwrap_or(0)
}

impl Cidr {
    /// `address` or `address/bits`. Why not, when it is not one.
    pub fn parse(text: &str) -> Result<Cidr, String> {
        let (addr, bits) = match text.split_once('/') {
            Some((a, b)) => (a, Some(b)),
            None => (text, None),
        };
        let net: IpAddr = addr
            .parse()
            .map_err(|_| format!("'{addr}' is not an IPv4 or IPv6 address"))?;
        let max: u8 = if net.is_ipv4() { 32 } else { 128 };
        let bits = match bits {
            None => max,
            Some(b) => match b.parse::<u8>() {
                Ok(n) if n <= max && b.bytes().all(|c| c.is_ascii_digit()) => n,
                _ => return Err(format!("'/{b}' is not a prefix length from 0 to {max}")),
            },
        };
        let (net, bits) = match net {
            IpAddr::V6(v6) if bits >= 96 => match v6.to_ipv4_mapped() {
                Some(v4) => (IpAddr::V4(v4), bits - 96),
                None => (net, bits),
            },
            _ => (net, bits),
        };
        let range = Cidr {
            net: Cidr::first(net, bits),
            bits,
        };
        if range.net != net {
            return Err(format!(
                "it sets address bits past the /{bits} prefix: the range is written {range}"
            ));
        }
        Ok(range)
    }

    /// The first address of the range `bits` long that holds `ip`.
    fn first(ip: IpAddr, bits: u8) -> IpAddr {
        match ip {
            IpAddr::V4(a) => IpAddr::V4((u32::from(a) & mask32(bits)).into()),
            IpAddr::V6(a) => IpAddr::V6((u128::from(a) & mask128(bits)).into()),
        }
    }

    /// Whether `ip` is in the range. An IPv4-mapped IPv6 address counts as its IPv4 address.
    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = ip.to_canonical();
        ip.is_ipv4() == self.net.is_ipv4() && Cidr::first(ip, self.bits) == self.net
    }
}

impl fmt::Display for Cidr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.net, self.bits)
    }
}

/// Ranges as a person reads them: `172.17.0.0/16, fd00::/8`.
pub fn ranges(list: &[Cidr]) -> String {
    list.iter()
        .map(Cidr::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

/// `CONSOLE_MCP_SWITCH_FROM`: ranges separated by commas. A bad entry stops the start.
fn read_switch_from(env: &Env) -> Result<Vec<Cidr>, ConfigError> {
    let Some(value) = var(env, "CONSOLE_MCP_SWITCH_FROM").filter(|v| !v.trim().is_empty()) else {
        return Ok(vec![]);
    };
    value
        .split(',')
        .enumerate()
        .map(|(i, item)| {
            let item = item.trim();
            if item.is_empty() {
                return Err(ConfigError(format!(
                    "CONSOLE_MCP_SWITCH_FROM: entry {} is empty. List address ranges separated by commas, like 172.17.0.0/16,fd00::/8",
                    i + 1
                )));
            }
            Cidr::parse(item).map_err(|why| {
                ConfigError(format!(
                    "CONSOLE_MCP_SWITCH_FROM: '{item}' is not an address range: {why}. Write a range as 172.17.0.0/16 or fd00::/8, or give one address"
                ))
            })
        })
        .collect()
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
    let mcp_switch_from = read_switch_from(env)?;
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
        mcp_switch_from,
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

    fn cidr(s: &str) -> Cidr {
        Cidr::parse(s).unwrap_or_else(|e| panic!("{s}: {e}"))
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn switch_from(v: &str) -> Result<Vec<Cidr>, ConfigError> {
        read_server_settings(&env(&[("CONSOLE_MCP_SWITCH_FROM", v)]), Posture::Full)
            .map(|s| s.mcp_switch_from)
    }

    #[test]
    fn an_address_range_is_v4_or_v6_with_a_prefix_or_one_bare_address() {
        assert_eq!(cidr("172.17.0.0/16").to_string(), "172.17.0.0/16");
        assert_eq!(cidr("fd00::/8").to_string(), "fd00::/8");
        assert_eq!(cidr("10.1.2.3").to_string(), "10.1.2.3/32");
        assert_eq!(cidr("fd00::1").to_string(), "fd00::1/128");
        assert_eq!(cidr("0.0.0.0/0").to_string(), "0.0.0.0/0");
        assert_eq!(cidr("::/0").to_string(), "::/0");
        assert_eq!(
            cidr("::ffff:10.0.0.0/104"),
            cidr("10.0.0.0/8"),
            "a v4-mapped range is the v4 range"
        );
    }

    #[test]
    fn a_range_that_is_not_one_says_why() {
        for (bad, why) in [
            ("10.0.0.0/33", "'/33' is not a prefix length from 0 to 32"),
            ("fd00::/129", "'/129' is not a prefix length from 0 to 128"),
            ("10.0.0.0/", "'/' is not a prefix length"),
            ("10.0.0.0/+8", "'/+8' is not a prefix length"),
            ("10.0.0.0/8/8", "'/8/8' is not a prefix length"),
            ("abc", "'abc' is not an IPv4 or IPv6 address"),
            ("10.0.0/8", "'10.0.0' is not an IPv4 or IPv6 address"),
            ("", "'' is not an IPv4 or IPv6 address"),
            ("172.17.0.1/16", "the range is written 172.17.0.0/16"),
            ("fd00::1/8", "the range is written fd00::/8"),
        ] {
            let e = Cidr::parse(bad).unwrap_err();
            assert!(e.contains(why), "{bad}: {e}");
        }
    }

    #[test]
    fn a_range_holds_the_addresses_inside_it_and_no_others() {
        let r = cidr("172.17.0.0/16");
        for inside in [
            "172.17.0.0",
            "172.17.0.1",
            "172.17.255.255",
            "::ffff:172.17.0.1",
        ] {
            assert!(r.contains(ip(inside)), "{inside}");
        }
        for outside in [
            "172.16.255.255",
            "172.18.0.0",
            "10.0.0.1",
            "127.0.0.1",
            "::1",
            "fd00::1",
        ] {
            assert!(!r.contains(ip(outside)), "{outside}");
        }
        let v6 = cidr("fd00::/8");
        assert!(v6.contains(ip("fd12:3456::1")));
        assert!(v6.contains(ip("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")));
        assert!(!v6.contains(ip("fe80::1")));
        assert!(!v6.contains(ip("10.0.0.1")));
        let one = cidr("10.1.2.3");
        assert!(one.contains(ip("10.1.2.3")) && !one.contains(ip("10.1.2.4")));
        assert!(cidr("0.0.0.0/0").contains(ip("203.0.113.9")));
        assert!(
            !cidr("::/0").contains(ip("::ffff:203.0.113.9")),
            "a mapped v4 address is v4"
        );
        assert!(cidr("::ffff:10.0.0.0/104").contains(ip("10.9.9.9")));
    }

    #[test]
    fn the_switch_ranges_come_as_a_comma_separated_list_and_default_to_none() {
        assert_eq!(switch_from("").unwrap(), []);
        assert_eq!(
            read_server_settings(&env(&[]), Posture::Full)
                .unwrap()
                .mcp_switch_from,
            []
        );
        assert_eq!(switch_from("   ").unwrap(), [], "blank is unset");
        assert_eq!(
            switch_from(" 172.17.0.0/16 ,fd00::/8, 10.1.2.3 ").unwrap(),
            [cidr("172.17.0.0/16"), cidr("fd00::/8"), cidr("10.1.2.3/32")]
        );
    }

    #[test]
    fn a_bad_switch_range_stops_the_start_and_names_the_entry() {
        for (v, named) in [
            ("10.0.0.0/33", "'10.0.0.0/33'"),
            ("172.17.0.0/16,abc", "'abc'"),
            ("172.17.0.0/16,,fd00::/8", "entry 2 is empty"),
            ("172.17.0.0/16,", "entry 2 is empty"),
            ("172.17.0.1/16", "172.17.0.0/16"),
        ] {
            let e = switch_from(v).unwrap_err();
            assert!(e.0.starts_with("CONSOLE_MCP_SWITCH_FROM: "), "{v}: {e}");
            assert!(e.0.contains(named), "{v}: {e}");
        }
    }

    #[test]
    fn with_logins_on_the_switch_ranges_are_ignored_and_the_start_log_says_so() {
        let off = read_server_settings(
            &env(&[("CONSOLE_MCP_SWITCH_FROM", "172.17.0.0/16")]),
            Posture::Full,
        )
        .unwrap();
        assert_eq!(off.switch_from_ignored(), None);
        let on = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://i"),
                ("CONSOLE_AUTH_JWKS", "{}"),
                ("CONSOLE_MCP_SWITCH_FROM", "172.17.0.0/16"),
            ]),
            Posture::Full,
        )
        .unwrap();
        let note = on.switch_from_ignored().unwrap();
        assert!(
            note.contains("ignored") && note.contains("172.17.0.0/16"),
            "{note}"
        );
        let e = read_server_settings(
            &env(&[
                ("CONSOLE_AUTH", "oauth"),
                ("CONSOLE_AUTH_ISSUER", "https://i"),
                ("CONSOLE_AUTH_JWKS", "{}"),
                ("CONSOLE_MCP_SWITCH_FROM", "nope"),
            ]),
            Posture::Full,
        )
        .unwrap_err();
        assert!(
            e.0.contains("'nope'"),
            "a bad value stops the start even so: {e}"
        );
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
