/** Geometry of dragging a block by its handle (see `dragBlock` in app.js). */

/** How near the edge of the view, in pixels, a drag starts to scroll it. */
const EDGE = 90;
/** The fastest it scrolls, in pixels per second. */
const FASTEST = 1500;

/**
 * Pixels per second to scroll while the pointer is at `y`, in a view from `top`
 * to `bottom`: negative is up, 0 away from the edges. The nearer the edge, the
 * faster; at the edge and past it, the fastest.
 */
export function edgeSpeed(y, top, bottom) {
  const edge = Math.min(EDGE, (bottom - top) / 4);
  if (edge <= 0) return 0;
  const into = (depth) => FASTEST * Math.min(1, depth / edge) ** 2;
  if (y < top + edge) return -into(top + edge - y);
  if (y > bottom - edge) return into(y - (bottom - edge));
  return 0;
}

/**
 * Where a block dropped at `y` lands among the other blocks, given as
 * `{ top, bottom }` from top to bottom: the index of the one it goes before, or
 * `boxes.length` for the end.
 */
export function dropIndex(boxes, y) {
  const at = boxes.findIndex((box) => y < (box.top + box.bottom) / 2);
  return at < 0 ? boxes.length : at;
}

/** The element that scrolls `el` up and down: an ancestor, or else the page. */
export function scrollerOf(el) {
  const page = document.scrollingElement;
  for (let up = el.parentElement; up && up !== page; up = up.parentElement)
    if (
      up !== document.body &&
      up.scrollHeight > up.clientHeight &&
      /auto|scroll/.test(getComputedStyle(up).overflowY)
    )
      return up;
  return page;
}
