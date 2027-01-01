# ObsidianVaultWorkers

A free cloud home for an Obsidian vault on Cloudflare: the vault lives in an R2 bucket,
and one codebase deploys four Workers that read and write it, all behind Cloudflare Access:

| Worker | Hostname | For |
|---|---|---|
| `obsidian-vault-mcp` | obsidian-vault-mcp.shaneqi.com | An MCP server for Claude (`/mcp`); follows [MCPGuideline](https://github.com/ShaneQi/MCPGuideline) |
| `obsidian-vault-sync` | obsidian-vault-sync.shaneqi.com | The sync API (`/sync/*`) for the [ObsidianVaultSync](https://github.com/ShaneQi/ObsidianVaultSync) plugin on each device, plus the hourly search index cron |
| `obsidian-vault-web` | obsidian-vault-web.shaneqi.com | A browser editor for the vault, with file uploads ([web/README.md](web/README.md)) |
| `obsidian-vault-companions` | obsidian-vault-companions.shaneqi.com | A small MCP server for the agent that writes companion notes, and a page with its log (see "Companion notes" below) |

All four write through the same code: etag checks (no blind overwrites), a copy of the
old version in `.history/`, an immediate update of the D1 search index, and a row in the
change log (see "Change log" below).
The free [Remotely Save](https://github.com/remotely-save/remotely-save) plugin also
works against the bucket, without merging (see "Remotely Save" below).

MCP tools:

- **Read tools:** `list_notes`, `read_note`, `search_notes`, `list_note_versions`, `read_note_version`,
  `reindex_search` (one search index batch; works with writes off), `read_file` (any file up to
  25 MB: images come back as an MCP image, other files as an embedded resource blob),
  `list_changes` (the change log, see below)
- **Write tools** (only with `ALLOW_WRITES=true`): `write_note`, `append_note`,
  `replace_in_note`, `move_note`, `delete_note`, `restore_note_version`, `write_file` (any file
  up to 25 MB from base64), `create_upload_link` (a one-time link for uploading one file up
  to 50 MB over plain HTTP, see below)

### Links on rename

`move_note` (and Rename in the web editor) updates links to the moved file, as Obsidian
does ([`src/links.js`](src/links.js)): `[[wikilinks]]`, `![[embeds]]` and Markdown links
`[text](path.md)` in notes (front matter included, code blocks skipped), and file cards and
text cards in `.canvas` files. Each link keeps its style: a link by name stays a name (or
becomes a path if the new name is shared by another file), a path stays a path, a relative
link stays relative, and `#heading`, `^block` and `|alias` are kept. The moved note's own
relative Markdown links are re-aimed from its new folder. Links are resolved the same way
the web editor's preview resolves them.

The notes to check come from the search index (notes whose text contains the file's name);
before the index is built, the 300 most recently changed notes are read instead. Each
changed note is written like any other edit (conditional put, old text in `.history/` with
reason `links`), up to 100 notes per move; the result lists them in `links_updated`, and
`links_failed` / `links_not_checked` say what's left. `dry_run` lists what would change, and
`update_links: false` moves the file only.

### Upload links

`create_upload_link` returns `https://<this server>/upload/<token>`. The token is signed
(HMAC-SHA256, [`src/upload-links.js`](src/upload-links.js)) and names one vault path, the
version it may replace (or none: the path must not exist), and an expiry (15 minutes by
default, at most 60). This Worker serves `/upload/<token>` without Access sign-in
([`src/upload-route.js`](src/upload-route.js)) and stores the body with the same sync-API
write as the plugin, with `If-None-Match: *` or `If-Match`, so each link works once. An agent
with a shell runs `curl --fail-with-body -T file '<url>'`; a person opens the link and gets an
upload page. Up to 50 MB.

The signing key is made by the Worker on first use and kept in the bucket at
`.vault-mcp/upload-link-key` (a dot path: never synced, hidden from every tool). Setting the
secret `LINK_SECRET` (32+ characters) overrides it; deleting the object rotates it and voids
every open link.

Setup (once): Zero Trust > Access > Applications, add a self-hosted application for
`obsidian-vault-mcp.shaneqi.com/upload/*` with one policy whose action is **Bypass** (include:
Everyone). Access uses the most specific path, so `/mcp` stays behind sign-in; the Worker only
accepts a valid token on `/upload/`.

### Change log

Every create, update, delete and move of a vault file gets one row in the D1 table `changes`
(same database as the search index, [`src/change-log.js`](src/change-log.js)). Reads are not
logged, and the log is never written into the vault or R2.

| Column | |
|---|---|
| `id` | Row number; breaks ties between rows with the same `at` |
| `at` | ISO time (UTC) |
| `source` | Where the change came from (see below) |
| `op` | `create`, `update`, `delete` or `move` |
| `path`, `new_path` | The file; for a move, where it was and where it went |
| `old_etag`, `new_etag` | The version before and after (none before a create, none after a delete) |
| `size` | Bytes after the change, or of the deleted file |
| `reason` | The `.history/` label: `write`, `append`, `replace`, `links`, `restore`, `move`, `delete`, `sync`, `sync-delete`, `safe-name`, `companion` (none for `external`) |
| `history` | The id of the `.history/` copy kept before the change (none for a create): pass it with `path` to `read_note_version` or `restore_note_version` |

#### How it works

1. **A write goes through `Vault`** ([`src/vault.js`](src/vault.js)), the only module that
   calls R2. After the conditional put or delete succeeds, `Vault` updates the search index
   and then logs the row, in three places: `#commit` (every create and replace; it's an
   `update` if the file existed before, else a `create`), `move` (one `move` row with both
   paths) and `#erase` (every delete). A failed write logs nothing.
2. **Each Worker names itself.** `Vault` gets a `ChangeLog` labelled with the entry point
   that created it, so `source` is:

   | `source` | Change made by |
   |---|---|
   | `mcp` | An MCP tool (`/mcp` on the MCP Worker) |
   | `plugin` | The ObsidianVaultSync plugin (`/sync/*` on the sync Worker) |
   | `web` | The web editor (`/api/*` on the web Worker) |
   | `upload` | A one-time upload link (`/upload/<token>` on the MCP Worker) |
   | `cron` | The hourly rename of file names some devices can't create |
   | `companion` | The companion Worker writing, moving or marking a companion note |
   | `external` | Something outside the Workers (next step) |

   The plugin and the editor share `src/sync.js`, but each runs on its own Worker, which
   passes in its own label, so they never get mixed up.
3. **Changes made outside the Workers** (Remotely Save, an upload in the R2 dashboard) are
   found by the search index's reconcile, which compares an R2 listing with the index (the
   index is what the Workers last saw). Files new or with a different etag are logged as
   `create` or `update`, files gone from R2 as `delete`, all with `source` `external`. This
   runs on every reconcile: the hourly cron, `reindex_search`, and the plugin's and the
   editor's rebuild. So an outside change is logged within the hour, and its `at` is when it
   was found, not when it was made. Two guards:
   - Nothing is logged until one reconcile has covered the whole vault, so the first index
     build doesn't log every file as created.
   - A change a Worker already logged (same path and etag) is skipped. That covers a write
     whose index update failed and a write that lands while a reconcile runs.

   A run that logs any outside changes prints how many to the Worker's console
   (`npx wrangler tail`). An outside move shows up as a delete and a create.
4. **Reading it.** `list_changes` (MCP, read-only, works with writes off) and the web
   editor's Change log page (⋯ menu, through `GET /api/changes`) read the same rows, newest
   first. Filters: `path` (either side of a move), `folder`, `source`, `op`, `since`/`until`
   (any date or time), `limit` (default 50, at most 500). When more rows match, the answer
   has `more: true` and a `next` cursor; pass it as `before` for the next page. The web page
   groups rows by day, filters by source, kind and file or folder, and its Before button opens
   the version history at the row's `history` copy, so a deleted note can be brought back from
   the log.
5. **Retention:** the hourly cron deletes rows older than 90 days, after its reconcile.
6. **It never gets in the way of a write.** Logging happens after the write has succeeded, and
   a failed insert only prints a warning. Without the `SEARCH` binding there is no log:
   writes still work, and `list_changes` and the page say so (`NO_CHANGE_LOG`).

**Setup:** none. Like the search tables, the table creates itself on first use (no migration
to run). Unlike the search tables, it can't be rebuilt from R2, so don't drop it when you
rebuild the index.

### Companion notes

Every file whose text the search index doesn't hold (anything but `.md`, `.txt` and `.canvas`:
PDF, image, audio, Word...) gets a companion note next to it, named after the file's full name
plus `.comp.md` (`Scans/Report.pdf` -> `Scans/Report.pdf.comp.md`), holding the file's text or a
description, so search can find it. That is the only name a companion has: a note named any other
way is not a companion, even with `companion: true`. This is the job of its own Worker, `obsidian-vault-companions`
([`companions/`](companions/)), not of the MCP, sync or web Workers. The MCP only tells its
users, in its instructions and in `list_notes`, `search_notes` and `read_file`, that a file may
have a companion with its text.

- A companion is marked in its front matter: `companion: true`, `source: "[[Scans/Report.pdf]]"`
  (full vault path), `source_etag:` (the file's etag when the note was written), `orphan:` and
  `text:` (`extracted`, `described` or `none`). Under it come `![[Scans/Report.pdf]]`, the
  text, and any `## My notes` section, which is the user's and is always kept.
- The agent that writes them connects to this Worker's `/mcp` and gets these tools and nothing
  else: `start` (call it first: it returns the whole run's instructions, so the agent's own
  prompt can be just "call start"), `get_companion_work` (the files that need a companion now, each with its step, and how
  to write one), `read_companion_source` (the bytes of one of those files) and
  `write_companion` (the body of one companion). It can't list, read or change anything else
  in the vault. The Worker writes the note itself: the path, the front matter, the embed line
  and the `## My notes` section it keeps. How to write a companion lives in the code
  ([`companions/src/tools.js`](companions/src/tools.js)), not in a vault note.
- Each `get_companion_work` call lists the bucket (path + etag) and reads only the `.comp.md`
  notes that changed since the last call (`candidateNotes` in
  [`companions/src/work.js`](companions/src/work.js)). What it has read is kept in the Worker's
  own D1 database `obsidian-vault-companions` (table `notes`, created on first use; deleting it
  only costs one slower call). Until every such note has been read (at most 300 a call), it
  returns no items and says how many are left.
- It sorts the work into **move** (a companion at the wrong path: its file was renamed or moved,
  found by the same etag, or its front matter names another file), **repoint** (the companion
  already has its file's name but its front matter names another file that is gone or has its
  own companion: the two were moved or copied together by hand, so only `source` and the embed
  change, logged as a `move` without an error), **name_taken** (a regular
  note already holds the name), **stale** (the file changed, or came back after being marked
  orphan), **new** (no companion) and **orphan** (the file is gone). Moves, renaming a regular
  note out of the way (`X (note).md`), repoints and orphan marks need no judgement, so the Worker does them
  itself (up to 30 a call) and reports them under `done`; only **new** and **stale** go to the agent.
- Every write goes through `src/vault.js`, so it gets a `.history/` copy, a search index update
  and a change log row with source `companion`, which takes the place of a run log note.
- The Worker also logs every operation in its own D1 database (table `logs`, created on first
  use, rows kept 90 days and pruned on each `get_companion_work` call;
  [`companions/src/log.js`](companions/src/log.js)): each `start`, each work list (`list`), `move`, `rename`,
  `orphan` mark, file read (`read`) and companion write (`write`), with the error when one
  failed. Read it with `list_companion_logs` (filters: `op`, `path`, `failed`,
  `since`, `until`, paging with `before`), or on the log page at the Worker's own address
  (`/`, data from `GET /api/logs` with the same filters).
- The search index used to keep a `companions` table for the old `list_companion_work` tool.
  Nothing uses it now; delete it by hand once (D1 console of `obsidian-vault-index`):
  `DROP TABLE IF EXISTS companions; DELETE FROM meta WHERE key = 'companions_version';`

**Setup:** `obsidian-vault-companions` runs on obsidian-vault-companions.shaneqi.com behind the
oauth-manager Access app, with `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` set on it. The first deploy creates its D1 database.
The agent (the nightly companion scheduled task) connects to
`https://obsidian-vault-companions.shaneqi.com/mcp`, and only to that; its prompt needs only "Call the start tool and follow it."

## How it works

```
Obsidian (Mac, iPhone, ...) --ObsidianVaultSync plugin--> obsidian-vault-sync  /sync/*  --+
Browser ------------------------------------------------> obsidian-vault-web   /api/*   --+--> R2 bucket "obsidian-kb"
Claude -------------------------------------------------> obsidian-vault-mcp   /mcp     --+         |
                                                                                    |               | hourly cron
                                                                                    +---------------+--> D1 "obsidian-vault-index"
                                                                                       every write      (FTS5 trigram)
```

- The bucket holds the vault as plain files, one object per file, keyed by vault path.
  Nothing is encrypted, so the Workers can read the notes.
- The Workers talk to R2 through a binding: no keys, no outbound calls.
- **Edits reach devices** on their next sync. Every write sets `mtime` (seconds) and
  keeps `ctime` metadata, which both the plugin and Remotely Save read.
  Notes and their metadata carry no writer mark (a deliberate exception to the
  guideline's "mark what you wrote"); `.history/` records each change's reason.
- **No blind overwrites.** `write_note` (for an existing note) and `delete_note` need the
  `version` (R2 etag) from `read_note` and refuse if the note changed since; `append_note` and
  `replace_in_note` re-read and write conditionally.
- **Names every device can create.** Obsidian refuses `\ / :` in file names everywhere
  and Windows also `* ? " < > |` and a trailing dot or space, but macOS and iOS allow them
  on disk, so such a file syncs up from one device and fails on the others. A new file
  with such a name is saved under a safe one instead (`-` for each bad character, so
  `W:EGFR.pdf` becomes `W-EGFR.pdf`): by `write_note`, `write_file`, `create_upload_link`
  and `move_note` targets (the result has `renamed_from`), and by `PUT /sync/file` with
  `If-None-Match: *`, which the web editor and older plugins use (it adds " 2", " 3"… if the
  safe name is taken, and returns the `path` it used). An older plugin then sees its old
  name gone from the server and downloads the new one. Existing files with bad names can
  still be edited in place, and the sync Worker's hourly cron renames them (up to 50 a
  run, files before notes, through `move_note`'s code, so links follow and the old version
  stays in `.history/`), each rename logged to the change log as `cron`. The plugin (0.1.5+)
  renames such files on the device before it uploads them.
- **Every change is undoable.** Before any change the old file is copied to
  `.history/<path>/<time>-<id>`. Sync skips paths that start with `.`, so these copies
  stay on the server; `list_note_versions` and the web editor's History show them.
- **One door to R2.** Every Worker reads and writes the bucket through `Vault`
  ([`src/vault.js`](src/vault.js)), so the etag check, the `.history/` copy, the index update
  and the change log row happen the same way whatever made the change.
- **Every change is logged** in the D1 `changes` table: who made it, when, and which
  `.history/` copy it replaced (see "Change log" above). Changes that bypass the Workers are
  logged within the hour by the cron.
- **Concurrent edits merge.** When a device and the server both changed a note, the
  plugin merges them line by line on the device (3-way, against the last synced text);
  edits to the same line stay side by side inside conflict markers. The web editor
  merges the same way when its save finds a newer version.
- **Search covers the whole vault** through a D1 full-text index (SQLite FTS5 with the
  trigram tokenizer: case-insensitive substring matches, works for Chinese and other
  text without spaces). Writes made here update it at once. Sync uploads and deletes
  through `/sync/*` do too. An hourly cron run (on the `obsidian-vault-sync` Worker)
  lists the bucket (skipping `.history/` and other hidden folders without listing
  them), compares each file's etag with the index, and re-reads only files that
  changed, so edits that bypass the Workers (Remotely Save, dashboard uploads) and any
  failed index update reach search within the hour. A run
  reads at most 200 changed files; a bigger backlog (the first build) continues on the
  next runs, and until one run has covered every file, search falls back to scanning
  the 200 most recent notes in R2. A failed index update never fails a write; if it
  failed because a table is missing (a deploy added one and nothing has created it yet),
  the Worker creates the schema and tries once more.
- **Reindex now:** call the `reindex_search` tool. Each call runs one 200-file batch and
  answers `indexed`, `removed`, `pending` and `done`; Claude repeats it until `done`, so a
  full rebuild takes minutes instead of hours of cron runs, and every call stays inside
  the free plan's limits. The same batch is `POST /sync/reindex` on the sync Worker (the
  plugin's "Rebuild server search index" command, for service tokens) and "Rebuild search
  index" in the web editor's menu.
- Stateful: the bucket holds the vault; the D1 search index can be rebuilt from it at any
  time (delete its tables, the next cron run rebuilds them). The `changes` table in the same
  database can't be rebuilt, so leave it in place.

## Running it

### 1. Bucket

Cloudflare dashboard > R2: create the bucket (`obsidian-kb`). Devices sync through the
sync Worker (section "Sync API" below), so they need no R2 keys.

### 2. MCP Worker

1. `npx wrangler login && npx wrangler deploy` (or push to `main`, see CI below).
   The first deploy creates the D1 database `obsidian-vault-index` (wrangler 4.45+
   provisions it by name; or create it first with `npx wrangler d1 create
   obsidian-vault-index`). The Workers create the tables on first use.
2. Workers > `obsidian-vault-mcp` > Settings > Domains & Routes: add a custom domain,
   e.g. `obsidian-vault-mcp.shaneqi.com`. `workers.dev` and preview URLs stay off.
3. Zero Trust > Access > Applications: add a self-hosted application for that
   hostname (same policy as the other MCP servers, e.g. "Cloudflare account members").
   Copy its **AUD tag**.
4. Workers > `obsidian-vault-mcp` > Settings > Variables and Secrets: set the variables
   in the table below. Deploys keep them (`keep_bindings`).
5. Optional, for tappable links in the Claude app: set `WEB_URL` here by hand (it is not in
   `wrangler.toml`, so a changed address needs no deploy), and add
   `obsidian-vault-web.shaneqi.com/open` to an Access application with a **Bypass** policy
   (here the existing "Bypass" app), so a tap opens Obsidian
   without an Access sign-in first. See [web/README.md](web/README.md#open-in-obsidian-links-open).

| Variable | Default | Meaning |
|---|---|---|
| `CF_ACCESS_TEAM_DOMAIN` | (required) | `myteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | (required) | The Access application's AUD tag (comma-separated for several) |
| `ALLOW_WRITES` | `false` | `true` turns the write tools on; otherwise they answer `WRITES_DISABLED` (`dry_run` still works) |
| `OBSIDIAN_VAULT` | unset | Vault name as shown in Obsidian; adds `url` links that open each note in the Obsidian app |
| `WEB_URL` | unset | The web editor's address, e.g. `https://obsidian-vault-web.shaneqi.com`. With it, `url` fields are https links to the editor's `/open` page (tappable in the Claude app), which forwards to `obsidian://open?...`; without it they are the `obsidian://` links themselves |

The bindings (`VAULT` → R2 `obsidian-kb`, `SEARCH` → D1 `obsidian-vault-index`) are in
`wrangler.toml`. The hourly cron trigger (`0 * * * *`) is in `wrangler.sync.toml`; the
MCP Worker's `crons = []` removes the trigger it used to have.

The sync and web Workers are set up in "Sync API" below and in [web/README.md](web/README.md).

### 3. Connect Claude

- claude.ai / Desktop / mobile: Settings > Connectors > Add custom connector >
  `https://<host>/mcp`, then sign in through Access.
- Claude Code: `claude mcp add --transport http obsidian https://<host>/mcp`.

Verify:

```sh
curl https://<host>/health          # ok
curl -X POST https://<host>/mcp     # stopped by Access
```

## Authentication

Cloudflare Access decides who gets in. The Worker verifies the Access JWT itself on
every `/mcp` request with the shared [`src/access.js`](src/access.js) (byte-identical
to MoinMoinMCP and OFCloudMCP): RS256 only, `kid` from
`https://<team>/cdn-cgi/access/certs`, `iss`, `aud`, `exp`/`nbf` with 60 s leeway.
Missing settings answer `500`; no or bad token answers `401` and logs
`access denied: …`. `/`, `/health` and `/healthz` are open and reveal nothing.

`CF_ACCESS_TEAM_DOMAIN` is under Zero Trust > Settings > Custom Pages (team domain);
`CF_ACCESS_AUD` is on the Access application's Overview tab.

## Endpoints

| Path | Auth | |
|---|---|---|
| `POST /mcp` | Access | MCP, stateless Streamable HTTP, JSON responses |
| `GET/PUT /upload/<token>` | the signed token (Access Bypass) | One-time file upload (see "Upload links") |
| `GET /health`, `/healthz`, `/` | none | `ok` / a one-line description |

## Sync API (ObsidianVaultSync plugin, `obsidian-vault-sync` Worker)

The [ObsidianVaultSync](https://github.com/ShaneQi/ObsidianVaultSync) plugin replaces
Remotely Save: it merges concurrent edits (3-way merge on the device) instead of keeping
the newer file. The `obsidian-vault-sync` Worker ([`src/sync-worker.js`](src/sync-worker.js),
[`src/sync.js`](src/sync.js)), on its own hostname, only lists, reads and
writes with etag conditions, so no change is overwritten unseen. Sync writes keep
Remotely Save's `mtime`/`ctime` metadata, copy the old version to `.history/`
(reason `sync` or `sync-delete`), so `list_note_versions` covers them too, and log a
`plugin` row in the change log.

| Path | Auth | |
|---|---|---|
| `GET /sync/manifest` | Access service token | Every synced file: path, etag, size, mtime |
| `GET /sync/file?path=` | same | File bytes; `ETag` and `X-Mtime` headers |
| `PUT /sync/file?path=` | same | Write with `If-Match: <etag>` or `If-None-Match: *` (create); optional `X-Mtime` (seconds). `412` + current etag if the file changed. A create whose name has `\ : * ? " < > \|` is saved under a safe name and answers `path` and `renamed_from` |
| `DELETE /sync/file?path=` | same | Delete with `If-Match: <etag>`; `412` if it changed |
| `POST /sync/move` | same | Move inside the bucket: `{"from","to"}` with `If-Match: <etag of from>`; optional `X-Mtime`. `412` + current etag if the file changed, `409` if `to` is taken; nothing changes in either case |
| `POST /sync/reindex` | same | One search index rebuild batch (the plugin's "Rebuild server search index"); JSON `indexed`, `pending`, `done` |
| `GET /health` | none | `ok` |

**Moves don't transfer contents again.** A file keeps its etag when it moves, because the
etag is the MD5 of its bytes. Both directions build on that:

- *Moved on a device:* the plugin finds that a file it knew is gone and a new one has the
  same contents, and calls `POST /sync/move`. The Worker moves the object, keeps a copy in
  `.history/` under the old path (reason `move`) and logs one `move` row with source
  `plugin`. Links in other notes are not touched: Obsidian updated them on the device, and
  those edits sync by themselves.
- *Moved by `move_note`, the web editor, the companion Worker or the hourly name fix, or on
  another device:* these all move inside the bucket (`Vault.move`). A device sees in the
  manifest that a path is gone and a new path has the same etag, and renames its own copy.
  If the move also changed the file (its own relative links, or a companion's front matter),
  the etag is new and the device downloads it.

Older plugins ignore `/sync/move` and keep syncing a move as an upload plus a delete. Newer
plugins do the same when the Worker doesn't have the route yet.

Setup:

1. Zero Trust > Access > Service credentials > **Service Tokens**: create one per device
   (for example `obsidian-mac`, `obsidian-iphone`). Copy the Client ID and Secret.
2. Workers > `obsidian-vault-sync` > Settings > Domains & Routes: add a custom domain,
   for example `obsidian-vault-sync.shaneqi.com`.
3. Zero Trust > Access > Applications: an application on that hostname (for example the
   "Service tokens" app, with the hostname as a destination) with a policy whose action
   is **Service Auth** and that includes those service tokens.
4. On `obsidian-vault-sync`, set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` (that app's AUD).
   Check: `https://<hostname>/health` says `ok`.
5. Install the plugin with BRAT (`ShaneQi/ObsidianVaultSync`) and put the hostname,
   Client ID and Secret in its settings on each device.

There is no on/off variable: to stop sync, remove the Worker's domain or its Access app.

`/sync/*` refuses people's sign-ins (`403`): only a JWT that Access issued for a
service token (no `email`, a `common_name`) gets in. `ALLOW_WRITES` does not apply to
sync; it gates only the MCP write tools.

## Workers in this repo

One codebase (`src/`), four Workers, each with its own config, all deployed by
[`deploy.yml`](.github/workflows/deploy.yml). They bind the same R2 bucket and D1 index and
share the vault code, so every write from any of them gets the same etag check,
`.history/` backup, search index update and change log row.

| Worker | Config | Entry | Serves | Auth |
|---|---|---|---|---|
| `obsidian-vault-mcp` | `wrangler.toml` | `src/index.js` | `/mcp` on obsidian-vault-mcp.shaneqi.com (custom domain) | Access, people (app oauth-manager) |
| `obsidian-vault-sync` | `wrangler.sync.toml` | `src/sync-worker.js` | `/sync/*` on its own hostname (e.g. obsidian-vault-sync.shaneqi.com), plus the hourly index cron | Access service tokens ("Service tokens" app) |
| `obsidian-vault-web` | `web/wrangler.toml` | `web/src/index.js` | the web editor on its own hostname (e.g. obsidian-vault-web.shaneqi.com) | Access, people (app oauth-manager) |
| `obsidian-vault-companions` | `companions/wrangler.toml` | `companions/src/index.js` | `/mcp` for the companion agent and its log page `/` on obsidian-vault-companions.shaneqi.com (custom domain) | Access, people (app oauth-manager) |

Variables (set in the dashboard; deploys keep them):

| Worker | Variables |
|---|---|
| `obsidian-vault-mcp` | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` (oauth-manager), `ALLOW_WRITES`, `OBSIDIAN_VAULT`, `WEB_URL` (both optional); `LINK_SECRET` (optional secret for upload links) |
| `obsidian-vault-sync` | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` ("Service tokens" app) |
| `obsidian-vault-companions` | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` (oauth-manager) |
| `obsidian-vault-web` | `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` (oauth-manager), `VAULT_NAME`, `ATTACHMENT_FOLDER` (both optional) |

Search index rebuild on demand, one 200-file batch per call, in every Worker: the
`reindex_search` MCP tool, `POST /sync/reindex` (the plugin's "Rebuild server search
index" command) and "Rebuild search index" in the editor's ⋯ menu.

The editor's page and setup are in [web/README.md](web/README.md). Its API
([`src/web-api.js`](src/web-api.js)) is the `/sync/*` API unchanged plus
`GET /web/search?q=`, `POST /web/move` (`{"from","to"}`, updates links; `"updateLinks": false` to skip), `GET /web/notes-meta?after=` (note properties for Bases views), `GET /web/changes` (the change log, same filters as `list_changes`), `GET /web/versions?path=`,
`GET /web/version?path=&id=` and `POST /web/reindex`, run inside the editor Worker. The root package stays
dependency-free; the editor's browser libraries live in `web/package.json`.

## Data notes from real use

(Also in the MCP `instructions`.)

- Paths are vault-relative with the extension: `Daily/2026-12-14.md`.
- Keep YAML front matter, `[[wikilinks]]` and `#tags`; `move_note` updates links to the moved file.
- New names with `\ / : * ? " < > |` are saved with `-` instead; the result's `renamed_from`
  says so.
- `list_changes` shows what changed, when and from where; a row's `history` id goes to
  `read_note_version` or `restore_note_version`.
- Give the user the `url` fields as links (https `/open` links when `WEB_URL` is set).
- `search_notes`: every word of the query must appear in the path or text (substring,
  case-insensitive; `"quoted phrase"` for exact text); words of 3+ characters use the
  index and rank results by relevance, shorter words are checked with `LIKE`.
- Free-plan cost of the index at 1,000 notes: each cron run reads ~1,000 D1 rows and
  makes 1 + (top-level folders) R2 list calls, about 290 k rows/day (limit 5 M) and
  ~90 k list calls/month (Class A limit 1 M, shared with the plugin's manifest listing).
  Re-indexing a note writes a few rows (limit 100 k/day).

## Troubleshooting

| Message | Fix |
|---|---|
| `Server is missing its Cloudflare Access settings` | Set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` |
| `Server configuration error: ALLOW_WRITES must be true or false` | Fix the variable |
| `Server configuration error: the VAULT R2 bucket binding is missing` | Check `wrangler.toml` and the bucket name |
| `WRITES_DISABLED: …` | Set `ALLOW_WRITES=true` |
| `CHANGED: '…' changed since version …` | The note changed (a device synced); read it again |
| `INVALID_ARGUMENTS: version is required` (`delete_note`) | Read the note first and pass its `version` |
| `NO_CHANGE_LOG: …` | The Worker has no `SEARCH` D1 binding, where the change log lives; check its config |
| A change made with Remotely Save isn't in the change log yet | It's logged by the next reconcile (hourly, or run `reindex_search`); nothing is logged before the first full index build |
| `HIDDEN_PATH: …` | Paths starting with `.` aren't synced; pick another path |
| `search_notes` says "index not ready" | The cron hasn't covered every file yet (200 per run), or the `SEARCH` binding is missing; run `reindex_search`, or watch `npx wrangler tail obsidian-vault-sync` for `search index:` lines (Workers Logs are off, see below) |
| Plugin gets `404` on `/sync/*` | It still points at the MCP hostname; use the sync Worker's hostname |
| `/sync/*` answers `Sync needs an Access service token` | The plugin's Client ID/Secret are missing, or the Access app lacks a Service Auth policy |
| Edit not on the phone | It arrives on the phone's next sync |
| Plugin's "Rebuild server search index" says to update the Worker | The sync Worker predates `/sync/reindex`; redeploy it |
| A file shows up under another name (`W-EGFR.pdf` for `W:EGFR.pdf`) | Expected: names some devices can't create are renamed with `-` (on upload, or by the hourly cron, logged in the change log) |
| `url` fields are `obsidian://` links the Claude app won't tap | Set `WEB_URL` on `obsidian-vault-mcp` |
| A `/open` link asks for an Access sign-in first | Add `obsidian-vault-web.shaneqi.com/open` to an Access app with a Bypass policy |

## Continuous integration

Workers Logs are **off** in all three configs (`[observability] enabled = false`). Every deploy
applies that setting, so a dashboard toggle lasts only until the next push; to turn logs on,
change the configs. Live `wrangler tail` works either way.

`.github/workflows/test.yml` runs the tests on pull requests.
`.github/workflows/deploy.yml`: every push to `main` (except Markdown-only) runs
`npm test` and then deploys all four Workers (`wrangler deploy`, `-c wrangler.sync.toml`,
`web/` and `-c companions/wrangler.toml`). Repository secrets: `CLOUDFLARE_API_TOKEN`
("Edit Cloudflare Workers" template, plus **D1 Edit** if the database should be
created by a CI deploy) and `CLOUDFLARE_ACCOUNT_ID`.

## Maintainer notes

| File | What |
|---|---|
| `src/index.js` | MCP Worker: routes, `/health`, Access check, config check |
| `src/sync-worker.js` | Sync Worker: `/sync/*`, service-token check, cron (`scheduled`) |
| `src/access.js` | Shared Access JWT verification (keep identical to the other repos) |
| `src/mcp.js` | Stateless JSON-RPC: `initialize` (with instructions), `ping`, `tools/list`, `tools/call` |
| `src/tools.js` | Tool definitions, argument checks, `ALLOW_WRITES`, results, per-call log line |
| `src/vault.js` | The only module that calls R2: reads, etag-checked writes and deletes, `.history/` copies, index updates, change log rows, search (index or scan) |
| `src/sync.js` | Sync API for the ObsidianVaultSync plugin: HTTP mapping onto Vault (manifest, conditional file read/write/delete) |
| `src/search-index.js` | D1 schema, index updates, cron reconcile (logs `external` changes), FTS queries |
| `src/change-log.js` | `changes` table: one row per create, update, delete or move; `list_changes`; 90-day prune |
| `src/reindex.js` | One rebuild batch, shared by the cron, `reindex_search`, `/sync/reindex` and the editor |
| `companions/src/` | Companion Worker: `index.js` (routes, Access), `tools.js` (its MCP server and instructions), `runner.js` (the work), `work.js` (finding it), `cache.js` and `log.js` (its own D1 tables), `page.js` (the log page) |
| `src/content-types.js` | Content types and `isTextFile` (which files search holds as text, so need no companion) |
| `src/names.js` | Safe file names (`-` for characters some devices can't create) |
| `src/fix-names.js` | Hourly cron step that renames existing files with bad names |
| `src/links.js` | Link resolution and link updates on rename (shared with the web preview) |
| `src/note-meta.js` | Note properties, tags and links for Bases views |
| `src/upload-links.js`, `src/upload-route.js` | Signed one-time upload links and the `/upload/<token>` page |
| `src/web-api.js` | The editor's API (`/sync/*` plus `/web/*`) |
| `src/errors.js` | `UserError`: messages with a code prefix, shown to Claude |
| `scripts/r2-edit.mjs` | Edit the bucket over the S3 API (no packages) for sync tests |
| `test/` | `node --test`; in-memory R2 fake, D1 fake on `node:sqlite` (FTS5), Access JWT helper |

## Remotely Save

Before the plugin, devices synced with Remotely Save straight to R2, and it still works:
S3 mode, endpoint `https://<account-id>.r2.cloudflarestorage.com`, region `auto`, an R2
token with Object Read & Write, Path-Style URLs, **Use Accurate MTime: Enable**, no
encryption. Details: [docs/step1-sync-test.md](docs/step1-sync-test.md). Its limits:

- No merging: when a device and the server both changed a note, it keeps the newer whole
  file and drops the other, with no conflict file (the old copy is in `.history/` only if
  a Worker made the change).
- Its changes reach the change log only through the hourly reconcile, as `external`, without
  a `.history/` copy.
- Its default "abort if 50% of files change" protection stops syncs in a tiny vault.
- Accurate MTime costs one R2 read per file per sync (about 700 notes at 1-minute syncs
  reach the 10 M free reads a month).

Behaviour the Workers rely on (verified in its source, v0.5.25, and on a Mac and iPhone
in Dec 2026; recheck when upgrading it):

- Remote change detection: `LastModified` + size against its last-sync record;
  with Accurate MTime, a `HeadObject` per file reading `mtime`/`MTime` metadata
  (seconds; values ≥ 10¹² are read as milliseconds).
- Paths with any segment starting with `.` are skipped on both sides; `_` paths are
  skipped unless "sync underscore items" is on; `_remotely-save-metadata-on-remote.*`
  is its own.
- Free conflict handling keeps the newer (or larger) whole file; no merge.

## Development

```sh
npm test                 # node --test, no dependencies
npm run dev              # wrangler dev; put CF_ACCESS_* in .dev.vars
npx wrangler dev -c wrangler.sync.toml --test-scheduled   # then curl localhost:8787/__scheduled to run a reconcile
npx @modelcontextprotocol/inspector   # against http://localhost:8787/mcp
```
