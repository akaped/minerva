// Overview widgets are arranged in rows saved per account. Within a row,
// widgets share the available width and wrap when their minimum widths won't fit.
import { $t, $tn } from "./i18n.js";
import { intervalLabel, rich } from "./flashcards.js";

export const WIDGETS = {
  welcome: {
    name: $t("Welcome"),
    icon: "home",
    size: "full",
    minWidth: 420,
    about: $t("A short hello with a link to start writing."),
  },
  folders: {
    name: $t("Folders"),
    icon: "folder",
    size: "full",
    minWidth: 300,
    about: $t("The top-level folders of this workspace."),
  },
  recent: {
    name: $t("Recently updated"),
    icon: "clock",
    size: "l",
    minWidth: 260,
    about: $t("The notes you and others changed last."),
  },
  favorites: {
    name: $t("Favorites"),
    icon: "star",
    size: "s",
    minWidth: 220,
    about: $t("Your starred notes."),
  },
  journal: {
    name: $t("Journal"),
    icon: "calendar",
    size: "s",
    minWidth: 270,
    about: $t("This month, with the days that have an entry."),
  },
  flashcards: {
    name: $t("Flashcards"),
    icon: "flashcards",
    size: "m",
    minWidth: 300,
    about: $t("Cards due for review; answer them right here."),
  },
  mentions: {
    name: $t("Mentions"),
    icon: "users",
    size: "m",
    minWidth: 260,
    about: $t("Notes where someone mentioned you with @."),
  },
  chart: {
    name: $t("Chart"),
    icon: "chart",
    size: "m",
    minWidth: 320,
    about: $t("A database property as bars or a pie."),
  },
};
const DEFAULT = [
  { type: "welcome", size: "full" },
  { type: "folders", size: "full" },
  { type: "recent", size: "l" },
  { type: "favorites", size: "s" },
  { type: "journal", size: "s" },
  { type: "flashcards", size: "m" },
];
// The API still accepts the size field for older clients and saved layouts.
const LEGACY_COLUMNS = 4;
const LEGACY_SPAN = { s: 1, m: 2, l: 3, full: 4 };
const fresh = (w) => ({
  id: crypto.randomUUID().slice(0, 8),
  options: {},
  ...w,
});
let pendingLayoutSave = Promise.resolve();

export function rows(widgets) {
  const out = [];
  for (const widget of widgets) {
    if (!out.length || widget.newRow) out.push([]);
    out.at(-1).push(widget);
  }
  return out;
}
function flatten(groups) {
  return groups.flatMap((row) =>
    row.map((widget, i) => ({ ...widget, newRow: i === 0 })),
  );
}
/** Older layouts without row markers packed widgets by their preferred sizes. */
export function packed(widgets) {
  if (widgets.some((widget) => "newRow" in widget)) return flatten(rows(widgets));
  let used = LEGACY_COLUMNS;
  return widgets.map((widget) => {
    const span = LEGACY_SPAN[widget.size] || 1;
    const newRow = used + span > LEGACY_COLUMNS;
    used = newRow ? span : used + span;
    return { ...widget, newRow };
  });
}
/** Insert beside a widget, or before/after its visible line in a wrapped row. */
export function moveWidget(widgets, id, targetId, where, lineIds) {
  if (id === targetId) return widgets;
  const groups = rows(widgets);
  const source = groups.find((row) => row.some((widget) => widget.id === id));
  const destination = groups.find((row) => row.some((widget) => widget.id === targetId));
  if (!source || !destination) return widgets;

  const [moved] = source.splice(source.findIndex((widget) => widget.id === id), 1);
  if (where === "before" || where === "after") {
    const target = destination.findIndex((widget) => widget.id === targetId);
    destination.splice(target + (where === "after" ? 1 : 0), 0, moved);
  } else {
    const line = new Set(lineIds || destination.map((widget) => widget.id));
    const at = where === "above"
      ? destination.findIndex((widget) => line.has(widget.id))
      : destination.findLastIndex((widget) => line.has(widget.id)) + 1;
    const tail = destination.splice(at);
    groups.splice(groups.indexOf(destination) + 1, 0, [moved], tail);
  }
  return flatten(groups);
}

/**
 * Draws the dashboard into `root`. `app` supplies the app's data and helpers:
 * { api, esc, icon, data, workspaceId, notes, folderCards, journal,
 *   openNote, openJournal, createNote, navigate, error, toast }.
 */
export async function renderDashboard(root, app) {
  const { api, esc, icon } = app;
  let widgets;
  await pendingLayoutSave;
  try {
    widgets = (await api("account/dashboard")).widgets;
  } catch {
    widgets = null;
  }
  widgets = packed((widgets || DEFAULT).map(fresh));
  let editing = false;
  function save() {
    const snapshot = structuredClone(widgets);
    pendingLayoutSave = pendingLayoutSave
      .then(() => api("account/dashboard", "PUT", { widgets: snapshot }))
      .catch(app.error);
  }

  function draw() {
    if (!root.isConnected) return;
    root.innerHTML = `<div class="dashboard-bar">${
      editing
        ? `<button class="btn primary" id="dash-add">${icon("plus")}${$t("Add widget")}</button><button class="btn" id="dash-reset">${$t("Restore default layout")}</button><span class="dash-hint">${$t("Drag a widget beside another to share its row, or above or below a row to give it a row of its own.")}</span><button class="btn primary" id="dash-done">${$t("Done")}</button>`
        : `<button class="btn primary" id="dash-new-note">${icon("plus")}${$t("New note")}</button><button class="btn" id="dash-edit">${icon("grid")}${$t("Customize")}</button>`
    }</div><div class="dashboard ${editing ? "editing" : ""}">${
      rows(widgets)
        .map((row) =>
          `<div class="dashboard-row">${row.map((w) => frame(w, widgets.indexOf(w))).join("")}</div>`,
        )
        .join("") ||
      `<div class="empty">${$t("Your dashboard is empty. Choose Customize to add widgets.")}</div>`
    }</div>`;
    bind();
    widgets.forEach((w) => fill(w).catch((e) => unavailable(w, e)));
  }
  function frame(w, i) {
    const spec = WIDGETS[w.type];
    const title = w.type === "chart" ? w.options.title || spec.name : spec.name;
    const tools = editing
      ? `<div class="widget-tools"><button type="button" class="widget-grip" aria-label="${$t("Move {name}", { name: esc(title) })}" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight" title="${$t("Drag to move, or use the arrow keys")}">⠿</button>${w.type === "chart" ? `<button data-configure="${i}" aria-label="${$t("Chart settings")}" title="${$t("Chart settings")}">⚙</button>` : ""}<button data-remove="${i}" aria-label="Remove ${esc(title)}" title="${$t("Remove")}">×</button></div>`
      : "";
    // The welcome block can be dismissed for good, without customizing.
    const dismiss =
      !editing && w.type === "welcome"
        ? `<button class="widget-dismiss" data-remove="${i}" aria-label="${$t("Hide this welcome for good")}" title="${$t("Hide for good")}">×</button>`
        : "";
    return `<section class="widget widget-${w.type}" style="--widget-min:${spec.minWidth}px" data-widget="${w.id}" aria-label="${esc(title)}">${w.type === "welcome" ? "" : `<header class="widget-head"><h2>${esc(title)}</h2>${tools}</header>`}${w.type === "welcome" ? tools : ""}${dismiss}<div class="widget-body" id="widget-${w.id}"><p class="widget-loading">${$t("Loading…")}</p></div></section>`;
  }
  function bind() {
    const on = (sel, fn, event = "click") =>
      root
        .querySelectorAll(sel)
        .forEach((el) => el.addEventListener(event, (e) => fn(el, e)));
    on("#dash-new-note", () => app.createNote().catch(app.error));
    on("#dash-edit", () => ((editing = true), draw()));
    on("#dash-done", () => ((editing = false), draw()));
    on("#dash-add", addDialog);
    on("#dash-reset", () => {
      widgets = packed(DEFAULT.map(fresh));
      save();
      draw();
    });
    on("[data-remove]", (b) => {
      const i = Number(b.dataset.remove);
      widgets = flatten(rows(widgets).map((row) => row.filter((w) => w !== widgets[i])));
      save();
      draw();
      app.toast($t("Widget removed · add it back with Customize → Add widget"));
    });
    on("[data-configure]", (b) =>
      chartDialog(widgets[Number(b.dataset.configure)]),
    );
    if (editing) bindPlacement();
  }
  function bindPlacement() {
    const board = root.querySelector(".dashboard");
    const cards = [...board.querySelectorAll("[data-widget]")];
    const rect = (card) => card.getBoundingClientRect();
    const peers = (card) => {
      const top = rect(card).top;
      return [...card.parentElement.children].filter(
        (other) => Math.abs(rect(other).top - top) < 1,
      );
    };
    const guide = document.createElement("div");
    guide.className = "widget-drop-guide";
    guide.hidden = true;
    board.append(guide);

    function move(card, target, where) {
      const line = peers(target).map((widget) => widget.dataset.widget);
      const id = card.dataset.widget;
      widgets = moveWidget(widgets, id, target.dataset.widget, where, line);
      save();
      draw();
      root.querySelector(`[data-widget="${CSS.escape(id)}"] .widget-grip`)?.focus({ preventScroll: true });
    }
    function keyboardMove(card, event) {
      const line = peers(card);
      const i = line.indexOf(card);
      const first = cards.indexOf(line[0]);
      const last = cards.indexOf(line.at(-1));
      const target = {
        ArrowLeft: [line[i - 1], "before"],
        ArrowRight: [line[i + 1], "after"],
        ArrowUp: [cards[first - 1], "above"],
        ArrowDown: [cards[last + 1], "below"],
      }[event.key];
      if (!target || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      if (target[0]) move(card, ...target);
    }
    for (const card of cards) {
      const grip = card.querySelector(".widget-grip");
      grip.addEventListener("keydown", (event) => keyboardMove(card, event));
      grip.addEventListener("pointerdown", (down) => {
        if (!down.isPrimary || down.button !== 0) return;
        down.preventDefault();
        grip.focus({ preventScroll: true });
        grip.setPointerCapture(down.pointerId);
        const scroller = document.scrollingElement;
        const startScroll = scroller.scrollTop;
        let pointer = down;
        let moving = false;
        let animation;
        let destination;

        function position() {
          const { clientX: x, clientY: y } = pointer;
          card.style.transform = `translate(${x - down.clientX}px, ${y - down.clientY + scroller.scrollTop - startScroll}px)`;
          const bounds = rect(board);
          const hitCard = document.elementFromPoint(x, y)?.closest("[data-widget]");
          let target = hitCard !== card && board.contains(hitCard) ? hitCard : null;
          if (!target && x >= bounds.left && x <= bounds.right) {
            // The gutters are also drop targets. Use the closest card edge.
            let closest = 10;
            for (const other of cards) {
              if (other === card) continue;
              const box = rect(other);
              const distance = Math.hypot(
                Math.max(box.left - x, x - box.right, 0),
                Math.max(box.top - y, y - box.bottom, 0),
              );
              if (distance < closest) {
                target = other;
                closest = distance;
              }
            }
          }
          if (!target) {
            guide.hidden = true;
            destination = null;
            return;
          }
          const hit = rect(target);
          const edge = Math.min(30, hit.height / 4);
          const where = y < hit.top + edge ? "above"
            : y > hit.bottom - edge ? "below"
            : x < hit.left + hit.width / 2 ? "before" : "after";
          destination = { target, where };
          const across = where === "above" || where === "below";
          const left = across ? bounds.left : where === "before" ? hit.left : hit.right;
          const top = where === "below" ? hit.bottom : hit.top;
          Object.assign(guide.style, {
            left: `${left - bounds.left}px`,
            top: `${top - bounds.top}px`,
            width: `${across ? bounds.width : 3}px`,
            height: `${across ? 3 : hit.height}px`,
          });
          guide.hidden = false;
        }
        function tick() {
          if (!board.isConnected) return finish();
          const y = pointer.clientY;
          const edge = y < 64 ? -1 : y > innerHeight - 64 ? 1 : 0;
          if (edge) scroller.scrollBy(0, edge * 16);
          position();
          animation = requestAnimationFrame(tick);
        }
        function track(event) {
          if (event.pointerId !== down.pointerId) return;
          pointer = event;
          if (moving || Math.hypot(
            pointer.clientX - down.clientX,
            pointer.clientY - down.clientY,
          ) < 6) return;
          moving = true;
          card.classList.add("dragging");
          document.body.classList.add("dragging-widget");
          tick();
        }
        function finish(up) {
          if (up && up.pointerId !== down.pointerId) return;
          cancelAnimationFrame(animation);
          if (moving && up?.type === "pointerup") {
            pointer = up;
            position();
          }
          grip.removeEventListener("pointermove", track);
          grip.removeEventListener("pointerup", finish);
          grip.removeEventListener("pointercancel", finish);
          grip.removeEventListener("lostpointercapture", finish);
          card.classList.remove("dragging");
          card.style.transform = "";
          document.body.classList.remove("dragging-widget");
          guide.hidden = true;
          if (moving && up?.type === "pointerup" && destination)
            move(card, destination.target, destination.where);
        }
        grip.addEventListener("pointermove", track);
        grip.addEventListener("pointerup", finish);
        grip.addEventListener("pointercancel", finish);
        grip.addEventListener("lostpointercapture", finish);
      });
    }
  }
  function addDialog() {
    const modal = document.querySelector("#modal");
    modal.innerHTML = `<form method="dialog" class="widget-picker"><header class="widget-picker-header"><h2 id="widget-picker-title">${$t("Add a widget")}</h2><button class="widget-picker-close" aria-label="${$t("Close")}">×</button></header><div class="widget-choices">${Object.entries(WIDGETS)
      .map(([type, spec]) =>
        `<button type="button" class="widget-choice" data-add="${type}" aria-label="${$t("Add {name}", { name: esc(spec.name) })}" aria-describedby="widget-about-${type}"><span class="widget-choice-icon">${icon(spec.icon)}</span><span class="widget-choice-copy"><strong>${esc(spec.name)}</strong><small id="widget-about-${type}">${esc(spec.about)}</small></span><span class="widget-choice-add">${icon("plus")}</span></button>`,
      )
      .join("")}</div></form>`;
    modal.setAttribute("aria-labelledby", "widget-picker-title");
    modal.addEventListener("close", () => {
      if (modal.getAttribute("aria-labelledby") === "widget-picker-title")
        modal.removeAttribute("aria-labelledby");
    }, { once: true });
    modal.showModal();
    modal.querySelectorAll("[data-add]").forEach((b) =>
      b.addEventListener("click", () => {
        const w = fresh({
          type: b.dataset.add,
          size: WIDGETS[b.dataset.add].size,
        });
        w.newRow = true;
        widgets.push(w);
        save();
        modal.close();
        draw();
        if (w.type === "chart") chartDialog(w);
        root
          .querySelector(`[data-widget="${w.id}"]`)
          ?.scrollIntoView({ block: "center" });
      }),
    );
  }

  // Widget contents.
  /** A widget whose data could not be read says so, instead of loading. */
  function unavailable(w, e) {
    const body = root.querySelector(`#widget-${w.id}`);
    if (!body?.querySelector(".widget-loading")) return;
    body.innerHTML = `<p class="widget-loading">${
      e?.status === 0
        ? $t("Not kept on this device. It shows again when you are back online.")
        : $t("Could not load this widget.")
    }</p>`;
  }
  async function fill(w) {
    const body = root.querySelector(`#widget-${w.id}`);
    if (!body) return;
    const html = await (WIDGET_BODIES[w.type] || (() => ""))(w, body);
    if (typeof html === "string" && body.isConnected) body.innerHTML = html;
    body
      .querySelectorAll("[data-note]")
      .forEach((b) =>
        b.addEventListener("click", () =>
          app
            .openNote(
              b.dataset.note,
              b.dataset.block ? { block: b.dataset.block } : undefined,
            )
            .catch(app.error),
        ),
      );
  }
  const noteList = (notes, empty) =>
    notes.length
      ? `<div class="widget-notes">${notes
          .map(
            (n) =>
              `<button class="widget-note" data-note="${n.id}" ${n.block ? `data-block="${esc(n.block)}"` : ""} ${n.comment ? `title="${esc(n.excerpt || "")}"` : ""}><span>${n.comment ? "💬" : esc(n.icon || "▤")}</span><strong>${esc(n.title)}${n.comment ? `<small class="widget-comment"> · ${esc($t("in a comment"))}</small>` : ""}</strong><small>${esc(new Date(n.updated_at * 1000).toLocaleDateString())}</small></button>`,
          )
          .join("")}</div>`
      : `<p class="widget-empty">${empty}</p>`;
  const WIDGET_BODIES = {
    welcome: (w, body) => {
      body.innerHTML = `<div class="welcome-banner"><div class="welcome-copy"><div class="eyebrow">${$t("A FRESH START")}</div><h2>${$t("Good ideas start with a little space.")}</h2><p>${$t("A quick thought, a detailed plan, your next big thing.")}<br>${$t("Bring it all together in your workspace.")}</p><button class="text-link" id="start-writing">${$t("Start writing")} <span>↗</span></button></div>${app.art()}</div>`;
      body.querySelector("#start-writing").addEventListener("click", () =>
        Promise.resolve()
          .then(() => app.createNote())
          .catch(app.error),
      );
    },
    folders: (w, body) => {
      body.innerHTML = `<div class="folder-grid">${app.folderCards() || `<div class="widget-empty">${$t("No folders yet.")}</div>`}</div>`;
      body
        .querySelectorAll("[data-open-folder]")
        .forEach((b) =>
          b.addEventListener("click", () =>
            app.navigate("folder", b.dataset.openFolder),
          ),
        );
    },
    recent: () =>
      noteList(
        app
          .notes()
          .sort((a, b) => b.updated_at - a.updated_at)
          .slice(0, 8),
        "Nothing written yet.",
      ),
    mentions: async () =>
      noteList(
        await app.api("mentions"),
        "Nobody has mentioned you yet. Type @ in a note to mention someone.",
      ),
    favorites: () =>
      noteList(
        app
          .notes()
          .filter((n) => n.favorite)
          .sort((a, b) => a.title.localeCompare(b.title)),
        "Star a note to keep it here.",
      ),
    journal: (w, body) => {
      const month = w.options.month || app.today().slice(0, 7);
      const { weekdays, cells } = app.calendar(month);
      const [y, m] = month.split("-").map(Number);
      const label = new Date(y, m - 1, 1).toLocaleDateString(undefined, {
        month: "long",
        year: "numeric",
      });
      body.innerHTML = `<div class="calendar compact"><div class="calendar-head"><button class="btn" data-month="-1" aria-label="${$t("Previous month")}">‹</button><strong>${esc(label)}</strong><button class="btn" data-month="1" aria-label="${$t("Next month")}">›</button></div><div class="calendar-grid">${weekdays.map((d) => `<span class="weekday">${esc(d)}</span>`).join("")}${cells}</div><button class="btn widget-action" data-journal-today>${icon("calendar")}${$t("Today’s entry")}</button></div>`;
      body
        .querySelectorAll("[data-journal-date]")
        .forEach((b) =>
          b.addEventListener("click", () =>
            app.openJournal(b.dataset.journalDate).catch(app.error),
          ),
        );
      body
        .querySelector("[data-journal-today]")
        .addEventListener("click", () =>
          app.openJournal(app.today()).catch(app.error),
        );
      body.querySelectorAll("[data-month]").forEach((b) =>
        b.addEventListener("click", () => {
          const d = new Date(y, m - 1 + Number(b.dataset.month), 1);
          w.options.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
          fill(w);
        }),
      );
    },
    flashcards: async (w, body) => {
      const { decks } = await api("flashcards/decks");
      const due = decks.reduce((n, d) => n + d.due, 0);
      if (!decks.length) {
        body.innerHTML = `<p class="widget-empty">${$t("No decks yet. Create one in Flashcards.")}</p>`;
        return;
      }
      const deck = decks.find((d) => d.due);
      if (!deck) {
        body.innerHTML = `<p class="widget-empty">${$tn(decks.length, "All caught up · {count} deck, nothing due.", "All caught up · {count} decks, nothing due.")}</p>`;
        return;
      }
      // The deck's next due card, answered right here.
      const { deck: full, now } = await api(`flashcards/decks/${deck.id}`);
      const card = full.cards
        .filter((c) => !c.suspended && c.due <= now)
        .sort((a, b) => a.due - b.due)[0];
      body.innerHTML = `<p class="widget-due"><strong>${due}</strong> ${$tn(due, "card due · {name}", "cards due · {name}", { name: esc(deck.name) })}</p><div class="widget-card"><div class="widget-card-face">${rich(card.front, esc)}</div><div class="widget-card-answer" hidden><hr><div class="widget-card-face">${rich(card.back, esc)}</div><div class="fc-ratings">${["again", "hard", "good", "easy"].map((r) => `<button class="btn" data-rate="${r}">${r[0].toUpperCase() + r.slice(1)}<small>${intervalLabel(card.interval, r)}</small></button>`).join("")}</div></div><button class="btn primary widget-action" data-reveal>${$t("Reveal answer")}</button></div>`;
      body.querySelector("[data-reveal]").addEventListener("click", (e) => {
        body.querySelector(".widget-card-answer").hidden = false;
        e.target.hidden = true;
      });
      body.querySelectorAll("[data-rate]").forEach((b) =>
        b.addEventListener("click", async () => {
          body
            .querySelectorAll("[data-rate]")
            .forEach((x) => (x.disabled = true));
          try {
            await api(
              `flashcards/decks/${deck.id}/cards/${card.id}/review`,
              "POST",
              { rating: b.dataset.rate, revision: card.revision },
            );
          } catch (err) {
            app.error(err);
          }
          fill(w);
        }),
      );
    },
    chart: async (w, body) => {
      const o = w.options;
      if (!o.database) {
        body.innerHTML = `<p class="widget-empty">${$t("Choose a database and a property to chart.")}</p><button class="btn widget-action" data-configure-here>${$t("Set up chart")}</button>`;
        body
          .querySelector("[data-configure-here]")
          .addEventListener("click", () => chartDialog(w));
        return;
      }
      const db = await api("databases/" + o.database);
      const column = db.columns.find((c) => c.id === o.column) || db.columns[0];
      const counts = new Map();
      for (const r of db.rows.filter((r) => !r.archived)) {
        const v = r.cells[column.id];
        const key =
          v === undefined || v === null || v === ""
            ? "(empty)"
            : column.kind === "checkbox"
              ? v
                ? "Yes"
                : "No"
              : String(v);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      // Select properties keep their option order; others go largest first.
      let groups = [...counts];
      if (column.kind === "select")
        groups.sort(
          (a, b) => column.options.indexOf(a[0]) - column.options.indexOf(b[0]),
        );
      else groups.sort((a, b) => b[1] - a[1]);
      const caption = $t("{database} · records by {property}", {
        database: esc(db.name),
        property: esc(column.name),
      });
      body.innerHTML = groups.length
        ? `${o.kind === "pie" ? pie(groups, esc) : bars(groups, esc)}<p class="chart-caption">${caption}</p>`
        : `<p class="widget-empty">${$t("{name} has no records yet.", { name: esc(db.name) })}</p>`;
    },
  };
  function chartDialog(w) {
    const modal = document.querySelector("#modal");
    const dbs = app.data.databases || [];
    if (!dbs.length) {
      app.toast($t("Create a database first; then chart it here."));
      return;
    }
    const o = w.options;
    modal.innerHTML = `<form id="chart-form"><h2>${$t("Chart settings")}</h2><p>${$t("Counts the database’s records by a property.")}</p><label>${$t("Title")} <small class="hint">${$t("(optional)")}</small><input name="title" maxlength="80" value="${esc(o.title || "")}"></label><label>${$t("Database")}<select name="database">${dbs.map((d) => `<option value="${esc(d.id)}" ${d.id === o.database ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select></label><label>${$t("Property")}<select name="column"></select></label><label>${$t("Chart")}<select name="kind"><option value="bar" ${o.kind !== "pie" ? "selected" : ""}>${$t("Bars")}</option><option value="pie" ${o.kind === "pie" ? "selected" : ""}>${$t("Pie")}</option></select></label><div class="form-error" role="alert"></div><footer><button type="button" class="btn" id="chart-cancel">${$t("Cancel")}</button><button class="btn primary">${$t("Save chart")}</button></footer></form>`;
    modal.showModal();
    const form = modal.querySelector("#chart-form");
    const columns = async () => {
      const db = await api("databases/" + form.database.value);
      form.column.innerHTML = db.columns
        .filter((c) =>
          ["select", "checkbox", "text", "number", "date"].includes(c.kind),
        )
        .map(
          (c) =>
            `<option value="${esc(c.id)}" ${c.id === o.column ? "selected" : ""}>${esc(c.name)}</option>`,
        )
        .join("");
    };
    columns().catch(app.error);
    form.database.addEventListener("change", () => columns().catch(app.error));
    modal.querySelector("#chart-cancel").onclick = () => modal.close();
    form.onsubmit = (e) => {
      e.preventDefault();
      w.options = {
        title: form.title.value.trim(),
        database: form.database.value,
        column: form.column.value,
        kind: form.kind.value,
      };
      save();
      modal.close();
      draw();
    };
  }
  draw();
}

/** Counts as horizontal bars: one series, one color, values labeled. */
function bars(groups, esc) {
  const max = Math.max(...groups.map((g) => g[1]));
  const total = groups.reduce((n, g) => n + g[1], 0);
  return `<div class="chart-bars" role="table" aria-label="${$t("Records per value")}">${groups
    .map(
      ([label, n]) =>
        `<div class="chart-bar" role="row" title="${esc(label)}: ${n} (${Math.round((n / total) * 100)}%)"><span role="cell" class="chart-label">${esc(label)}</span><span class="chart-track"><span class="chart-fill" style="width:${Math.max(2, (n / max) * 100)}%"></span></span><span role="cell" class="chart-value">${n}</span></div>`,
    )
    .join("")}</div>`;
}
/** Shares of a whole: up to seven slices in fixed color order, the rest folded
 * into "Other"; a legend with counts and percentages names every slice. */
function pie(groups, esc) {
  let slices = groups;
  if (groups.length > 7) {
    const rest = groups.slice(6).reduce((n, g) => n + g[1], 0);
    slices = [...groups.slice(0, 6), ["Other", rest]];
  }
  const total = slices.reduce((n, g) => n + g[1], 0);
  let angle = -Math.PI / 2;
  const arcs = slices
    .map(([label, n], i) => {
      const sweep = (n / total) * Math.PI * 2;
      const start = angle;
      angle += sweep;
      const title = `${esc(label)}: ${n} (${Math.round((n / total) * 100)}%)`;
      if (slices.length === 1)
        return `<circle cx="50" cy="50" r="46" class="slice s${i + 1}"><title>${title}</title></circle>`;
      const point = (a) => `${50 + 46 * Math.cos(a)} ${50 + 46 * Math.sin(a)}`;
      return `<path class="slice s${i + 1}" d="M50 50 L${point(start)} A46 46 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(angle)} Z"><title>${title}</title></path>`;
    })
    .join("");
  return `<div class="chart-pie"><svg viewBox="0 0 100 100" role="img" aria-label="${$t("Pie chart")}">${arcs}</svg><ul class="chart-legend">${slices
    .map(
      ([label, n], i) =>
        `<li><span class="swatch s${i + 1}"></span><span>${esc(label)}</span><strong>${n}</strong><small>${Math.round((n / total) * 100)}%</small></li>`,
    )
    .join("")}</ul></div>`;
}
