/**
 * Notes kept on this device for editing offline (with "Keep notes for
 * offline" on): each note's collaborative document, the changes made to it
 * that the server has not received yet, and the note as last synced (to
 * review those changes if the note changed on the server too), in IndexedDB. A note opened without a
 * connection starts from them; its changes are sent and merged when the
 * server can be reached again. Everything is deleted on signing out (here and
 * by the service worker) and is kept per account.
 */
const DB = "minerva-offline";
const STORE = "docs";
// Actions taken offline, in order, to do on the server once it answers.
const OUTBOX = "outbox";

function database() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined")
      return reject(new Error("No IndexedDB"));
    const request = indexedDB.open(DB, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(OUTBOX))
        db.createObjectStore(OUTBOX, { autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function run(mode, work, name = STORE) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const result = work(tx.objectStore(name));
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Keeps note `id`'s document (`state`), unsent changes and the note as last
 * synced (`base`, a snapshot), for `user`.
 */
export async function keepDoc(user, id, state, pending, base = null) {
  await run("readwrite", (store) =>
    store.put({ user, state, pending, base, at: Date.now() }, id),
  );
}
/** What this device kept of note `id` for `user`, or null. */
export async function keptDoc(user, id) {
  const record = await run("readonly", (store) => store.get(id)).catch(
    () => null,
  );
  return record && record.user === user ? record : null;
}
/** The notes kept for `user`, by ID. */
export async function keptIds(user) {
  const all = await run("readonly", (store) => store.getAll()).catch(() => []);
  const keys = await run("readonly", (store) => store.getAllKeys()).catch(
    () => [],
  );
  return keys.filter((_, i) => all[i]?.user === user);
}
/** Deletes what was kept of note `id` (a note made offline, discarded). */
export async function forgetDoc(id) {
  await run("readwrite", (store) => store.delete(id));
}
/** The notes kept for `user` with changes the server has not received. */
export async function unsentIds(user) {
  const all = await run("readonly", (store) => store.getAll()).catch(() => []);
  const keys = await run("readonly", (store) => store.getAllKeys()).catch(
    () => [],
  );
  return keys.filter(
    (_, i) => all[i]?.user === user && all[i]?.pending?.length,
  );
}
/** Deletes everything kept (signing out, another account). */
export async function forgetDocs() {
  await new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve();
    const request = indexedDB.deleteDatabase(DB);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

/**
 * Queues `op` (`{kind, ...}`), an action taken offline, for `user`. It gets
 * an `op_id` and the time. Resolves with its key, which keeps the order.
 */
export async function queueOp(user, op) {
  const entry = { ...op, user, op_id: crypto.randomUUID(), at: Date.now() };
  return run("readwrite", (store) => store.add(entry), OUTBOX);
}
/** The actions queued for `user`, oldest first, each with its `key`. */
export async function queuedOps(user) {
  const all = await run("readonly", (store) => store.getAll(), OUTBOX).catch(
    () => [],
  );
  const keys = await run(
    "readonly",
    (store) => store.getAllKeys(),
    OUTBOX,
  ).catch(() => []);
  return all
    .map((op, i) => ({ ...op, key: keys[i] }))
    .filter((op) => op.user === user);
}
/** Changes queued action `key` (an error to show, for example). */
export async function updateOp(key, changes) {
  const db = await database();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OUTBOX, "readwrite");
      const store = tx.objectStore(OUTBOX);
      const get = store.get(key);
      get.onsuccess = () => {
        if (get.result) store.put({ ...get.result, ...changes }, key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
/** Removes queued action `key`: done, or discarded. */
export async function dropOp(key) {
  await run("readwrite", (store) => store.delete(key), OUTBOX);
}
