// Companion notes: every vault file whose text the search index doesn't hold
// (PDF, image, audio, anything but .md/.txt/.canvas, see content-types.js
// isTextFile) gets a note next to it named after the file's full name
// plus ".comp.md" ("Scans/Report.pdf" -> "Scans/Report.pdf.comp.md"). The note
// holds the file's text or a description of it, so search and agents can use it.
//
// This file works out what needs doing, from a listing of the vault and the
// front matter of the companion notes. A companion is marked in its front
// matter:
//
//   companion: true
//   source: "[[Scans/Report.pdf]]"   the file it describes (full vault path)
//   source_etag: 0123abcd...         that file's etag when the note was written
//   orphan: false                    true once the file is gone (the note stays)
//   text: extracted                  extracted, described or none
//
// Only this Worker (obsidian-vault-companions) knows about companions; the
// core Workers treat them as ordinary notes.

import { isTextFile } from "../../src/content-types.js";

/** Whether a file gets a companion note: only files the search index holds by name alone. */
export const needsCompanion = (path) => !isTextFile(path);

/** Top-level `key: value` pairs of a note's YAML front matter, or null. Lists and nesting are skipped. */
export function parseFrontMatter(text) {
  if (typeof text !== "string" || !/^---\r?\n/.test(text)) return null;
  const lines = text.slice(0, 8192).split(/\r?\n/); // front matter is at the top; don't split a long note
  const out = {};
  for (let i = 1; i < lines.length && i < 200; i++) {
    const line = lines[i];
    if (line === "---" || line === "...") return out;
    const m = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!m) continue;
    let v = m[2].replace(/[ \t]+#.*$/, "");
    if (/^"(.*)"$/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    else if (/^'(.*)'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    out[m[1]] = v;
  }
  return null; // never closed: not front matter
}

const truthy = (v) => typeof v === "string" && /^(true|yes)$/i.test(v.trim());

/** "[[Folder/File.pdf|alias]]", "Folder/File.pdf" -> "Folder/File.pdf". */
export function linkTarget(v) {
  if (typeof v !== "string") return "";
  let t = v.trim();
  const m = /^!?\[\[([^\]]*)\]\]$/.exec(t);
  if (m) t = m[1].split("|")[0].split("#")[0];
  return t.trim().replace(/^\/+/, "");
}

/** The companion fields of a note, or null if it isn't one. */
export function companionInfo(path, text) {
  if (!isCompanionName(path)) return null;
  const fm = parseFrontMatter(text);
  if (!fm || !truthy(fm.companion)) return null;
  return {
    source: linkTarget(fm.source) || sourceByName(path),
    source_etag: (fm.source_etag ?? "").trim(),
    orphan: truthy(fm.orphan),
  };
}

export const SUFFIX = ".comp.md";
export const companionPath = (file) => `${file}${SUFFIX}`;

const hasExtension = (path) => /\.[^./]+$/.test(path);

/** "Scan.pdf.comp.md" -> "Scan.pdf". */
const sourceByName = (path) => path.slice(0, -SUFFIX.length);

/** Whether a path has a companion's name: "<file>.comp.md", where <file> would need a companion. */
export const isCompanionName = (path) => {
  if (!path.endsWith(SUFFIX)) return false;
  const file = path.slice(0, -SUFFIX.length);
  const name = file.slice(file.lastIndexOf("/") + 1);
  return hasExtension(name) && !name.startsWith(".") && needsCompanion(file);
};

/**
 * Notes that might be companions, from a listing of the vault, so only those
 * are ever read. A companion has one name, "<file>.comp.md". A note named any
 * other way is not a companion, even with `companion: true`.
 */
export const candidateNotes = (paths) => paths.filter(isCompanionName);

const ORDER = ["move", "repoint", "name_taken", "stale", "new", "orphan"];

/**
 * The companion work. `files`: [{ path, etag }] (every
 * visible file); `companions`: [{ path, source, source_etag, orphan }].
 * Item types, in the order an agent should do them:
 * - move: a companion is at the wrong path (its file was renamed or moved, or
 *   its front matter names another file). Move the note to `to`.
 * - repoint: a companion already has its file's name, "<file>.comp.md", but
 *   its front matter names another file (`from_file`) that is gone or has its
 *   own companion: both were moved (or copied) together by hand. The note
 *   stays where it is; only its `source` and embed are pointed at `file`.
 * - name_taken: a regular (non-companion) note holds the companion's name.
 * - stale: the file changed since the note was written (or came back after
 *   being marked orphan).
 * - new: a file with no companion.
 * - orphan: a companion whose file is gone and that isn't marked yet.
 */
export function findWork(files, rows) {
  const etags = new Map(files.map((f) => [f.path, f.etag]));
  // Obsidian writes short links ("[[Scan.pdf]]"): a source that isn't a vault path is looked up next to the note.
  const companions = rows.map((c) => {
    const src = c.source || c.path.slice(0, -3);
    const dir = c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/") + 1) : "";
    const near = dir + src;
    const source = etags.has(src) ? src : etags.has(near) || !src.includes("/") ? near : src;
    return { ...c, source };
  });
  const byPath = new Map(companions.map((c) => [c.path, c]));
  const items = [];
  const claimed = new Set(); // files whose companion is being moved into place
  const orphans = [];

  // The note's own name says which file it belongs to. When that file exists and the front matter names
  // another one that is gone (or already has its own companion), the two were moved or copied together by
  // hand: the note is in place, only its front matter is behind.
  const repointed = new Map(); // file -> its companion that only needs its front matter fixed
  for (const c of companions) {
    const own = sourceByName(c.path);
    if (own === c.source || !etags.has(c.path) || !etags.has(own)) continue;
    const srcHasOwn = etags.has(c.source) && byPath.get(companionPath(c.source))?.source === c.source;
    if (etags.has(c.source) && !srcHasOwn) continue; // the file it names needs it more: a move (below)
    repointed.set(own, c);
    claimed.add(own);
    items.push({ type: "repoint", note: c.path, file: own, etag: etags.get(own), from_file: c.source, stale: c.orphan || c.source_etag !== etags.get(own) });
  }

  for (const c of companions) {
    if (!etags.has(c.path)) continue; // row outlived its note; the next reconcile drops it
    if (repointed.get(sourceByName(c.path)) === c) continue;
    const src = c.source;
    const want = companionPath(src);
    if (etags.has(src) && !needsCompanion(src)) continue; // a text file needs no companion: left alone
    if (etags.has(src)) {
      if (c.path === want) continue; // handled with its file below
      const holder = byPath.get(want);
      if (holder && holder.source === src) continue; // the right note exists too; this one is a duplicate, left alone
      if (repointed.has(src)) continue; // the right note is there, about to point at it; this one is a duplicate
      claimed.add(src);
      items.push({ type: "move", note: c.path, to: want, file: src, etag: etags.get(src), stale: c.source_etag !== etags.get(src) });
    } else if (!c.orphan) {
      orphans.push(c);
    }
  }

  const fresh = [];
  for (const [path, etag] of etags) {
    if (!needsCompanion(path) || claimed.has(path)) continue;
    const note = companionPath(path);
    const c = byPath.get(note);
    if (c && c.source === path) {
      if (c.orphan) items.push({ type: "stale", file: path, etag, note, reason: "the file is back; clear orphan" });
      else if (c.source_etag !== etag) items.push({ type: "stale", file: path, etag, note, note_etag: c.source_etag || null });
    } else if (c) {
      fresh.push({ type: "new", file: path, etag, note }); // the name holds another file's companion, moved away first
    } else if (etags.has(note)) {
      items.push({ type: "name_taken", file: path, etag, note });
    } else {
      fresh.push({ type: "new", file: path, etag, note });
    }
  }

  // A renamed or moved file shows up as an orphan plus a new file with the same etag.
  for (const c of orphans) {
    const match = c.source_etag ? fresh.filter((n) => n.etag === c.source_etag) : [];
    if (match.length === 1 && !items.some((i) => i.type === "move" && i.file === match[0].file)) {
      const n = match[0];
      fresh.splice(fresh.indexOf(n), 1);
      items.push({ type: "move", note: c.path, to: n.note, file: n.file, etag: n.etag, from_file: c.source, stale: false });
    } else {
      items.push({ type: "orphan", note: c.path, file: c.source });
    }
  }
  items.push(...fresh);

  const rank = (i) => ORDER.indexOf(i.type);
  const key = (i) => i.note ?? i.file;
  return items.sort((a, b) => rank(a) - rank(b) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
