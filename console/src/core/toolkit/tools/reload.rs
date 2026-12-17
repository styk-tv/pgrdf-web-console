//! `pgrdf_reload`. In pgrdf-mcp it hot-swaps the server's code in place: a cache-busted
//! import of the on-disk module, refused with policy `reload check` when the version on disk
//! equals the one running. This server is one compiled binary, so code is never swapped
//! while it runs. The honest answer is the same typed refusal, always: it names the version
//! running and says whether the binary on disk changed after this process started, which is
//! this server's version of "is there anything new to load". No SQL beyond the wrapper's.

use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use serde_json::Value;

use super::super::call::{Args, Call};
use super::common::*;
use crate::core::gate::CORE_NAME;
use crate::core::outcome::{Failure, PolicyRefusal};

tool!(reload, reload_run);

pub(crate) const POLICY: &str = "reload check";

static STARTED: OnceLock<SystemTime> = OnceLock::new();

/// Notes when this process started. The toolkit is opened at start-up, and calls this.
pub(crate) fn mark_started() {
    STARTED.get_or_init(SystemTime::now);
}

/// What the binary on disk says about this process.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum OnDisk {
    /// Not changed since this process started: nothing new to load.
    Unchanged,
    /// Changed this long after this process started: a restart would run it.
    Newer(Duration),
    /// Could not be read, for this reason.
    Unknown(String),
}

fn on_disk() -> OnDisk {
    let Some(started) = STARTED.get().copied() else {
        return OnDisk::Unknown("this process did not note when it started".into());
    };
    let modified = std::env::current_exe()
        .and_then(std::fs::metadata)
        .and_then(|m| m.modified());
    match modified {
        Ok(m) => match m.duration_since(started) {
            Ok(after) if !after.is_zero() => OnDisk::Newer(after),
            _ => OnDisk::Unchanged,
        },
        Err(e) => OnDisk::Unknown(e.to_string()),
    }
}

fn age(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0..60 => format!("{s} s"),
        60..3600 => format!("{} min", s / 60),
        3600..86400 => format!("{} h", s / 3600),
        _ => format!("{} d", s / 86400),
    }
}

/// The refusal a reload answers, for the version running and what is on disk.
pub(crate) fn answer(version: &str, pid: u32, disk: &OnDisk) -> PolicyRefusal {
    let head = format!(
        "{CORE_NAME} {version} is one compiled binary (pid {pid}): its code cannot be swapped in place, and nothing was loaded"
    );
    match disk {
        OnDisk::Unchanged => PolicyRefusal::new(
            format!("{head}. The binary on disk is unchanged since this process started — nothing to load."),
            POLICY,
        )
        .cure("to run new code, build it and restart the server under its supervisor; an edit without a restart is invisible by design"),
        OnDisk::Newer(after) => PolicyRefusal::new(
            format!(
                "{head}. The binary on disk changed {} after this process started — a restart would run it.",
                age(*after)
            ),
            POLICY,
        )
        .cure("restart the server under its supervisor to run the new build, then reconnect /mcp so the client reads tools/list afresh; the database was never at risk"),
        OnDisk::Unknown(why) => PolicyRefusal::new(
            format!("{head}. The binary on disk could not be compared with this process ({why})."),
            POLICY,
        )
        .cure("to run new code, build it and restart the server under its supervisor"),
    }
}

async fn reload_run(c: &mut Call, _a: &Args) -> Result<Value, Failure> {
    Err(answer(&c.env.version, std::process::id(), &on_disk()).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reload_always_refuses_with_the_reload_check_and_says_what_is_on_disk() {
        let same = answer("0.5.0", 7, &OnDisk::Unchanged);
        assert_eq!(same.policy, POLICY);
        assert!(
            same.message
                .starts_with("pgrdf-web-console 0.5.0 is one compiled binary (pid 7)"),
            "{}",
            same.message
        );
        assert!(same.message.contains("nothing to load"), "{}", same.message);

        let newer = answer("0.5.0", 7, &OnDisk::Newer(Duration::from_secs(125)));
        assert!(
            newer
                .message
                .contains("changed 2 min after this process started"),
            "{}",
            newer.message
        );
        assert!(
            newer
                .cure
                .as_deref()
                .unwrap()
                .starts_with("restart the server")
        );

        let unknown = answer("0.5.0", 7, &OnDisk::Unknown("no such file".into()));
        assert!(
            unknown.message.contains("(no such file)"),
            "{}",
            unknown.message
        );
    }

    #[test]
    fn this_test_binary_is_not_newer_than_itself() {
        mark_started();
        assert!(
            matches!(on_disk(), OnDisk::Unchanged | OnDisk::Unknown(_)),
            "{:?}",
            on_disk()
        );
    }
}
