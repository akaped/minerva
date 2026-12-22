import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { encode, decode, Collaboration } from "../collaboration.js";
import { UnsentNotes } from "../unsent-notes.js";

// The app's `api` says "offline" with status 0.
const offline = () =>
  Object.assign(new Error("You’re offline."), { status: 0 });

async function provider({ keep = null } = {}) {
  globalThis.document ??= { activeElement: null };
  const server = new Y.Doc();
  server.getText("title").insert(0, "Note");
  server.getArray("order").insert(0, ["a"]);
  server.getText("block:a").insert(0, "Hello");
  const net = { up: true, refuse: null };
  const api = async (_path, _method, body) => {
    if (!net.up) throw offline();
    if (net.refuse)
      throw Object.assign(new Error("No"), { status: net.refuse });
    if (body.update) Y.applyUpdate(server, decode(body.update));
    const sv = body.state_vector ? decode(body.state_vector) : undefined;
    return { update: encode(Y.encodeStateAsUpdate(server, sv)), peers: [] };
  };
  const live = new Collaboration(
    "n",
    api,
    () => {},
    () => {},
    () => {},
  );
  live.keep = keep;
  await live.start();
  clearTimeout(live.timer);
  return { server, live, net };
}
const addBlock = (live, id, text) => {
  const n = live.snapshot();
  n.blocks.push({ id, markdown: text });
  return n;
};

test("offline, flush keeps the changes and resolves instead of failing", async () => {
  const saved = [];
  const { server, live, net } = await provider({
    keep: { save: async (...args) => saved.push(args), load: async () => null },
  });
  net.up = false;
  // Adding a block: committed locally, nothing reaches the server.
  assert.equal(await live.flush(addBlock(live, "b", "Written offline")), false);
  assert.equal(live.unsent, true);
  assert.deepEqual(
    live.snapshot().blocks.map((b) => b.id),
    ["a", "b"],
  );
  assert.equal(server.getArray("order").length, 1);
  // Kept on this device at once, with the unsent changes.
  assert.equal(saved.length > 0, true);
  assert.equal(saved.at(-1)[1].length > 0, true);
  // Back online, the next flush sends them.
  net.up = true;
  assert.equal(await live.flush(live.snapshot()), true);
  assert.equal(live.unsent, false);
  assert.deepEqual(server.getArray("order").toArray(), ["a", "b"]);
  assert.equal(server.getText("block:b").toString(), "Written offline");
  live.destroy();
});

test("a refusal still fails a flush", async () => {
  const { live, net } = await provider();
  net.refuse = 403;
  await assert.rejects(live.flush(addBlock(live, "b", "x")), /No/);
  live.destroy();
});

test("a note left offline keeps sending its changes, then closes", async () => {
  const { server, live, net } = await provider();
  net.up = false;
  await live.flush(addBlock(live, "b", "Left offline"));
  const unsent = new UnsentNotes({ every: 60_000 });
  const counts = [];
  unsent.onCount = (n) => counts.push(n);
  unsent.adopt(live);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(unsent.has("n"), true);
  assert.equal(live.closed, false);
  net.up = true;
  unsent.retryAll();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(server.getText("block:b").toString(), "Left offline");
  assert.equal(unsent.size, 0);
  assert.equal(live.closed, true);
  assert.deepEqual(counts, [1, 0]);
});

test("a refused note stops being retried but stays kept", async () => {
  const saved = [];
  const { live, net } = await provider({
    keep: { save: async (...args) => saved.push(args), load: async () => null },
  });
  net.up = false;
  await live.flush(addBlock(live, "b", "Mine"));
  const unsent = new UnsentNotes({ every: 60_000 });
  unsent.adopt(live);
  await new Promise((r) => setTimeout(r, 0));
  net.up = true;
  net.refuse = 403;
  unsent.retryAll();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unsent.size, 0);
  // The last copy kept still has the change to send.
  assert.equal(saved.at(-1)[1].length > 0, true);
});

test("reopening a note left offline starts from its kept changes", async () => {
  let kept = null;
  const keep = {
    save: async (state, pending, base) => (kept = { state, pending, base }),
    load: async () => kept,
  };
  const { live, net } = await provider({ keep });
  net.up = false;
  await live.flush(addBlock(live, "b", "Kept"));
  const unsent = new UnsentNotes({ every: 60_000 });
  unsent.adopt(live);
  await unsent.release("n");
  assert.equal(unsent.size, 0);
  assert.equal(live.closed, true);
  const reopened = new Collaboration(
    "n",
    async () => {
      throw offline();
    },
    () => {},
    () => {},
    () => {},
  );
  reopened.keep = keep;
  await reopened.restore();
  assert.deepEqual(
    reopened.snapshot().blocks.map((b) => b.markdown),
    ["Hello", "Kept"],
  );
  assert.equal(reopened.unsent, true);
  reopened.closed = true;
});

test("a note made offline syncs only once it is created on the server", async () => {
  const { server, live, net } = await provider();
  let created = false;
  live.beforeSync = async () => {
    if (!net.up) throw offline();
    created = true;
  };
  net.up = false;
  assert.equal(await live.flush(addBlock(live, "b", "New")), false);
  assert.equal(server.getArray("order").length, 1);
  net.up = true;
  assert.equal(await live.flush(live.snapshot()), true);
  assert.equal(created, true);
  assert.equal(live.beforeSync, null);
  assert.equal(server.getText("block:b").toString(), "New");
  live.destroy();
});

test("changes made while a save is under way are sent right after it", async () => {
  const { server, live } = await provider();
  const send = live.api;
  live.api = async (...args) => {
    await new Promise((r) => setTimeout(r, 300));
    return send(...args);
  };
  const saving = live.sync();
  // Its timer (180 ms) fires while the save above is still under way.
  live.commit(addBlock(live, "b", "Typed meanwhile"));
  await saving;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(server.getText("block:b").toString(), "Typed meanwhile");
  assert.equal(live.unsent, false);
  live.destroy();
});
