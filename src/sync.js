// Sync API for the ObsidianVaultSync plugin (github.com/ShaneQi/ObsidianVaultSync).
// The plugin does the merging on the device; this side only lists, reads and
// writes files with etag conditions, so two devices can never overwrite each
// other's change unseen. The bucket layout is the same as for the MCP tools
// and Remotely Save: one plain object per vault path.
//
//   GET    /sync/manifest           every synced file: path, etag, size, mtime
//   GET    /sync/file?path=P        the file's bytes; ETag and X-Mtime headers
//   PUT    /sync/file?path=P        body = new bytes; needs If-Match: <etag>, or
//                                   If-None-Match: * to create; X-Mtime optional
//   DELETE /sync/file?path=P        needs If-Match: <etag>
//   POST   /sync/move               {"from": P, "to": Q}; needs If-Match: <etag of P>;
//                                   X-Mtime optional. Moves the file inside the bucket,
//                                   so a file moved on a device isn't uploaded again.
//
// A failed condition answers 412 with {"etag": <current etag or null>}; a move
// onto a taken path answers 409. Either way nothing changed, and the plugin
// falls back to an upload and a delete, as it does when this route is missing
// (a Worker older than the plugin). A device's move doesn't update links in
// other notes: Obsidian already did that on the device, and those edits sync
// by themselves.
// Every overwrite and delete first copies the old version to .history/, as
// MCP edits do, so list_note_versions covers sync changes too, and every
// change updates the D1 search index at once when there is one. All of it is
// done by Vault (vault.js), the same code the MCP tools use; this file only
// maps HTTP to it.
import { UserError } from "./errors.js";
import { Conflict, Vault, isHidden, normalizePath } from "./vault.js";
import { isBadPath } from "./names.js";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });

const unquote = (etag) => etag?.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1") || null;

/** mtime in seconds as Remotely Save writes it; falls back to now. */
function mtimeFrom(request, now) {
  const raw = request.headers.get("X-Mtime");
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? String(n) : String(now().getTime() / 1000);
}

function syncPath(url) {
  const path = normalizePath(url.searchParams.get("path") ?? "");
  if (isHidden(path)) throw new UserError(`HIDDEN_PATH: '${path}' is not synced`);
  return path;
}

const precondition = (etag) => json({ error: "CHANGED", etag }, 412);

/** `changes`: the caller's ChangeLog (labelled plugin, web or upload), or null. */
export async function handleSync(request, bucket, index = null, now = () => new Date(), changes = null) {
  const url = new URL(request.url);
  const vault = new Vault(bucket, now, index, changes);
  try {
    if (url.pathname === "/sync/manifest") {
      if (request.method !== "GET") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET" } });
      return json({ files: await vault.manifest(), server_time: now().toISOString() });
    }
    if (url.pathname === "/sync/move") {
      if (request.method !== "POST") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "POST" } });
      const etag = unquote(request.headers.get("If-Match"));
      if (!etag) return json({ error: "PRECONDITION_REQUIRED: send If-Match" }, 428);
      const body = await request.json().catch(() => null);
      if (typeof body?.from !== "string" || typeof body?.to !== "string") {
        throw new UserError("INVALID_ARGUMENTS: send {\"from\": path, \"to\": path}");
      }
      if (isBadPath(body.to)) throw new UserError(`BAD_NAME: some devices can't create '${body.to}'`);
      const mtime = mtimeFrom(request, now);
      const f = await vault.move(body.from, body.to, false, { updateLinks: false, etag, mtime });
      return json({ path: f.path, from: f.from, etag: f.version, size: f.size, mtime: Number(mtime) }, 200, { ETag: `"${f.version}"` });
    }
    if (url.pathname !== "/sync/file") return new Response("Not found\n", { status: 404 });
    const path = syncPath(url);

    if (request.method === "GET") {
      const f = await vault.readKey(path, "bytes");
      if (!f) return json({ error: "NOT_FOUND" }, 404);
      return new Response(f.content, {
        headers: {
          "Content-Type": "application/octet-stream",
          ETag: `"${f.version}"`,
          "X-Mtime": f.mtime,
        },
      });
    }

    if (request.method === "PUT") {
      const ifMatch = unquote(request.headers.get("If-Match"));
      const create = request.headers.get("If-None-Match")?.trim() === "*";
      if (!ifMatch && !create) return json({ error: "PRECONDITION_REQUIRED: send If-Match or If-None-Match: *" }, 428);
      const body = await request.arrayBuffer();
      const mtime = mtimeFrom(request, now);
      if (create && isBadPath(path)) {
        // A new file whose name some devices can't create (":" from a Mac, for
        // example) is stored under a safe name instead (Vault.createSafe). The
        // response's `path` and `renamed_from` say so. An older plugin that sent
        // it then sees its old name gone from the server on its next run, moves
        // its copy to the trash and downloads the new name, so every device ends
        // up with the safe name.
        const f = await vault.createSafe(path, body, { mtime });
        return json({ path: f.path, renamed_from: f.renamed_from, etag: f.version, size: f.size, mtime: f.mtime }, 201, { ETag: `"${f.version}"` });
      }
      const f = await vault.writeIf(path, body, { etag: create ? null : ifMatch, mtime, reason: "sync" });
      return json({ path, etag: f.version, size: f.size, mtime: f.mtime }, f.created ? 201 : 200, { ETag: `"${f.version}"` });
    }

    if (request.method === "DELETE") {
      const ifMatch = unquote(request.headers.get("If-Match"));
      if (!ifMatch) return json({ error: "PRECONDITION_REQUIRED: send If-Match" }, 428);
      await vault.deleteIf(path, ifMatch, { reason: "sync-delete" });
      return json({ path, deleted: true });
    }

    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, PUT, DELETE" } });
  } catch (e) {
    if (e instanceof Conflict) return precondition(e.etag);
    if (e instanceof UserError && /^(NO_FREE_NAME|EXISTS)/.test(e.message)) return json({ error: e.message }, 409);
    if (e instanceof UserError) return json({ error: e.message }, 400);
    throw e;
  }
}
