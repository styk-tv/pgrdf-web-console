//! pgrdf-console: one process that serves the console's files, its API and `/mcp`.
//! `core` is the only module that holds SQL or a database handle (SPEC v0.4, R-1).

pub mod core;
pub mod server;
