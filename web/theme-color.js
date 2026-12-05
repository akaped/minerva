/**
 * Gives the phone's status bar the page's own background, so in the installed
 * app it blends in with the light, dark or plugin theme instead of staying a
 * fixed light grey.
 */
export function syncThemeColor() {
  const color = getComputedStyle(document.body).backgroundColor;
  if (!color || color === "transparent" || color === "rgba(0, 0, 0, 0)") return;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  // The page starts with one per system scheme; the theme decides from here.
  metas.forEach((meta, i) => i && meta.remove());
  const meta =
    metas[0] || document.head.appendChild(document.createElement("meta"));
  meta.name = "theme-color";
  meta.removeAttribute("media");
  meta.content = color;
}
