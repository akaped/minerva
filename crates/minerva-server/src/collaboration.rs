//! Yjs-compatible CRDT documents. No client-supplied HTML is trusted.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use yrs::{
    updates::decoder::Decode, Any, Array, Doc, GetString, Map, Out, ReadTxn, StateVector, Text,
    Transact, Update,
};

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Presence {
    client_id: String,
    user_id: String,
    name: String,
    active_block: Option<String>,
    /// True while this client has the block open for editing. Only one client
    /// edits a block at a time; the others see who holds it.
    #[serde(default)]
    editing: bool,
    seen: u64,
}
impl Presence {
    /// Who is where, without the time last seen: a change here is worth telling
    /// the others about (see `live.rs`).
    pub(super) fn identity(&self) -> (String, String, Option<String>, bool) {
        (
            self.client_id.clone(),
            self.user_id.clone(),
            self.active_block.clone(),
            self.editing,
        )
    }
}
fn load(d: &Data, note: &Note) -> Result<Doc, ApiError> {
    let doc = Doc::new();
    if let Some(raw) = d.collaboration.get(&note.id) {
        let bytes = STANDARD.decode(raw.as_bytes()).map_err(|_| internal())?;
        doc.transact_mut()
            .apply_update(Update::decode_v1(&bytes).map_err(|_| internal())?)
            .map_err(|_| internal())?;
    } else {
        replace(&doc, note);
    }
    Ok(doc)
}
fn replace(doc: &Doc, note: &Note) {
    let title = doc.get_or_insert_text("title");
    let order = doc.get_or_insert_array("order");
    let meta = doc.get_or_insert_map("meta");
    let texts: Vec<_> = note
        .blocks
        .iter()
        .map(|b| doc.get_or_insert_text(format!("block:{}", b.id)))
        .collect();
    let mut txn = doc.transact_mut();
    let len = title.len(&txn);
    title.remove_range(&mut txn, 0, len);
    title.insert(&mut txn, 0, &note.title);
    let len = order.len(&txn);
    order.remove_range(&mut txn, 0, len);
    order.insert_range(&mut txn, 0, note.blocks.iter().map(|b| b.id.as_str()));
    meta.insert(&mut txn, "icon", note.icon.as_str());
    meta.insert(&mut txn, "favorite", note.favorite);
    meta.insert(&mut txn, "trashed", note.trashed);
    meta.insert(&mut txn, "archived", note.archived);
    meta.insert(&mut txn, "cover", note.cover.as_str());
    meta.insert(
        &mut txn,
        "tags",
        Any::Array(note.tags.iter().map(|t| Any::from(t.as_str())).collect()),
    );
    for (text, block) in texts.iter().zip(&note.blocks) {
        let len = text.len(&txn);
        text.remove_range(&mut txn, 0, len);
        text.insert(&mut txn, 0, &block.markdown);
    }
}
pub(super) fn replace_note(d: &mut Data, note: &Note) -> Result<(), ApiError> {
    let doc = load(d, note)?;
    replace(&doc, note);
    Arc::make_mut(&mut d.collaboration).insert(
        note.id.clone(),
        Arc::new(
            STANDARD.encode(
                doc.transact()
                    .encode_state_as_update_v1(&StateVector::default()),
            ),
        ),
    );
    Ok(())
}
/// A note created on a device with its own collaborative document (offline):
/// the note becomes what that document says, and the document is stored, so
/// the device's later updates merge into the same history instead of a second
/// one derived from the snapshot.
pub(super) fn adopt(d: &mut Data, note: &Note, raw: &str) -> Result<Note, ApiError> {
    if raw.len() > 1_500_000 {
        return Err(bad("Collaboration update too large"));
    }
    let bytes = STANDARD
        .decode(raw)
        .map_err(|_| bad("Invalid update encoding"))?;
    let update = Update::decode_v1(&bytes).map_err(|_| bad("Invalid CRDT update"))?;
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(update)
        .map_err(|_| bad("Invalid CRDT update"))?;
    let adopted = project(&doc, note)?;
    let encoded = STANDARD.encode(
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default()),
    );
    if encoded.len() > 2_500_000 {
        return Err(bad("Collaborative document reached its storage limit"));
    }
    Arc::make_mut(&mut d.collaboration).insert(note.id.clone(), Arc::new(encoded));
    Ok(adopted)
}
/// Gives every note a stored CRDT document, so replicas share one history instead
/// of each deriving its own from the snapshot, which would duplicate text on merge.
pub(super) fn ensure(d: &mut Data) -> Result<(), ApiError> {
    let missing: Vec<Arc<Note>> = d
        .notes
        .iter()
        .filter(|n| !d.collaboration.contains_key(&n.id))
        .cloned()
        .collect();
    for note in missing {
        replace_note(d, &note)?;
    }
    Ok(())
}
fn project(doc: &Doc, original: &Note) -> Result<Note, ApiError> {
    // Root types are declared before the read transaction, including remote roots.
    let title = doc.get_or_insert_text("title");
    let order = doc.get_or_insert_array("order");
    let meta = doc.get_or_insert_map("meta");
    let txn = doc.transact();
    let mut note = original.clone();
    note.title = title.get_string(&txn);
    if note.title.len() > 200 {
        return Err(bad("Title exceeds 200 bytes"));
    }
    let mut ids = HashSet::new();
    let mut blocks = vec![];
    if order.len(&txn) > 4000 {
        return Err(bad("Too many blocks"));
    }
    for item in order.iter(&txn) {
        let bid = match item {
            Out::Any(Any::String(s)) => s.to_string(),
            _ => return Err(bad("Invalid block order")),
        };
        if bid.is_empty() || bid.len() > 80 {
            return Err(bad("Invalid block ID"));
        }
        // Concurrent reorder can place the same stable ID twice; materialize it once.
        if !ids.insert(bid.clone()) {
            continue;
        }
        let text = txn.get_text(format!("block:{bid}"));
        let markdown = text.map(|t| t.get_string(&txn)).unwrap_or_default();
        if markdown.len() > 100_000 {
            return Err(bad("Block is too large"));
        }
        let mut block = original
            .blocks
            .iter()
            .find(|b| b.id == bid)
            .cloned()
            .unwrap_or_else(|| Block::new("", blocks.len()));
        block.id = bid;
        block.markdown = markdown;
        blocks.push(block);
    }
    if blocks.len() > 2000 {
        return Err(bad("Too many blocks"));
    }
    note.blocks = blocks;
    note.icon = match meta.get(&txn, "icon") {
        Some(Out::Any(Any::String(s))) if s.len() <= 24 => s.to_string(),
        _ => return Err(bad("Invalid icon")),
    };
    note.favorite = match meta.get(&txn, "favorite") {
        Some(Out::Any(Any::Bool(b))) => b,
        _ => return Err(bad("Invalid favorite")),
    };
    note.trashed = match meta.get(&txn, "trashed") {
        Some(Out::Any(Any::Bool(b))) => b,
        _ => return Err(bad("Invalid trash flag")),
    };
    // Optional: documents made before the archive lack it.
    note.archived = match meta.get(&txn, "archived") {
        None => false,
        Some(Out::Any(Any::Bool(b))) => b,
        _ => return Err(bad("Invalid archive flag")),
    };
    // Cover and tags are optional: documents created before they existed lack them.
    note.cover = match meta.get(&txn, "cover") {
        None => String::new(),
        Some(Out::Any(Any::String(s))) if valid_cover(&s) => s.to_string(),
        _ => return Err(bad("Invalid cover")),
    };
    note.tags = match meta.get(&txn, "tags") {
        None => vec![],
        Some(Out::Any(Any::Array(items))) => normalize_tags(
            &items
                .iter()
                .map(|t| match t {
                    Any::String(s) => Ok(s.to_string()),
                    _ => Err(bad("Invalid tag")),
                })
                .collect::<Result<Vec<_>, _>>()?,
        )?,
        _ => return Err(bad("Invalid tags")),
    };
    Ok(note)
}
/// Who is synchronizing: a signed-in member or a share-link guest. The caller
/// resolves the effective role for this note.
pub(super) struct Actor {
    pub id: String,
    pub name: String,
    pub role: Option<Role>,
    pub guest: bool,
}
pub(super) fn sync(d: &mut Data, actor: &Actor, nid: &str, v: Value) -> Result<Value, ApiError> {
    let original = d
        .notes
        .iter()
        .find(|n| n.id == nid)
        .cloned()
        .ok_or_else(missing)?;
    let raw = v["update"].as_str().unwrap_or("");
    match (&actor.role, raw.is_empty()) {
        (Some(Role::Editor), _) | (Some(Role::Viewer), true) => {}
        _ => return Err(forbidden()),
    }
    let client_id = v["client_id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 100);
    let seen = now();
    let doc = load(d, &original)?;
    if !raw.is_empty() {
        if raw.len() > 1_500_000 {
            return Err(bad("Collaboration update too large"));
        }
        let bytes = STANDARD
            .decode(raw)
            .map_err(|_| bad("Invalid update encoding"))?;
        let update = Update::decode_v1(&bytes).map_err(|_| bad("Invalid CRDT update"))?;
        doc.transact_mut()
            .apply_update(update)
            .map_err(|_| bad("Invalid CRDT update"))?;
    }
    let mut merged = project(&doc, &original)?;
    // A stale browser can send edits before its presence view has caught up.
    // Check its proposed document before storing either the CRDT or the note.
    if let Some(client) = client_id.filter(|_| !raw.is_empty()) {
        let locked = d.presence.get(nid).into_iter().flatten().any(|peer| {
            peer.editing
                && peer.seen + 10 > seen
                && (peer.client_id != client || peer.user_id != actor.id)
                && sharing::peer_allowed(d, &peer.user_id, &original)
                && peer.active_block.as_ref().is_some_and(|id| {
                    original
                        .blocks
                        .iter()
                        .find(|b| &b.id == id)
                        .is_some_and(|old| {
                            merged
                                .blocks
                                .iter()
                                .find(|b| &b.id == id)
                                .is_none_or(|new| old.markdown != new.markdown)
                        })
                })
        });
        if locked {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "Another editor is editing this block".into(),
            ));
        }
    }
    let encoded = STANDARD.encode(
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default()),
    );
    // A client that says what it has (its state vector) gets only the rest.
    let reply = match v["state_vector"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 200_000)
    {
        Some(sv) => {
            let bytes = STANDARD
                .decode(sv)
                .map_err(|_| bad("Invalid state vector"))?;
            let sv = StateVector::decode_v1(&bytes).map_err(|_| bad("Invalid state vector"))?;
            STANDARD.encode(doc.transact().encode_state_as_update_v1(&sv))
        }
        None => encoded.clone(),
    };
    if encoded.len() > 2_500_000 {
        return Err(bad("Collaborative document reached its storage limit"));
    }
    let changed = merged.title != original.title
        || serde_json::to_value(&merged.blocks).unwrap()
            != serde_json::to_value(&original.blocks).unwrap()
        || merged.favorite != original.favorite
        || merged.trashed != original.trashed
        || merged.archived != original.archived
        || merged.icon != original.icon
        || merged.cover != original.cover
        || merged.tags != original.tags;
    if changed {
        // Keep meaningful checkpoints rather than burning history on every keystroke.
        if d.versioned_at.get(nid).is_none_or(|at| at + 30 < now()) {
            keep_version(d, original.clone());
        }
        merged.revision += 1;
        merged.updated_at = now();
        *d.notes.iter_mut().find(|n| n.id == nid).unwrap() = Arc::new(merged.clone());
    }
    Arc::make_mut(&mut d.collaboration).insert(nid.into(), Arc::new(encoded.clone()));
    let peers = d.presence.entry(nid.into()).or_default();
    peers.retain(|p| p.seen + 10 > seen);
    let mut denied_block = None;
    if let Some(client) = client_id {
        peers.retain(|p| p.client_id != client || p.user_id != actor.id);
        let active_block = v["active_block"]
            .as_str()
            .filter(|s| s.len() <= 80)
            .map(String::from);
        let mut editing = v["editing"].as_bool() == Some(true)
            && active_block.is_some()
            && actor.role == Some(Role::Editor);
        // The first client to open a block keeps it; a later one is told to let go.
        if editing
            && peers
                .iter()
                .any(|p| p.editing && p.active_block == active_block)
        {
            editing = false;
            denied_block = active_block.clone();
        }
        if peers.len() < 128 && v["leave"].as_bool() != Some(true) {
            peers.push(Presence {
                client_id: client.into(),
                user_id: actor.id.clone(),
                name: actor.name.clone(),
                active_block,
                editing,
                seen,
            });
        }
    }
    // Never report stale peers whose access has since been removed.
    let visible: Vec<_> = peers
        .clone()
        .into_iter()
        .filter(|p| sharing::peer_allowed(d, &p.user_id, &original))
        .map(|p| {
            if actor.guest {
                // Guests do not learn member names or IDs.
                let name = if p.user_id.starts_with("share:") { "Guest" } else { "Member" };
                json!({"client_id":p.client_id,"name":name,"active_block":p.active_block,"editing":p.editing,"seen":p.seen})
            } else {
                json!(p)
            }
        })
        .collect();
    let can_edit = actor.role == Some(Role::Editor);
    let note = if actor.guest {
        sharing::guest_view(&merged, actor.role.as_ref().unwrap_or(&Role::Viewer))
    } else {
        let mut view = note_view(&merged);
        view["role"] = json!(actor.role);
        view
    };
    Ok(
        json!({"update":reply,"note":note,"peers":visible,"can_edit":can_edit,"denied_block":denied_block}),
    )
}
