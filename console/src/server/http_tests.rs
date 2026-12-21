//! The served surface, end to end through the router, on a fake engine.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::http::{ServerOptions, app};
use crate::core::config::Posture;
use crate::core::engine::ShapePart;
use crate::core::gate::Core;
use crate::core::outcome::{DbError, Failure};
use crate::core::testing::{FakeEngine, feed_row, graph_row, identity};

pub(super) fn options(e: &FakeEngine) -> ServerOptions {
    let config = crate::core::config::CoreConfig {
        instance: "test".into(),
        expected_role: "pgrdf_mcp__test".into(),
        door: "test.door".into(),
        posture: Posture::Full,
        pool_reads: 4,
        pg: crate::core::config::PgConfig {
            host: "h".into(),
            port: 1,
            database: "d".into(),
            user: "u".into(),
            password: None,
        },
    };
    ServerOptions {
        core: Core::new(config, Arc::new(e.clone())),
        allowed_hosts: vec!["console.local".into()],
        feed_interval_ms: 20,
        activity_interval_ms: 20,
        shape_auto_max_triples: 2_000_000,
        ui_dir: None,
        auth: None,
        public_url: "http://127.0.0.1:3301".into(),
        mcp_exposed: true,
        mcp_admin_scope: None,
        mcp_switch_from: vec![],
    }
}

pub(super) fn bench() -> FakeEngine {
    FakeEngine::with(|s| {
        s.graphs = vec![graph_row(7, "urn:g", 40), graph_row(8, "urn:h", 3)];
        s.sample = Ok(vec![["urn:s".into(), "urn:p".into(), "o".into()]]);
        s.shape
            .insert(ShapePart::Classes, vec![("urn:C".into(), 4)]);
        s.shape
            .insert(ShapePart::Predicates, vec![("urn:p".into(), 40)]);
    })
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: String,
}
impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.body))
    }
}

async fn ask(app: &Router, method: &str, uri: &str, headers: &[(&str, &str)]) -> Reply {
    let mut req = Request::builder().method(method).uri(uri);
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        req = req.header("host", "127.0.0.1:3301");
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

async fn get(app: &Router, uri: &str) -> Reply {
    ask(app, "GET", uri, &[]).await
}
async fn post(app: &Router, uri: &str) -> Reply {
    ask(app, "POST", uri, &[("content-type", "application/json")]).await
}

#[tokio::test]
async fn health_says_the_process_is_up_and_asks_the_database_nothing() {
    let e = bench();
    let r = get(&app(options(&e)), "/api/health").await;
    assert_eq!((r.status, r.json()), (StatusCode::OK, json!({"ok": true})));
    assert_eq!(e.calls(|c| c.identity), 0);
}

#[tokio::test]
async fn a_request_whose_host_is_not_a_loopback_name_is_refused_with_403() {
    let r = ask(
        &app(options(&bench())),
        "GET",
        "/api/health",
        &[("host", "evil.example")],
    )
    .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert_eq!(r.json()["policy"], json!("host not allowed"));
}

#[tokio::test]
async fn a_host_named_in_the_allowed_list_is_served() {
    let r = ask(
        &app(options(&bench())),
        "GET",
        "/api/health",
        &[("host", "Console.Local:8443")],
    )
    .await;
    assert_eq!(r.status, StatusCode::OK);
}

#[tokio::test]
async fn a_request_that_can_change_something_must_be_json() {
    let r = ask(
        &app(options(&bench())),
        "POST",
        "/api/graphs/shape?iri=urn:g&part=classes",
        &[("content-type", "text/plain")],
    )
    .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["policy"], json!("content type"));
}

#[tokio::test]
async fn a_request_that_can_change_something_is_refused_from_another_origin() {
    let r = ask(
        &app(options(&bench())),
        "POST",
        "/api/graphs/shape?iri=urn:g&part=classes",
        &[
            ("content-type", "application/json"),
            ("origin", "https://evil.example"),
        ],
    )
    .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert_eq!(r.json()["policy"], json!("origin not allowed"));
}

#[tokio::test]
async fn no_response_carries_a_cors_header() {
    let a = app(options(&bench()));
    for uri in ["/api/health", "/api/graphs", "/", "/api/nope"] {
        let r = ask(&a, "GET", uri, &[("origin", "https://evil.example")]).await;
        assert!(
            !r.headers
                .keys()
                .any(|k| k.as_str().starts_with("access-control-")),
            "{uri}"
        );
    }
}

#[tokio::test]
async fn an_unknown_api_route_is_a_404_refusal_in_json() {
    let r = get(&app(options(&bench())), "/api/nope").await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["policy"], json!("no such route"));
}

#[tokio::test]
async fn a_method_a_route_does_not_serve_is_a_405_naming_what_it_does() {
    let r = ask(
        &app(options(&bench())),
        "DELETE",
        "/api/graphs",
        &[("content-type", "application/json")],
    )
    .await;
    assert_eq!(r.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(r.headers["allow"], "GET");
}

#[tokio::test]
async fn the_root_serves_the_ui_page_with_a_policy_that_allows_only_its_own_origin() {
    let r = get(&app(options(&bench())), "/").await;
    assert_eq!(r.status, StatusCode::OK);
    assert!(
        r.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/html")
    );
    assert!(
        r.headers["content-security-policy"]
            .to_str()
            .unwrap()
            .starts_with("default-src 'self'; script-src 'self';")
    );
    assert!(
        r.body.contains("<html") || r.body.contains("<!doctype") || r.body.contains("<!DOCTYPE")
    );
}

/// A folder standing in for a built UI, so the file tests never depend on `web/dist`.
fn ui_folder(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pgrdf-console-ui-{name}-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "<!doctype html><title>t</title>").unwrap();
    std::fs::write(dir.join("assets/index.css"), "body{}").unwrap();
    std::fs::write(dir.join("assets/index.js"), "export{}").unwrap();
    std::fs::write(dir.join("notes.txt"), "n").unwrap();
    dir
}

#[tokio::test]
async fn a_ui_file_is_served_with_its_own_content_type() {
    let mut o = options(&bench());
    o.ui_dir = Some(ui_folder("types"));
    let a = app(o);
    for (path, kind) in [
        ("/", "text/html"),
        ("/assets/index.css", "text/css"),
        ("/assets/index.js", "text/javascript"),
        ("/notes.txt", "text/plain"),
    ] {
        let r = get(&a, path).await;
        assert_eq!(r.status, StatusCode::OK, "{path}");
        assert!(
            r.headers["content-type"]
                .to_str()
                .unwrap()
                .starts_with(kind),
            "{path}"
        );
    }
    assert_eq!(
        get(&a, "/assets/missing.js").await.status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn a_path_that_climbs_out_of_the_ui_folder_is_not_served() {
    let a = app(options(&bench()));
    for uri in ["/../Cargo.toml", "/%2e%2e/package.json", "/nope.txt"] {
        assert_eq!(get(&a, uri).await.status, StatusCode::NOT_FOUND, "{uri}");
    }
}

#[tokio::test]
async fn the_door_route_gives_the_identity_and_what_the_server_is_set_to() {
    let r = get(&app(options(&bench())), "/api/door").await;
    let j = r.json();
    assert_eq!(j["outcome"], json!("result"));
    assert_eq!(j["data"]["role"]["verdict"], json!("confirmed"));
    assert_eq!(
        j["data"]["server"],
        json!({"shape_auto_max_triples": 2_000_000, "feed_interval_ms": 20})
    );
}

#[tokio::test]
async fn below_the_engine_floor_the_door_still_answers_and_every_read_is_a_refusal_that_says_why() {
    let e = FakeEngine::with(|s| s.identity = Ok(identity("pgrdf_mcp__test", "0.6.41")));
    let a = app(options(&e));
    assert_eq!(
        get(&a, "/api/door").await.json()["data"]["floor"]["met"],
        json!(false)
    );
    let l = get(&a, "/api/graphs").await;
    assert_eq!(
        (l.status, l.json()["policy"].clone()),
        (StatusCode::OK, json!("engine floor"))
    );
}

#[tokio::test]
async fn the_list_gives_totals_and_slim_rows() {
    let j = get(&app(options(&bench())), "/api/graphs").await.json();
    assert_eq!(j["data"]["graphs"][0]["iri"], json!("urn:g"));
    assert!(j["data"]["graphs"][0].get("owner").is_none());
    assert!(j["data"]["totals"].is_object());
}

#[tokio::test]
async fn asking_for_the_list_again_when_nothing_changed_costs_a_304() {
    let a = app(options(&bench()));
    let first = get(&a, "/api/graphs").await;
    let etag = first.headers["etag"].to_str().unwrap().to_string();
    let again = ask(&a, "GET", "/api/graphs", &[("if-none-match", &etag)]).await;
    assert_eq!(again.status, StatusCode::NOT_MODIFIED);
    assert!(again.body.is_empty());
}

#[tokio::test]
async fn a_lock_changes_the_list_even_though_the_change_sequence_did_not_move() {
    let e = bench();
    let a = app(options(&e));
    let etag = get(&a, "/api/graphs").await.headers["etag"]
        .to_str()
        .unwrap()
        .to_string();
    e.set(|s| {
        s.graphs[0].insert("locked".into(), json!(true));
    });
    assert_eq!(
        ask(&a, "GET", "/api/graphs", &[("if-none-match", &etag)])
            .await
            .status,
        StatusCode::OK
    );
}

#[tokio::test]
async fn a_database_that_cannot_be_reached_is_a_503_fault() {
    let e = FakeEngine::with(|s| {
        s.identity = Err(Failure::Db(DbError {
            message: "connection refused".into(),
            ..Default::default()
        }))
    });
    let r = get(&app(options(&e)), "/api/graphs").await;
    assert_eq!(r.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(r.json()["outcome"], json!("fault"));
}

#[tokio::test]
async fn a_list_too_large_for_one_response_is_refused_not_sent() {
    let e = FakeEngine::with(|s| {
        s.graphs = (0..3000)
            .map(|i| graph_row(i, &format!("urn:graph:{i:0>80}"), i))
            .collect()
    });
    let r = get(&app(options(&e)), "/api/graphs").await;
    assert_eq!(r.json()["policy"], json!("response size"));
}

#[tokio::test]
async fn the_glance_is_the_full_row_a_sample_and_the_shape_the_server_already_has() {
    let j = get(&app(options(&bench())), "/api/graphs/glance?iri=urn:g")
        .await
        .json();
    let d = &j["data"];
    assert_eq!(d["iri"], json!("urn:g"));
    assert_eq!(d["row"]["owner"], json!("pgrdf"));
    assert_eq!(d["sample"]["state"], json!("ok"));
    assert_eq!(d["sample"]["triples"][0], json!(["urn:s", "urn:p", "o"]));
    assert_eq!(d["shape"], json!({"state": "absent"}));
}

#[tokio::test]
async fn the_glance_never_computes_a_shape() {
    let e = bench();
    get(&app(options(&e)), "/api/graphs/glance?iri=urn:g").await;
    assert!(e.calls(|c| c.shape.is_empty()));
}

#[tokio::test]
async fn a_glance_at_a_graph_that_does_not_exist_is_a_refusal_that_names_it() {
    let j = get(&app(options(&bench())), "/api/graphs/glance?iri=urn:nope")
        .await
        .json();
    assert_eq!(j["policy"], json!("unknown graph"));
}

#[tokio::test]
async fn a_glance_without_a_graph_name_is_the_servers_own_400() {
    let r = get(&app(options(&bench())), "/api/graphs/glance").await;
    assert_eq!(
        (r.status, r.json()["policy"].clone()),
        (StatusCode::BAD_REQUEST, json!("missing argument"))
    );
}

#[tokio::test]
async fn a_sample_that_is_too_slow_does_not_hold_the_glance() {
    let e = bench();
    e.set(|s| s.sample_delay = Some(Duration::from_millis(400)));
    let started = std::time::Instant::now();
    let j = get(&app(options(&e)), "/api/graphs/glance?iri=urn:g")
        .await
        .json();
    assert!(started.elapsed() < Duration::from_millis(300));
    assert_eq!(j["data"]["row"]["iri"], json!("urn:g"));
    assert_eq!(j["data"]["sample"]["state"], json!("unavailable"));
    assert_eq!(j["data"]["sample"]["policy"], json!("call budget"));
}

#[tokio::test]
async fn a_shape_part_is_computed_on_request_and_then_shows_in_the_glance_as_cached() {
    let a = app(options(&bench()));
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=classes")
        .await
        .json();
    assert_eq!(s["data"]["rows"], json!([["urn:C", 4]]));
    assert_eq!(
        (s["data"]["stored"].clone(), s["data"]["from_cache"].clone()),
        (json!(true), json!(false))
    );
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await.json();
    assert_eq!(g["data"]["shape"]["state"], json!("cached"));
    assert_eq!(g["data"]["shape"]["classes"]["rows"], json!([["urn:C", 4]]));
}

#[tokio::test]
async fn a_part_the_server_already_has_for_this_content_is_not_computed_again_unless_forced() {
    let e = bench();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes").await;
    let again = post(&a, "/api/graphs/shape?iri=urn:g&part=classes")
        .await
        .json();
    assert_eq!(again["data"]["from_cache"], json!(true));
    assert_eq!(e.calls(|c| c.shape.len()), 1);
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes&force=1").await;
    assert_eq!(e.calls(|c| c.shape.len()), 2);
}

#[tokio::test]
async fn once_the_graph_has_changed_the_glance_shows_the_old_shape_as_stale() {
    let e = bench();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes").await;
    e.set(|s| {
        s.graphs[0].insert("change_seq".into(), json!(5));
    });
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await.json();
    assert_eq!(g["data"]["shape"]["state"], json!("stale"));
}

#[tokio::test]
async fn a_shape_computed_while_the_graph_was_being_written_is_returned_but_not_kept() {
    let e = bench();
    e.set(|s| {
        s.during_shape = Some(Arc::new(|s| {
            s.graphs[0].insert("change_seq".into(), json!(9));
        }))
    });
    let a = app(options(&e));
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=classes")
        .await
        .json();
    assert_eq!(
        (s["data"]["rows"].clone(), s["data"]["stored"].clone()),
        (json!([["urn:C", 4]]), json!(false))
    );
}

#[tokio::test]
async fn a_shape_of_a_graph_with_unverified_counts_is_returned_but_not_kept() {
    let e = bench();
    e.set(|s| {
        s.graphs[0].insert("counts_verified".into(), json!(false));
    });
    let s = post(
        &app(options(&e)),
        "/api/graphs/shape?iri=urn:g&part=classes",
    )
    .await
    .json();
    assert_eq!(s["data"]["stored"], json!(false));
}

#[tokio::test]
async fn while_a_part_is_being_computed_the_glance_says_so() {
    let e = bench();
    e.set(|s| s.shape_hangs = true);
    let a = app(options(&e));
    let a2 = a.clone();
    let pending =
        tokio::spawn(async move { post(&a2, "/api/graphs/shape?iri=urn:g&part=classes").await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await.json();
    assert_eq!(g["data"]["shape"]["state"], json!("computing"));
    pending.abort();
}

#[tokio::test]
async fn a_shape_whose_caller_left_is_cancelled_and_nothing_is_kept() {
    let e = bench();
    e.set(|s| s.shape_hangs = true);
    let a = app(options(&e));
    let a2 = a.clone();
    let pending =
        tokio::spawn(async move { post(&a2, "/api/graphs/shape?iri=urn:g&part=classes").await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    pending.abort(); // the caller leaves: its request future is dropped
    tokio::time::sleep(Duration::from_millis(30)).await;
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await.json();
    assert_eq!(
        g["data"]["shape"]["state"],
        json!("absent"),
        "no longer computing, nothing kept"
    );
}

#[tokio::test]
async fn an_unknown_shape_part_is_the_cores_refusal() {
    let j = post(
        &app(options(&bench())),
        "/api/graphs/shape?iri=urn:g&part=colours",
    )
    .await
    .json();
    assert_eq!(j["policy"], json!("invalid argument"));
}

/// A graph with 80 classes, the largest first, as the engine would rank them.
fn many_classes() -> FakeEngine {
    let e = bench();
    e.set(|s| {
        s.shape.insert(
            ShapePart::Classes,
            (0..80).map(|i| (format!("urn:C{i}"), 1000 - i)).collect(),
        );
    });
    e
}

fn rows_len(j: &Value) -> usize {
    j["data"]["rows"].as_array().map_or(0, Vec::len)
}

#[tokio::test]
async fn without_top_a_shape_part_is_the_top_5_as_before() {
    let e = many_classes();
    let s = post(
        &app(options(&e)),
        "/api/graphs/shape?iri=urn:g&part=classes",
    )
    .await
    .json();
    assert_eq!(rows_len(&s), 5);
    assert_eq!(
        (s["data"]["top"].clone(), s["data"]["complete"].clone()),
        (json!(5), json!(false))
    );
    assert_eq!(
        e.calls(|c| c.shape.clone()),
        vec![("urn:g".to_string(), ShapePart::Classes, 5)]
    );
}

#[tokio::test]
async fn a_shape_part_asked_for_its_top_n_passes_n_to_the_read_and_says_whether_it_is_complete() {
    let e = many_classes();
    let a = app(options(&e));
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=60")
        .await
        .json();
    assert_eq!(rows_len(&s), 60);
    assert_eq!(
        (
            s["data"]["top"].clone(),
            s["data"]["complete"].clone(),
            s["data"]["stored"].clone()
        ),
        (json!(60), json!(false), json!(true))
    );
    let p = post(&a, "/api/graphs/shape?iri=urn:g&part=predicates&top=200")
        .await
        .json();
    assert_eq!(
        (
            p["data"]["rows"].clone(),
            p["data"]["top"].clone(),
            p["data"]["complete"].clone()
        ),
        (json!([["urn:p", 40]]), json!(200), json!(true))
    );
    assert_eq!(
        e.calls(|c| c.shape.clone()),
        vec![
            ("urn:g".to_string(), ShapePart::Classes, 60),
            ("urn:g".to_string(), ShapePart::Predicates, 200)
        ]
    );
}

#[tokio::test]
async fn a_smaller_top_is_cut_from_a_larger_read_already_held_with_no_new_read() {
    let e = many_classes();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=60").await;
    for (top, want) in [("10", 10), ("60", 60)] {
        let s = post(
            &a,
            &format!("/api/graphs/shape?iri=urn:g&part=classes&top={top}"),
        )
        .await
        .json();
        assert_eq!(rows_len(&s), want, "top {top}");
        assert_eq!(s["data"]["rows"][0], json!(["urn:C0", 1000]));
        assert_eq!(
            (
                s["data"]["from_cache"].clone(),
                s["data"]["top"].clone(),
                s["data"]["complete"].clone()
            ),
            (json!(true), json!(want), json!(false))
        );
    }
    let d = post(&a, "/api/graphs/shape?iri=urn:g&part=classes")
        .await
        .json();
    assert_eq!(
        (rows_len(&d), d["data"]["from_cache"].clone()),
        (5, json!(true))
    );
    assert_eq!(e.calls(|c| c.shape.len()), 1);
}

#[tokio::test]
async fn a_larger_top_than_the_read_held_reads_again_and_keeps_the_larger_read() {
    let e = many_classes();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes").await;
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=60")
        .await
        .json();
    assert_eq!(
        (
            rows_len(&s),
            s["data"]["from_cache"].clone(),
            s["data"]["stored"].clone()
        ),
        (60, json!(false), json!(true))
    );
    let again = post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=30")
        .await
        .json();
    assert_eq!(
        (rows_len(&again), again["data"]["from_cache"].clone()),
        (30, json!(true))
    );
    assert_eq!(
        e.calls(|c| c.shape.iter().map(|(_, _, n)| *n).collect::<Vec<_>>()),
        vec![5, 60]
    );
}

#[tokio::test]
async fn a_larger_top_is_answered_from_a_read_that_already_held_every_row() {
    // urn:g has one class: the top-5 read held fewer than it asked for, so it is the whole list.
    let e = bench();
    let a = app(options(&e));
    let first = post(&a, "/api/graphs/shape?iri=urn:g&part=classes")
        .await
        .json();
    assert_eq!(first["data"]["complete"], json!(true));
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=200")
        .await
        .json();
    assert_eq!(
        (
            s["data"]["rows"].clone(),
            s["data"]["from_cache"].clone(),
            s["data"]["top"].clone(),
            s["data"]["complete"].clone()
        ),
        (json!([["urn:C", 4]]), json!(true), json!(200), json!(true))
    );
    assert_eq!(e.calls(|c| c.shape.len()), 1);
}

#[tokio::test]
async fn force_reads_again_whatever_top_is_held() {
    let e = many_classes();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=60").await;
    let s = post(
        &a,
        "/api/graphs/shape?iri=urn:g&part=classes&top=10&force=1",
    )
    .await
    .json();
    assert_eq!(
        (rows_len(&s), s["data"]["from_cache"].clone()),
        (10, json!(false))
    );
    assert_eq!(
        e.calls(|c| c.shape.iter().map(|(_, _, n)| *n).collect::<Vec<_>>()),
        vec![60, 10]
    );
}

#[tokio::test]
async fn the_glance_shows_the_first_5_of_a_larger_read_as_it_always_did() {
    let e = many_classes();
    let a = app(options(&e));
    post(&a, "/api/graphs/shape?iri=urn:g&part=classes&top=200").await;
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await;
    let j = g.json();
    let classes = &j["data"]["shape"]["classes"];
    assert_eq!(classes["rows"].as_array().map(Vec::len), Some(5));
    assert_eq!(classes["rows"][0], json!(["urn:C0", 1000]));
    assert!(
        classes.get("top").is_none(),
        "the glance's shape is what it was: {classes}"
    );
    assert!(g.body.len() < 8 * 1024, "{} bytes", g.body.len());
}

#[tokio::test]
async fn a_top_that_is_not_a_whole_number_from_1_to_200_is_refused_before_any_read() {
    let e = many_classes();
    let a = app(options(&e));
    for bad in ["0", "201", "-1", "2.5", "abc", "", "99999999999"] {
        let r = post(
            &a,
            &format!("/api/graphs/shape?iri=urn:g&part=classes&top={bad}"),
        )
        .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "top={bad}");
        assert_eq!(r.json()["policy"], json!("invalid argument"), "top={bad}");
    }
    assert_eq!(e.calls(|c| (c.row, c.shape.len())), (0, 0));
}

#[tokio::test]
async fn the_class_map_ignores_top() {
    let r = post(
        &app(options(&bench())),
        "/api/graphs/shape?iri=urn:g&part=links&top=abc",
    )
    .await;
    assert_eq!(r.status, StatusCode::OK);
    let j = r.json();
    assert_eq!(j["data"]["part"], json!("links"));
    assert!(j["data"].get("top").is_none());
}

#[tokio::test]
async fn a_glance_stays_within_8_kb_even_when_the_sampled_values_are_large() {
    let e = bench();
    let big = "z".repeat(5000);
    e.set(|s| {
        s.sample = Ok((0..10)
            .map(|_| [big.clone(), big.clone(), big.clone()])
            .collect())
    });
    let r = get(&app(options(&e)), "/api/graphs/glance?iri=urn:g").await;
    assert!(r.body.len() < 8 * 1024, "{} bytes", r.body.len());
}

#[tokio::test]
async fn the_event_stream_names_a_graph_when_an_act_on_it_commits_and_the_feed_is_followed_only_while_somebody_listens()
 {
    let e = bench();
    e.set(|s| {
        s.feed.push_back(Ok(vec![feed_row("900", None, None)]));
        s.feed
            .push_back(Ok(vec![feed_row("950", Some((7, "urn:g")), None)]));
    });
    let a = app(options(&e));
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(e.calls(|c| c.feed.is_empty()), "nobody listens yet");

    let req = Request::builder()
        .uri("/api/events")
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap();
    let res = a.clone().oneshot(req).await.unwrap();
    assert!(
        res.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    let mut body = res.into_body();
    let mut seen = String::new();
    let until = tokio::time::Instant::now() + Duration::from_secs(2);
    while !seen.contains("event: inventory") && tokio::time::Instant::now() < until {
        if let Ok(Some(Ok(frame))) =
            tokio::time::timeout(Duration::from_millis(200), body.frame()).await
            && let Some(d) = frame.data_ref()
        {
            seen.push_str(&String::from_utf8_lossy(d));
        }
    }
    assert!(seen.contains("event: inventory"), "{seen}");
    assert!(seen.contains(r#""changed":["urn:g"]"#), "{seen}");
    drop(body);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let polls = e.calls(|c| c.feed.len());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        e.calls(|c| c.feed.len()),
        polls,
        "the feed stops once nobody listens"
    );
}

// ── calls ────────────────────────────────────────────────────────────────────

use crate::core::testing::{FakeBackend, Step, sql_error, value};

fn options_with_tools(steps: Vec<Step>) -> (ServerOptions, FakeBackend) {
    use crate::core::toolkit::tests::{env, opening, tools};
    let mut all = opening("pgrdf_mcp__bench");
    all.extend(steps);
    let b = FakeBackend::new(all);
    let k = crate::core::toolkit::Toolkit::new(Arc::new(b.clone()), env(Posture::Full), tools());
    let mut o = options(&bench());
    o.core = Core::with_toolkit(o.core.config().clone(), Arc::new(bench()), Some(k));
    (o, b)
}

async fn post_body(app: &Router, uri: &str, body: &str) -> Reply {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

#[tokio::test]
async fn the_registry_route_lists_every_capability_with_its_class_budget_and_arguments() {
    let (o, _) = options_with_tools(vec![]);
    let j = get(&app(o), "/api/capabilities").await.json();
    let caps = j["data"]["capabilities"].as_array().unwrap();
    assert_eq!(caps.len(), 4);
    assert_eq!(caps[0]["name"], json!("echo"));
    assert_eq!(caps[0]["class"], json!("read"));
    assert_eq!(
        caps[0]["budget_s"],
        json!(90),
        "a whole number, as v0.3 wrote it"
    );
}

#[tokio::test]
async fn a_call_answers_with_an_envelope_the_call_the_door_the_outcome_and_its_data() {
    let (o, _) = options_with_tools(vec![value("\"hi\"")]);
    let r = post_body(&app(o), "/api/call/echo", r#"{"args":{"text":"hi"}}"#).await;
    assert_eq!(r.status, StatusCode::OK);
    let j = r.json();
    let keys: Vec<&String> = j.as_object().unwrap().keys().collect();
    assert_eq!(&keys[..3], ["call", "door", "outcome"]);
    assert_eq!(j["call"]["id"], json!("c-0001"));
    assert_eq!(j["call"]["capability"], json!("echo"));
    assert_eq!(j["call"]["state"], json!("finished"));
    assert_eq!(j["call"]["via"], json!("api"));
    assert_eq!(j["data"]["echo"], json!("hi"));
    assert!(j["text"].as_str().unwrap().starts_with("ECHO          hi"));
}

#[tokio::test]
async fn a_call_with_no_body_runs_with_no_arguments() {
    let (o, _) = options_with_tools(vec![value("1"), value("2")]);
    let j = post_body(&app(o), "/api/call/two", "").await.json();
    assert_eq!(j["outcome"], json!("result"));
}

#[tokio::test]
async fn a_refusal_is_a_200_with_the_refusal() {
    let (o, _) = options_with_tools(vec![sql_error("42501", "denied")]);
    let r = post_body(&app(o), "/api/call/two", "{}").await;
    assert_eq!(
        (r.status, r.json()["sqlstate"].clone()),
        (StatusCode::OK, json!("42501"))
    );
}

#[tokio::test]
async fn a_fault_that_never_reached_the_database_is_a_503() {
    let (mut o, _) = options_with_tools(vec![]);
    let b = FakeBackend::new([Step::Lost, Step::Lost]);
    let k = crate::core::toolkit::Toolkit::new(
        Arc::new(b),
        crate::core::toolkit::tests::env(Posture::Full),
        crate::core::toolkit::tests::tools(),
    );
    o.core = Core::with_toolkit(o.core.config().clone(), Arc::new(bench()), Some(k));
    let r = post_body(&app(o), "/api/call/two", "{}").await;
    assert_eq!(
        (r.status, r.json()["outcome"].clone()),
        (StatusCode::SERVICE_UNAVAILABLE, json!("fault"))
    );
}

#[tokio::test]
async fn a_capability_the_registry_does_not_hold_is_the_cores_refusal() {
    let (o, _) = options_with_tools(vec![]);
    let j = post_body(&app(o), "/api/call/nosuch", "{}").await.json();
    assert_eq!(j["policy"], json!("unknown capability"));
}

#[tokio::test]
async fn a_body_that_is_not_json_or_whose_args_are_not_an_object_is_the_servers_400() {
    let (o, _) = options_with_tools(vec![]);
    let a = app(o);
    for body in ["not json", r#"{"args":[1]}"#, "[1,2]"] {
        let r = post_body(&a, "/api/call/two", body).await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid body")),
            "{body}"
        );
    }
}

#[tokio::test]
async fn a_body_over_the_ceiling_is_a_413_that_names_the_ceiling() {
    let (o, _) = options_with_tools(vec![]);
    let big = format!(
        r#"{{"args":{{"text":"{}"}}}}"#,
        "x".repeat(4 * 1024 * 1024 + 10)
    );
    let r = post_body(&app(o), "/api/call/echo", &big).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(r.json()["policy"], json!("request size"));
}

#[tokio::test]
async fn a_read_whose_caller_left_is_cancelled() {
    let (o, b) = options_with_tools(vec![value("1"), Step::UntilCancelled]);
    let a = app(o);
    let a2 = a.clone();
    let pending = tokio::spawn(async move { post_body(&a2, "/api/call/two", "{}").await });
    tokio::time::sleep(Duration::from_millis(40)).await;
    pending.abort();
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(b.count(|c| &c.cancels), 1);
    let j = get(&a, "/api/calls").await.json();
    assert_eq!(j["data"]["calls"][0]["state"], json!("cancelled"));
}

#[tokio::test]
async fn a_long_budget_call_keeps_running_when_its_caller_leaves_and_its_envelope_is_kept_by_id() {
    let (o, b) = options_with_tools(vec![
        Step::Slow(Duration::from_millis(80), Some("1".into())),
        value("2"),
    ]);
    let a = app(o);
    let a2 = a.clone();
    let pending = tokio::spawn(async move { post_body(&a2, "/api/call/write", "{}").await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    pending.abort();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(b.count(|c| &c.cancels), 0);
    let j = get(&a, "/api/calls/c-0001").await.json();
    assert_eq!(j["call"]["state"], json!("finished"));
    assert_eq!(j["outcome"], json!("result"));
}

#[tokio::test]
async fn a_running_call_can_be_cancelled_by_id() {
    let (o, b) = options_with_tools(vec![Step::UntilCancelled]);
    let a = app(o);
    let a2 = a.clone();
    let pending = tokio::spawn(async move { post_body(&a2, "/api/call/write", "{}").await });
    tokio::time::sleep(Duration::from_millis(40)).await;
    let d = ask(
        &a,
        "DELETE",
        "/api/calls/c-0001",
        &[("content-type", "application/json")],
    )
    .await;
    assert_eq!(d.status, StatusCode::OK);
    let done = pending.await.unwrap().json();
    assert_eq!(done["call"]["state"], json!("cancelled"));
    assert_eq!(b.count(|c| &c.cancels), 1);
}

#[tokio::test]
async fn a_call_id_nobody_has_is_a_404() {
    let (o, _) = options_with_tools(vec![]);
    let r = get(&app(o), "/api/calls/c-9999").await;
    assert_eq!(
        (r.status, r.json()["policy"].clone()),
        (StatusCode::NOT_FOUND, json!("no such call"))
    );
}

#[tokio::test]
async fn the_event_stream_says_when_a_call_starts_and_when_it_ends() {
    let (o, _) = options_with_tools(vec![value("1"), value("2")]);
    let a = app(o);
    let req = Request::builder()
        .uri("/api/events")
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap();
    let mut body = a.clone().oneshot(req).await.unwrap().into_body();
    post_body(&a, "/api/call/two", "{}").await;
    let mut seen = String::new();
    let until = tokio::time::Instant::now() + Duration::from_secs(2);
    while seen.matches("event: call").count() < 2 && tokio::time::Instant::now() < until {
        if let Ok(Some(Ok(frame))) =
            tokio::time::timeout(Duration::from_millis(200), body.frame()).await
            && let Some(d) = frame.data_ref()
        {
            seen.push_str(&String::from_utf8_lossy(d));
        }
    }
    assert!(seen.contains(r#""state":"running""#), "{seen}");
    assert!(
        seen.contains(r#""state":"finished""#) && seen.contains(r#""outcome":"result""#),
        "{seen}"
    );
}

// ── /mcp ─────────────────────────────────────────────────────────────────────

async fn mcp(
    app: &Router,
    body: Value,
    headers: &[(&str, &str)],
) -> (StatusCode, Value, HeaderMap) {
    mcp_from(app, body, headers, None).await
}

/// An MCP request as it arrives from `peer`, when one is named.
async fn mcp_from(
    app: &Router,
    body: Value,
    headers: &[(&str, &str)],
    peer: Option<&str>,
) -> (StatusCode, Value, HeaderMap) {
    let mut req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    if body["method"] != json!("initialize") {
        req = req.header("mcp-protocol-version", "2025-11-25");
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut req = req.body(Body::from(body.to_string())).unwrap();
    if let Some(p) = peer {
        req.extensions_mut()
            .insert(ConnectInfo(p.parse::<SocketAddr>().unwrap()));
    }
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let json_text = if headers
        .get("content-type")
        .is_some_and(|v| v.to_str().unwrap().starts_with("text/event-stream"))
    {
        text.lines()
            .filter_map(|l| l.strip_prefix("data:"))
            .map(str::trim)
            .rfind(|l| l.starts_with('{'))
            .unwrap_or("null")
            .to_string()
    } else {
        text
    };
    (
        status,
        serde_json::from_str(&json_text).unwrap_or(Value::Null),
        headers,
    )
}

fn initialize() -> Value {
    json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
           "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}})
}

#[tokio::test]
async fn mcp_initialize_names_the_server_and_gives_its_instructions() {
    let (o, _) = options_with_tools(vec![]);
    let (status, j, _) = mcp(&app(o), initialize(), &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        j["result"]["serverInfo"]["name"],
        json!("pgrdf-web-console")
    );
    assert_eq!(j["result"]["protocolVersion"], json!("2025-11-25"));
    assert!(
        j["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("door test.door"),
        "{j}"
    );
}

#[tokio::test]
async fn mcp_lists_the_toolkits_tools() {
    let (o, _) = options_with_tools(vec![]);
    let (_, j, _) = mcp(
        &app(o),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        &[],
    )
    .await;
    let tools = j["result"]["tools"]
        .as_array()
        .unwrap_or_else(|| panic!("{j}"));
    assert_eq!(tools.len(), 4);
    assert_eq!(tools[0]["name"], json!("pgrdf_echo"));
    assert_eq!(tools[0]["inputSchema"]["required"], json!(["text"]));
}

#[tokio::test]
async fn mcp_a_call_returns_the_text_for_a_person_and_the_document_for_the_agent() {
    let (o, _) = options_with_tools(vec![value("\"hi\"")]);
    let a = app(o);
    let call = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "pgrdf_echo", "arguments": {"text": "hi"}}});
    let (_, j, _) = mcp(&a, call, &[]).await;
    let r = &j["result"];
    assert_eq!(r["isError"], json!(false), "{j}");
    assert_eq!(r["content"][0]["annotations"]["audience"], json!(["user"]));
    assert!(
        r["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("ECHO          hi")
    );
    assert_eq!(
        r["content"][1]["annotations"]["audience"],
        json!(["assistant"])
    );
    let doc: Value = serde_json::from_str(r["content"][1]["text"].as_str().unwrap()).unwrap();
    assert_eq!(doc, json!({"echo": "hi", "_door": "bench.door"}));
    let calls = get(&a, "/api/calls").await.json();
    assert_eq!(calls["data"]["calls"][0]["via"], json!("mcp"));
}

#[tokio::test]
async fn mcp_a_refusal_is_an_error_result_with_its_typed_document() {
    let (o, _) = options_with_tools(vec![sql_error("42501", "denied")]);
    let call = json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "pgrdf_two", "arguments": {}}});
    let (_, j, _) = mcp(&app(o), call, &[]).await;
    assert_eq!(j["result"]["isError"], json!(true));
    let doc: Value =
        serde_json::from_str(j["result"]["content"][1]["text"].as_str().unwrap()).unwrap();
    assert_eq!(doc["refused"], json!(true));
    assert_eq!(doc["sqlstate"], json!("42501"));
}

#[tokio::test]
async fn mcp_refuses_a_page_from_another_origin_and_a_foreign_host() {
    let (o, _) = options_with_tools(vec![]);
    let a = app(o);
    let (status, _, _) = mcp(&a, initialize(), &[("origin", "https://evil.example")]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let mut req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "evil.example")
        .header("content-type", "application/json");
    req = req.header("accept", "application/json, text/event-stream");
    let res = a
        .clone()
        .oneshot(req.body(Body::from(initialize().to_string())).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn mcp_a_client_that_goes_away_cancels_its_call() {
    let (o, b) = options_with_tools(vec![value("1"), Step::UntilCancelled]);
    let a = app(o);
    let a2 = a.clone();
    let call = json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "pgrdf_two", "arguments": {}}});
    let pending = tokio::spawn(async move { mcp(&a2, call, &[]).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    pending.abort();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(b.count(|c| &c.cancels), 1);
    let calls = get(&a, "/api/calls").await.json();
    assert_eq!(calls["data"]["calls"][0]["state"], json!("cancelled"));
}

#[tokio::test]
async fn mcp_a_cancel_notification_stops_the_call_with_that_id_and_its_response_ends() {
    let (o, b) = options_with_tools(vec![value("1"), Step::UntilCancelled]);
    let a = app(o);
    let a2 = a.clone();
    let call = json!({"jsonrpc": "2.0", "id": 777, "method": "tools/call", "params": {"name": "pgrdf_two", "arguments": {}}});
    let pending = tokio::spawn(async move { mcp(&a2, call, &[]).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, _, _) =
        mcp(&a, json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 777}}), &[]).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let ended = tokio::time::timeout(Duration::from_secs(2), pending).await;
    assert!(ended.is_ok(), "the cancelled call's response must end");
    assert_eq!(b.count(|c| &c.cancels), 1);
}

// ── logins ───────────────────────────────────────────────────────────────────

use crate::server::auth::testkeys;

async fn oauth_options() -> ServerOptions {
    let mut o = options(&bench());
    let settings = crate::server::auth::OAuthSettings {
        issuer: testkeys::ISSUER.into(),
        jwks: crate::server::auth::JwksSource::Document(testkeys::jwks()),
        audience: testkeys::AUDIENCE.into(),
        resource: testkeys::AUDIENCE.into(),
        scopes: vec!["mcp:tools".into()],
        scopes_supported: vec!["mcp:tools".into()],
        algorithms: vec![jsonwebtoken::Algorithm::EdDSA],
        leeway_s: 30,
        client_id: Some("console-ui".into()),
        metadata_url: "http://127.0.0.1:3301/.well-known/oauth-protected-resource/mcp".into(),
    };
    o.auth = Some(crate::server::auth::OAuth::open(settings).await.unwrap());
    o
}

#[tokio::test]
async fn with_logins_off_nothing_asks_for_a_token_and_the_page_says_so() {
    let a = app(options(&bench()));
    assert_eq!(get(&a, "/api/graphs").await.status, StatusCode::OK);
    assert_eq!(get(&a, "/api/auth").await.json(), json!({"mode": "none"}));
    assert_eq!(
        get(&a, "/.well-known/oauth-protected-resource/mcp")
            .await
            .status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn with_logins_on_the_api_and_mcp_need_a_token_and_say_where_to_get_one() {
    let a = app(oauth_options().await);
    for (method, uri) in [("GET", "/api/graphs"), ("POST", "/mcp")] {
        let r = ask(&a, method, uri, &[("content-type", "application/json")]).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{uri}");
        assert_eq!(
            r.headers["www-authenticate"],
            "Bearer resource_metadata=\"http://127.0.0.1:3301/.well-known/oauth-protected-resource/mcp\""
        );
        assert_eq!(r.json()["policy"], json!("login required"), "{uri}");
    }
}

#[tokio::test]
async fn a_valid_token_is_let_through() {
    let a = app(oauth_options().await);
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let r = ask(&a, "GET", "/api/graphs", &[("authorization", &token)]).await;
    assert_eq!(r.status, StatusCode::OK);
}

#[tokio::test]
async fn a_bad_token_is_refused_with_its_reason() {
    let a = app(oauth_options().await);
    let mut c = testkeys::claims();
    c["iss"] = json!("https://evil.example");
    let token = format!("Bearer {}", testkeys::sign(&c));
    let r = ask(&a, "GET", "/api/graphs", &[("authorization", &token)]).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    assert_eq!(r.json()["policy"], json!("login refused"));
    assert!(!r.body.contains(&token[7..]), "the token is never echoed");
}

#[tokio::test]
async fn a_token_without_the_scope_is_a_403_that_names_it() {
    let a = app(oauth_options().await);
    let mut c = testkeys::claims();
    c["scope"] = json!("openid");
    let token = format!("Bearer {}", testkeys::sign(&c));
    let r = ask(&a, "GET", "/api/graphs", &[("authorization", &token)]).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    let challenge = r.headers["www-authenticate"].to_str().unwrap();
    assert!(
        challenge.contains("error=\"insufficient_scope\"")
            && challenge.contains("scope=\"mcp:tools\""),
        "{challenge}"
    );
}

#[tokio::test]
async fn the_page_health_the_login_settings_and_the_metadata_stay_public() {
    let a = app(oauth_options().await);
    assert_eq!(get(&a, "/").await.status, StatusCode::OK);
    assert_eq!(get(&a, "/api/health").await.status, StatusCode::OK);
    let auth = get(&a, "/api/auth").await.json();
    assert_eq!(auth["mode"], json!("oauth"));
    assert_eq!(auth["issuer"], json!(testkeys::ISSUER));
    assert_eq!(auth["client_id"], json!("console-ui"));
    for uri in [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
    ] {
        let m = get(&a, uri).await;
        assert_eq!(m.status, StatusCode::OK, "{uri}");
        assert_eq!(m.json()["authorization_servers"], json!([testkeys::ISSUER]));
    }
}

#[tokio::test]
async fn with_logins_on_every_call_names_who_made_it() {
    let (mut o, _) = options_with_tools(vec![value("1"), value("2"), value("1"), value("2")]);
    o.auth = oauth_options().await.auth;
    let a = app(o);
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let req = Request::builder()
        .method("POST")
        .uri("/api/call/two")
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .header("authorization", &token)
        .body(Body::from("{}"))
        .unwrap();
    assert_eq!(
        a.clone().oneshot(req).await.unwrap().status(),
        StatusCode::OK
    );
    let (_, j, _) = mcp(
        &a,
        json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "pgrdf_two", "arguments": {}}}),
        &[("authorization", &token)],
    )
    .await;
    assert_eq!(j["result"]["isError"], json!(false), "{j}");
    let calls = ask(&a, "GET", "/api/calls", &[("authorization", &token)])
        .await
        .json();
    assert_eq!(
        calls["data"]["calls"][0]["who"],
        json!("user-1"),
        "the mcp call"
    );
    assert_eq!(
        calls["data"]["calls"][1]["who"],
        json!("user-1"),
        "the api call"
    );
}

#[tokio::test]
async fn with_logins_on_the_page_may_reach_the_issuer_and_nothing_else() {
    let a = app(oauth_options().await);
    let csp = get(&a, "/").await.headers["content-security-policy"]
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        csp.contains("connect-src 'self' https://id.example;"),
        "{csp}"
    );
    let off = app(options(&bench()));
    let csp = get(&off, "/").await.headers["content-security-policy"]
        .to_str()
        .unwrap()
        .to_string();
    assert!(!csp.contains("connect-src"), "{csp}");
}

#[tokio::test]
async fn mcp_a_call_that_asks_for_progress_gets_each_step_before_its_result() {
    let (o, _) = options_with_tools(vec![value("1"), value("2")]);
    let a = app(o);
    let call = json!({"jsonrpc": "2.0", "id": 11, "method": "tools/call",
                      "params": {"name": "pgrdf_two", "arguments": {}, "_meta": {"progressToken": "p-1"}}});
    let req = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .body(Body::from(call.to_string()))
        .unwrap();
    let res = a.oneshot(req).await.unwrap();
    assert!(
        res.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    let body =
        String::from_utf8_lossy(&res.into_body().collect().await.unwrap().to_bytes()).into_owned();
    let messages: Vec<Value> = body
        .lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .map(str::trim)
        .filter(|l| l.starts_with('{'))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let progress: Vec<&Value> = messages
        .iter()
        .filter(|m| m["method"] == json!("notifications/progress"))
        .collect();
    assert_eq!(progress.len(), 2, "{body}");
    assert_eq!(progress[0]["params"]["progressToken"], json!("p-1"));
    assert_eq!(progress[1]["params"]["message"], json!("statement 2 of 2"));
    assert_eq!(
        messages.last().unwrap()["result"]["isError"],
        json!(false),
        "the result comes last"
    );
}

// ── /mcp: who uses it, and the switch ─────────────────────────────────────────

const LOCAL: Option<&str> = Some("127.0.0.1:50001");

/// Any request, as it arrives from `peer` when one is named.
async fn send_from(
    app: &Router,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: &str,
    peer: Option<&str>,
) -> Reply {
    let mut req = Request::builder().method(method).uri(uri);
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        req = req.header("host", "127.0.0.1:3301");
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut req = req.body(Body::from(body.to_string())).unwrap();
    if let Some(p) = peer {
        req.extensions_mut()
            .insert(ConnectInfo(p.parse::<SocketAddr>().unwrap()));
    }
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

async fn switch_mcp(app: &Router, on: bool, peer: Option<&str>, extra: &[(&str, &str)]) -> Reply {
    let mut headers = vec![("content-type", "application/json")];
    headers.extend_from_slice(extra);
    send_from(
        app,
        "POST",
        "/api/mcp/exposure",
        &headers,
        &json!({"on": on}).to_string(),
        peer,
    )
    .await
}

fn tools_list() -> Value {
    json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
}

#[tokio::test]
async fn the_mcp_route_says_whether_mcp_is_served_where_and_in_which_revisions() {
    let a = app(options(&bench()));
    let r = send_from(&a, "GET", "/api/mcp", &[], "", LOCAL).await;
    assert_eq!(r.status, StatusCode::OK);
    let j = r.json();
    assert_eq!(j["outcome"], json!("result"));
    let d = &j["data"];
    let keys: Vec<&String> = d.as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "exposed",
            "url",
            "protocol_revisions",
            "switch",
            "agents",
            "omitted",
            "totals"
        ]
    );
    assert_eq!(d["exposed"], json!(true));
    assert_eq!(d["url"], json!("http://127.0.0.1:3301/mcp"));
    assert_eq!(
        d["protocol_revisions"][0],
        json!("2026-07-28"),
        "newest first"
    );
    assert!(
        d["protocol_revisions"]
            .as_array()
            .unwrap()
            .contains(&json!("2025-11-25"))
    );
    assert_eq!(d["agents"], json!([]));
    assert_eq!(
        d["totals"],
        json!({"agents": 0, "active_5m": 0, "requests": 0, "tool_calls": 0, "in_flight": 0})
    );
    assert_eq!(d["switch"]["allowed"], json!(true));
    let far = send_from(&a, "GET", "/api/mcp", &[], "", Some("192.168.1.9:4000"))
        .await
        .json();
    assert_eq!(far["data"]["switch"]["allowed"], json!(false));
    assert!(
        far["data"]["switch"]["reason"]
            .as_str()
            .unwrap()
            .contains("192.168.1.9")
    );
}

#[tokio::test]
async fn an_agent_shows_with_its_name_version_revision_address_and_counts() {
    let (o, _) = options_with_tools(vec![value("\"hi\"")]);
    let a = app(o);
    let ua = [("user-agent", "claude-code/2.1.0")];
    mcp_from(&a, initialize(), &ua, Some("127.0.0.1:50001")).await;
    let call = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "pgrdf_echo", "arguments": {"text": "hi"}}});
    let (_, j, _) = mcp_from(&a, call, &ua, Some("127.0.0.1:50002")).await;
    assert_eq!(j["result"]["isError"], json!(false), "{j}");
    let d = get(&a, "/api/mcp").await.json()["data"].clone();
    assert_eq!(d["agents"].as_array().unwrap().len(), 1, "{d}");
    let one = &d["agents"][0];
    assert_eq!(one["id"], json!("a-0001"));
    assert_eq!(one["name"], json!("t"));
    assert_eq!(one["named_by"], json!("clientInfo"));
    assert_eq!(one["version"], json!("0"));
    assert_eq!(one["protocol_revision"], json!("2025-11-25"));
    assert_eq!(one["user_agent"], json!("claude-code/2.1.0"));
    assert_eq!(one["remote"], json!("127.0.0.1"));
    assert_eq!(one["sub"], json!(null));
    assert_eq!(one["requests"], json!(2));
    assert_eq!(one["tool_calls"], json!({"pgrdf_echo": 1}));
    assert_eq!(one["last_tool"], json!("pgrdf_echo"));
    assert_eq!(one["in_flight"], json!(0));
    assert_eq!(one["active"], json!(true));
    assert!(one["first_seen"].as_str().unwrap().ends_with('Z'));
    assert_eq!(
        d["totals"],
        json!({"agents": 1, "active_5m": 1, "requests": 2, "tool_calls": 1, "in_flight": 0})
    );
}

#[tokio::test]
async fn a_call_in_flight_counts_until_it_ends_and_a_cancelled_one_counts_as_a_cancel() {
    let (o, _) = options_with_tools(vec![value("1"), Step::UntilCancelled]);
    let a = app(o);
    let a2 = a.clone();
    let call = json!({"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": {"name": "pgrdf_two", "arguments": {}}});
    let pending = tokio::spawn(async move { mcp_from(&a2, call, &[], LOCAL).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let d = get(&a, "/api/mcp").await.json()["data"].clone();
    assert_eq!(d["totals"]["in_flight"], json!(1));
    assert_eq!(d["agents"][0]["in_flight"], json!(1));
    pending.abort();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let d = get(&a, "/api/mcp").await.json()["data"].clone();
    assert_eq!(d["totals"]["in_flight"], json!(0));
    assert_eq!(d["agents"][0]["cancels"], json!(1));
}

#[tokio::test]
async fn switched_off_mcp_answers_503_with_retry_after_and_switched_on_it_serves_again() {
    let (o, _) = options_with_tools(vec![]);
    let a = app(o);
    let r = switch_mcp(&a, false, LOCAL, &[]).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(r.json()["data"], json!({"exposed": false, "changed": true}));

    let (status, j, headers) = mcp_from(&a, tools_list(), &[], LOCAL).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers["retry-after"], "60");
    assert!(
        headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    assert_eq!(j["jsonrpc"], json!("2.0"));
    assert_eq!(j["id"], json!(2), "the error answers the request's id");
    assert_eq!(j["error"]["code"], json!(super::mcp::SWITCHED_OFF));
    assert_eq!(j["error"]["data"]["policy"], json!("mcp off"));

    let d = get(&a, "/api/mcp").await.json()["data"].clone();
    assert_eq!(d["exposed"], json!(false));
    assert_eq!(
        d["agents"][0]["refusals"],
        json!(1),
        "who knocked is still seen"
    );

    let again = switch_mcp(&a, false, LOCAL, &[]).await.json();
    assert_eq!(again["data"]["changed"], json!(false));
    assert_eq!(
        switch_mcp(&a, true, LOCAL, &[]).await.status,
        StatusCode::OK
    );
    let (status, j, _) = mcp_from(&a, tools_list(), &[], LOCAL).await;
    assert_eq!(status, StatusCode::OK);
    assert!(j["result"]["tools"].is_array(), "{j}");
}

#[tokio::test]
async fn mcp_set_off_at_start_is_off_until_switched_on() {
    let (mut o, _) = options_with_tools(vec![]);
    o.mcp_exposed = false;
    let a = app(o);
    let (status, _, _) = mcp(&a, initialize(), &[]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        get(&a, "/api/mcp").await.json()["data"]["exposed"],
        json!(false)
    );
    switch_mcp(&a, true, LOCAL, &[]).await;
    assert_eq!(mcp(&a, initialize(), &[]).await.0, StatusCode::OK);
}

#[tokio::test]
async fn with_logins_off_only_a_caller_on_this_machine_may_switch_mcp() {
    let a = app(options(&bench()));
    for (peer, extra) in [
        (Some("192.168.1.9:4000"), vec![]),
        (None, vec![]),
        (LOCAL, vec![("x-forwarded-for", "203.0.113.4")]),
        (LOCAL, vec![("host", "console.local")]),
    ] {
        let r = switch_mcp(&a, false, peer, &extra).await;
        assert_eq!(r.status, StatusCode::FORBIDDEN, "{peer:?} {extra:?}");
        let j = r.json();
        assert_eq!(j["outcome"], json!("refusal"));
        assert_eq!(j["policy"], json!("admin only"));
        assert!(j["cure"].as_str().is_some());
    }
    assert_eq!(
        get(&a, "/api/mcp").await.json()["data"]["exposed"],
        json!(true)
    );
}

#[tokio::test]
async fn with_logins_off_a_listed_range_may_switch_mcp_directly_by_a_loopback_name() {
    let mut o = options(&bench());
    o.mcp_switch_from = vec![crate::server::settings::Cidr::parse("172.17.0.0/16").unwrap()];
    let a = app(o);
    let bridge = Some("172.17.0.1:40000");
    let view = send_from(&a, "GET", "/api/mcp", &[], "", bridge)
        .await
        .json();
    assert_eq!(view["data"]["switch"]["allowed"], json!(true));
    assert_eq!(
        view["data"]["switch"]["rule"],
        json!(
            "a caller on this machine (loopback) or from 172.17.0.0/16 (CONSOLE_MCP_SWITCH_FROM)"
        )
    );
    for (peer, extra) in [
        (Some("172.18.0.1:40000"), vec![]),
        (bridge, vec![("x-forwarded-for", "203.0.113.4")]),
        (bridge, vec![("host", "console.local")]),
    ] {
        let r = switch_mcp(&a, false, peer, &extra).await;
        assert_eq!(r.status, StatusCode::FORBIDDEN, "{peer:?} {extra:?}");
        let j = r.json();
        assert_eq!(j["policy"], json!("admin only"));
        assert!(j["cure"].as_str().unwrap().contains("172.17.0.0/16"), "{j}");
    }
    let far = switch_mcp(&a, false, Some("172.18.0.1:40000"), &[])
        .await
        .json();
    assert!(
        far["message"].as_str().unwrap().contains("172.17.0.0/16"),
        "{far}"
    );
    assert_eq!(
        get(&a, "/api/mcp").await.json()["data"]["exposed"],
        json!(true)
    );

    let r = switch_mcp(&a, false, bridge, &[("host", "localhost:3303")]).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    assert_eq!(
        get(&a, "/api/mcp").await.json()["data"]["exposed"],
        json!(false)
    );
    let mapped = switch_mcp(&a, true, Some("[::ffff:172.17.0.9]:40000"), &[]).await;
    assert_eq!(mapped.status, StatusCode::OK, "{}", mapped.body);
    assert_eq!(
        switch_mcp(&a, false, LOCAL, &[]).await.status,
        StatusCode::OK,
        "loopback still may"
    );
}

#[tokio::test]
async fn with_logins_on_the_listed_ranges_are_ignored() {
    let mut o = oauth_options().await;
    o.mcp_switch_from = vec![crate::server::settings::Cidr::parse("172.17.0.0/16").unwrap()];
    let a = app(o);
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let bridge = Some("172.17.0.1:40000");
    let view = send_from(
        &a,
        "GET",
        "/api/mcp",
        &[("authorization", &token)],
        "",
        bridge,
    )
    .await
    .json();
    assert_eq!(view["data"]["switch"]["allowed"], json!(false));
    assert!(
        !view["data"]["switch"]["rule"]
            .as_str()
            .unwrap()
            .contains("172.17"),
        "{view}"
    );
    let r = switch_mcp(&a, false, bridge, &[("authorization", &token)]).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert!(
        r.json()["cure"]
            .as_str()
            .unwrap()
            .contains("CONSOLE_MCP_ADMIN_SCOPE")
    );
}

#[tokio::test]
async fn the_switch_takes_json_from_this_origin_with_on_as_a_boolean() {
    let a = app(options(&bench()));
    let cross = switch_mcp(&a, false, LOCAL, &[("origin", "https://evil.example")]).await;
    assert_eq!(
        (cross.status, cross.json()["policy"].clone()),
        (StatusCode::FORBIDDEN, json!("origin not allowed"))
    );
    let plain = send_from(
        &a,
        "POST",
        "/api/mcp/exposure",
        &[("content-type", "text/plain")],
        r#"{"on":false}"#,
        LOCAL,
    )
    .await;
    assert_eq!(plain.status, StatusCode::BAD_REQUEST);
    for body in [r#"{"on":"no"}"#, "{}", "not json"] {
        let r = send_from(
            &a,
            "POST",
            "/api/mcp/exposure",
            &[("content-type", "application/json")],
            body,
            LOCAL,
        )
        .await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid body")),
            "{body}"
        );
    }
    let r = send_from(&a, "GET", "/api/mcp/exposure", &[], "", LOCAL).await;
    assert_eq!(r.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(r.headers["allow"], "POST");
    assert_eq!(
        get(&a, "/api/mcp").await.json()["data"]["exposed"],
        json!(true)
    );
}

#[tokio::test]
async fn with_logins_on_the_switch_needs_the_admin_scope_and_without_one_set_nobody_may() {
    let mut o = oauth_options().await;
    o.mcp_admin_scope = Some("console:admin".into());
    let a = app(o);
    let mut c = testkeys::claims();
    let plain = format!("Bearer {}", testkeys::sign(&c));
    let r = switch_mcp(&a, false, LOCAL, &[("authorization", &plain)]).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert!(
        r.json()["message"]
            .as_str()
            .unwrap()
            .contains("console:admin")
    );
    c["scope"] = json!("openid mcp:tools console:admin");
    let admin = format!("Bearer {}", testkeys::sign(&c));
    let r = switch_mcp(
        &a,
        false,
        Some("10.1.2.3:4000"),
        &[("authorization", &admin)],
    )
    .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.body);
    let view = send_from(
        &a,
        "GET",
        "/api/mcp",
        &[("authorization", &admin)],
        "",
        None,
    )
    .await
    .json();
    assert_eq!(view["data"]["exposed"], json!(false));
    assert_eq!(view["data"]["switch"]["allowed"], json!(true));

    let nobody = app(oauth_options().await);
    let r = switch_mcp(&nobody, false, LOCAL, &[("authorization", &admin)]).await;
    assert_eq!(
        r.status,
        StatusCode::FORBIDDEN,
        "loopback is not enough with logins on"
    );
    assert!(
        r.json()["cure"]
            .as_str()
            .unwrap()
            .contains("CONSOLE_MCP_ADMIN_SCOPE")
    );
}

#[tokio::test]
async fn with_logins_on_an_agent_is_its_subject_and_its_token_is_never_kept() {
    let a = app(oauth_options().await);
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let (status, _, _) = mcp_from(&a, initialize(), &[("authorization", &token)], LOCAL).await;
    assert_eq!(status, StatusCode::OK);
    let r = send_from(
        &a,
        "GET",
        "/api/mcp",
        &[("authorization", &token)],
        "",
        None,
    )
    .await;
    let j = r.json();
    assert_eq!(j["data"]["agents"][0]["sub"], json!("user-1"));
    assert_eq!(j["data"]["agents"][0]["name"], json!("t"));
    assert!(
        !r.body.contains(&token[7..]),
        "the token is never kept or shown"
    );
}

#[tokio::test]
async fn mcp_a_body_over_the_ceiling_is_still_a_413() {
    let (o, _) = options_with_tools(vec![]);
    let big = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"pad": "x".repeat(4 * 1024 * 1024 + 10)}});
    let (status, _, _) = mcp(&app(o), big, &[]).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn the_event_stream_says_when_an_agent_appears_and_when_mcp_is_switched() {
    let (o, _) = options_with_tools(vec![]);
    let a = app(o);
    let req = Request::builder()
        .uri("/api/events")
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap();
    let mut body = a.clone().oneshot(req).await.unwrap().into_body();
    mcp_from(&a, initialize(), &[], LOCAL).await;
    switch_mcp(&a, false, LOCAL, &[]).await;
    let mut seen = String::new();
    let until = tokio::time::Instant::now() + Duration::from_secs(2);
    while !(seen.contains(r#""kind":"agent""#) && seen.contains(r#""kind":"exposure""#))
        && tokio::time::Instant::now() < until
    {
        if let Ok(Some(Ok(frame))) =
            tokio::time::timeout(Duration::from_millis(200), body.frame()).await
            && let Some(d) = frame.data_ref()
        {
            seen.push_str(&String::from_utf8_lossy(d));
        }
    }
    assert!(seen.contains("event: mcp"), "{seen}");
    assert!(seen.contains(r#""kind":"agent""#), "{seen}");
    assert!(seen.contains(r#""name":"t""#), "{seen}");
    assert!(
        seen.contains(r#""kind":"exposure""#) && seen.contains(r#""exposed":false"#),
        "{seen}"
    );
}

// ── the act record, relations, the class map, the SHACL capability, the diff ──

use crate::core::engine::ClassMap;
use crate::core::testing::act_row;

fn with_history() -> FakeEngine {
    let e = bench();
    e.set(|s| {
        s.graphs[0].insert("last_act_id".into(), json!(4));
        s.graphs.push(graph_row(9, "urn:shapes", 2));
        s.acts.insert(
            7,
            vec![
                act_row(1, "create", json!({})),
                act_row(2, "carve", json!({"from": 5, "by": "neighbourhood", "hops": 2, "rows": 5, "boundary": 1})),
                act_row(3, "copy", json!({"from": 8, "rows_read": 3, "rows": 3})),
                act_row(4, "validate", json!({"conforms": false, "results": 3, "mode": "pgrdf", "shapes_graph_id": 9, "shapes_graph_iri": "urn:shapes", "materialization": "stale"})),
            ],
        );
    });
    e
}

#[tokio::test]
async fn the_history_of_a_graph_is_its_acts_newest_first_in_pages() {
    let a = app(options(&with_history()));
    let j = get(&a, "/api/graphs/acts?iri=urn:g&max=2").await.json();
    assert_eq!(j["outcome"], json!("result"));
    let d = &j["data"];
    assert_eq!(
        (d["iri"].clone(), d["graph_id"].clone(), d["max"].clone()),
        (json!("urn:g"), json!(7), json!(2))
    );
    assert_eq!(d["acts"][0]["act"], json!("validate"));
    assert_eq!(d["acts"][0]["detail"]["results"], json!(3));
    assert_eq!(d["next"], json!(3));
    let older = get(&a, "/api/graphs/acts?iri=urn:g&max=2&after=3")
        .await
        .json();
    assert_eq!(older["data"]["acts"][1]["act_id"], json!(1));
    assert_eq!(older["data"]["next"], json!(null));
}

#[tokio::test]
async fn the_history_route_checks_its_arguments_itself_and_the_graph_through_the_core() {
    let a = app(options(&with_history()));
    let r = get(&a, "/api/graphs/acts").await;
    assert_eq!(
        (r.status, r.json()["policy"].clone()),
        (StatusCode::BAD_REQUEST, json!("missing argument"))
    );
    for uri in [
        "/api/graphs/acts?iri=urn:g&max=0",
        "/api/graphs/acts?iri=urn:g&max=201",
        "/api/graphs/acts?iri=urn:g&max=ten",
        "/api/graphs/acts?iri=urn:g&after=-3",
    ] {
        let r = get(&a, uri).await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid argument")),
            "{uri}"
        );
    }
    let r = get(&a, "/api/graphs/acts?iri=urn:nope").await;
    assert_eq!(
        (r.status, r.json()["policy"].clone()),
        (StatusCode::OK, json!("unknown graph"))
    );
}

#[tokio::test]
async fn relations_name_the_other_graph_and_give_each_graph_its_newest_verdict() {
    let a = app(options(&with_history()));
    let j = get(&a, "/api/graphs/relations").await.json();
    assert_eq!(j["outcome"], json!("result"));
    assert_eq!(j["data"]["key"], json!(4));
    let graphs = j["data"]["graphs"].as_array().unwrap();
    assert_eq!(graphs.len(), 3, "every listed graph");
    let g = graphs.iter().find(|g| g["iri"] == "urn:g").unwrap();
    assert_eq!(g["verdict"]["state"], json!("bad"));
    assert_eq!(g["verdict"]["other_iri"], json!("urn:shapes"));
    assert_eq!(g["relations"][0]["kind"], json!("validated"));
    assert_eq!(g["relations"][1]["kind"], json!("copied"));
    assert_eq!(g["relations"][1]["other_iri"], json!("urn:h"));
    assert_eq!(g["relations"][2]["kind"], json!("carved"));
    assert_eq!(g["relations"][2]["hops"], json!(2));
    assert_eq!(g["relations"][2]["other_id"], json!(5));
    assert_eq!(
        g["relations"][2]["other_iri"],
        json!(null),
        "a source no longer listed"
    );
    let h = graphs.iter().find(|g| g["iri"] == "urn:h").unwrap();
    assert_eq!(
        (h["verdict"].clone(), h["relations"].clone()),
        (json!(null), json!([]))
    );
}

#[tokio::test]
async fn relations_are_read_again_only_for_graphs_with_a_new_act() {
    let e = with_history();
    let a = app(options(&e));
    let first = get(&a, "/api/graphs/relations").await.json();
    assert_eq!(
        first["data"]["read"],
        json!(1),
        "graphs with no act are never asked about"
    );
    assert_eq!(e.calls(|c| c.relations.clone()), vec![vec![7]]);
    let again = get(&a, "/api/graphs/relations").await.json();
    assert_eq!(again["data"]["read"], json!(0));
    assert_eq!(again["data"]["graphs"], first["data"]["graphs"]);
    e.set(|s| {
        s.graphs[0].insert("last_act_id".into(), json!(5));
        s.acts.get_mut(&7).unwrap().push(act_row(
            5,
            "validate",
            json!({"conforms": true, "results": 0, "shapes_graph_id": 9}),
        ));
    });
    let after = get(&a, "/api/graphs/relations").await.json();
    assert_eq!(after["data"]["read"], json!(1));
    let g = &after["data"]["graphs"][0];
    assert_eq!(g["verdict"]["state"], json!("ok"));
    assert_eq!(e.calls(|c| c.relations.len()), 2);
}

#[tokio::test]
async fn relations_that_cannot_be_read_are_the_cores_answer_and_nothing_is_kept() {
    let e = with_history();
    e.set(|s| {
        s.acts_failure = Some(Failure::Db(DbError {
            code: Some("42501".into()),
            message: "denied".into(),
            ..Default::default()
        }))
    });
    let a = app(options(&e));
    let j = get(&a, "/api/graphs/relations").await.json();
    assert_eq!(
        (j["outcome"].clone(), j["sqlstate"].clone()),
        (json!("refusal"), json!("42501"))
    );
    e.set(|s| s.acts_failure = None);
    assert_eq!(
        get(&a, "/api/graphs/relations").await.json()["data"]["read"],
        json!(1)
    );
}

fn class_map() -> ClassMap {
    ClassMap {
        links: vec![("urn:C".into(), "urn:p".into(), "urn:D".into(), 4)],
        subclass: vec![("urn:C".into(), "urn:B".into())],
        declared: vec![("urn:p".into(), Some("urn:C".into()), None)],
        truncated: vec![],
    }
}

#[tokio::test]
async fn the_class_map_is_a_shape_part_computed_on_request_kept_for_its_content_and_named_in_the_glance()
 {
    let e = bench();
    e.set(|s| s.class_map = Ok(class_map()));
    let a = app(options(&e));
    let s = post(&a, "/api/graphs/shape?iri=urn:g&part=links")
        .await
        .json();
    let d = &s["data"];
    assert_eq!(d["links"], json!([["urn:C", "urn:p", "urn:D", 4]]));
    assert_eq!(d["subclass"], json!([["urn:C", "urn:B"]]));
    assert_eq!(d["declared"], json!([["urn:p", "urn:C", null]]));
    assert_eq!(d["limits"]["links"], json!(200));
    assert_eq!(
        (d["triples"].clone(), d["heavy"].clone()),
        (json!(40), json!(false))
    );
    assert_eq!(
        (d["stored"].clone(), d["from_cache"].clone()),
        (json!(true), json!(false))
    );
    let again = post(&a, "/api/graphs/shape?iri=urn:g&part=links")
        .await
        .json();
    assert_eq!(again["data"]["from_cache"], json!(true));
    assert_eq!(e.calls(|c| c.class_map.len()), 1);
    post(&a, "/api/graphs/shape?iri=urn:g&part=links&force=1").await;
    assert_eq!(e.calls(|c| c.class_map.len()), 2);
    let g = get(&a, "/api/graphs/glance?iri=urn:g").await.json();
    assert!(g["data"]["shape"]["links_computed_at"].is_string());
    assert!(
        !g.to_string().contains("urn:D"),
        "the map itself stays out of the glance"
    );
}

#[tokio::test]
async fn a_class_map_of_a_graph_above_the_auto_size_says_it_is_heavy() {
    let e = bench();
    e.set(|s| {
        s.graphs[0].insert("asserted".into(), json!(3_000_000));
    });
    let s = post(&app(options(&e)), "/api/graphs/shape?iri=urn:g&part=links")
        .await
        .json();
    assert_eq!(s["data"]["heavy"], json!(true));
}

#[tokio::test]
async fn a_class_map_held_for_older_content_is_computed_again() {
    let e = bench();
    e.set(|s| s.class_map = Ok(class_map()));
    let a = app(options(&e));
    let first = post(&a, "/api/graphs/shape?iri=urn:g&part=links")
        .await
        .json();
    assert_eq!(first["data"]["stored"], json!(true));
    e.set(|s| {
        s.graphs[0].insert("change_seq".into(), json!(1));
    });
    let second = post(&a, "/api/graphs/shape?iri=urn:g&part=links")
        .await
        .json();
    assert_eq!(
        second["data"]["from_cache"],
        json!(false),
        "other content: computed again"
    );
}

#[tokio::test]
async fn the_shacl_capability_is_listed_counted_and_names_what_it_leaves_out() {
    let e = bench();
    e.set(|s| {
        s.shacl_capability = Ok(vec![
            serde_json::from_value(
                json!({"feature": "class", "kind": "component", "verdict": "enforced"}),
            )
            .unwrap(),
            serde_json::from_value(
                json!({"feature": "targetNode", "kind": "target", "verdict": "enforced"}),
            )
            .unwrap(),
        ])
    });
    let j = get(&app(options(&e)), "/api/engine/shacl-capability")
        .await
        .json();
    assert_eq!(j["data"]["features"].as_array().unwrap().len(), 2);
    assert_eq!(
        j["data"]["counts"],
        json!({"total": 2, "by_kind": {"component": 1, "target": 1}, "by_verdict": {"enforced": 2}})
    );
    assert!(j["data"]["not_listed"].as_str().unwrap().contains("#191"));
}

#[tokio::test]
async fn a_diff_needs_both_graphs_and_answers_with_the_engines_summary() {
    let e = bench();
    e.set(|s| s.diff = Ok(json!({"ground": {"added": 2, "removed": 1, "common": 3}, "by_predicate": [], "by_type": []})));
    let a = app(options(&e));
    let r = get(&a, "/api/graphs/diff?a=urn:g").await;
    assert_eq!(
        (r.status, r.json()["message"].clone()),
        (
            StatusCode::BAD_REQUEST,
            json!("the 'b' query parameter is required")
        )
    );
    let j = get(&a, "/api/graphs/diff?a=urn:g&b=urn:h").await.json();
    assert_eq!(j["data"]["ground"]["added"], json!(2));
    assert_eq!(e.calls(|c| c.diff.clone()), vec![(7, 8)]);
    let r = get(&a, "/api/graphs/diff?a=urn:g&b=urn:nope").await.json();
    assert_eq!(r["policy"], json!("unknown graph"));
}

#[tokio::test]
async fn the_new_reads_are_get_only_and_with_logins_on_need_a_token() {
    let a = app(options(&with_history()));
    for uri in [
        "/api/graphs/acts",
        "/api/graphs/relations",
        "/api/graphs/diff",
        "/api/engine/shacl-capability",
    ] {
        let r = post(&a, uri).await;
        assert_eq!(
            (r.status, r.headers["allow"].to_str().unwrap()),
            (StatusCode::METHOD_NOT_ALLOWED, "GET"),
            "{uri}"
        );
    }
    let o = app(oauth_options().await);
    for uri in [
        "/api/graphs/acts?iri=urn:g",
        "/api/graphs/relations",
        "/api/graphs/diff?a=urn:g&b=urn:h",
        "/api/engine/shacl-capability",
    ] {
        assert_eq!(get(&o, uri).await.status, StatusCode::UNAUTHORIZED, "{uri}");
    }
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let r = ask(
        &o,
        "GET",
        "/api/engine/shacl-capability",
        &[("authorization", &token)],
    )
    .await;
    assert_eq!(r.status, StatusCode::OK);
}

#[tokio::test]
async fn with_logins_on_a_write_from_either_face_declares_the_callers_subject_to_the_engine() {
    let (mut o, b) = options_with_tools(vec![value("1"), value("2"), value("1"), value("2")]);
    o.auth = oauth_options().await.auth;
    let a = app(o);
    let token = format!("Bearer {}", testkeys::sign(&testkeys::claims()));
    let req = Request::builder()
        .method("POST")
        .uri("/api/call/write")
        .header("host", "127.0.0.1:3301")
        .header("content-type", "application/json")
        .header("authorization", &token)
        .body(Body::from("{}"))
        .unwrap();
    assert_eq!(
        a.clone().oneshot(req).await.unwrap().status(),
        StatusCode::OK
    );
    let (_, j, _) = mcp(
        &a,
        json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "pgrdf_write", "arguments": {}}}),
        &[("authorization", &token)],
    )
    .await;
    assert_eq!(j["result"]["isError"], json!(false), "{j}");
    let own: Vec<String> = b.sent().into_iter().skip(3).collect();
    assert_eq!(own.len(), 4);
    for s in &own {
        assert!(s.contains("set local pgrdf.agent = 'user-1';\n"), "{s}");
        assert!(
            s.contains("set local pgrdf.harness = 'pgrdf-web-console/"),
            "{s}"
        );
    }
}

// ── activity, diff rows, preview validation ─────────────────────────────────

fn row_of(v: Value) -> crate::core::engine::Row {
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

fn busy(pid: i64, graph: i64, act: &str) -> crate::core::engine::Row {
    row_of(json!({
        "pid": pid, "graph_id": graph, "graph_iri": format!("urn:g{graph}"), "act": act,
        "started": "2026-12-17T01:00:00+00:00", "part": "backend",
        "session_role": "r", "acting_role": "r", "application_name": "app", "requester": null,
        "workspace": null, "agent": "a", "thread": null, "on_behalf_of": null, "harness": "h/1"
    }))
}

#[tokio::test]
async fn the_activity_route_lists_who_is_inside_an_act_now() {
    let e = bench();
    e.set(|s| s.activity = Ok(vec![busy(41, 7, "validate")]));
    let j = get(&app(options(&e)), "/api/graphs/activity").await.json();
    assert_eq!(j["data"]["count"], json!(1));
    let b = &j["data"]["busy"][0];
    assert_eq!(
        (
            b["pid"].clone(),
            b["graph_iri"].clone(),
            b["act"].clone(),
            b["part"].clone()
        ),
        (
            json!(41),
            json!("urn:g7"),
            json!("validate"),
            json!("backend")
        )
    );
    assert_eq!(b["verified"]["acting_role"], json!("r"));
    assert_eq!(b["declared"]["harness"], json!("h/1"));
    e.set(|s| s.activity = Ok(vec![]));
    let j = get(&app(options(&e)), "/api/graphs/activity").await.json();
    assert_eq!(j["data"], json!({"count": 0, "busy": []}));
}

async fn read_events(body: &mut Body, for_ms: u64) -> String {
    let mut seen = String::new();
    let until = tokio::time::Instant::now() + Duration::from_millis(for_ms);
    while tokio::time::Instant::now() < until {
        if let Ok(Some(Ok(frame))) =
            tokio::time::timeout(Duration::from_millis(30), body.frame()).await
            && let Some(d) = frame.data_ref()
        {
            seen.push_str(&String::from_utf8_lossy(d));
        }
    }
    seen
}

#[tokio::test]
async fn the_activity_event_is_sent_when_the_set_changes_and_polled_only_while_somebody_listens() {
    let e = bench();
    e.set(|s| s.activity = Ok(vec![busy(41, 7, "load")]));
    let a = app(options(&e));
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(e.calls(|c| c.activity), 0, "nobody listens yet");
    let req = Request::builder()
        .uri("/api/events")
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap();
    let mut body = a.clone().oneshot(req).await.unwrap().into_body();
    let seen = read_events(&mut body, 200).await;
    assert_eq!(
        seen.matches("event: activity").count(),
        1,
        "the same set is told once: {seen}"
    );
    assert!(seen.contains(r#""act":"load""#), "{seen}");
    assert!(e.calls(|c| c.activity) >= 3, "polled while listened to");

    e.set(|s| s.activity = Ok(vec![]));
    let seen = read_events(&mut body, 150).await;
    assert_eq!(seen.matches("event: activity").count(), 1, "{seen}");
    assert!(seen.contains(r#""busy":[]"#), "the act ended: {seen}");

    e.set(|s| {
        s.activity = Err(Failure::Db(DbError {
            code: Some("42501".into()),
            message: "denied".into(),
            ..Default::default()
        }))
    });
    let seen = read_events(&mut body, 120).await;
    assert!(
        !seen.contains("event: activity"),
        "a failed read tells nothing: {seen}"
    );

    drop(body);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let polls = e.calls(|c| c.activity);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        e.calls(|c| c.activity),
        polls,
        "the polling stops once nobody listens"
    );
}

#[tokio::test]
async fn an_empty_activity_set_at_the_start_sends_nothing() {
    let e = bench();
    let a = app(options(&e));
    let req = Request::builder()
        .uri("/api/events")
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap();
    let mut body = a.clone().oneshot(req).await.unwrap().into_body();
    let seen = read_events(&mut body, 120).await;
    assert!(e.calls(|c| c.activity) >= 2);
    assert!(!seen.contains("event: activity"), "{seen}");
}

fn diff_bench() -> FakeEngine {
    let e = bench();
    e.set(|s| {
        let mut rows: Vec<crate::core::engine::Row> = (0..150)
            .map(|i| row_of(json!({"side": "-", "subject": format!("<urn:s{i:03}>"), "predicate": "<urn:p>", "object": "\"x\"", "component": null})))
            .collect();
        rows.extend((0..100).map(|i| {
            row_of(json!({"side": "+", "subject": format!("<urn:t{i:03}>"), "predicate": "<urn:p>", "object": "y".repeat(if i == 0 { 3000 } else { 1 }), "component": null}))
        }));
        s.diff_rows = Ok(rows);
    });
    e
}

#[tokio::test]
async fn diff_rows_come_in_pages_of_200_in_the_engines_order_with_the_side_named() {
    let e = diff_bench();
    let a = app(options(&e));
    let j = get(&a, "/api/graphs/diff/rows?a=urn:g&b=urn:h")
        .await
        .json();
    let d = &j["data"];
    assert_eq!(
        (
            d["page"].clone(),
            d["page_rows"].clone(),
            d["next_page"].clone()
        ),
        (json!(0), json!(200), json!(1))
    );
    assert_eq!(d["rows"].as_array().unwrap().len(), 200);
    assert_eq!(d["rows"][0]["side"], json!("removed"));
    assert_eq!(d["rows"][150]["side"], json!("added"));
    assert_eq!(
        d["rows"][150]["cut"],
        json!(true),
        "a 3000-character term is cut"
    );
    assert_eq!(
        d["rows"][150]["object"].as_str().unwrap().chars().count(),
        2048
    );
    assert_eq!(d["diff_max_rows"], json!(5_000_000));
    let p1 = get(&a, "/api/graphs/diff/rows?a=urn:g&b=urn:h&page=1")
        .await
        .json();
    assert_eq!(p1["data"]["rows"].as_array().unwrap().len(), 50);
    assert_eq!(p1["data"]["next_page"], json!(null));
    let calls = e.calls(|c| c.diff_rows.clone());
    assert_eq!(
        (calls[0].0, calls[0].1, calls[0].3, calls[0].4),
        (7, 8, 0, 201)
    );
    assert_eq!(calls[1].3, 200);
}

#[tokio::test]
async fn diff_rows_narrow_by_side_predicate_and_class_as_asked() {
    let e = diff_bench();
    let a = app(options(&e));
    let j = get(
        &a,
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&side=added&predicate=urn:p&class=urn:C",
    )
    .await
    .json();
    assert_eq!(j["data"]["rows"].as_array().unwrap().len(), 100);
    assert_eq!(
        (
            j["data"]["side"].clone(),
            j["data"]["predicate"].clone(),
            j["data"]["class"].clone()
        ),
        (json!("added"), json!("urn:p"), json!("urn:C"))
    );
    let f = &e.calls(|c| c.diff_rows.clone())[0].2;
    assert_eq!(
        (f.side, f.predicate.as_deref(), f.class.as_deref()),
        (Some("+"), Some("urn:p"), Some("urn:C"))
    );
}

/// 900 rows in the engine's order: every third one inside a blank-node structure (300 in
/// all), the sides alternating.
fn diff_bench_with_structures() -> FakeEngine {
    let e = bench();
    e.set(|s| {
        s.diff_rows = Ok((0..900)
            .map(|i| {
                row_of(json!({
                    "side": if i % 2 == 0 { "-" } else { "+" },
                    "subject": if i % 3 == 0 { format!("_:c{i:03}") } else { format!("<urn:s{i:03}>") },
                    "predicate": "<urn:p>",
                    "object": "\"x\"",
                    "component": if i % 3 == 0 { json!(format!("digest{}", i / 30)) } else { json!(null) },
                }))
            })
            .collect());
    });
    e
}

#[tokio::test]
async fn diff_rows_can_be_only_those_inside_blank_node_structures_paged_on_their_own() {
    let e = diff_bench_with_structures();
    let a = app(options(&e));
    let base = "/api/graphs/diff/rows?a=urn:g&b=urn:h";
    // All rows: the structures are mixed in with the ground triples.
    let all = get(&a, base).await.json();
    let rows = all["data"]["rows"].as_array().unwrap();
    assert_eq!(
        rows.iter().filter(|r| !r["component"].is_null()).count(),
        67
    );
    assert_eq!(all["data"]["component"], json!(null));
    // Only the structures: 300 rows, so a full first page and a second of 100.
    let p0 = get(&a, &format!("{base}&component=only")).await.json();
    let d = &p0["data"];
    assert_eq!(d["component"], json!("only"));
    assert_eq!(d["rows"].as_array().unwrap().len(), 200);
    assert!(
        d["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["component"].is_string()),
        "every row is inside a structure"
    );
    assert_eq!(d["rows"][0]["subject"], json!("_:c000"));
    assert_eq!(
        d["rows"][1]["subject"],
        json!("_:c003"),
        "the engine's order is kept"
    );
    assert_eq!(d["next_page"], json!(1), "pages of the filtered rows");
    let p1 = get(&a, &format!("{base}&component=only&page=1"))
        .await
        .json();
    assert_eq!(p1["data"]["rows"].as_array().unwrap().len(), 100);
    assert_eq!(p1["data"]["next_page"], json!(null));
    // With a side: removed rows inside structures are every sixth row, 150 of them.
    let removed = get(&a, &format!("{base}&component=only&side=removed"))
        .await
        .json();
    assert_eq!(removed["data"]["rows"].as_array().unwrap().len(), 150);
    assert_eq!(removed["data"]["next_page"], json!(null));
    assert!(
        removed["data"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["side"] == json!("removed") && r["component"].is_string())
    );
    let calls = e.calls(|c| c.diff_rows.clone());
    let flags: Vec<(bool, u64, u32)> = calls
        .iter()
        .map(|c| (c.2.components_only, c.3, c.4))
        .collect();
    assert_eq!(
        flags,
        [
            (false, 0, 201),
            (true, 0, 201),
            (true, 200, 201),
            (true, 0, 201)
        ],
        "the engine is asked for the filtered set and cuts the page itself"
    );
    assert_eq!(calls[3].2.side, Some("-"));
    // Anything but 'only' is refused before the engine is asked.
    for v in ["all", "yes", "true", "ONLY"] {
        let r = get(&a, &format!("{base}&component={v}")).await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid argument")),
            "component={v}"
        );
    }
    assert_eq!(e.calls(|c| c.diff_rows.len()), 4);
    let empty = get(&a, &format!("{base}&component=")).await.json();
    assert_eq!(
        empty["data"]["component"],
        json!(null),
        "empty means every row"
    );
}

#[tokio::test]
async fn diff_rows_refuse_a_bad_side_or_page_with_400_and_an_unknown_graph_by_name() {
    let e = diff_bench();
    let a = app(options(&e));
    for uri in [
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&side=both",
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&side=%2B",
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&page=-1",
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&page=two",
        "/api/graphs/diff/rows?a=urn:g&b=urn:h&page=25000",
    ] {
        let r = get(&a, uri).await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid argument")),
            "{uri}"
        );
    }
    let r = get(&a, "/api/graphs/diff/rows?a=urn:g&b=urn:h&page=24999").await;
    assert_eq!(r.status, StatusCode::OK, "the last page the budget allows");
    let r = get(&a, "/api/graphs/diff/rows?b=urn:h").await;
    assert_eq!(
        (r.status, r.json()["message"].clone()),
        (
            StatusCode::BAD_REQUEST,
            json!("the 'a' query parameter is required")
        )
    );
    let r = get(&a, "/api/graphs/diff/rows?a=urn:nope&b=urn:h").await;
    assert_eq!(
        (r.status, r.json()["policy"].clone()),
        (StatusCode::OK, json!("unknown graph"))
    );
    assert!(r.json()["message"].as_str().unwrap().contains("<urn:nope>"));
    assert_eq!(
        e.calls(|c| c.diff_rows.len()),
        1,
        "only the valid last page reached the engine"
    );
}

#[tokio::test]
async fn a_diff_larger_than_the_engines_budget_is_the_engines_refusal() {
    let e = diff_bench();
    e.set(|s| {
        s.diff_rows = Err(Failure::Db(DbError {
            code: Some("54000".into()),
            message: "graph_diff: more than pgrdf.diff_max_rows".into(),
            ..Default::default()
        }))
    });
    let j = get(&app(options(&e)), "/api/graphs/diff/rows?a=urn:g&b=urn:h")
        .await
        .json();
    assert_eq!(
        (j["outcome"].clone(), j["sqlstate"].clone()),
        (json!("refusal"), json!("54000"))
    );
}

async fn preview(a: &Router, body: &str) -> Reply {
    post_body(a, "/api/validate/preview", body).await
}

#[tokio::test]
async fn a_preview_validates_read_only_records_nothing_and_says_what_the_inferences_were() {
    let e = bench();
    e.set(|s| {
        let results: Vec<Value> = (0..520).map(|i| json!({"focusNode": format!("urn:n{i}"), "resultSeverity": "sh:Violation"})).collect();
        s.validate = Ok(json!({
            "materialization": "stale", "read_only": "on",
            "report": {"conforms": false, "results": results, "mode": "pgrdf", "data_graph_id": 7, "shapes_graph_id": 8,
                       "act_recorded": false, "act_id": null, "act_reason": "the transaction is read-only"}
        }));
    });
    let a = app(options(&e));
    let r = preview(&a, r#"{"data":"urn:g","shapes":"urn:h","mode":"pgrdf"}"#).await;
    assert_eq!(r.status, StatusCode::OK);
    let d = &r.json()["data"];
    assert_eq!(
        (
            d["recorded"].clone(),
            d["materialization"].clone(),
            d["mode"].clone(),
            d["strict"].clone()
        ),
        (json!(false), json!("stale"), json!("pgrdf"), json!(true))
    );
    assert_eq!(d["report"]["conforms"], json!(false));
    assert_eq!(
        d["report"]["act_reason"],
        json!("the transaction is read-only")
    );
    assert_eq!(d["report"]["results"].as_array().unwrap().len(), 500);
    assert_eq!(
        (
            d["report"]["results_total"].clone(),
            d["report"]["results_omitted"].clone()
        ),
        (json!(520), json!(20))
    );
    assert_eq!(
        e.calls(|c| c.validate.clone()),
        vec![(7, 8, "pgrdf".to_string(), true)]
    );
}

#[tokio::test]
async fn a_preview_defaults_to_the_engines_native_mode_and_strict() {
    let e = bench();
    let a = app(options(&e));
    let r = preview(&a, r#"{"data":"urn:g","shapes":"urn:h"}"#).await;
    assert_eq!(r.json()["data"]["mode"], json!("native"), "{}", r.body);
    preview(
        &a,
        r#"{"data":"urn:g","shapes":"urn:h","mode":"sparql","strict":false}"#,
    )
    .await;
    assert_eq!(
        e.calls(|c| c.validate.clone())[1],
        (7, 8, "sparql".to_string(), false)
    );
}

#[tokio::test]
async fn a_preview_that_cannot_show_it_recorded_nothing_is_a_fault_not_a_result() {
    let e = bench();
    for (ro, recorded) in [
        ("off", json!(false)),
        ("on", json!(true)),
        ("on", json!(null)),
    ] {
        e.set(|s| s.validate = Ok(json!({"materialization": "current", "read_only": ro, "report": {"conforms": true, "results": [], "act_recorded": recorded}})));
        let j = preview(&app(options(&e)), r#"{"data":"urn:g","shapes":"urn:h"}"#)
            .await
            .json();
        assert_eq!(j["outcome"], json!("fault"), "{ro} {recorded}: {j}");
        assert!(
            j["message"]
                .as_str()
                .unwrap()
                .contains("could not show that nothing was recorded")
        );
    }
}

#[tokio::test]
async fn a_preview_that_would_have_to_write_is_refused_and_says_nothing_was_written() {
    let e = bench();
    e.set(|s| {
        s.validate = Err(Failure::Db(DbError {
            code: Some("25006".into()),
            message: "cannot execute INSERT in a read-only transaction".into(),
            ..Default::default()
        }))
    });
    let j = preview(
        &app(options(&e)),
        r#"{"data":"urn:g","shapes":"urn:h","mode":"pgrdf"}"#,
    )
    .await
    .json();
    assert_eq!(
        (j["outcome"].clone(), j["policy"].clone()),
        (json!("refusal"), json!("read-only preview"))
    );
    let m = j["message"].as_str().unwrap();
    assert!(
        m.contains("nothing was written") && m.contains("25006") && m.contains("#170"),
        "{m}"
    );
}

#[tokio::test]
async fn a_preview_checks_its_body_itself_and_its_graphs_through_the_core() {
    let e = bench();
    let a = app(options(&e));
    for body in [
        "not json",
        r#"{"data":"urn:g"}"#,
        r#"{"data":"","shapes":"urn:h"}"#,
        r#"{"data":"urn:g","shapes":"urn:h","mode":"fast"}"#,
        r#"{"data":"urn:g","shapes":"urn:h","mode":1}"#,
        r#"{"data":"urn:g","shapes":"urn:h","strict":"yes"}"#,
    ] {
        let r = preview(&a, body).await;
        assert_eq!(
            (r.status, r.json()["policy"].clone()),
            (StatusCode::BAD_REQUEST, json!("invalid argument")),
            "{body}"
        );
    }
    let j = preview(&a, r#"{"data":"urn:g","shapes":"urn:nope"}"#)
        .await
        .json();
    assert_eq!(j["policy"], json!("unknown graph"));
    assert!(
        e.calls(|c| c.validate.is_empty()),
        "nothing reached the engine"
    );
    let r = get(&a, "/api/validate/preview").await;
    assert_eq!(r.status, StatusCode::METHOD_NOT_ALLOWED);
    let r = ask(
        &a,
        "POST",
        "/api/validate/preview",
        &[
            ("content-type", "application/json"),
            ("origin", "https://evil.example"),
        ],
    )
    .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN, "from this origin only");
}

#[tokio::test]
async fn with_logins_on_activity_diff_rows_and_the_preview_need_a_token() {
    let o = app(oauth_options().await);
    for (m, uri) in [
        ("GET", "/api/graphs/activity"),
        ("GET", "/api/graphs/diff/rows?a=urn:g&b=urn:h"),
        ("POST", "/api/validate/preview"),
    ] {
        let r = ask(&o, m, uri, &[("content-type", "application/json")]).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{uri}");
    }
}

fn person_fields() -> Vec<crate::core::engine::FieldCount> {
    use crate::core::engine::FieldCount;
    let f = |p: &str, records, values| FieldCount {
        property: p.into(),
        records,
        values,
    };
    vec![
        f("http://www.w3.org/1999/02/22-rdf-syntax-ns#type", 3, 3),
        f("urn:ex:age", 3, 3),
        f("http://xmlns.com/foaf/0.1/knows", 2, 2),
    ]
}

#[tokio::test]
async fn post_fields_reads_once_then_answers_from_the_cache() {
    let e = bench();
    e.set(|s| s.fields = Ok(person_fields()));
    let a = app(options(&e));
    let first = post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T")
        .await
        .json();
    let d = &first["data"];
    assert_eq!(
        (d["iri"].clone(), d["class"].clone()),
        (json!("urn:g"), json!("urn:T"))
    );
    assert_eq!(d["records"], json!(3));
    assert_eq!(
        d["fields"],
        json!([
            {"property": "urn:ex:age", "records": 3, "values": 3},
            {"property": "http://xmlns.com/foaf/0.1/knows", "records": 2, "values": 2}
        ])
    );
    assert_eq!(
        (d["top"].clone(), d["complete"].clone()),
        (json!(60), json!(true))
    );
    assert_eq!(
        (d["triples"].clone(), d["heavy"].clone()),
        (json!(40), json!(false))
    );
    assert_eq!(
        (d["stored"].clone(), d["from_cache"].clone()),
        (json!(true), json!(false))
    );
    assert!(d["computed_at"].is_string() && d["change_seq"].is_number());
    let again = post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T")
        .await
        .json();
    assert_eq!(again["data"]["from_cache"], json!(true));
    assert_eq!(again["data"]["fields"], d["fields"]);
    assert_eq!(again["data"]["computed_at"], d["computed_at"]);
    assert_eq!(e.calls(|c| c.fields.len()), 1);
    let smaller = post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T&top=1")
        .await
        .json();
    assert_eq!(smaller["data"]["from_cache"], json!(true));
    assert_eq!(smaller["data"]["fields"].as_array().unwrap().len(), 1);
    assert_eq!(smaller["data"]["complete"], json!(false));
    post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T&force=1").await;
    assert_eq!(e.calls(|c| c.fields.len()), 2);
    post(&a, "/api/graphs/fields?iri=urn:g&class=urn:U").await;
    assert_eq!(
        e.calls(|c| c.fields.len()),
        3,
        "another type is read on its own"
    );
}

#[tokio::test]
async fn a_changed_graph_reads_the_fields_again() {
    let e = bench();
    e.set(|s| s.fields = Ok(person_fields()));
    let a = app(options(&e));
    post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T").await;
    e.set(|s| {
        s.graphs[0].insert("change_seq".into(), json!(1));
    });
    let second = post(&a, "/api/graphs/fields?iri=urn:g&class=urn:T")
        .await
        .json();
    assert_eq!(second["data"]["from_cache"], json!(false));
    assert_eq!(e.calls(|c| c.fields.len()), 2);
}

#[tokio::test]
async fn fields_needs_iri_and_class_and_a_top_from_1_to_200() {
    let e = bench();
    let a = app(options(&e));
    for (uri, policy) in [
        ("/api/graphs/fields?class=urn:T", "missing argument"),
        ("/api/graphs/fields?iri=urn:g", "missing argument"),
        (
            "/api/graphs/fields?iri=urn:g&class=urn:T&top=0",
            "invalid argument",
        ),
        (
            "/api/graphs/fields?iri=urn:g&class=urn:T&top=201",
            "invalid argument",
        ),
        (
            "/api/graphs/fields?iri=urn:g&class=urn:T&top=abc",
            "invalid argument",
        ),
    ] {
        let r = post(&a, uri).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{uri}");
        assert_eq!(r.json()["policy"], json!(policy), "{uri}");
    }
    // A type SPARQL cannot hold is refused by the core, which answers like every refusal.
    let r = post(&a, "/api/graphs/fields?iri=urn:g&class=x%3E").await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["policy"], json!("invalid argument"));
    assert_eq!(e.calls(|c| c.fields.len()), 0);
}

#[tokio::test]
async fn fields_is_post_only() {
    let r = get(
        &app(options(&bench())),
        "/api/graphs/fields?iri=urn:g&class=urn:T",
    )
    .await;
    assert_eq!(
        (r.status, r.headers["allow"].to_str().unwrap()),
        (StatusCode::METHOD_NOT_ALLOWED, "POST")
    );
}
