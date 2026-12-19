/**
 * Reviewing changes made offline when the note also changed on the server.
 *
 * Three versions of a note are compared, each as a snapshot (`title`, the
 * note's settings and `blocks: [{id, markdown}]`): `base`, the note as last
 * synced before going offline; `mine`, the note with the changes made
 * offline; `theirs`, the note on the server now. Each block (and the title)
 * that changed offline is a change to approve (keep mine) or discard (keep
 * the server's). Changes made only on the server are kept as they are.
 */

/** The note's settings that merge as a whole, not reviewed one by one. */
const SETTINGS = ["icon", "favorite", "trashed", "archived", "cover", "tags"];

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Whether two snapshots have the same title, blocks and settings. */
export function sameNote(a, b) {
  return (
    (a?.title ?? "") === (b?.title ?? "") &&
    same(
      (a?.blocks || []).map((x) => [x.id, x.markdown]),
      (b?.blocks || []).map((x) => [x.id, x.markdown]),
    ) &&
    SETTINGS.every((key) => same(a?.[key], b?.[key]))
  );
}

/**
 * The note as one document, in the server's order with blocks added offline
 * where they were written. Each item is `{key, kind, id, base, mine, theirs,
 * status}`: texts are null where the block is absent, and `status` is `same`
 * (no difference), `theirs` (changed only on the server), `mine` (changed
 * only offline) or `both` (changed differently in both). Items with `mine` or
 * `both` are to review. `needed` says whether anything needs a decision.
 */
export function reviewChanges(base, mine, theirs) {
  const map = (note) =>
    new Map((note?.blocks || []).map((b) => [b.id, b.markdown]));
  const b = map(base),
    m = map(mine),
    t = map(theirs);
  const status = (was, now, server) => {
    if (now === server) return "same";
    if (now === was) return "theirs";
    if (server === was) return "mine";
    return "both";
  };
  const item = (kind, id, was, now, server) => ({
    key: kind === "title" ? "title" : `block:${id}`,
    kind,
    id,
    base: was,
    mine: now,
    theirs: server,
    status: status(was, now, server),
  });
  const blocks = [];
  const placed = new Set();
  for (const block of theirs?.blocks || []) {
    if (placed.has(block.id)) continue;
    placed.add(block.id);
    blocks.push(
      item(
        "block",
        block.id,
        b.get(block.id) ?? null,
        m.get(block.id) ?? null,
        block.markdown,
      ),
    );
  }
  // Blocks only here (written offline, or deleted on the server and changed
  // offline) go after the block they followed offline.
  const mineIds = (mine?.blocks || []).map((x) => x.id);
  mineIds.forEach((id, i) => {
    if (placed.has(id)) return;
    const was = b.get(id) ?? null;
    const now = m.get(id);
    // Deleted on the server and left alone offline: it stays deleted.
    if (was !== null && now === was) return;
    placed.add(id);
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = blocks.findIndex((x) => x.id === mineIds[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    blocks.splice(at, 0, item("block", id, was, now, null));
  });
  const items = [
    item(
      "title",
      null,
      base?.title ?? "",
      mine?.title ?? "",
      theirs?.title ?? "",
    ),
    ...blocks,
  ];
  const needed =
    !sameNote(base, theirs) &&
    items.some((x) => x.status === "mine" || x.status === "both");
  return { items, needed };
}

/** Whether `item` is a change made offline, to approve or discard. */
export const reviewable = (item) =>
  item.status === "mine" || item.status === "both";

/**
 * The note once reviewed: `decisions` maps an item's key to "mine" (approve
 * the offline change) or "theirs" (discard it); undecided changes are
 * approved. Settings changed offline win; the others are the server's.
 */
export function resolveReview(review, decisions, base, mine, theirs) {
  const pick = (x) =>
    reviewable(x) && (decisions[x.key] ?? "mine") === "mine"
      ? x.mine
      : x.theirs;
  const title = pick(review.items.find((x) => x.kind === "title")) ?? "";
  const blocks = review.items
    .filter((x) => x.kind === "block")
    .map((x) => ({ id: x.id, markdown: pick(x) }))
    .filter((x) => x.markdown !== null);
  const settings = Object.fromEntries(
    SETTINGS.map((key) => [
      key,
      same(mine?.[key], base?.[key]) ? theirs?.[key] : mine?.[key],
    ]),
  );
  return { ...settings, title, blocks };
}

/**
 * Word by word, how `from` becomes `to`: a list of `[op, text]` with op "="
 * (kept), "-" (removed) or "+" (added). Very long texts that differ are one
 * removal and one addition.
 */
export function wordDiff(from, to) {
  from ??= "";
  to ??= "";
  if (from === to) return from ? [["=", from]] : [];
  const split = (s) => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  const a = split(from),
    b = split(to);
  // Common start and end need no table.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const x = a.slice(start, a.length - end),
    y = b.slice(start, b.length - end);
  const out = [];
  const push = (op, text) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last[0] === op) last[1] += text;
    else out.push([op, text]);
  };
  push("=", a.slice(0, start).join(""));
  if (x.length * y.length > 2_000_000) {
    push("-", x.join(""));
    push("+", y.join(""));
  } else {
    // Longest common subsequence, from the end.
    const n = x.length,
      m = y.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        table[i][j] =
          x[i] === y[j]
            ? table[i + 1][j + 1] + 1
            : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0,
      j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        push("=", x[i]);
        i++;
        j++;
      } else if (table[i + 1][j] >= table[i][j + 1]) push("-", x[i++]);
      else push("+", y[j++]);
    }
    while (i < n) push("-", x[i++]);
    while (j < m) push("+", y[j++]);
  }
  push("=", a.slice(a.length - end).join(""));
  return out;
}
