// The other places your notes live, inside a server page's workspace menu (see
// src/menu.rs). Tells the page its height and when to move the focus or save,
// never what it lists.
const IT = {
  "This computer": "Questo computer",
  "Loading servers…": "Caricamento dei server…",
  "Not signed in": "Accesso non effettuato",
  "Sign in": "Accedi",
  "Can’t reach it · open": "Non raggiungibile · apri",
};
const query = new URLSearchParams(location.search);
const page = query.get("page") || "*";
const t = (text) => (query.get("lang") === "it" && IT[text]) || text;
const root = document.documentElement;
const places = document.querySelector("#places");
const tell = (message) =>
  parent.postMessage({ minervaMenu: true, ...message }, page);

function theme(style) {
  for (const name of ["ink", "muted", "line", "accent", "square", "square-ink"])
    if (CSS.supports("color", style?.[name] || ""))
      root.style.setProperty(`--${name}`, style[name]);
  if (typeof style?.font === "string") root.style.fontFamily = style.font;
  // A frame is see-through only when its colour scheme is the page's.
  root.style.colorScheme = style?.scheme === "dark" ? "dark" : "light";
}
function element(name, className, text) {
  const e = document.createElement(name);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}
function heading(title, detail) {
  const e = element("div", "heading");
  e.setAttribute("role", "presentation");
  const strong = element("strong", "", title);
  strong.style.setProperty("--chars", [...title].length);
  e.append(strong);
  if (detail) e.append(element("small", "", detail));
  return e;
}
function row(mark, name, url) {
  const e = element("button");
  e.setAttribute("role", "menuitem");
  e.tabIndex = -1;
  e.append(element("span", "square", mark), element("span", "name", name));
  e.addEventListener("click", () => leave(url));
  return e;
}
function place(title, detail, open, workspaces, instead) {
  places.append(heading(title, detail));
  for (const w of workspaces || [])
    places.append(
      row(
        [...w.name][0] || "",
        w.name,
        `${open}?workspace=${encodeURIComponent(w.id)}`,
      ),
    );
  if (!workspaces?.length && instead) places.append(row("→", instead, open));
}

// The page saves what is being typed before another one replaces it. One that
// does not answer cannot keep you there.
let going = null;
function leave(url) {
  if (going) return;
  const go = () => {
    clearTimeout(timer);
    going = null;
    // The app changes the page: a webview may not let a frame do it.
    fetch(`/open?page=${encodeURIComponent(url)}`, { method: "POST" });
  };
  const timer = setTimeout(go, 1500);
  going = go;
  tell({ save: true });
}

let asked = 0;
async function load() {
  const turn = ++asked;
  if (!places.children.length)
    places.append(heading(t("This computer"), t("Loading servers…")));
  const answer = await fetch(
    `/places?current=${encodeURIComponent(query.get("current") || "")}`,
  )
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (turn !== asked || !answer) return;
  const rows = () => [...places.querySelectorAll("button")];
  const focused = rows().indexOf(document.activeElement);
  places.replaceChildren();
  place(
    t("This computer"),
    "",
    answer.local.open,
    answer.local.workspaces,
    t("This computer"),
  );
  for (const s of answer.servers) {
    places.append(element("div", "separator"));
    place(
      s.label,
      s.account || (s.signed_in ? "" : t("Not signed in")),
      s.open,
      s.workspaces,
      s.workspaces
        ? s.label
        : s.state === "signed_out"
          ? t("Sign in")
          : t("Can’t reach it · open"),
    );
  }
  if (focused >= 0) rows()[focused]?.focus();
}

addEventListener("message", (e) => {
  if (e.source !== parent || !e.data?.minervaMenu) return;
  if (e.data.style) theme(e.data.style);
  if (e.data.load) load();
  if (e.data.saved) going?.();
  if (e.data.focus) {
    const rows = places.querySelectorAll("button");
    rows[e.data.focus === "last" ? rows.length - 1 : 0]?.focus();
  }
});
addEventListener("keydown", (e) => {
  const rows = [...places.querySelectorAll("button")];
  const i = rows.indexOf(document.activeElement);
  if (e.key === "ArrowDown") {
    if (i + 1 < rows.length) rows[i + 1].focus();
    else tell({ move: 1 });
  } else if (e.key === "ArrowUp") {
    if (i > 0) rows[i - 1].focus();
    else tell({ move: -1 });
  } else if (e.key === "Escape" || e.key === "Tab") tell({ close: true });
  else return;
  e.preventDefault();
});
new ResizeObserver(() =>
  tell({ height: Math.ceil(places.getBoundingClientRect().height) }),
).observe(places);
tell({ ready: true });
