import test from "node:test";
import assert from "node:assert/strict";
import { createOutbox } from "../outbox.js";

// The outbox's store (offline-docs.js), in memory.
function memoryStore() {
  const ops = new Map();
  let next = 1;
  return {
    ops,
    queueOp: async (user, op) => {
      const key = next++;
      ops.set(key, { ...op, user, op_id: `op-${key}`, at: Date.now() });
      return key;
    },
    queuedOps: async (user) =>
      [...ops.entries()]
        .map(([key, op]) => ({ ...op, key }))
        .filter((op) => op.user === user),
    updateOp: async (key, changes) => {
      if (ops.has(key)) ops.set(key, { ...ops.get(key), ...changes });
    },
    dropOp: async (key) => ops.delete(key),
  };
}
const offline = () => Object.assign(new Error("offline"), { status: 0 });

function server() {
  const net = { up: true, refuse: null, calls: [] };
  const notes = new Map();
  const api = async (path, method, body) => {
    if (!net.up) throw offline();
    net.calls.push([method, path, body]);
    if (net.refuse) throw Object.assign(new Error(net.refuse), { status: 404 });
    if (method === "POST" && path === "notes") {
      // Idempotent by ID, as the server is.
      if (!notes.has(body.id)) notes.set(body.id, { ...body });
      return notes.get(body.id);
    }
    if (method === "PATCH") {
      const id = path.split("/")[1];
      if (!notes.has(id))
        throw Object.assign(new Error("Not found"), { status: 404 });
      notes.get(id).folder_id = body.folder_id;
      return notes.get(id);
    }
  };
  return { api, net, notes };
}

test("actions taken offline are done in order once the server answers", async () => {
  const store = memoryStore();
  const { api, net, notes } = server();
  const outbox = createOutbox({ api, store, user: () => "u" });
  net.up = false;
  await outbox.add({
    kind: "create-note",
    id: "n1",
    folder_id: "f1",
    title: "Offline",
    crdt: "AAA",
  });
  await outbox.add({ kind: "move-note", id: "n1", folder_id: "f2" });
  assert.equal(await outbox.pending("n1"), true);
  // Still offline: nothing done, nothing lost.
  assert.equal(await outbox.sendAll(), 2);
  net.up = true;
  assert.equal(await outbox.sendAll(), 0);
  assert.deepEqual(
    net.calls.map(([m, p]) => `${m} ${p}`),
    ["POST notes", "PATCH notes/n1"],
  );
  assert.equal(notes.get("n1").folder_id, "f2");
  assert.equal(notes.get("n1").crdt, "AAA");
  assert.equal(await outbox.pending("n1"), false);
});

test("a note made offline is created before its document syncs, once", async () => {
  const store = memoryStore();
  const { api, net } = server();
  const outbox = createOutbox({ api, store, user: () => "u" });
  await outbox.add({
    kind: "create-note",
    id: "n1",
    folder_id: "f1",
    title: "T",
    crdt: "AAA",
  });
  net.up = false;
  await assert.rejects(outbox.created("n1"), /offline/);
  net.up = true;
  await Promise.all([outbox.created("n1"), outbox.created("n1")]);
  assert.equal(net.calls.length, 1);
  // Nothing left to create: later calls do nothing.
  await outbox.created("n1");
  await outbox.created("other");
  assert.equal(net.calls.length, 1);
});

test("a refused action is kept with its error, to retry or discard", async () => {
  const store = memoryStore();
  const { api, net } = server();
  const outbox = createOutbox({ api, store, user: () => "u" });
  let changes = 0;
  outbox.onChange(() => changes++);
  await outbox.add({ kind: "move-note", id: "gone", folder_id: "f2" });
  await outbox.add({
    kind: "create-note",
    id: "n2",
    folder_id: "f1",
    title: "T",
    crdt: "AAA",
  });
  // The move is refused; the later note is still created.
  assert.equal(await outbox.sendAll(), 1);
  const [failed] = await outbox.list();
  assert.equal(failed.id, "gone");
  assert.match(failed.error, /Not found/);
  // Not retried on its own.
  await outbox.sendAll();
  assert.equal(net.calls.filter(([m]) => m === "PATCH").length, 1);
  await outbox.retry(failed.key);
  assert.equal(net.calls.filter(([m]) => m === "PATCH").length, 2);
  await outbox.discard(failed.key);
  assert.deepEqual(await outbox.list(), []);
  assert.equal(changes > 0, true);
});

test("each account sees only its own actions", async () => {
  const store = memoryStore();
  const { api } = server();
  let user = "a";
  const outbox = createOutbox({ api, store, user: () => user });
  await outbox.add({ kind: "move-note", id: "n", folder_id: "f" });
  user = "b";
  assert.deepEqual(await outbox.list(), []);
  assert.equal(await outbox.sendAll(), 0);
  user = "a";
  assert.equal((await outbox.list()).length, 1);
});
