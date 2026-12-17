//! The door's database, for real: a pool of tokio-postgres connections.
//!
//! The pool's own manager, not deadpool-postgres: each connection's message stream is
//! read here, so the engine's notices (a WARNING about path truncation, say) reach the
//! call that caused them instead of being dropped.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use deadpool::managed::{self, Metrics, Object, PoolError, RecycleError, RecycleResult};
use futures::future::poll_fn;
use tokio_postgres::{AsyncMessage, CancelToken, Client, NoTls, SimpleQueryMessage};

use super::config::{CoreConfig, PgConfig};
use super::db::{Answer, Backend, Canceller, Checkout, Notice, Session};
use super::outcome::DbError;

/// How long a call waits for a connection before it is refused as `busy`.
const WAIT_FOR_CONNECTION: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Notices kept per connection between two reads of them.
const NOTICES_KEPT: usize = 50;

type Listeners = Arc<Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>>;

pub struct Conn {
    client: Client,
    notices: Arc<Mutex<Vec<Notice>>>,
}

pub struct PgManager {
    config: tokio_postgres::Config,
    listeners: Listeners,
}

impl managed::Manager for PgManager {
    type Type = Conn;
    type Error = tokio_postgres::Error;

    async fn create(&self) -> Result<Conn, tokio_postgres::Error> {
        let (client, mut connection) = self.config.connect(NoTls).await?;
        let notices: Arc<Mutex<Vec<Notice>>> = Arc::default();
        let heard = notices.clone();
        tokio::spawn(async move {
            while let Some(message) = poll_fn(|cx| connection.poll_message(cx)).await {
                match message {
                    Ok(AsyncMessage::Notice(n)) => {
                        if let Ok(mut l) = heard.lock() {
                            if l.len() >= NOTICES_KEPT {
                                l.remove(0);
                            }
                            l.push(Notice {
                                severity: n.severity().to_string(),
                                message: n.message().to_string(),
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        });
        // Dead-caller detection: without it a backend whose caller died keeps running
        // until it next writes to the socket. The setting is per session.
        let _ = client
            .simple_query("set client_connection_check_interval = '10s'")
            .await;
        let fns = self.listeners.lock().map(|l| l.clone()).unwrap_or_default();
        for f in fns {
            f();
        }
        Ok(Conn { client, notices })
    }

    async fn recycle(&self, conn: &mut Conn, _: &Metrics) -> RecycleResult<tokio_postgres::Error> {
        if conn.client.is_closed() {
            return Err(RecycleError::Message("the connection is closed".into()));
        }
        if let Ok(mut l) = conn.notices.lock() {
            l.clear();
        }
        Ok(())
    }
}

pub type Pool = managed::Pool<PgManager>;

pub struct PgBackend {
    pool: Pool,
    listeners: Listeners,
}

/// How every connection is opened. `standard_conforming_strings` is pinned on in the startup
/// packet (no extra round trip): the statements quote values by doubling `'` only, which is
/// safe exactly when backslashes in a plain literal are ordinary characters.
pub fn connect_config(pg: &PgConfig) -> tokio_postgres::Config {
    let mut c = tokio_postgres::Config::new();
    c.host(&pg.host)
        .port(pg.port)
        .dbname(&pg.database)
        .user(&pg.user)
        .application_name("pgrdf-web-console")
        .options("-c standard_conforming_strings=on")
        .connect_timeout(CONNECT_TIMEOUT);
    if let Some(pw) = &pg.password {
        c.password(pw);
    }
    c
}

impl PgBackend {
    /// The pool holds the read connections plus one for the long-call lane.
    pub fn open(config: &CoreConfig) -> Result<Self, String> {
        let pg = connect_config(&config.pg);
        let listeners: Listeners = Arc::default();
        let pool = Pool::builder(PgManager {
            config: pg,
            listeners: listeners.clone(),
        })
        .max_size(config.pool_reads + 1)
        .wait_timeout(Some(WAIT_FOR_CONNECTION))
        .create_timeout(Some(CONNECT_TIMEOUT))
        .runtime(deadpool::Runtime::Tokio1)
        .build()
        .map_err(|e| format!("the connection pool could not be built: {e}"))?;
        Ok(Self { pool, listeners })
    }
}

pub fn db_error(e: &tokio_postgres::Error) -> DbError {
    match e.as_db_error() {
        Some(d) => DbError {
            code: Some(d.code().code().to_string()),
            message: d.message().to_string(),
            hint: d.hint().map(str::to_string),
            detail: d.detail().map(str::to_string),
        },
        None => DbError {
            code: None,
            message: e.to_string(),
            ..Default::default()
        },
    }
}

#[async_trait]
impl Backend for PgBackend {
    async fn checkout(&self) -> Result<Box<dyn Session>, Checkout> {
        match self.pool.get().await {
            Ok(obj) => Ok(Box::new(PgSession { obj: Some(obj) })),
            Err(PoolError::Timeout(_)) => Err(Checkout::Busy),
            Err(PoolError::Backend(e)) => Err(Checkout::Failed(db_error(&e))),
            Err(e) => Err(Checkout::Failed(DbError {
                code: None,
                message: e.to_string(),
                ..Default::default()
            })),
        }
    }
    fn on_new_connection(&self, f: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut l) = self.listeners.lock() {
            l.push(f);
        }
    }
    async fn close(&self) {
        self.pool.close();
    }
}

struct PgSession {
    obj: Option<Object<PgManager>>,
}

impl PgSession {
    fn conn(&self) -> &Conn {
        self.obj
            .as_ref()
            .expect("a session is used only while it is held")
    }
}

#[async_trait]
impl Session for PgSession {
    fn take_notices(&mut self) -> Vec<Notice> {
        self.conn()
            .notices
            .lock()
            .map(|mut l| std::mem::take(&mut *l))
            .unwrap_or_default()
    }
    async fn batch(&mut self, sql: &str) -> Result<Answer, DbError> {
        let messages = self
            .conn()
            .client
            .simple_query(sql)
            .await
            .map_err(|e| db_error(&e))?;
        Ok(messages.iter().rev().find_map(|m| match m {
            SimpleQueryMessage::Row(row) => Some(row.get(0).map(str::to_string)),
            _ => None,
        }))
    }
    async fn rows(&mut self, sql: &str) -> Result<Vec<Option<String>>, DbError> {
        let messages = self
            .conn()
            .client
            .simple_query(sql)
            .await
            .map_err(|e| db_error(&e))?;
        // The rows of the last statement that described any (zero rows is an answer too).
        let mut last: Vec<Option<String>> = vec![];
        let mut current: Option<Vec<Option<String>>> = None;
        for m in &messages {
            match m {
                SimpleQueryMessage::RowDescription(_) => current = Some(vec![]),
                SimpleQueryMessage::Row(row) => current
                    .get_or_insert_with(Vec::new)
                    .push(row.get(0).map(str::to_string)),
                SimpleQueryMessage::CommandComplete(_) => {
                    if let Some(rows) = current.take() {
                        last = rows;
                    }
                }
                _ => {}
            }
        }
        Ok(last)
    }
    fn canceller(&self) -> Arc<dyn Canceller> {
        Arc::new(PgCanceller(self.conn().client.cancel_token()))
    }
    fn discard(mut self: Box<Self>) {
        if let Some(obj) = self.obj.take() {
            drop(Object::take(obj));
        }
    }
    fn pid(&self) -> Option<i32> {
        None
    }
}

struct PgCanceller(CancelToken);

#[async_trait]
impl Canceller for PgCanceller {
    async fn cancel(&self) {
        // PostgreSQL's own cancel request, on a new socket: no pooled connection is used.
        let _ = self.0.cancel_query(NoTls).await;
    }
}

#[cfg(test)]
mod connect_tests {
    use super::*;

    #[test]
    fn every_connection_pins_standard_conforming_strings() {
        let c = connect_config(&PgConfig {
            host: "127.0.0.1".into(),
            port: 5432,
            database: "db".into(),
            user: "u".into(),
            password: None,
        });
        assert_eq!(c.get_options(), Some("-c standard_conforming_strings=on"));
        assert_eq!(c.get_application_name(), Some("pgrdf-web-console"));
    }
}
