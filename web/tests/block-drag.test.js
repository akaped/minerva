import test from "node:test";
import assert from "node:assert/strict";
import { dropIndex, edgeSpeed } from "../block-drag.js";

test("a drag scrolls only near the edges, faster closer to them", () => {
  assert.equal(edgeSpeed(400, 0, 800), 0);
  assert.ok(edgeSpeed(60, 0, 800) < 0);
  assert.ok(edgeSpeed(10, 0, 800) < edgeSpeed(60, 0, 800));
  assert.ok(edgeSpeed(740, 0, 800) > 0);
  assert.ok(edgeSpeed(790, 0, 800) > edgeSpeed(740, 0, 800));
  // Past the edge it goes no faster than at it.
  assert.equal(edgeSpeed(5000, 0, 800), edgeSpeed(800, 0, 800));
  assert.equal(edgeSpeed(-5000, 0, 800), edgeSpeed(0, 0, 800));
});

test("a small view keeps room in the middle that does not scroll", () => {
  assert.equal(edgeSpeed(50, 0, 100), 0);
  assert.equal(edgeSpeed(0, 0, 0), 0);
});

test("a block lands before the first block whose middle is below the pointer", () => {
  const boxes = [
    { top: 0, bottom: 20 },
    { top: 20, bottom: 120 },
    { top: 120, bottom: 140 },
  ];
  assert.equal(dropIndex(boxes, -50), 0);
  assert.equal(dropIndex(boxes, 15), 1);
  assert.equal(dropIndex(boxes, 69), 1);
  assert.equal(dropIndex(boxes, 71), 2);
  assert.equal(dropIndex(boxes, 900), 3);
  assert.equal(dropIndex([], 10), 0);
});
