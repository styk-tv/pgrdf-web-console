//! The HTTP side: the front layer, the files, `/api` and `/mcp`. No SQL here.

pub mod api;
pub mod auth;
pub mod health;
pub mod http;
pub mod mcp;
pub mod settings;
pub mod startup;

#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod mcp_surface_tests;
