import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {
  reviewChanges,
  resolveReview,
  reviewable,
  sameNote,
  wordDiff,
} from "../offline-review.js";
import { Collaboration, encode, decode } from "../collaboration.js";

const note = (title, blocks, extra = {}) => ({
  title,
  icon: "",
  favorite: false,
  trashed: false,
  archived: false,
  cover: "",
  tags: [],
  ...extra,
  blocks: Object.entries(blocks).map(([id, markdown]) => ({ id, markdown })),
});

test("each block is classified by who changed it", () => {
  const base = note("Plan", { a: "one", b: "two", c: "three", d: "four" });
  const mine = note("Plan", {
    a: "one!",
    b: "two",
    c: "3",
    n: "new",
    d: "four",
  });
  const theirs = note("Plan", { a: "one", b: "two?", c: "tre", s: "server" });
  const { items, needed } = reviewChanges(base, mine, theirs);
  assert.equal(needed, true);
  const by = Object.fromEntries(items.map((x) => [x.key, x.status]));
  assert.deepEqual(by, {
    title: "same",
    "block:a": "mine",
    "block:b": "theirs",
    "block:c": "both",
    "block:n": "mine",
    "block:s": "theirs",
  });
  // Deleted on the server and left alone offline: gone, nothing to review.
  assert.equal(
    items.some((x) => x.id === "d"),
    false,
  );
  // A block written offline goes after the block it followed.
  assert.deepEqual(
    items.filter((x) => x.kind === "block").map((x) => x.id),
    ["a", "b", "c", "n", "s"],
  );
});

test("nothing to review when the server did not change, or only it did", () => {
  const base = note("T", { a: "x" });
  assert.equal(reviewChanges(base, note("T", { a: "y" }), base).needed, false);
  assert.equal(reviewChanges(base, base, note("T", { a: "z" })).needed, false);
  assert.equal(sameNote(base, note("T", { a: "x" })), true);
});

test("approved changes are kept, discarded ones leave the server's text", () => {
  const base = note("T", { a: "one", b: "two", c: "three" }, { icon: "★" });
  const mine = note("T2", { a: "one!", c: "three", n: "new" }, { icon: "◆" });
  const theirs = note(
    "T",
    { a: "one?", b: "two", c: "three", s: "srv" },
    { tags: ["x"] },
  );
  const review = reviewChanges(base, mine, theirs);
  assert.deepEqual(
    review.items.filter(reviewable).map((x) => x.key),
    ["title", "block:a", "block:b", "block:n"],
  );
  const kept = resolveReview(review, {}, base, mine, theirs);
  assert.equal(kept.title, "T2");
  assert.deepEqual(
    kept.blocks.map((b) => [b.id, b.markdown]),
    [
      ["a", "one!"],
      ["c", "three"],
      ["n", "new"],
      ["s", "srv"],
    ],
  );
  // Settings changed offline win; the others are the server's.
  assert.equal(kept.icon, "◆");
  assert.deepEqual(kept.tags, ["x"]);
  const discarded = resolveReview(
    review,
    {
      title: "theirs",
      "block:a": "theirs",
      "block:b": "theirs",
      "block:n": "theirs",
    },
    base,
    mine,
    theirs,
  );
  assert.equal(discarded.title, "T");
  assert.deepEqual(
    discarded.blocks.map((b) => [b.id, b.markdown]),
    [
      ["a", "one?"],
      ["b", "two"],
      ["c", "three"],
      ["s", "srv"],
    ],
  );
});

test("word diffs rebuild both texts", () => {
  const cases = [
    ["", ""],
    ["", "new text"],
    ["old text", ""],
    ["The quick brown fox", "The slow brown fox jumps"],
    ["Ciao 🌍, come va?", "Ciao 🌎, come stai?"],
  ];
  for (const [from, to] of cases) {
    const parts = wordDiff(from, to);
    assert.equal(
      parts
        .filter(([op]) => op !== "+")
        .map(([, t]) => t)
        .join(""),
      from,
    );
    assert.equal(
      parts
        .filter(([op]) => op !== "-")
        .map(([, t]) => t)
        .join(""),
      to,
    );
  }
  assert.deepEqual(wordDiff("a b c", "a x c"), [
    ["=", "a "],
    ["-", "b"],
    ["+", "x"],
    ["=", " c"],
  ]);
});

// A provider whose in-memory server can be switched off.
async function provider(onReview) {
  globalThis.document ??= { activeElement: null };
  const server = new Y.Doc();
  server.getText("title").insert(0, "Note");
  server.getArray("order").insert(0, ["a", "b"]);
  server.getText("block:a").insert(0, "Hello");
  server.getText("block:b").insert(0, "World");
  const net = { up: true };
  const api = async (_path, _method, body) => {
    if (!net.up) throw new TypeError("Failed to fetch");
    if (body.update) Y.applyUpdate(server, decode(body.update));
    const sv = body.state_vector ? decode(body.state_vector) : undefined;
    return { update: encode(Y.encodeStateAsUpdate(server, sv)) };
  };
  const live = new Collaboration(
    "n",
    api,
    () => {},
    () => {},
    () => {},
  );
  live.onReview = onReview;
  await live.start();
  clearTimeout(live.timer);
  return { server, live, net };
}
const edit = (live, id, text) => {
  const n = live.snapshot();
  n.blocks.find((b) => b.id === id).markdown = text;
  live.commit(n);
  clearTimeout(live.debounce);
};

test("back online after a while, offline changes are reviewed before they are sent", async () => {
  const seen = [];
  const { server, live, net } = await provider(async (review) => {
    seen.push(review);
    return { "block:a": "theirs", "block:b": "mine" };
  });
  net.up = false;
  edit(live, "a", "Hello offline");
  edit(live, "b", "World offline");
  await assert.rejects(live.sync());
  // Someone changed the note meanwhile.
  server.getText("block:a").insert(5, " there");
  live.offlineSince -= 20000;
  net.up = true;
  await live.sync();
  while (live.pending.length) await live.sync();
  assert.equal(seen.length, 1);
  const a = seen[0].items.find((x) => x.id === "a");
  assert.deepEqual(
    [a.status, a.mine, a.theirs],
    ["both", "Hello offline", "Hello there"],
  );
  // The discarded change never reached the server.
  assert.equal(server.getText("block:a").toString(), "Hello there");
  assert.equal(server.getText("block:b").toString(), "World offline");
  assert.deepEqual(
    live.snapshot().blocks.map((b) => b.markdown),
    ["Hello there", "World offline"],
  );
  // Later edits keep syncing from the new document.
  edit(live, "b", "World again");
  await live.sync();
  assert.equal(server.getText("block:b").toString(), "World again");
  live.closed = true;
});

test("a short interruption, or an unchanged server, merges as before", async () => {
  let asked = 0;
  const { server, live, net } = await provider(async () => {
    asked++;
    return {};
  });
  net.up = false;
  edit(live, "a", "Hello brief");
  await assert.rejects(live.sync());
  server.getText("block:b").insert(5, "!");
  net.up = true;
  await live.sync();
  assert.equal(asked, 0);
  assert.equal(server.getText("block:a").toString(), "Hello brief");
  // Long offline, but nothing changed on the server: no questions.
  net.up = false;
  edit(live, "a", "Hello long");
  await assert.rejects(live.sync());
  live.offlineSince -= 20000;
  net.up = true;
  await live.sync();
  assert.equal(asked, 0);
  assert.equal(server.getText("block:a").toString(), "Hello long");
  live.closed = true;
});

test("changes kept on this device from an earlier visit are reviewed", async () => {
  let kept;
  const first = await provider(null);
  first.live.keep = {
    save: async (...args) => (kept = args),
    load: async () => null,
  };
  first.net.up = false;
  edit(first.live, "a", "Hello kept");
  await assert.rejects(first.live.sync());
  await new Promise((r) => setTimeout(r, 350));
  first.live.closed = true;
  const [state, pending, base] = kept;
  assert.equal(pending.length > 0, true);
  assert.equal(base.blocks[0].markdown, "Hello");
  // The server changed before the page opens again.
  first.server.getText("block:a").insert(0, "Hey ");
  let review;
  const live = new Collaboration(
    "n",
    async (_p, _m, body) => {
      if (body.update) Y.applyUpdate(first.server, decode(body.update));
      return { update: encode(Y.encodeStateAsUpdate(first.server)) };
    },
    () => {},
    () => {},
    () => {},
  );
  live.keep = {
    save: async () => {},
    load: async () => ({ state, pending, base }),
  };
  live.onReview = async (r) => ((review = r), { "block:a": "mine" });
  await live.start();
  clearTimeout(live.timer);
  assert.equal(review.items.find((x) => x.id === "a").status, "both");
  assert.equal(first.server.getText("block:a").toString(), "Hello kept");
  live.closed = true;
});
