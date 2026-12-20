// The companion Worker's own log: one row per operation it does, in the
// `logs` table of its own D1 database (COMPANIONS). The change log in the
// search index database (src/change-log.js) still gets every vault write with
// source "companion"; this log adds what that one can't show: each work list
// the agent asked for, each file it read, writes and routine fixes that
// failed, and why.
//
// Operations (`op`):
//   start   a start call (the agent asked for its instructions)
//   list    a get_companion_work call (what it found and did)
//   move    a companion moved next to its file (note -> to), or found already
//           next to it after a move by hand (no `to`; only its front matter changed)
//   rename  a regular note renamed out of a companion's way (note -> to)
//   orphan  a companion marked orphan (its file is gone)
//   read    read_companion_source (the agent read a file)
//   write   write_companion (detail: created or updated, and the text kind)
// A row with `error` is one that failed; the error says why.
//
// Logging never fails or blocks the work: a failed insert is only a warning.
// Rows older than RETENTION_DAYS are deleted on each get_companion_work call.
// The table creates itself on first use.

import { UserError } from "../../src/errors.js";

export const RETENTION_DAYS = 90;
export const OPS = ["start", "list", "move", "rename", "orphan", "read", "write"];

const SCHEMA = [
  // at: ISO time. file: the file a companion is for. note: the companion (or regular) note.
  // to: where a move or rename put the note. detail: what happened, in words. error: why it failed.
  "CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, at TEXT NOT NULL, op TEXT NOT NULL, " +
    "file TEXT, note TEXT, \"to\" TEXT, detail TEXT, error TEXT)",
  "CREATE INDEX IF NOT EXISTS logs_at ON logs (at)",
];

const COLUMNS = ["at", "op", "file", "note", "to", "detail", "error"];
const quoted = COLUMNS.map((c) => `"${c}"`).join(", ");
const INSERT = `INSERT INTO logs (${quoted}) VALUES (${COLUMNS.map((_, i) => `?${i + 1}`).join(", ")})`;

const missingTable = (e) => /no such table/i.test(e?.message ?? "");

export class CompanionLog {
  constructor(db, now = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  async ensureSchema() {
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
  }

  async #withSchema(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!missingTable(e)) throw e;
      await this.ensureSchema();
      return fn();
    }
  }

  #insert(row) {
    const r = { at: this.now().toISOString(), ...row };
    return this.db.prepare(INSERT).bind(...COLUMNS.map((k) => r[k] ?? null));
  }

  /**
   * Logs operations: [{ op, file?, note?, to?, detail?, error? }]. Never
   * throws, so a D1 problem can't fail the work it describes.
   */
  async record(...rows) {
    if (!rows.length) return;
    try {
      await this.#withSchema(async () => {
        for (let i = 0; i < rows.length; i += 50) await this.db.batch(rows.slice(i, i + 50).map((r) => this.#insert(r)));
      });
    } catch (e) {
      console.warn(`companion log: could not log ${rows.length} row(s): ${e?.message ?? e}`);
    }
  }

  /**
   * Logged operations, newest first. Filters: `op`, `path` (rows whose file,
   * note or new place contains it), `failed` (only rows with an error),
   * `since` and `until` (ISO times, inclusive), `before` (the `next` of an
   * earlier page), `limit`. When older matching rows were left out, `more`
   * is true and `next` is the `before` that fetches them.
   */
  async list({ op, path, failed, since, until, before, limit = 50 } = {}) {
    const where = [];
    const args = [];
    if (op) {
      where.push("op = ?");
      args.push(op);
    }
    if (path) {
      where.push("(instr(file, ?) > 0 OR instr(note, ?) > 0 OR instr(\"to\", ?) > 0)");
      args.push(path, path, path);
    }
    if (failed) where.push("error IS NOT NULL");
    if (since) {
      where.push("at >= ?");
      args.push(since);
    }
    if (until) {
      where.push("at <= ?");
      args.push(until);
    }
    if (before) {
      const i = before.lastIndexOf("~");
      const at = before.slice(0, i);
      where.push("(at < ? OR (at = ? AND id < ?))");
      args.push(at, at, Number(before.slice(i + 1)));
    }
    const sql = `SELECT id, ${quoted} FROM logs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`;
    let results;
    try {
      ({ results } = await this.db.prepare(sql).bind(...args, limit + 1).all());
    } catch (e) {
      if (!missingTable(e)) throw e;
      results = []; // nothing logged yet
    }
    const logs = results.slice(0, limit).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)));
    const more = results.length > limit;
    const last = logs.at(-1);
    return more ? { logs, more, next: `${last.at}~${last.id}` } : { logs, more };
  }

  /** Deletes rows older than `days`. Returns how many. Never throws. */
  async prune(days = RETENTION_DAYS) {
    const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString();
    try {
      const r = await this.db.prepare("DELETE FROM logs WHERE at < ?1").bind(cutoff).run();
      return r.meta?.changes ?? 0;
    } catch (e) {
      if (!missingTable(e)) console.warn(`companion log: could not delete old rows: ${e?.message ?? e}`);
      return 0;
    }
  }
}

/**
 * Checks filters for CompanionLog.list that come from a request (the
 * list_companion_logs tool, the log page): `op` from OPS, `failed` as a
 * boolean or "1"/"true", `since` and `until` as any date or time (made ISO),
 * `before` as a cursor, `limit` 1 to 500 (default 50). Throws UserError.
 */
export function logFilters({ op, path, failed, since, until, before, limit } = {}) {
  const blank = (v) => v === undefined || v === null || v === "";
  const time = (name, value) => {
    if (blank(value)) return undefined;
    const t = new Date(value);
    if (Number.isNaN(t.getTime())) throw new UserError(`INVALID_ARGUMENTS: ${name} must be a date or time, e.g. '2026-12-16' or '2026-12-16T08:00:00Z'`);
    return t.toISOString();
  };
  if (!blank(op) && !OPS.includes(op)) throw new UserError(`INVALID_ARGUMENTS: op must be one of ${OPS.join(", ")}`);
  if (!blank(before) && !/^\d{4}-\d\d-\d\dT[\d:.]+Z~\d+$/.test(String(before))) {
    throw new UserError("INVALID_ARGUMENTS: before must be the `next` value of an earlier page");
  }
  const n = blank(limit) ? 50 : Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new UserError("INVALID_ARGUMENTS: limit must be a whole number from 1 to 500");
  return {
    op: blank(op) ? undefined : op,
    path: blank(path) ? undefined : String(path).replace(/^\/+/, ""),
    failed: failed === true || failed === "1" || failed === "true",
    since: time("since", since),
    until: time("until", until),
    before: blank(before) ? undefined : String(before),
    limit: n,
  };
}
