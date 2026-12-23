//! The binary's own flags, run as a container or a release gate runs them.

use std::process::Command;

/// `--version` is what a release gate compares with the tag: it must need no settings, start
/// no server, and print exactly the package name and the Cargo version.
#[test]
fn version_prints_the_name_and_the_cargo_version_and_starts_nothing() {
    for flag in ["--version", "-V"] {
        let out = Command::new(env!("CARGO_BIN_EXE_pgrdf-console"))
            .arg(flag)
            .env_clear()
            .output()
            .expect("the binary runs");
        assert!(
            out.status.success(),
            "{flag}: exit {:?}, stderr {}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            format!("pgrdf-web-console {}\n", env!("CARGO_PKG_VERSION")),
            "{flag}"
        );
        assert!(out.stderr.is_empty(), "{flag}: nothing on stderr");
    }
}
