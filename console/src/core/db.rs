//! The database as the door sees it: a pool of sessions that run simple-query batches.
//! `pg.rs` implements it over tokio-postgres; tests use `testing::FakeBackend`.

use std::sync::Arc;

use async_trait::async_trait;

use super::outcome::DbError;

/// Why no session could be had.
#[derive(Debug, Clone, PartialEq)]
pub enum Checkout {
    /// Every connection stayed busy for as long as a call may wait for one.
    Busy,
    /// The database could not be reached.
    Failed(DbError),
}

/// The value a batch answered with: the first column of the last row any of its statements
/// returned. `None`: no statement returned a row. `Some(None)`: that value is SQL NULL.
pub type Answer = Option<Option<String>>;

#[async_trait]
pub trait Backend: Send + Sync {
    async fn checkout(&self) -> Result<Box<dyn Session>, Checkout>;
    /// Called after a new backend connection is made: it may face another engine.
    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>);
    async fn close(&self);
}

/// A message the engine sent beside its answer (a WARNING about path truncation, say).
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub severity: String,
    pub message: String,
}

/// One pooled connection, held by one call. Dropping it gives it back to the pool.
#[async_trait]
pub trait Session: Send {
    /// The notices received since they were last taken.
    fn take_notices(&mut self) -> Vec<Notice> {
        vec![]
    }
    /// One simple-query batch: one implicit transaction.
    async fn batch(&mut self, sql: &str) -> Result<Answer, DbError>;
    /// One batch whose last row-bearing statement answers with many rows (a FETCH): the
    /// first column of each of them.
    async fn rows(&mut self, sql: &str) -> Result<Vec<Option<String>>, DbError>;
    /// Stops this session's running statement, over a socket of its own (never a pooled one).
    fn canceller(&self) -> Arc<dyn Canceller>;
    /// Closes the connection instead of giving it back.
    fn discard(self: Box<Self>);
    /// The backend's process id, for the record.
    fn pid(&self) -> Option<i32>;
}

#[async_trait]
pub trait Canceller: Send + Sync {
    async fn cancel(&self);
}
