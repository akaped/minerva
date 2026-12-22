//! The other servers in a server page's workspace menu. A server's page must
//! never learn which other servers or workspaces you use, so the app draws them
//! itself: the page holds a frame (`<meta name="minerva-menu">` says where) from
//! an origin of its own, whose contents the page cannot read. The page learns
//! only the frame's height, to fit it.
use crate::{bridge, origin};
use http::{Method, Request, Response, StatusCode};
use minerva_client::{Gateway, LocalServer, SyncWorker};
use serde_json::{json, Value};
use std::sync::Arc;

const POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";

fn reply(status: StatusCode, kind: &str, body: impl Into<Vec<u8>>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("content-type", kind)
        .header("content-security-policy", POLICY)
        .header("cache-control", "no-store")
        .body(body.into())
        .unwrap()
}

pub async fn handle(
    gateway: Arc<Gateway>,
    worker: Arc<SyncWorker>,
    local: Arc<LocalServer>,
    navigate: impl Fn(String),
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if request.method() == Method::POST && request.uri().path() == "/open" {
        if !bridge::from_page(&request, origin::MENU) {
            return reply(StatusCode::FORBIDDEN, "text/plain", "Not available here");
        }
        let Some(page) = asked_page(request.uri().query().unwrap_or("")) else {
            return reply(StatusCode::BAD_REQUEST, "text/plain", "Unknown page");
        };
        navigate(page);
        return reply(StatusCode::OK, "text/plain", "");
    }
    if request.method() != Method::GET {
        return reply(StatusCode::METHOD_NOT_ALLOWED, "text/plain", "Not allowed");
    }
    match request.uri().path() {
        "/" => reply(
            StatusCode::OK,
            "text/html; charset=utf-8",
            include_str!("../assets/menu.html"),
        ),
        "/menu.js" => reply(
            StatusCode::OK,
            "text/javascript; charset=utf-8",
            include_str!("../assets/menu.js"),
        ),
        "/menu.css" => reply(
            StatusCode::OK,
            "text/css; charset=utf-8",
            include_str!("../assets/menu.css"),
        ),
        "/places" => {
            if !bridge::from_page(&request, origin::MENU) {
                return reply(StatusCode::FORBIDDEN, "text/plain", "Not available here");
            }
            // The page lists its own server's workspaces itself.
            let current = request
                .uri()
                .query()
                .and_then(|q| q.strip_prefix("current="))
                .and_then(origin::connection_id)
                .map(String::from);
            let (servers, mine) = tokio::join!(
                bridge::servers(&gateway, &worker, current.as_deref()),
                own_workspaces(&local)
            );
            let places = json!({
                "local": { "open": origin::page_url(origin::LOCAL, "/"), "workspaces": mine },
                "servers": servers,
            });
            reply(StatusCode::OK, "application/json", places.to_string())
        }
        _ => reply(StatusCode::NOT_FOUND, "text/plain", "Not found"),
    }
}

/// The page to open: this computer's or a server's, nothing else.
fn asked_page(query: &str) -> Option<String> {
    let (_, page) = url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "page")?;
    let host = origin::page_host(&page)?;
    (host == origin::LOCAL || origin::connection_id(&host).is_some()).then(|| page.into_owned())
}

/// This computer's workspaces, without the offline copies: those belong to
/// their servers.
async fn own_workspaces(local: &LocalServer) -> Vec<Value> {
    let get = |path| local.call(Method::GET, path, Value::Null);
    let (Ok(boot), Ok(copies)) = tokio::join!(get("bootstrap"), get("local/replicas")) else {
        return vec![];
    };
    own(&boot, &copies)
}
fn own(boot: &Value, copies: &Value) -> Vec<Value> {
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let copies = list(copies);
    list(&boot["workspaces"])
        .iter()
        .filter(|w| !copies.iter().any(|c| c["workspace_id"] == w["id"]))
        .map(|w| json!({ "id": w["id"], "name": w["name"] }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn leaves_offline_copies_to_their_servers() {
        let boot = json!({"workspaces":[{"id":"a","name":"Mine"},{"id":"b","name":"Copy"}]});
        let copies = json!([{"workspace_id":"b"}]);
        assert_eq!(own(&boot, &copies), [json!({"id":"a","name":"Mine"})]);
    }
    #[test]
    fn opens_only_places_with_notes() {
        let ask = |url: &str| {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("page", url)
                .finish();
            asked_page(&query)
        };
        let server = origin::page_url(&origin::connection_host("0123abcd"), "/?workspace=x");
        assert_eq!(ask(&server), Some(server.clone()));
        assert!(ask(&origin::page_url(origin::LOCAL, "/")).is_some());
        assert_eq!(ask(&origin::page_url(origin::LAUNCHER, "/")), None);
        assert_eq!(ask("https://example.com/"), None);
        assert_eq!(asked_page(""), None);
    }
    #[test]
    fn only_the_menu_itself_may_ask() {
        let ask = |name: &str, value: String| {
            let request = Request::builder().uri("/places").header(name, value);
            bridge::from_page(&request.body(vec![]).unwrap(), origin::MENU)
        };
        let menu = origin::origin(origin::MENU);
        let server = origin::origin(&origin::connection_host("0123abcd"));
        assert!(ask("referer", format!("{menu}/")));
        assert!(ask("origin", menu));
        assert!(!ask("referer", format!("{server}/")));
        assert!(!ask("origin", server));
        assert!(!ask("accept", "*/*".into()));
    }
}
