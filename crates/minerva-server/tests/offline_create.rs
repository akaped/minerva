//! Notes created on a device while offline: the device chooses the ID and
//! brings the note's collaborative document; sending it again is harmless.
use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use http_body_util::BodyExt;
use minerva_server::{app, Store};
use serde_json::{json, Value};
use tower::ServiceExt;
use yrs::{
    updates::decoder::Decode, Array, Doc, Map, ReadTxn, StateVector, Text, Transact, Update,
};
mod common;

const PASSWORD: &str = "test-password-1234";

async fn api(
    router: &Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(format!("/api/v1/{path}"))
                .header("content-type", "application/json")
                .header("x-minerva-client", "1")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn login(router: &Router, email: &str) -> String {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/login")
                .header("content-type", "application/json")
                .header("x-minerva-client", "1")
                .body(Body::from(
                    json!({"email":email,"password":PASSWORD}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice::<Value>(&bytes).unwrap()["token"]
        .as_str()
        .unwrap()
        .into()
}

/// A note's document as the web app writes it.
fn device_doc(title: &str, blocks: &[(&str, &str)]) -> Doc {
    let doc = Doc::new();
    let t = doc.get_or_insert_text("title");
    let order = doc.get_or_insert_array("order");
    let meta = doc.get_or_insert_map("meta");
    let texts: Vec<_> = blocks
        .iter()
        .map(|(id, _)| doc.get_or_insert_text(format!("block:{id}")))
        .collect();
    let mut txn = doc.transact_mut();
    t.insert(&mut txn, 0, title);
    order.insert_range(&mut txn, 0, blocks.iter().map(|(id, _)| *id));
    meta.insert(&mut txn, "icon", "▤");
    meta.insert(&mut txn, "favorite", false);
    meta.insert(&mut txn, "trashed", false);
    for (text, (_, markdown)) in texts.iter().zip(blocks) {
        text.insert(&mut txn, 0, markdown);
    }
    drop(txn);
    doc
}
fn encode(doc: &Doc) -> String {
    STANDARD.encode(
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default()),
    )
}

#[tokio::test]
async fn a_note_created_offline_keeps_its_id_and_document() {
    let path = std::env::temp_dir().join(format!(
        "minerva-offline-create-{}.db",
        uuid::Uuid::new_v4()
    ));
    let router = app(Store::open(path.to_str().unwrap(), "admin@test.local", PASSWORD).unwrap());
    let root = login(&router, "admin@test.local").await;
    let owner = common::member(&router, &root, "owner@test.local").await;
    let boot = api(&router, "GET", "bootstrap", &owner, json!({})).await.1;
    let folder = common::team_folder(&boot)["id"]
        .as_str()
        .unwrap()
        .to_string();
    let workspace = common::team_workspace(&boot)["id"]
        .as_str()
        .unwrap()
        .to_string();

    let id = uuid::Uuid::new_v4().to_string();
    let doc = device_doc("Written offline", &[("b1", "First"), ("b2", "Second")]);
    let body =
        json!({"id": id, "folder_id": folder, "title": "Written offline", "crdt": encode(&doc)});
    let (status, created) = api(&router, "POST", "notes", &owner, body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["id"], id);
    assert_eq!(created["title"], "Written offline");
    let blocks: Vec<_> = created["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| {
            (
                b["id"].as_str().unwrap().to_string(),
                b["markdown"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        blocks,
        vec![
            ("b1".into(), "First".into()),
            ("b2".into(), "Second".into())
        ]
    );

    // Sent again after a lost response: the same note, not a second one.
    let (status, again) = api(&router, "POST", "notes", &owner, body).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["id"], id);
    let boot = api(&router, "GET", "bootstrap", &owner, json!({})).await.1;
    let count = boot["notes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["id"] == id)
        .count();
    assert_eq!(count, 1);

    // The device's later changes merge into the same history: nothing doubles.
    let before = doc.transact().state_vector();
    {
        let text = doc.get_or_insert_text("block:b1");
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 5, " edit");
    }
    let update = STANDARD.encode(doc.transact().encode_state_as_update_v1(&before));
    let (status, synced) = api(
        &router,
        "POST",
        &format!("notes/{id}/sync"),
        &owner,
        json!({"update": update}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{synced}");
    let server = Doc::new();
    server
        .transact_mut()
        .apply_update(
            Update::decode_v1(&STANDARD.decode(synced["update"].as_str().unwrap()).unwrap())
                .unwrap(),
        )
        .unwrap();
    let note = api(&router, "GET", &format!("notes/{id}"), &owner, json!({}))
        .await
        .1;
    assert_eq!(note["title"], "Written offline");
    assert_eq!(note["blocks"][0]["markdown"], "First edit");
    assert_eq!(note["blocks"].as_array().unwrap().len(), 2);

    // IDs must be canonical UUIDs.
    for bad in ["note-1", &id.to_uppercase(), &format!("{{{id}}}")] {
        let (status, _) = api(
            &router,
            "POST",
            "notes",
            &owner,
            json!({"id": bad, "folder_id": folder, "title": "x"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    // The same ID in another folder is refused, never moved or replaced.
    let other = api(
        &router,
        "POST",
        "folders",
        &owner,
        json!({"workspace_id": workspace, "name": "Other"}),
    )
    .await
    .1;
    let (status, _) = api(
        &router,
        "POST",
        "notes",
        &owner,
        json!({"id": id, "folder_id": other["id"], "title": "x"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    // Someone without access learns nothing from an ID already taken.
    let stranger = common::account(&router, &root, "stranger@test.local").await;
    let (status, reply) = api(
        &router,
        "POST",
        "notes",
        &stranger,
        json!({"id": id, "folder_id": folder, "title": "x"}),
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{status}"
    );
    assert!(reply.get("title").is_none());
    // An invalid document is refused, and creates nothing.
    let fresh = uuid::Uuid::new_v4().to_string();
    let (status, _) = api(
        &router,
        "POST",
        "notes",
        &owner,
        json!({"id": fresh, "folder_id": folder, "title": "x", "crdt": "bm90IGEgZG9j"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = api(&router, "GET", &format!("notes/{fresh}"), &owner, json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let _ = std::fs::remove_file(path);
}
