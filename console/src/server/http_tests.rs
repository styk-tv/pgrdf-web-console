//! The served surface, end to end through the router, on a fake engine.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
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

fn options(e: &FakeEngine) -> ServerOptions {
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
        shape_auto_max_triples: 2_000_000,
        ui_dir: None,
        auth: None,
    }
}

fn bench() -> FakeEngine {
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
            .starts_with("default-src 'self'; script-src 'self' blob:")
    );
    assert!(
        r.body.contains("<html") || r.body.contains("<!doctype") || r.body.contains("<!DOCTYPE")
    );
}

#[tokio::test]
async fn a_ui_file_is_served_with_its_own_content_type() {
    let a = app(options(&bench()));
    assert!(
        get(&a, "/styles.css").await.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/css")
    );
    assert!(
        get(&a, "/app.jsx").await.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/plain")
    );
    assert!(
        get(&a, "/api.js").await.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/javascript")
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
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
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
