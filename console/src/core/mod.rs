//! The core: everything that talks to the database, and the rules in front of it.

pub mod config;
pub mod db;
pub mod door;
pub mod emissions;
pub mod engine;
pub mod gate;
pub mod outcome;
pub mod pg;
pub mod toolkit;

#[cfg(test)]
pub mod testing;
