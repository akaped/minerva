/**
 * Highlights: `==text==` in the theme's own colour, or `=={green}text==` in a
 * chosen one. The server renders them (`render.rs` has the same colours) as
 * `<mark class="mark-green">`.
 */
import { msg } from "./i18n.js";
import { toggleWrap } from "./editor-tools.js";

export const HIGHLIGHT_COLORS = [
  ["yellow", msg("Yellow")],
  ["orange", msg("Orange")],
  ["pink", msg("Pink")],
  ["purple", msg("Purple")],
  ["blue", msg("Blue")],
  ["green", msg("Green")],
];

/**
 * Highlights the selection in `color` ("" for the theme's own). Text already
 * highlighted changes colour, or loses its highlight when it has that colour
 * or `color` is `null`. Returns what `toggleWrap` does.
 */
export function toggleHighlight(value, start, end, color = "") {
  const names = HIGHLIGHT_COLORS.map(([name]) => name).join("|");
  const opening = `==(?:\\{(${names})\\})?`;
  const wrap = (name) => `==${name ? `{${name}}` : ""}`;
  // The markers are just outside the selection, or part of it.
  const outside = value.slice(0, start).match(new RegExp(`${opening}$`));
  const inside = value.slice(start, end).match(new RegExp(`^${opening}`));
  let from, to, text, now;
  if (outside && value.startsWith("==", end)) {
    from = start - outside[0].length;
    to = end + 2;
    text = value.slice(start, end);
    now = outside[1] || "";
  } else if (
    inside &&
    end - start >= inside[0].length + 2 &&
    value.slice(start, end).endsWith("==")
  ) {
    from = start;
    to = end;
    text = value.slice(start + inside[0].length, end - 2);
    now = inside[1] || "";
  } else if (color === null)
    return { from: start, to: start, text: "", selStart: start, selEnd: end };
  else return toggleWrap(value, start, end, wrap(color), "==");
  const before = color === null || color === now ? "" : wrap(color);
  return {
    from,
    to,
    text: before ? `${before}${text}==` : text,
    selStart: from + before.length,
    selEnd: from + before.length + text.length,
  };
}
