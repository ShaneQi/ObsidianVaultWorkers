// The companion work itself: finding it, doing the routine items here, and
// letting the agent read one source file and write one companion at a time.
//
// The agent never gets general vault access. It sees only the files that need
// a new or rewritten companion, reads only those files, and sends only the
// text: this code writes the note at the companion's own path, with the front
// matter, the embed line and Shane's "## My notes" section. Moves, orphan
// marks and renaming a regular note that holds a companion's name need no
// judgement, so they happen here, before the agent sees the list.
//
// Every write goes through Vault (src/vault.js): the old text is kept in
// .history/, the search index is updated and the change log gets a row with
// source "companion". Every operation, done or failed, also gets a row in
// this Worker's own log (log.js).
import { UserError } from "../../src/errors.js";
import { Conflict, normalizePath } from "../../src/vault.js";
import { NoteCache } from "./cache.js";
import { CompanionLog } from "./log.js";
import { SUFFIX, candidateNotes, companionInfo, companionPath, findWork, needsCompanion, parseFrontMatter } from "./work.js";

export const MAX_READS = 300; // candidate notes read per call; the rest wait for the next call
export const MAX_ROUTINE = 30; // moves, renames and orphan marks per call (each a dozen or so subrequests)
const ROUTINE = ["move", "repoint", "name_taken", "orphan"];
export const MAX_FILE_BYTES = 25_000_000;
export const MAX_CONTENT = 1_000_000; // characters
export const TEXT_KINDS = ["extracted", "described", "none"];
const CHUNK = 25;

const message = (e) => e?.message ?? String(e);
const yamlString = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const sourceLink = (file) => yamlString(`[[${file}]]`);
const EMBED = /^!\[\[[^\]\n]*\]\]$/m;
const MY_NOTES = /^##\s+My notes\s*$/im;

/** The "## My notes" section of a note (from its heading to the end), or "". */
export function myNotesSection(text) {
  const m = MY_NOTES.exec(text ?? "");
  return m ? text.slice(m.index).trimEnd() : "";
}

/** The whole companion note for `file` at version `etag`. */
export function buildNote({ file, etag, text, content, myNotes = "" }) {
  return [
    "---",
    "companion: true",
    `source: ${sourceLink(file)}`,
    `source_etag: ${etag}`,
    "orphan: false",
    `text: ${text}`,
    "---",
    `![[${file}]]`,
    "",
    content.trim(),
    ...(myNotes ? ["", myNotes] : []),
    "",
  ].join("\n");
}

/** Sets top-level front matter fields (`fields`: { key: raw YAML value }), adding any that are missing. */
export function setFields(text, fields) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!m) throw new UserError("NOT_A_COMPANION: the note has no front matter");
  const lines = m[1].split(/\r?\n/);
  for (const [key, value] of Object.entries(fields)) {
    const i = lines.findIndex((l) => new RegExp(`^${key}:`).test(l));
    if (i >= 0) lines[i] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  return `---\n${lines.join("\n")}\n---${m[2]}${text.slice(m[0].length)}`;
}

/** Points a moved companion at its file: `source` and the embed line. */
export function pointAt(text, file) {
  const out = setFields(text, { source: sourceLink(file), orphan: "false" });
  const fm = /^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/.exec(out)[0];
  const body = out.slice(fm.length);
  return fm + (EMBED.test(body) ? body.replace(EMBED, () => `![[${file}]]`) : `![[${file}]]\n${body}`);
}

export class Companions {
  /** `vault`: a Vault; `db`: this Worker's own D1 database (COMPANIONS). */
  constructor(vault, db, now = () => new Date()) {
    this.vault = vault;
    this.cache = new NoteCache(db);
    this.log = new CompanionLog(db, now);
  }

  /**
   * Lists the vault and reads the candidate notes that changed since the last
   * call (at most MAX_READS). Returns { files, companions, pending }:
   * `pending` notes are still unread, and until they are, the list isn't exact.
   */
  async scan() {
    const files = (await this.vault.listAll()).map((f) => ({ path: f.path, etag: f.version, size: f.size }));
    const etags = new Map(files.map((f) => [f.path, f.etag]));
    const candidates = candidateNotes(files.map((f) => f.path));
    const wanted = new Set(candidates);
    const cached = new Map((await this.cache.all()).map((r) => [r.path, r]));
    const unread = candidates.filter((p) => cached.get(p)?.etag !== etags.get(p));
    const rows = [];
    const todo = unread.slice(0, MAX_READS);
    for (let i = 0; i < todo.length; i += CHUNK) {
      const read = await Promise.all(todo.slice(i, i + CHUNK).map((p) => this.vault.readKey(p)));
      for (const o of read) if (o) rows.push({ path: o.path, etag: o.version, info: companionInfo(o.path, o.content) });
    }
    const gone = [...cached.keys()].filter((p) => !wanted.has(p));
    await this.cache.update(rows, gone);
    for (const p of gone) cached.delete(p);
    for (const { path, etag, info } of rows) cached.set(path, { path, etag, companion: Boolean(info), ...info });
    const companions = [...cached.values()]
      .filter((r) => r.companion)
      .map(({ path, source, source_etag, orphan }) => ({ path, source: source ?? "", source_etag: source_etag ?? "", orphan: Boolean(orphan) }));
    return { files, companions, pending: unread.length - todo.length };
  }

  /** Remembers a note this Worker just wrote, so the next scan needn't read it. */
  async remember(path, etag, text) {
    await this.cache.update([{ path, etag, info: companionInfo(path, text) }]);
  }

  /**
   * Does up to MAX_ROUTINE routine items: moves (then points the note at its
   * file), points a companion that was moved by hand at its file, renames a
   * regular note out of a companion's way, marks orphans.
   * Returns { moved, repointed, renamed, orphaned, failed, left }.
   */
  async doRoutine(items) {
    const done = { moved: [], repointed: [], renamed: [], orphaned: [], failed: [], left: 0 };
    const logs = [];
    const routine = items.filter((i) => ROUTINE.includes(i.type));
    for (const [n, i] of routine.entries()) {
      if (n >= MAX_ROUTINE) {
        done.left = routine.length - n;
        break;
      }
      try {
        if (i.type === "orphan") {
          let after;
          const r = await this.vault.modify(i.note, "companion", (t) => ({ text: (after = setFields(t, { orphan: "true" })) }));
          await this.remember(i.note, r.version, after);
          done.orphaned.push({ note: i.note, file: i.file });
          logs.push({ op: "orphan", file: i.file, note: i.note, detail: "its file is gone" });
        } else if (i.type === "move") {
          await this.vault.move(i.note, i.to);
          let after;
          const r = await this.vault.modify(i.to, "companion", (t) => ({ text: (after = pointAt(t, i.file)) }));
          await this.remember(i.to, r.version, after);
          done.moved.push({ from: i.note, to: i.to, file: i.file });
          logs.push({ op: "move", file: i.file, note: i.note, to: i.to, detail: "moved next to its file" });
        } else if (i.type === "repoint") {
          // Moved by hand together with its file: no move, only the front matter catches up.
          let after;
          const r = await this.vault.modify(i.note, "companion", (t) => ({ text: (after = pointAt(t, i.file)) }));
          await this.remember(i.note, r.version, after);
          done.repointed.push({ note: i.note, file: i.file, from_file: i.from_file });
          logs.push({ op: "move", file: i.file, note: i.note, detail: `already next to its file (moved by hand); now points at it instead of ${i.from_file}` });
        } else {
          const to = await this.freeName(i.note);
          await this.vault.move(i.note, to);
          done.renamed.push({ from: i.note, to });
          logs.push({ op: "rename", note: i.note, to, detail: "a regular note had a companion's name" });
        }
      } catch (e) {
        done.failed.push({ type: i.type, note: i.note, error: message(e) });
        logs.push({ op: i.type === "name_taken" ? "rename" : i.type, file: i.file, note: i.note, to: i.to, error: message(e) });
      }
    }
    await this.log.record(...logs);
    return done;
  }

  /** "Docs/plan.docx.comp.md" -> "Docs/plan.docx (note).md", then " (note) 2.md" and so on, the first that's free. */
  async freeName(note) {
    const stem = note.endsWith(SUFFIX) ? note.slice(0, -SUFFIX.length) : note.slice(0, -3);
    for (let n = 1; n <= 100; n++) {
      const to = `${stem} (note)${n === 1 ? "" : ` ${n}`}.md`;
      if (!(await this.vault.stat(to))) return to;
    }
    throw new UserError(`NO_FREE_NAME: no free name for '${note}'`);
  }

  /**
   * The whole run step: scan, do the routine items, scan again, and return
   * the new and stale items for the agent. While notes are still unread
   * (`pending`), no items are returned, because the list wouldn't be exact.
   */
  async next() {
    await this.log.prune();
    try {
      const r = await this.#next();
      await this.log.record({ op: "list", detail: listDetail(r) });
      return r;
    } catch (e) {
      await this.log.record({ op: "list", error: message(e) });
      throw e;
    }
  }

  async #next() {
    let s = await this.scan();
    if (s.pending) return { pending: s.pending, done: null, items: [] };
    let items = findWork(s.files, s.companions);
    let done = null;
    if (items.some((i) => i.type !== "new" && i.type !== "stale")) {
      done = await this.doRoutine(items);
      s = await this.scan();
      if (s.pending) return { pending: s.pending, done, items: [] };
      items = findWork(s.files, s.companions);
    }
    const sizes = new Map(s.files.map((f) => [f.path, f.size]));
    const agent = items
      .filter((i) => i.type === "new" || i.type === "stale")
      .map((i) => ({ type: i.type, file: i.file, etag: i.etag, size: sizes.get(i.file) ?? null }));
    const routineLeft = items.length - agent.length;
    return { pending: 0, done, items: agent, routine_left: routineLeft };
  }

  /**
   * The open item for `file`: { type: "new" | "stale", file, etag, note,
   * current (the note as read, for stale) }. Throws NOT_OPEN when the file
   * needs nothing from the agent right now.
   */
  async openItem(input) {
    const file = normalizePath(input);
    if (!needsCompanion(file)) throw new UserError(`NOT_OPEN: '${file}' gets no companion (search holds its text)`);
    const st = await this.vault.stat(file);
    if (!st) throw new UserError(`NOT_FOUND: '${file}' does not exist`);
    const note = companionPath(file);
    const current = await this.vault.readKey(note);
    if (!current) return { type: "new", file, etag: st.version, note, current: null };
    const c = companionInfo(note, current.content);
    const again = "call get_companion_work, which sorts it out first";
    if (!c) throw new UserError(`NOT_OPEN: a regular note holds the name '${note}'; ${again}`);
    const dir = note.includes("/") ? note.slice(0, note.lastIndexOf("/") + 1) : "";
    if (c.source !== file && dir + c.source !== file) throw new UserError(`NOT_OPEN: '${note}' is another file's companion; ${again}`);
    if (!c.orphan && c.source_etag === st.version) throw new UserError(`NOT_OPEN: the companion of '${file}' is up to date`);
    return { type: "stale", file, etag: st.version, note, current };
  }

  /** The bytes of an open item's file. */
  async readSource(input) {
    try {
      const f = await this.#readSource(input);
      await this.log.record({ op: "read", file: f.path, detail: `${f.type}: ${f.mimeType}, ${f.size} bytes` });
      return f;
    } catch (e) {
      await this.log.record({ op: "read", file: String(input ?? ""), error: message(e) });
      throw e;
    }
  }

  async #readSource(input) {
    const item = await this.openItem(input);
    const f = await this.vault.readBytes(item.file);
    if (f.size > MAX_FILE_BYTES) {
      throw new UserError(`TOO_LARGE: '${f.path}' is over ${MAX_FILE_BYTES / 1_000_000} MB; write its companion with text 'none' and say so`);
    }
    return { ...f, etag: f.version, type: item.type };
  }

  /** Writes an open item's companion from the agent's text. */
  async write(args) {
    try {
      const r = await this.#write(args);
      await this.log.record({ op: "write", file: r.file, note: r.note, detail: `${r.action} (text: ${r.text}, ${String(args.content).trim().length} characters)` });
      return r;
    } catch (e) {
      await this.log.record({ op: "write", file: String(args?.file ?? ""), error: message(e) });
      throw e;
    }
  }

  async #write({ file: input, etag, text, content }) {
    if (!TEXT_KINDS.includes(text)) throw new UserError(`INVALID_ARGUMENTS: text must be one of ${TEXT_KINDS.join(", ")}`);
    const body = String(content ?? "").trim();
    if (!body) throw new UserError("INVALID_ARGUMENTS: content is empty");
    if (body.length > MAX_CONTENT) throw new UserError(`INVALID_ARGUMENTS: content must be at most ${MAX_CONTENT} characters`);
    if (/^---\s*$/m.test(body.split("\n")[0])) throw new UserError("INVALID_ARGUMENTS: send the body only; the front matter is added for you");
    if (MY_NOTES.test(body)) throw new UserError("INVALID_ARGUMENTS: leave out '## My notes'; it is kept for you");
    if (text === "none" && !/^##\s+Why there is no text\s*$/im.test(body)) {
      throw new UserError("INVALID_ARGUMENTS: with text 'none', content needs a '## Why there is no text' section");
    }
    const item = await this.openItem(input);
    if (item.etag !== etag) throw new UserError(`CHANGED: '${item.file}' changed since you got it; call get_companion_work again`);
    const note = buildNote({
      file: item.file,
      etag: item.etag,
      text,
      content: body.replace(new RegExp(`^!\\[\\[${item.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\]\\s*\\n`), ""),
      myNotes: item.current ? myNotesSection(item.current.content) : "",
    });
    let put;
    try {
      put = await this.vault.writeIf(item.note, note, { etag: item.current?.version ?? null, reason: "companion" });
    } catch (e) {
      if (e instanceof Conflict) throw new UserError(`CHANGED: '${item.note}' changed while writing; call get_companion_work again`);
      throw e;
    }
    await this.remember(item.note, put.version, note);
    return { note: item.note, file: item.file, action: item.current ? "updated" : "created", text };
  }
}

/** One line on what a get_companion_work call found and did. */
function listDetail(r) {
  const d = r.done;
  const did = d ? [
    d.moved.length && `moved ${d.moved.length}`,
    d.repointed.length && `${d.repointed.length} already in place`,
    d.renamed.length && `renamed ${d.renamed.length}`,
    d.orphaned.length && `marked ${d.orphaned.length} orphan`,
    d.failed.length && `${d.failed.length} failed`,
  ].filter(Boolean) : [];
  const head = r.pending ? `still reading ${r.pending} note(s)` : `${r.items.length} to write`;
  const left = r.routine_left ? `, ${r.routine_left} routine left for the next call` : "";
  return `${head}${did.length ? `; ${did.join(", ")}` : ""}${left}`;
}

export { parseFrontMatter };
