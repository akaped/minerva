import test from "node:test";
import assert from "node:assert/strict";
import { toggleHighlight } from "../highlights.js";
import { htmlToMarkdown, countWords } from "../editor-tools.js";
import { previewHTML } from "../live-preview.js";
import { blockLabel } from "../note-embeds.js";

/** Applies `toggleHighlight` with `[…]` marking the selection. */
function apply(marked, color) {
  const start = marked.indexOf("["),
    end = marked.indexOf("]") - 1;
  const value = marked.replace(/[[\]]/g, "");
  const c = toggleHighlight(value, start, end, color);
  const out = value.slice(0, c.from) + c.text + value.slice(c.to);
  return `${out.slice(0, c.selStart)}[${out.slice(c.selStart, c.selEnd)}]${out.slice(c.selEnd)}`;
}

test("highlights in a colour, changes it and clears it", () => {
  assert.equal(apply("a [b c] d", "green"), "a =={green}[b c]== d");
  assert.equal(apply("a [b c] d", ""), "a ==[b c]== d");
  assert.equal(apply("a =={green}[b]== d", "pink"), "a =={pink}[b]== d");
  assert.equal(apply("a ==[b]== d", "pink"), "a =={pink}[b]== d");
  assert.equal(apply("a =={pink}[b]== d", ""), "a ==[b]== d");
  // The same colour again, or none, clears it.
  assert.equal(apply("a =={pink}[b]== d", "pink"), "a [b] d");
  assert.equal(apply("a [=={pink}b==] d", null), "a [b] d");
  assert.equal(apply("a [b] d", null), "a [b] d");
});

test("a highlight's colour is never shown as text", () => {
  assert.equal(countWords([{ markdown: "=={green}two words==" }]).words, 2);
  assert.equal(blockLabel("=={green}two words== more"), "two words more");
});

test("pasted highlights keep their colour", () => {
  assert.equal(
    htmlToMarkdown('<p>a <mark class="mark-blue">b</mark> <mark>c</mark></p>'),
    "a =={blue}b== ==c==",
  );
});

test("the preview shows colours, and formatting inside them", () => {
  const html = previewHTML("=={green}a **b** c==", (s) => s);
  assert.match(html, /<span class="lp-highlight mark-green">a /);
  assert.match(html, /<span class="lp-bold">b<\/span>/);
  assert.equal(
    html.replace(/<[^>]*>|\u200b/g, ""),
    "=={green}a **b** c==",
  );
});
