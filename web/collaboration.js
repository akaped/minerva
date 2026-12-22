import { $t } from "./i18n.js";
import * as Y from "yjs";
import { reviewChanges, resolveReview } from "./offline-review.js";
/**
 * Offline for at least this long (or since the page opened), changes made
 * meanwhile are reviewed if the note changed on the server too; a shorter
 * interruption merges as usual.
 */
export const REVIEW_AFTER = 15000;
export function encode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
export function decode(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
// Apply the smallest replacement, preserving unaffected CRDT character identities.
export function replaceText(text, value) {
  const old = text.toString();
  if (old === value) return;
  let start = 0,
    end = 0;
  while (
    start < old.length &&
    start < value.length &&
    old[start] === value[start]
  )
    start++;
  // Never split a UTF-16 surrogate pair.
  if (start > 0 && /[\uD800-\uDBFF]/.test(old[start - 1])) start--;
  while (
    end < old.length - start &&
    end < value.length - start &&
    old[old.length - 1 - end] === value[value.length - 1 - end]
  )
    end++;
  if (end > 0 && /[\uDC00-\uDFFF]/.test(old[old.length - end])) end--;
  if (old.length - start - end) text.delete(start, old.length - start - end);
  if (value.length - start - end)
    text.insert(start, value.slice(start, value.length - end));
}
/** The note in document `doc`: title, settings and blocks. */
export function snapshotOf(doc) {
  const meta = doc.getMap("meta");
  return {
    title: doc.getText("title").toString(),
    icon: meta.get("icon"),
    favorite: meta.get("favorite"),
    trashed: meta.get("trashed"),
    archived: meta.get("archived") ?? false,
    cover: meta.get("cover") ?? "",
    tags: meta.get("tags") ?? [],
    blocks: [...new Set(doc.getArray("order").toArray())].map((id) => ({
      id,
      markdown: doc.getText("block:" + id).toString(),
    })),
  };
}
/** The note in an encoded document (`Y.encodeStateAsUpdate`). */
export function noteOfState(state) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const note = snapshotOf(doc);
  doc.destroy();
  return note;
}
/**
 * A new note's document, encoded: `note` gives its title and blocks, and the
 * settings a note starts with. Made on a device offline, it becomes the
 * note's document on the server (see the outbox).
 */
export function newNoteState(note) {
  const doc = new Y.Doc();
  doc.transact(() => {
    const meta = doc.getMap("meta");
    meta.set("icon", note.icon || "▤");
    meta.set("favorite", false);
    meta.set("trashed", false);
    meta.set("archived", false);
    meta.set("cover", "");
    meta.set("tags", []);
    writeNote(doc, note);
  });
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}
/** Makes document `doc` say what `note` says, changing only what differs. */
function writeNote(doc, note) {
  replaceText(doc.getText("title"), note.title);
  const meta = doc.getMap("meta");
  for (const key of ["icon", "favorite", "trashed", "archived", "cover"])
    if (note[key] !== undefined && meta.get(key) !== note[key])
      meta.set(key, note[key]);
  if (
    note.tags &&
    JSON.stringify(meta.get("tags") ?? []) !== JSON.stringify(note.tags)
  )
    meta.set("tags", [...note.tags]);
  const order = doc.getArray("order"),
    desired = note.blocks.map((b) => b.id);
  // Edit only the changed portion of the order instead of replacing the
  // array, working on a copy: reading a Yjs array by index walks it.
  let current = order.toArray();
  if (
    current.length !== desired.length ||
    current.some((id, i) => id !== desired[i])
  ) {
    const wanted = new Set(desired);
    for (let i = current.length - 1; i >= 0; i--)
      if (!wanted.has(current[i])) order.delete(i, 1);
    current = current.filter((id) => wanted.has(id));
    for (let i = 0; i < desired.length; i++) {
      if (current[i] === desired[i]) continue;
      const old = current.indexOf(desired[i]);
      if (old >= 0) {
        order.delete(old, 1);
        current.splice(old, 1);
      }
      order.insert(i, [desired[i]]);
      current.splice(i, 0, desired[i]);
    }
  }
  for (const block of note.blocks)
    replaceText(doc.getText("block:" + block.id), block.markdown);
}
/** Whether `e` means the server could not be reached (not a refusal). */
function unreachable(e) {
  return !e?.status || [502, 503, 504].includes(e.status);
}
/** Whether request error `e` says so for certain (see the app's `api`). */
export function offlineError(e) {
  return e?.status === 0 || [502, 503, 504].includes(e?.status);
}
/**
 * One WebSocket per page (`/api/v1/live`) that says when a watched note changed
 * on the server, so it syncs at once. Pages served without http(s) (the desktop
 * app) and share links have none, and poll instead.
 */
class LiveSignals {
  constructor(path = "/api/v1/live") {
    this.path = path;
    this.listeners = new Map();
    this.socket = null;
    this.connected = false;
    this.retry = 1000;
  }
  get available() {
    return this.socket_ok || this.waits;
  }
  /** A WebSocket, on web pages; not in the desktop app, whose pages it serves. */
  get socket_ok() {
    return (
      typeof WebSocket !== "undefined" &&
      /^https?:$/.test(globalThis.location?.protocol || "") &&
      !globalThis.ipc
    );
  }
  /** Else, for signed-in pages, waiting requests (`/api/v1/live/wait`). */
  get waits() {
    return (
      this.path === "/api/v1/live" &&
      typeof fetch !== "undefined" &&
      !!globalThis.location
    );
  }
  watch(id, onSignal) {
    if (!this.available) return () => {};
    if (!this.listeners.has(id)) this.listeners.set(id, new Set());
    this.listeners.get(id).add(onSignal);
    this.connect();
    this.send();
    return () => {
      this.listeners.get(id)?.delete(onSignal);
      if (!this.listeners.get(id)?.size) this.listeners.delete(id);
      this.send();
    };
  }
  send() {
    if (!this.socket_ok) {
      // A waiting request asks for the old list: ask again with the new one.
      this.waiting?.abort();
      return;
    }
    if (this.connected)
      this.socket.send(JSON.stringify({ watch: [...this.listeners.keys()] }));
  }
  /** Signals through waiting requests, one after another. */
  async wait() {
    if (this.polling) return;
    this.polling = true;
    let retry = 1000;
    while (this.listeners.size) {
      const ids = [...this.listeners.keys()];
      this.waiting = new AbortController();
      try {
        const response = await fetch(
          `/api/v1/live/wait?notes=${encodeURIComponent(ids.join(","))}`,
          {
            signal: this.waiting.signal,
            credentials: "same-origin",
            headers: { "x-minerva-client": "1" },
          },
        );
        if (!response.ok) throw new Error(String(response.status));
        const { notes = [] } = await response.json();
        this.connected = true;
        retry = 1000;
        for (const id of notes)
          for (const signal of this.listeners.get(id) || []) signal();
      } catch (e) {
        if (e?.name === "AbortError") continue;
        this.connected = false;
        await new Promise((r) => setTimeout(r, retry));
        retry = Math.min(retry * 2, 30000);
      }
    }
    this.polling = false;
    this.connected = false;
  }
  connect() {
    if (!this.socket_ok) {
      if (this.listeners.size) this.wait();
      return;
    }
    if (this.socket || !this.listeners.size) return;
    const url = new URL(this.path, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.onopen = () => {
      this.connected = true;
      this.retry = 1000;
      this.send();
      // Changes made while disconnected arrive now.
      for (const listeners of this.listeners.values())
        for (const signal of listeners) signal();
    };
    socket.onmessage = (event) => {
      let id;
      try {
        id = JSON.parse(event.data).note;
      } catch {
        return;
      }
      for (const signal of this.listeners.get(id) || []) signal();
    };
    socket.onclose = () => {
      this.socket = null;
      this.connected = false;
      if (!this.listeners.size) return;
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 30000);
    };
  }
}
const signals = new LiveSignals();
// A share-link guest's socket, for the shared note only.
const guestSignals = new LiveSignals("/api/v1/shared/live");
/** Calls `onChange` when note `id` changes on the server; returns a stop function. */
export function watchNote(id, onChange) {
  return signals.watch(id, onChange);
}
/** Whether this page gets live signals (else it polls). */
export function liveSignals() {
  return signals.available;
}

export class Collaboration {
  constructor(
    noteId,
    api,
    onChange,
    onStatus,
    onFailure,
    syncPath = "notes/" + noteId + "/sync",
  ) {
    this.id = noteId;
    this.syncPath = syncPath;
    this.scoped = new Set();
    this.api = api;
    this.onChange = onChange;
    this.onStatus = onStatus;
    this.onFailure = onFailure;
    this.doc = new Y.Doc();
    this.pending = [];
    this.clientId = crypto.randomUUID();
    this.closed = false;
    this.ready = false;
    this.sending = null;
    // Set by the app to keep the note on this device: `{save(state, pending),
    // load()}` (see offline-docs.js).
    this.keep = null;
    // Set by the app to review changes made offline when the note also
    // changed on the server: `(review) => decisions` (see offline-review.js).
    // Without it, they merge.
    this.onReview = null;
    // Set by the app for a note made offline: creates it on the server first
    // (see outbox.js). Cleared once done.
    this.beforeSync = null;
    // The note as last synced, before any change not yet sent.
    this.base = null;
    // Since when the server could not be reached (0: it can), and whether the
    // unsent changes were kept on this device from an earlier visit.
    this.offlineSince = 0;
    this.restored = false;
    this.listen(this.doc);
  }
  listen(doc) {
    doc.on("update", (update, origin) => {
      if (origin === "server" || doc !== this.doc) return;
      this.pending.push(update);
      this.onStatus($t("Saving…"), true);
      this.kept();
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.sync().catch(() => {}), 180);
    });
  }
  /** Keeps the document and unsent changes on this device, shortly after. */
  kept() {
    if (!this.keep) return;
    clearTimeout(this.keepTimer);
    this.keepTimer = setTimeout(() => this.keepNow().catch(() => {}), 300);
  }
  /** Keeps the document and unsent changes on this device now. */
  async keepNow() {
    if (!this.keep || this.closed) return;
    clearTimeout(this.keepTimer);
    this.keepTimer = null;
    await this.keep.save(
      Y.encodeStateAsUpdate(this.doc),
      [...this.pending],
      this.base,
    );
  }
  /**
   * The document with its unsent changes, for another page to send them
   * (a note tab closing offline): see `restore`.
   */
  handoff() {
    return {
      id: this.id,
      state: Y.encodeStateAsUpdate(this.doc),
      pending: [...this.pending],
      base: this.base,
      offlineSince: this.offlineSince,
    };
  }
  /** Whether changes made here have not reached the server yet. */
  get unsent() {
    return this.pending.length > 0;
  }
  /**
   * Starts from what this device kept, when the server cannot be reached:
   * the document as last known, and the changes still to send. Returns
   * whether there was anything.
   */
  async restore() {
    const kept = await this.keep?.load().catch(() => null);
    if (!kept?.state) return false;
    Y.applyUpdate(this.doc, kept.state, "server");
    for (const update of kept.pending || []) {
      Y.applyUpdate(this.doc, update, "server");
      this.pending.push(update);
    }
    this.base = kept.base || null;
    if (!this.base && !this.pending.length) this.base = this.snapshot();
    this.restored = this.pending.length > 0;
    return true;
  }
  /**
   * Where this user is in the note: the block they are on, and whether they
   * have it open for editing. The editor replaces this with its own view.
   */
  presence() {
    const active = document.activeElement;
    return {
      active_block: active?.closest?.("[data-block]")?.dataset.block || null,
      editing: active?.tagName === "TEXTAREA",
    };
  }
  async start({ offline = false } = {}) {
    // Changes made while offline (kept on this device) go first.
    if (this.keep && !offline) await this.restore();
    if (!offline) await this.sync();
    this.undoManager = this.undoing();
    this.ready = true;
    // Signals say when others changed the note; polling stays as a fallback,
    // slow while signals arrive.
    const live =
      this.syncPath === "notes/" + this.id + "/sync"
        ? signals
        : this.syncPath === "shared/sync"
          ? guestSignals
          : null;
    if (live)
      this.unwatch = live.watch(this.id, () => this.sync().catch(() => {}));
    const poll = () => {
      if (this.closed || this.detached) return;
      this.timer = setTimeout(
        () =>
          this.sync()
            .finally(poll)
            .catch(() => {}),
        // Offline, a slower retry: coming back online syncs at once anyway.
        this.offlineSince ? 4000 : live?.connected ? 5000 : 650,
      );
    };
    poll();
    // Moving to another block shows at once for the others.
    this.moved = () => {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = setTimeout(() => {
        if (JSON.stringify(this.presence()) !== this.sentPresence)
          this.sync().catch(() => {});
      }, 120);
    };
    document.addEventListener?.("focusin", this.moved);
    document.addEventListener?.("focusout", this.moved);
    return this;
  }
  /** Undo only reverts this client's own changes, never collaborators' edits. */
  undoing() {
    this.scoped = new Set();
    return new Y.UndoManager(
      [
        this.doc.getText("title"),
        this.doc.getArray("order"),
        this.doc.getMap("meta"),
      ],
      { trackedOrigins: new Set(["local"]), captureTimeout: 600 },
    );
  }
  snapshot() {
    return snapshotOf(this.doc);
  }
  commit(note) {
    if (!this.ready || this.closed) return;
    // Added together: Yjs copies its whole scope on each call.
    const unscoped = note.blocks.filter((b) => !this.scoped.has(b.id));
    if (unscoped.length) {
      for (const b of unscoped) this.scoped.add(b.id);
      this.undoManager.addToScope(
        unscoped.map((b) => this.doc.getText("block:" + b.id)),
      );
    }
    this.doc.transact(() => writeNote(this.doc, note), "local");
  }
  /**
   * Tells the server this user has block `id` open; whether it is theirs.
   * `wanted` says whether they still do, once earlier requests are done.
   */
  async claimBlock(id, wanted = () => true) {
    while (this.sending) await this.sending.catch(() => {});
    if (!wanted()) return false;
    const result = await this.sync({ active_block: id, editing: true });
    return Boolean(result?.can_edit && result.peers.some(
      (peer) => peer.client_id === this.clientId && peer.active_block === id && peer.editing,
    ));
  }
  /** Whether changes made offline wait for a review before being sent. */
  needsReview() {
    return Boolean(
      this.onReview &&
        this.base &&
        this.pending.length &&
        (this.restored ||
          (this.offlineSince && Date.now() - this.offlineSince >= REVIEW_AFTER)),
    );
  }
  /**
   * Back online with changes made offline: when the note changed on the
   * server too, the person approves or discards each of theirs. The result
   * replaces the changes, on top of the server's note, so nobody sees the
   * discarded ones.
   */
  async review() {
    const result = await this.api(this.syncPath, "POST", {
      update: "",
      client_id: this.clientId,
      ...this.presence(),
    });
    if (this.closed) return false;
    const server = new Y.Doc();
    Y.applyUpdate(server, decode(result.update), "server");
    const theirs = snapshotOf(server),
      mine = this.snapshot(),
      base = this.base;
    const review = reviewChanges(base, mine, theirs);
    if (!review.needed) {
      server.destroy();
      this.offlineSince = 0;
      this.restored = false;
      return true;
    }
    this.onStatus($t("Offline changes to review"), true);
    const decisions = await this.onReview(review);
    if (this.closed || !decisions) {
      server.destroy();
      return false;
    }
    // The reviewed note, written over the server's.
    const note = resolveReview(review, decisions, base, mine, theirs);
    const old = this.doc;
    this.doc = server;
    this.pending = [];
    this.listen(server);
    server.transact(() => writeNote(server, note), "local");
    old.destroy();
    if (this.undoManager) {
      this.undoManager.destroy();
      this.undoManager = this.undoing();
    }
    this.offlineSince = 0;
    this.restored = false;
    return true;
  }
  async sync(intent = null) {
    if (this.closed) return;
    if (this.sending) return this.sending;
    // A note made offline is created on the server before it syncs.
    if (this.beforeSync) {
      this.sending = this.beforeSync();
      try {
        await this.sending;
        this.beforeSync = null;
      } catch (e) {
        if (unreachable(e) && !this.offlineSince) this.offlineSince = Date.now();
        this.onStatus(
          this.pending.length
            ? $t("Offline · changes pending")
            : $t("Reconnecting…"),
          this.pending.length > 0,
        );
        this.onFailure(e);
        throw e;
      } finally {
        this.sending = null;
      }
      if (this.closed) return;
    }
    if (this.needsReview()) {
      this.sending = this.review();
      let settled;
      try {
        settled = await this.sending;
      } catch (e) {
        this.onStatus($t("Offline · changes pending"), true);
        this.onFailure(e);
        throw e;
      } finally {
        this.sending = null;
      }
      if (!settled || this.closed) return;
    }
    const updates = this.pending.splice(0);
    this.sending = (async () => {
      try {
        const presence = intent ?? this.presence();
        this.sentPresence = JSON.stringify(presence);
        const result = await this.api(this.syncPath, "POST", {
          update: updates.length ? encode(Y.mergeUpdates(updates)) : "",
          // What this copy has: the server sends back only what it lacks.
          state_vector: encode(Y.encodeStateVector(this.doc)),
          client_id: this.clientId,
          ...presence,
        });
        if (this.closed) return;
        const focused = document.activeElement,
          key = focused?.dataset?.liveKey;
        let selection;
        if (key && typeof focused.selectionStart === "number") {
          const text = this.doc.getText(key);
          selection = [
            Y.createRelativePositionFromTypeIndex(text, focused.selectionStart),
            Y.createRelativePositionFromTypeIndex(text, focused.selectionEnd),
          ];
        }
        Y.applyUpdate(this.doc, decode(result.update), "server");
        this.offlineSince = 0;
        this.restored = false;
        // Everything sent and received: this is the note as synced.
        if (!this.pending.length) this.base = this.snapshot();
        this.kept();
        this.onChange(this.snapshot(), result);
        // Never rewrite a field while an input method is composing text.
        if (key && focused.isConnected && !focused.dataset.composing) {
          const value = this.doc.getText(key).toString();
          const changed = focused.value !== value;
          // Untouched when nobody else changed it: setting even the same
          // selection would split what one Ctrl+Z undoes, letter by letter.
          if (changed) focused.value = value;
          if (changed && selection) {
            const a = Y.createAbsolutePositionFromRelativePosition(
                selection[0],
                this.doc,
              ),
              b = Y.createAbsolutePositionFromRelativePosition(
                selection[1],
                this.doc,
              );
            if (a && b) focused.setSelectionRange(a.index, b.index);
          }
        }
        this.onStatus(
          this.pending.length ? $t("Saving…") : $t("Live · all changes saved"),
          this.pending.length > 0,
        );
        // Changes made meanwhile go next, not at the next poll: their own
        // timer may have fired while this request was under way.
        if (this.pending.length) {
          clearTimeout(this.debounce);
          this.debounce = setTimeout(() => this.sync().catch(() => {}), 60);
        }
        return result;
      } catch (e) {
        this.pending.unshift(...updates);
        if (unreachable(e) && !this.offlineSince) this.offlineSince = Date.now();
        this.onStatus(
          this.pending.length
            ? $t("Offline · changes pending")
            : $t("Reconnecting…"),
          this.pending.length > 0,
        );
        this.onFailure(e);
        throw e;
      } finally {
        this.sending = null;
      }
    })();
    return this.sending;
  }
  /** Ends the current undo step so the next change is undone separately. */
  boundary() {
    this.undoManager?.stopCapturing();
  }
  undo() {
    return Boolean(this.undoManager?.undo());
  }
  redo() {
    return Boolean(this.undoManager?.redo());
  }
  /**
   * Starts an IME composition in text `key` at selection [start, end). Remote
   * changes may arrive while composing; positions are tracked relative to the
   * CRDT so the composed text lands in the right place.
   */
  beginComposition(key, start, end, value) {
    const text = this.doc.getText(key);
    return {
      key,
      start: Y.createRelativePositionFromTypeIndex(text, start),
      end: Y.createRelativePositionFromTypeIndex(text, end, -1),
      baseStart: start,
      baseTail: value.length - end,
    };
  }
  /** Applies the composed text and returns the merged value and caret. */
  endComposition(state, value) {
    const text = this.doc.getText(state.key);
    const inserted = value.slice(
      state.baseStart,
      value.length - state.baseTail,
    );
    const at = (rel) =>
      Y.createAbsolutePositionFromRelativePosition(rel, this.doc)?.index;
    const start = at(state.start) ?? state.baseStart,
      end = Math.max(start, at(state.end) ?? start);
    this.doc.transact(() => {
      if (end > start) text.delete(start, end - start);
      if (inserted) text.insert(start, inserted);
    }, "local");
    return { value: text.toString(), caret: start + inserted.length };
  }
  /**
   * Commits `note` and sends what the server lacks. Resolves true once the
   * server has everything, or false when it cannot be reached: the changes
   * then wait (kept on this device, when keeping is on) and are sent later.
   * A refusal still throws.
   */
  async flush(note) {
    this.commit(note);
    try {
      if (this.sending) await this.sending;
      await this.sync();
      while (this.pending.length && !this.closed) await this.sync();
      return true;
    } catch (e) {
      if (!offlineError(e)) throw e;
      await this.keepNow().catch(() => {});
      return false;
    }
  }
  /**
   * Tells the server this user left, so collaborators stop seeing them at
   * once instead of after a timeout. Also safe while the page unloads.
   */
  leave() {
    if (!this.ready || this.closed) return;
    fetch("/api/v1/" + this.syncPath, {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json", "X-Minerva-Client": "1" },
      body: JSON.stringify({
        update: "",
        client_id: this.clientId,
        leave: true,
      }),
    }).catch(() => {});
  }
  /**
   * Stops following the page (polling, signals, focus) but keeps the
   * document and its unsent changes, to send them without an editor.
   */
  detach() {
    this.detached = true;
    this.leave();
    this.unwatch?.();
    this.unwatch = null;
    document.removeEventListener?.("focusin", this.moved);
    document.removeEventListener?.("focusout", this.moved);
    clearTimeout(this.timer);
    clearTimeout(this.presenceTimer);
  }
  destroy() {
    // Changes waiting to be kept on this device are kept now.
    if (this.keepTimer) this.keepNow().catch(() => {});
    if (!this.detached) this.leave();
    this.closed = true;
    this.unwatch?.();
    document.removeEventListener?.("focusin", this.moved);
    document.removeEventListener?.("focusout", this.moved);
    clearTimeout(this.timer);
    clearTimeout(this.presenceTimer);
    clearTimeout(this.debounce);
    this.doc.destroy();
  }
}
