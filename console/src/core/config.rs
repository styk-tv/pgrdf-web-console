//! What the core is told at start. Nothing here reads the process environment by itself:
//! the caller passes it in, so a test or another host can build a core from plain values.

use std::collections::HashMap;

pub type Env = HashMap<String, String>;

#[derive(Debug, Clone, PartialEq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Posture {
    Full,
    ReadOnly,
}

impl Posture {
    pub fn as_str(self) -> &'static str {
        match self {
            Posture::Full => "full",
            Posture::ReadOnly => "read-only",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PgConfig {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CoreConfig {
    pub instance: String,
    /// The role this door must be connected as. A role exists only in its own database.
    pub expected_role: String,
    /// The name carried on every reply and shown on every screen.
    pub door: String,
    pub posture: Posture,
    pub pool_reads: usize,
    pub pg: PgConfig,
}

/// Reads an environment variable as given; an empty value counts as unset.
pub fn var<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

/// A whole number from `min` to `max`, or the fallback when the variable is unset.
pub fn whole_number(
    env: &Env,
    name: &str,
    fallback: u64,
    min: u64,
    max: u64,
) -> Result<u64, ConfigError> {
    let Some(raw) = var(env, name) else {
        return Ok(fallback);
    };
    match raw.parse::<u64>() {
        Ok(n) if n >= min && n <= max => Ok(n),
        _ => Err(ConfigError(format!(
            "{name} must be a whole number from {min} to {max}, got '{raw}'"
        ))),
    }
}

pub fn read_config(env: &Env) -> Result<CoreConfig, ConfigError> {
    let instance = var(env, "PGRDF_INSTANCE").ok_or_else(|| {
        ConfigError(
            "PGRDF_INSTANCE is required: it names the door and the role the server must connect as (pgrdf_mcp__<instance>)"
                .into(),
        )
    })?;
    let expected_role = format!("pgrdf_mcp__{}", instance.replace('-', "_"));

    let posture = match var(env, "PGRDF_POSTURE")
        .unwrap_or("full")
        .to_lowercase()
        .as_str()
    {
        "full" => Posture::Full,
        "read-only" => Posture::ReadOnly,
        _ => {
            return Err(ConfigError(format!(
                "PGRDF_POSTURE must be 'full' or 'read-only', got '{}'",
                var(env, "PGRDF_POSTURE").unwrap_or_default()
            )));
        }
    };

    Ok(CoreConfig {
        instance: instance.to_string(),
        door: var(env, "PGRDF_DOOR").unwrap_or(instance).to_string(),
        posture,
        pool_reads: whole_number(env, "CONSOLE_POOL_READS", 4, 1, 64)? as usize,
        pg: PgConfig {
            host: var(env, "PGRDF_HOST").unwrap_or("127.0.0.1").to_string(),
            port: whole_number(env, "PGRDF_PORT", 5432, 1, 65535)? as u16,
            database: var(env, "PGRDF_DB").unwrap_or("postgres").to_string(),
            user: var(env, "PGRDF_USER").unwrap_or(&expected_role).to_string(),
            password: var(env, "PGRDF_PASSWORD").map(str::to_string),
        },
        expected_role,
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
    fn refuses_to_start_without_pgrdf_instance_naming_the_variable() {
        let e = read_config(&env(&[])).unwrap_err();
        assert!(e.0.contains("PGRDF_INSTANCE"), "{e}");
    }

    #[test]
    fn connects_as_the_door_role_unless_pgrdf_user_names_another() {
        let c = read_config(&env(&[("PGRDF_INSTANCE", "pgrdf-localhost")])).unwrap();
        assert_eq!(c.expected_role, "pgrdf_mcp__pgrdf_localhost");
        assert_eq!(c.pg.user, "pgrdf_mcp__pgrdf_localhost");
        let c = read_config(&env(&[("PGRDF_INSTANCE", "x"), ("PGRDF_USER", "someone")])).unwrap();
        assert_eq!(c.pg.user, "someone");
        assert_eq!(c.expected_role, "pgrdf_mcp__x");
    }

    #[test]
    fn the_door_is_named_after_the_instance_unless_pgrdf_door_names_it() {
        assert_eq!(
            read_config(&env(&[("PGRDF_INSTANCE", "a")])).unwrap().door,
            "a"
        );
        assert_eq!(
            read_config(&env(&[("PGRDF_INSTANCE", "a"), ("PGRDF_DOOR", "a.local")]))
                .unwrap()
                .door,
            "a.local"
        );
    }

    #[test]
    fn takes_the_same_connection_variables_as_pgrdf_mcp_with_its_defaults() {
        let c = read_config(&env(&[("PGRDF_INSTANCE", "a")])).unwrap();
        assert_eq!(
            c.pg,
            PgConfig {
                host: "127.0.0.1".into(),
                port: 5432,
                database: "postgres".into(),
                user: "pgrdf_mcp__a".into(),
                password: None
            }
        );
        let c = read_config(&env(&[
            ("PGRDF_INSTANCE", "a"),
            ("PGRDF_HOST", "db"),
            ("PGRDF_PORT", "56632"),
            ("PGRDF_DB", "pgrdf"),
            ("PGRDF_PASSWORD", "pw"),
        ]))
        .unwrap();
        assert_eq!(
            (c.pg.host.as_str(), c.pg.port, c.pg.database.as_str()),
            ("db", 56632, "pgrdf")
        );
        assert_eq!(c.pg.password.as_deref(), Some("pw"));
    }

    #[test]
    fn posture_is_full_by_default_and_read_only_on_request_anything_else_is_refused() {
        assert_eq!(
            read_config(&env(&[("PGRDF_INSTANCE", "a")]))
                .unwrap()
                .posture,
            Posture::Full
        );
        assert_eq!(
            read_config(&env(&[
                ("PGRDF_INSTANCE", "a"),
                ("PGRDF_POSTURE", "READ-ONLY")
            ]))
            .unwrap()
            .posture,
            Posture::ReadOnly
        );
        let e = read_config(&env(&[
            ("PGRDF_INSTANCE", "a"),
            ("PGRDF_POSTURE", "sometimes"),
        ]))
        .unwrap_err();
        assert!(e.0.contains("PGRDF_POSTURE"), "{e}");
    }

    #[test]
    fn the_read_pool_holds_4_connections_unless_console_pool_reads_says_otherwise() {
        assert_eq!(
            read_config(&env(&[("PGRDF_INSTANCE", "a")]))
                .unwrap()
                .pool_reads,
            4
        );
        assert_eq!(
            read_config(&env(&[
                ("PGRDF_INSTANCE", "a"),
                ("CONSOLE_POOL_READS", "9")
            ]))
            .unwrap()
            .pool_reads,
            9
        );
        assert!(
            read_config(&env(&[
                ("PGRDF_INSTANCE", "a"),
                ("CONSOLE_POOL_READS", "0")
            ]))
            .is_err()
        );
    }

    #[test]
    fn a_port_that_is_not_a_number_is_refused() {
        let e = read_config(&env(&[("PGRDF_INSTANCE", "a"), ("PGRDF_PORT", "five")])).unwrap_err();
        assert!(e.0.contains("PGRDF_PORT"), "{e}");
    }
}
