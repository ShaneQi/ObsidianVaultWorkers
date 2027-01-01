// The vault: an R2 bucket that the Remotely Save plugin syncs to every device
// as plain files (no encryption). Compatibility rules, from the plugin's
// source (docs/step1-sync-test.md):
// - One object per file; the key is the vault path, no leading slash.
// - Devices see a server edit through LastModified + size, or through the
//   `mtime` custom metadata (seconds, as a string) when "Use Accurate MTime"
//   is on. Every write here sets `mtime` so edits order correctly in both.
// - Paths with a segment starting with "." are never synced. They are hidden
//   here, and `.history/` holds our copies of earlier versions.
// - `_remotely-save-metadata-on-remote.*` belongs to the plugin: hidden.
//
// This is the only module that calls the R2 binding. The MCP tools, the sync
// API, the web editor, upload links, the cron, the search index and the index
// log all go through a Vault, so every create, replace, move and delete keeps
// its .history/ copy, checks its etag, updates the search index and logs the
// change (change-log.js) in one place (#commit, move and #erase).
import { UserError } from "./errors.js";
import { contentType, isTextFile } from "./content-types.js";
import { isBadPath, safePath } from "./names.js";
import { LINKING_FILE, linkTerms, makeResolver, rewriteFile } from "./links.js";

export { contentType };

export const HISTORY_PREFIX = ".history/";
const PLUGIN_FILES = new Set(["_remotely-save-metadata-on-remote.json", "_remotely-save-metadata-on-remote.bin"]);
const MAX_PATH = 512;

export function normalizePath(input) {
  if (typeof input !== "string") throw new UserError("INVALID_ARGUMENTS: path must be a string");
  if (input.length > MAX_PATH) throw new UserError(`INVALID_ARGUMENTS: path is longer than ${MAX_PATH} characters`);
  if (/[\u0000-\u001f]/.test(input)) throw new UserError("INVALID_ARGUMENTS: path must not contain control characters");
  const parts = input.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) throw new UserError("INVALID_ARGUMENTS: path is empty");
  if (parts.includes("..")) throw new UserError("INVALID_ARGUMENTS: path must not contain '..'");
  return parts.join("/");
}

export const isHidden = (path) => PLUGIN_FILES.has(path) || path.split("/").some((p) => p.startsWith("."));

function visiblePath(input) {
  const path = normalizePath(input);
  if (isHidden(path)) {
    throw new UserError(`HIDDEN_PATH: '${path}' is not synced to devices (files and folders starting with '.' are never synced)`);
  }
  return path;
}

/**
 * Where a new file at `path` goes: the path itself, or, if some device could
 * not create that name (":" and the like), the same name with "-" for each bad
 * character. `renamed_from` is set when the name changed.
 */
export function newFilePath(path) {
  return isBadPath(path) ? { path: safePath(path), renamed_from: path } : { path, renamed_from: undefined };
}

export const RENAMED_NOTE = 'Renamed: names must not contain \\ : * ? " < > | or end in a dot or space, because some devices can\'t create them.';

export const folderPrefix = (input) => (input == null || input.trim() === "" || input.trim() === "/" ? "" : `${visiblePath(input)}/`);

const info = (o) => ({ path: o.key, size: o.size, modified: o.uploaded.toISOString(), version: o.etag });

// Link updates after a move: notes rewritten per move at most (the rest are
// reported), and notes read from R2 to look for links when there is no index.
const MAX_LINK_UPDATES = 100; // each is ~5 subrequests (read, backup, write, index, change log); a Worker gets 1,000
const MAX_LINK_SCAN = 300;

const bytes = (s) => (typeof s === "string" ? new TextEncoder().encode(s).length : s.byteLength);

/** The text to index for `content` written at `path`, or null for a file indexed by name only. */
const indexText = (path, content) =>
  typeof content === "string" ? content : isTextFile(path) ? new TextDecoder().decode(content) : null;

/** Whether `b` looks like an R2 bucket binding (for the Workers' config checks). */
export const isBucket = (b) => Boolean(b) && typeof b.get === "function";

/**
 * An etag condition that failed. `etag` is the file's current etag, or null
 * when it doesn't exist; the sync API answers 412 with it.
 */
export class Conflict extends UserError {
  constructor(path, etag, when = "since you read it") {
    super(etag === null ? `NOT_FOUND: '${path}' no longer exists` : `CHANGED: '${path}' changed ${when}. Read it again.`);
    this.etag = etag;
  }
}

// Files the Workers keep for themselves: keys under .vault-mcp/. Only these
// take the internal read and write, which skip .history/ and the index.
const INTERNAL_PREFIX = ".vault-mcp/";
const isInternal = (path) => path.startsWith(INTERNAL_PREFIX);

/** Every visible object. Skips hidden top-level folders (.history/, .obsidian/) without listing them. */
async function listVisibleObjects(bucket) {
  const out = [];
  const walk = async (prefix, delimiter) => {
    let cursor;
    do {
      const res = await bucket.list({ prefix, delimiter, cursor, limit: 1000 });
      for (const o of res.objects) if (!o.key.endsWith("/") && !isHidden(o.key)) out.push(o);
      for (const p of res.delimitedPrefixes ?? []) if (!isHidden(p.slice(0, -1))) await walk(p, undefined);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
  };
  await walk("", "/");
  return out;
}

export class Vault {
  #bucket;

  /**
   * `index`: an optional SearchIndex, updated after every change made here.
   * `changes`: an optional ChangeLog (change-log.js), labelled with the
   * caller's entry point, that gets one row per change made here.
   */
  constructor(bucket, now = () => new Date(), index = null, changes = null) {
    this.#bucket = bucket;
    this.now = now;
    this.index = index;
    this.changes = changes;
  }

  /**
   * Updates the search index after a change. Never fails the change itself:
   * the next cron reconcile fixes a missed update.
   */
  async reindex(fn) {
    if (!this.index) return;
    try {
      await fn(this.index);
    } catch (e) {
      console.warn(`search index update failed (the next reconcile fixes it): ${e?.message ?? e}`);
    }
  }

  /** Logs a change made here. Never fails the change itself (ChangeLog.record doesn't throw). */
  async logChange(change) {
    if (this.changes) await this.changes.record({ at: this.now().toISOString(), ...change });
  }

  /** Seconds, as a string, as Remotely Save stores `mtime`: `mtime` if given, else now. */
  stamp(mtime) {
    return mtime ?? (this.now().getTime() / 1000).toString();
  }

  /** Custom metadata for a write: `mtime` (default now) and `ctime` kept from the old file, else the mtime. */
  meta(ctime, mtime) {
    const secs = this.stamp(mtime);
    return { mtime: secs, ctime: ctime ?? secs };
  }

  /** Every visible file in the vault (search index, name fix, link updates). */
  async listAll() {
    return (await listVisibleObjects(this.#bucket)).map(info);
  }

  /**
   * Every synced file for the sync API's manifest: path, etag, size and the
   * device mtime (seconds), falling back to the upload time.
   */
  async manifest() {
    const files = [];
    let cursor;
    do {
      const res = await this.#bucket.list({ cursor, include: ["customMetadata"], limit: 1000 });
      for (const o of res.objects) {
        if (o.key.endsWith("/") || isHidden(o.key)) continue;
        const mtime = Number(o.customMetadata?.mtime);
        files.push({ path: o.key, etag: o.etag, size: o.size, mtime: Number.isFinite(mtime) ? mtime : o.uploaded.getTime() / 1000 });
      }
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return files;
  }

  /**
   * The file stored at exactly `key` (a key from a listing or an already
   * checked path), or null if there is none or the key is hidden. `as`:
   * "text" or "bytes". `mtime` is the stored device mtime, else the upload time,
   * in seconds, as a string.
   */
  async readKey(key, as = "text") {
    if (typeof key !== "string" || !key || isHidden(key)) return null;
    const o = await this.#bucket.get(key);
    if (!o) return null;
    return {
      ...info(o),
      mtime: o.customMetadata?.mtime ?? String(o.uploaded.getTime() / 1000),
      content: as === "bytes" ? new Uint8Array(await o.arrayBuffer()) : await o.text(),
    };
  }

  /**
   * An internal file (a key under .vault-mcp/), or null.
   * `ctime` comes back so a rewrite can keep it.
   */
  async readInternal(path) {
    if (!isInternal(path)) throw new Error(`not an internal file: ${path}`);
    const o = await this.#bucket.get(path);
    return o ? { content: await o.text(), etag: o.etag, ctime: o.customMetadata?.ctime } : null;
  }

  /**
   * Writes an internal file straight to R2: no .history/ copy and no index
   * update. `etag`: the version
   * to replace, or null to create (the path must be free). Null when that
   * condition fails.
   */
  async writeInternal(path, content, { etag = null, mtime, ctime, contentType: type } = {}) {
    if (!isInternal(path)) throw new Error(`not an internal file: ${path}`);
    const put = await this.#bucket.put(path, content, {
      ...(type ? { httpMetadata: { contentType: type } } : {}),
      customMetadata: this.meta(ctime, mtime),
      onlyIf: etag === null ? new Headers({ "If-None-Match": "*" }) : { etagMatches: etag },
    });
    return put ? info(put) : null;
  }

  /** Files (and immediate subfolders unless recursive) under a folder. */
  async list(folder, recursive = false) {
    const prefix = folderPrefix(folder);
    const files = [];
    const folders = new Set();
    let cursor;
    do {
      const res = await this.#bucket.list({ prefix, cursor, delimiter: recursive ? undefined : "/", limit: 1000 });
      for (const o of res.objects) if (!isHidden(o.key) && !o.key.endsWith("/")) files.push(info(o));
      for (const p of res.delimitedPrefixes ?? []) if (!isHidden(p.slice(0, -1))) folders.add(p);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return { files, folders: [...folders].sort() };
  }

  async read(input) {
    const path = visiblePath(input);
    const o = await this.#bucket.get(path);
    if (!o) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    return { ...info(o), content: await o.text() };
  }

  /** Info about a file, or null if there is none. */
  async stat(input) {
    const o = await this.#bucket.head(visiblePath(input));
    return o ? info(o) : null;
  }

  /** The raw bytes of any file, with its info and stored content type. */
  async readBytes(input) {
    const path = visiblePath(input);
    const o = await this.#bucket.get(path);
    if (!o) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    return { ...info(o), mimeType: contentType(path), bytes: new Uint8Array(await o.arrayBuffer()) };
  }

  /** Copies the current object to .history/ before it changes. Returns the copy's id (as list_note_versions gives it). */
  async backup(o, body, reason) {
    const stamp = `${this.now().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}`;
    await this.#bucket.put(`${HISTORY_PREFIX}${o.key}/${stamp}`, body, {
      httpMetadata: o.httpMetadata,
      customMetadata: { ...o.customMetadata, reason, version: o.etag },
    });
    return stamp;
  }

  /**
   * The one place a file is created or replaced: keeps `current` (if any) in
   * .history/ labelled `reason` (`old`: its bytes or text), puts `content` on
   * the etag condition (no current file: the path must still be free) and
   * updates the search index and the change log. Null when the condition
   * failed because someone wrote meanwhile.
   */
  async #commit(path, content, current, { reason, old, mtime, httpMetadata, text } = {}) {
    const history = current ? await this.backup(current, old, reason) : null;
    const put = await this.#bucket.put(path, content, {
      httpMetadata: httpMetadata ?? { contentType: contentType(path) },
      customMetadata: this.meta(current?.customMetadata?.ctime, mtime),
      onlyIf: current ? { etagMatches: current.etag } : new Headers({ "If-None-Match": "*" }),
    });
    if (!put) return null;
    await this.reindex((ix) => ix.upsert(info(put), text !== undefined ? text : indexText(path, content)));
    await this.logChange({
      op: current ? "update" : "create", path, old_etag: current?.etag, new_etag: put.etag, size: put.size, reason, history,
    });
    return put;
  }

  /**
   * Creates or replaces a file. Replacing needs the `version` from a read, so
   * a change Claude has not seen is never overwritten. `content` is text or
   * bytes (Uint8Array, for write_file).
   */
  async write(input, content, version, dryRun = false) {
    let path = visiblePath(input);
    let current = await this.#bucket.get(path);
    let renamed;
    if (!current && isBadPath(path)) {
      ({ path, renamed_from: renamed } = newFilePath(path));
      current = await this.#bucket.get(path);
    }
    const named = renamed ? { renamed_from: renamed, note: RENAMED_NOTE } : {};
    if (current) {
      if (!version) throw new UserError(`EXISTS: '${path}' already exists. Read it first and pass its version to replace it.`);
      if (version !== current.etag) throw new UserError(`CHANGED: '${path}' changed since version ${version}. Read it again.`);
    } else if (version) {
      throw new UserError(`NOT_FOUND: '${path}' no longer exists`);
    }
    if (dryRun) {
      return { dry_run: true, path, action: current ? "replace" : "create", size_before: current?.size ?? null, size_after: bytes(content), ...named };
    }
    const put = await this.#commit(path, content, current, { reason: "write", old: current && (await current.arrayBuffer()) });
    if (!put) throw new UserError(`CHANGED: '${path}' changed while writing. Read it again.`);
    return { ...info(put), action: current ? "replaced" : "created", ...named };
  }

  /**
   * Creates or replaces a file on an etag condition (the sync API and upload
   * links): `etag` is the version the caller last saw, or null to create (the
   * path must be free). Throws Conflict, with the current etag, when the
   * condition fails. `mtime` (seconds, as a string) is the device's
   * modification time, default now; `reason` labels the .history/ copy.
   * Returns the file's info, `mtime` as a number and whether it was created.
   */
  async writeIf(input, content, { etag = null, mtime, reason = "write" } = {}) {
    const path = visiblePath(input);
    const current = await this.#bucket.get(path);
    if (etag === null ? current : current?.etag !== etag) throw new Conflict(path, current?.etag ?? null);
    const secs = this.stamp(mtime);
    const put = await this.#commit(path, content, current, { reason, mtime: secs, old: current && (await current.arrayBuffer()) });
    if (!put) throw new Conflict(path, (await this.#bucket.head(path))?.etag ?? null, "while writing");
    return { ...info(put), mtime: Number(secs), created: !current };
  }

  /**
   * Creates a file whose name some devices can't create (":" from a Mac, for
   * example) under a safe name instead: "-" for each bad character, then
   * " 2", " 3"… if that is taken. Returns the file's info, `renamed_from`
   * and `mtime` as a number; NO_FREE_NAME when 100 names are taken.
   */
  async createSafe(input, content, { mtime } = {}) {
    const path = visiblePath(input);
    const safe = safePath(path);
    const dot = safe.lastIndexOf(".");
    const [stem, ext] = dot > safe.lastIndexOf("/") + 1 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
    const secs = this.stamp(mtime);
    for (let n = 1; n <= 100; n++) {
      const target = n === 1 ? safe : `${stem} ${n}${ext}`;
      const put = await this.#commit(target, content, null, { mtime: secs, reason: "safe-name" });
      if (put) return { ...info(put), renamed_from: path, mtime: Number(secs) }; // else taken: try the next number
    }
    throw new UserError(`NO_FREE_NAME: '${safe}' and 99 numbered names are taken`);
  }

  /** Read-modify-write with a conditional put, retried if the file changes meanwhile. */
  async modify(input, reason, fn, dryRun = false) {
    const path = visiblePath(input);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.#bucket.get(path);
      if (!current) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
      const before = await current.text();
      const { text: after, detail } = fn(before);
      if (dryRun) return { dry_run: true, path, size_before: current.size, size_after: bytes(after), ...detail };
      if (after === before) return { ...info(current), unchanged: true, ...detail };
      const put = await this.#commit(path, after, current, {
        reason,
        old: before,
        httpMetadata: current.httpMetadata ?? { contentType: contentType(path) },
        text: after,
      });
      if (put) return { ...info(put), ...detail };
    }
    throw new UserError(`CHANGED: '${path}' kept changing while writing; try again`);
  }

  append(input, text) {
    return this.modify(input, "append", (cur) => ({
      text: cur === "" ? text : `${cur}${cur.endsWith("\n") ? "" : "\n"}${text}`,
    }));
  }

  /** Replaces the one occurrence of `find` (or every one, with `all`). */
  replace(input, find, replacement, all = false, dryRun = false) {
    if (find === "") throw new UserError("INVALID_ARGUMENTS: find must not be empty");
    return this.modify(
      input,
      "replace",
      (cur) => {
        const count = cur.split(find).length - 1;
        if (count === 0) throw new UserError("NO_MATCH: the text to replace was not found; read the note again");
        if (count > 1 && !all) {
          throw new UserError(`AMBIGUOUS: the text to replace appears ${count} times; include surrounding text or set all=true`);
        }
        return { text: all ? cur.split(find).join(replacement) : cur.replace(find, () => replacement), detail: { replaced: all ? count : 1 } };
      },
      dryRun,
    );
  }

  /**
   * Moves or renames a file. With `updateLinks` (the default), links to it in
   * other notes and canvases are rewritten to the new path, in the style they
   * were written in, as Obsidian does; and the moved note's own relative
   * Markdown links are re-aimed from its new folder.
   *
   * The bytes stay the same, so the file keeps its etag (R2's etag is the
   * content's MD5). The sync plugin relies on that to recognise the move and
   * rename its own copy instead of downloading the file again.
   *
   * `etag`: move only that version, else Conflict (the sync API). `mtime`
   * (seconds, as a string): the device's modification time, default now. A
   * file that changes while it is being moved stays where it is (Conflict).
   */
  async move(fromInput, toInput, dryRun = false, { updateLinks = true, etag, mtime } = {}) {
    const from = visiblePath(fromInput);
    const { path: to, renamed_from: renamed } = newFilePath(visiblePath(toInput));
    const named = renamed ? { renamed_from: renamed, note: RENAMED_NOTE } : {};
    if (from === to) throw new UserError("INVALID_ARGUMENTS: from and to are the same");
    const src = await this.#bucket.get(from);
    if (etag !== undefined && src?.etag !== etag) throw new Conflict(from, src?.etag ?? null);
    if (!src) throw new UserError(`NOT_FOUND: '${from}' does not exist`);
    if (await this.#bucket.head(to)) throw new UserError(`EXISTS: '${to}' already exists`);
    const plan = updateLinks ? await this.linkPlan(from, to) : null;
    if (dryRun) {
      const out = { dry_run: true, from, to, size: src.size, ...named };
      if (plan) {
        const would = [];
        for (const p of plan.candidates) {
          const o = await this.#bucket.get(p);
          const r = o ? rewriteFile(p, await o.text(), plan.opts(p)) : { count: 0 };
          if (r.count) would.push({ path: p, links: r.count });
        }
        out.links_to_update = would;
        Object.assign(out, plan.note);
      }
      return out;
    }
    const body = await src.arrayBuffer();
    const put = await this.#bucket.put(to, body, {
      httpMetadata: src.httpMetadata,
      customMetadata: this.meta(src.customMetadata?.ctime, mtime),
      onlyIf: new Headers({ "If-None-Match": "*" }),
    });
    if (!put) throw new UserError(`EXISTS: '${to}' already exists`);
    const history = await this.backup(src, body, "move");
    // As in #erase: R2's delete takes no etag condition, so look once more.
    const latest = await this.#bucket.head(from);
    if (latest?.etag !== src.etag) {
      // Undo the copy, unless someone already changed that too.
      if ((await this.#bucket.head(to))?.etag === put.etag) await this.#bucket.delete(to);
      throw new Conflict(from, latest?.etag ?? null, "while moving");
    }
    await this.#bucket.delete(from);
    await this.reindex(async (ix) => {
      await ix.remove(from);
      await ix.upsert(info(put), isTextFile(to) ? new TextDecoder().decode(body) : null);
    });
    await this.logChange({ op: "move", path: from, new_path: to, old_etag: src.etag, new_etag: put.etag, size: put.size, reason: "move", history });
    let result = { ...info(put), from, ...named };
    if (!plan) return result;

    const updated = [];
    const failed = [];
    const rewriteOne = async (p, opts) => {
      try {
        let links = 0;
        const r = await this.modify(p, "links", (text) => {
          const out = rewriteFile(p, text, opts);
          links = out.count;
          return { text: out.text };
        });
        if (!r.unchanged) {
          updated.push({ path: p, links });
          if (p === to) result = { ...result, size: r.size, modified: r.modified, version: r.version };
        }
      } catch (e) {
        failed.push({ path: p, error: e?.message ?? String(e) });
      }
    };
    if (LINKING_FILE.test(to)) await rewriteOne(to, plan.opts(to, from));
    const todo = plan.candidates.slice(0, MAX_LINK_UPDATES);
    for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map((p) => rewriteOne(p, plan.opts(p))));
    result.links_updated = updated;
    if (failed.length) result.links_failed = failed;
    if (plan.candidates.length > todo.length) result.links_not_checked = plan.candidates.slice(todo.length);
    return { ...result, ...plan.note };
  }

  /**
   * What a move needs for link updates: the notes that may link to `from`
   * (from the search index when it covers the vault, else the most recently
   * changed notes) and resolvers over the vault before and after.
   */
  async linkPlan(from, to) {
    const files = await this.listAll();
    const paths = files.map((f) => f.path);
    const before = makeResolver(paths);
    const after = makeResolver([...paths.filter((p) => p !== from), to]);
    const opts = (notePath, oldPath = notePath) => ({ notePath, oldPath, from, to, before, after });
    let candidates;
    const note = {};
    const status = this.index ? await this.index.status().catch(() => null) : null;
    if (status?.built) {
      const known = new Set(paths);
      candidates = (await this.index.pathsMentioning(linkTerms(from))).filter((p) => p !== from && known.has(p));
    } else {
      const linking = files.filter((f) => LINKING_FILE.test(f.path) && f.path !== from);
      candidates = linking
        .sort((a, b) => b.modified.localeCompare(a.modified))
        .slice(0, MAX_LINK_SCAN)
        .map((f) => f.path);
      if (linking.length > MAX_LINK_SCAN) {
        note.links_note = `No search index yet: only the ${MAX_LINK_SCAN} most recently changed of ${linking.length} notes were checked for links`;
      }
    }
    return { candidates: candidates.sort(), opts, note };
  }

  /**
   * The one place a file is deleted: keeps `current` in .history/, labelled
   * `reason`, deletes it and updates the index. R2's delete takes no etag
   * condition, so the etag is checked once more right before the delete (a
   * head, after the .history/ copy); a change in the moment between that check
   * and the delete is the only window left. Then logs the change.
   */
  async #erase(path, current, reason) {
    const history = await this.backup(current, await current.arrayBuffer(), reason);
    const latest = await this.#bucket.head(path);
    if (latest?.etag !== current.etag) throw new Conflict(path, latest?.etag ?? null, "while deleting");
    await this.#bucket.delete(path);
    await this.reindex((ix) => ix.remove(path));
    await this.logChange({ op: "delete", path, old_etag: current.etag, size: current.size, reason, history });
  }

  /** Deletes a file (delete_note). With `version`, only if the file still has it. */
  async delete(input, version, dryRun = false) {
    const path = visiblePath(input);
    if (!version) throw new UserError("INVALID_ARGUMENTS: version is required");
    const current = await this.#bucket.get(path);
    if (!current) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    if (version !== current.etag) throw new UserError(`CHANGED: '${path}' changed since version ${version}. Read it again.`);
    if (dryRun) return { dry_run: true, path, size: current.size };
    await this.#erase(path, current, "delete");
    return { path, deleted: true };
  }

  /**
   * Deletes a file only if it still has `etag` (the sync API). Throws
   * Conflict, with the current etag or null, when it doesn't.
   */
  async deleteIf(input, etag, { reason = "delete" } = {}) {
    const path = visiblePath(input);
    const current = await this.#bucket.get(path);
    if (!current || current.etag !== etag) throw new Conflict(path, current?.etag ?? null);
    await this.#erase(path, current, reason);
    return { path, deleted: true };
  }

  /** Earlier versions saved before each change made here, newest first. */
  async versions(input) {
    const path = visiblePath(input);
    const prefix = `${HISTORY_PREFIX}${path}/`;
    const out = [];
    let cursor;
    do {
      const res = await this.#bucket.list({ prefix, cursor, include: ["customMetadata"], limit: 1000 });
      for (const o of res.objects) {
        out.push({ id: o.key.slice(prefix.length), saved: o.uploaded.toISOString(), size: o.size, reason: o.customMetadata?.reason ?? null });
      }
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    // Ids made in the same millisecond tie on time; the upload time breaks the tie.
    return out.sort((a, b) => b.saved.localeCompare(a.saved) || b.id.localeCompare(a.id));
  }

  async versionObject(input, id) {
    const path = visiblePath(input);
    if (typeof id !== "string" || !/^[0-9TZ-]+-[0-9a-f]{4}$/.test(id)) throw new UserError("INVALID_ARGUMENTS: id must come from list_note_versions");
    const o = await this.#bucket.get(`${HISTORY_PREFIX}${path}/${id}`);
    if (!o) throw new UserError(`NOT_FOUND: version '${id}' of '${path}' does not exist`);
    return { path, o };
  }

  async readVersion(input, id) {
    const { path, o } = await this.versionObject(input, id);
    return { path, id, content: await o.text() };
  }

  /**
   * Puts an earlier version back (the current file is saved first). Copies the
   * saved bytes unchanged, so images, PDFs and other binary files survive.
   */
  async restore(input, id, dryRun = false) {
    const { path, o } = await this.versionObject(input, id);
    const current = await this.#bucket.get(path);
    if (dryRun) return { dry_run: true, path, id, size_before: current?.size ?? null, size_after: o.size };
    const body = await o.arrayBuffer();
    const put = await this.#commit(path, body, current, {
      reason: "restore",
      old: current && (await current.arrayBuffer()),
      httpMetadata: o.httpMetadata?.contentType ? o.httpMetadata : { contentType: contentType(path) },
    });
    if (!put) throw new UserError(`CHANGED: '${path}' changed while restoring. Try again.`);
    return { ...info(put), restored: id };
  }

  /**
   * Search, case-insensitive substring match on names and text. Uses the D1
   * index once it has covered the whole vault; until then (or without the
   * binding) scans the `maxScan` most recently changed notes in R2.
   */
  async search(query, folder, limit = 20, maxScan = 200) {
    if (!query.trim()) throw new UserError("INVALID_ARGUMENTS: query must not be empty");
    const prefix = folderPrefix(folder);
    const status = this.index ? await this.index.status() : null;
    if (status?.built) {
      const results = await this.index.search(query, prefix, limit);
      return {
        results,
        source: "index",
        index: { files: status.files, synced: status.synced, pending: status.pending },
      };
    }
    return this.scan(query, folder, limit, maxScan);
  }

  /** Search without the index: reads at most `maxScan` notes, newest first. */
  async scan(query, folder, limit = 20, maxScan = 200) {
    const q = query.trim().toLowerCase();
    const { files } = await this.list(folder, true);
    const results = [];
    for (const f of files) if (f.path.toLowerCase().includes(q)) results.push({ path: f.path, match: "name" });
    const notes = files
      .filter((f) => f.path.endsWith(".md"))
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .slice(0, maxScan);
    for (let i = 0; i < notes.length && results.length < limit; i += 25) {
      const batch = await Promise.all(
        notes.slice(i, i + 25).map(async (f) => ({ path: f.path, text: (await (await this.#bucket.get(f.path))?.text()) ?? "" })),
      );
      for (const { path, text } of batch) {
        const at = text.toLowerCase().indexOf(q);
        if (at < 0 || results.some((r) => r.path === path)) continue;
        const snippet = text.slice(Math.max(0, at - 80), at + q.length + 80).replace(/\s+/g, " ").trim();
        results.push({ path, match: "content", snippet });
      }
    }
    const total = files.filter((f) => f.path.endsWith(".md")).length;
    return { results: results.slice(0, limit), source: "scan", notes_searched: notes.length, notes_total: total };
  }
}
