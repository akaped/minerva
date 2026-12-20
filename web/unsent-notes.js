import { offlineError } from "./collaboration.js";
/**
 * Notes closed with changes the server has not received yet. Leaving a note
 * offline never waits for the server: its provider (see collaboration.js)
 * moves here and keeps trying, and is closed once everything is sent. Notes
 * kept on this device with unsent changes from an earlier visit are sent the
 * same way when the app starts or the connection comes back.
 */
export class UnsentNotes {
  /** `every`: how often, in ms, the notes waiting here try again. */
  constructor({ every = 5000 } = {}) {
    this.every = every;
    this.notes = new Map();
    this.timer = null;
    this.onCount = () => {};
  }
  /** How many notes have changes waiting here. */
  get size() {
    return this.notes.size;
  }
  has(id) {
    return this.notes.has(id);
  }
  /**
   * Takes over `live`, the provider of a note being closed with unsent
   * changes: it stops drawing anything and only sends them.
   */
  adopt(live) {
    const before = this.notes.get(live.id);
    if (before && before !== live) before.destroy();
    live.detach?.();
    live.onChange = () => {};
    // Sending only: not shown to others as present in the note.
    live.presence = () => ({ active_block: null, editing: false, leave: true });
    live.onStatus = (_status, pending) => {
      if (!pending) this.finish(live);
    };
    live.onFailure = (e) => {
      // Refused (access removed, the note deleted): what was kept on this
      // device stays, and is tried again when the note is opened.
      if (!offlineError(e)) this.finish(live);
    };
    this.notes.set(live.id, live);
    this.onCount(this.size);
    this.schedule();
    this.retry(live);
    return live;
  }
  async retry(live) {
    if (live.closed) return this.finish(live);
    try {
      await live.sync();
      while (live.unsent && !live.closed) await live.sync();
      this.finish(live);
    } catch (e) {
      if (!offlineError(e)) this.finish(live);
    }
  }
  /** Tries every waiting note now (back online). */
  retryAll() {
    for (const live of [...this.notes.values()]) this.retry(live);
  }
  /**
   * Note `id` is opened again: its changes are sent first, if the server
   * answers, so the editor starts from them. Offline, they stay kept on this
   * device for the editor to start from; without keeping they stay here.
   */
  async release(id) {
    const live = this.notes.get(id);
    if (!live) return;
    await this.retry(live);
    if (live.closed || !this.notes.has(id)) return;
    if (live.keep) {
      await live.keepNow().catch(() => {});
      this.finish(live);
    }
  }
  finish(live) {
    const waiting = this.notes.get(live.id) === live;
    if (waiting) this.notes.delete(live.id);
    if (!live.closed) {
      live.keepNow?.().catch(() => {});
      live.destroy();
    }
    if (!waiting) return;
    this.onCount(this.size);
    if (!this.size) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
  schedule() {
    if (this.timer) return;
    this.timer = setInterval(() => this.retryAll(), this.every);
  }
  /** Closes everything without sending (signing out). */
  clear() {
    for (const live of this.notes.values()) live.destroy();
    this.notes.clear();
    clearInterval(this.timer);
    this.timer = null;
    this.onCount(0);
  }
}
