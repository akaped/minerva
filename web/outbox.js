import { offlineError } from "./collaboration.js";
/**
 * Actions taken offline that are not edits to a note's text, done on the
 * server once it answers, in the order they were taken:
 *
 * - `create-note` `{id, folder_id, title, crdt}`: a note made on this device.
 *   It keeps the ID chosen here and starts from the document written here
 *   (`crdt`), so the server creates it only once, however often it is sent,
 *   and later changes to it merge as usual.
 * - `move-note` `{id, folder_id}`: a note moved to another folder.
 *
 * A note's own changes wait in its document (see offline-docs.js); a note made
 * offline is created before they are sent (`created`). An action the server
 * refuses is kept with its error, to retry or discard (`failed`), and never
 * silently lost.
 */
export function createOutbox({ api, store, user }) {
  const creating = new Map();
  let draining = null;
  const listeners = new Set();
  const changed = () => listeners.forEach((fn) => fn());

  async function send(op) {
    if (op.kind === "create-note") {
      await api("notes", "POST", {
        id: op.id,
        folder_id: op.folder_id,
        title: op.title || "Untitled",
        crdt: op.crdt,
      });
    } else if (op.kind === "move-note") {
      await api(`notes/${op.id}`, "PATCH", { folder_id: op.folder_id });
    }
  }
  /** Does `op`; false when the server cannot be reached. Refusals are kept. */
  async function attempt(op) {
    try {
      await send(op);
      await store.dropOp(op.key);
      return true;
    } catch (e) {
      if (offlineError(e)) return false;
      await store.updateOp(op.key, { error: e.message || String(e) });
      return true;
    } finally {
      changed();
    }
  }
  return {
    /** Calls `fn` when what is queued changes. */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async list() {
      return store.queuedOps(user());
    },
    async add(op) {
      const key = await store.queueOp(user(), op);
      changed();
      return key;
    },
    /** The note `id` was made offline and is not on the server yet. */
    async pending(id) {
      return (await this.list()).some(
        (op) => op.kind === "create-note" && op.id === id,
      );
    },
    /**
     * Makes sure note `id` exists on the server before its document syncs:
     * creates it if it was made offline. Throws when offline or refused.
     */
    created(id) {
      if (creating.has(id)) return creating.get(id);
      const work = (async () => {
        const op = (await this.list()).find(
          (x) => x.kind === "create-note" && x.id === id,
        );
        if (!op) return;
        if (op.error) throw new Error(op.error);
        await send(op);
        await store.dropOp(op.key);
        changed();
      })().finally(() => creating.delete(id));
      creating.set(id, work);
      return work;
    },
    /**
     * Does what is queued, oldest first, until the server cannot be reached.
     * Actions refused before wait for a decision (`retry` or `discard`).
     * Resolves with how many remain.
     */
    sendAll() {
      draining ||= (async () => {
        for (const op of await this.list()) {
          if (op.error) continue;
          // A note's move waits for the note.
          if (op.kind !== "create-note" && creating.has(op.id))
            await creating.get(op.id).catch(() => {});
          if (!(await attempt(op))) break;
        }
        return (await this.list()).length;
      })().finally(() => (draining = null));
      return draining;
    },
    /** Tries a refused action again. */
    async retry(key) {
      const op = (await this.list()).find((x) => x.key === key);
      if (!op) return;
      await store.updateOp(key, { error: null });
      await attempt({ ...op, error: null });
    },
    /** Gives up a queued action. */
    async discard(key) {
      await store.dropOp(key);
      changed();
    },
  };
}
