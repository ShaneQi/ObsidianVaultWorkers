import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/sync-worker.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { Vault } from "../src/vault.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

// What Access issues for a service token: no email, common_name = client id.
const SERVICE = await signToken({ email: undefined, common_name: "abc123.access", sub: "" });

const env = (extra = {}) => ({ ...ACCESS_ENV, VAULT: new FakeR2(), ...extra });

async function req(e, method, path, { body, headers = {}, token = SERVICE } = {}) {
  const res = await worker.fetch(
    new Request(`https://vault.example${path}`, {
      method,
      body,
      headers: { ...(token && { "Cf-Access-Jwt-Assertion": token }), ...headers },
    }),
    e,
  );
  const type = res.headers.get("Content-Type") ?? "";
  const data = type.startsWith("application/json") ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

const file = (p) => `/sync/file?path=${encodeURIComponent(p)}`;

test("sync needs a service token", async () => {
  assert.equal((await req(env(), "GET", "/sync/manifest", { token: TOKEN })).status, 403, "a person's sign-in is refused");
  assert.equal((await req(env(), "GET", "/sync/manifest", { token: null })).status, 401);
  assert.equal((await req(env(), "GET", "/sync/manifest")).status, 200);
});

test("manifest lists synced files with etag and mtime, hiding .history and plugin files", async () => {
  const e = env();
  await e.VAULT.put("Inbox.md", "hi", { customMetadata: { mtime: "1700000000.5" } });
  await e.VAULT.put("Daily/a.md", "x");
  await e.VAULT.put("Daily/", "");
  await e.VAULT.put(".history/Inbox.md/old", "old");
  await e.VAULT.put("_remotely-save-metadata-on-remote.json", "{}");
  const { data } = await req(e, "GET", "/sync/manifest");
  assert.deepEqual(data.files.map((f) => f.path).sort(), ["Daily/a.md", "Inbox.md"]);
  const inbox = data.files.find((f) => f.path === "Inbox.md");
  assert.equal(inbox.mtime, 1700000000.5);
  assert.equal(inbox.size, 2);
  assert.equal(inbox.etag, e.VAULT.meta("Inbox.md").etag);
});

test("create, read, conditional update and delete", async () => {
  const e = env();
  let r = await req(e, "PUT", file("Notes/n.md"), { body: "one", headers: { "If-None-Match": "*", "X-Mtime": "1700000001" } });
  assert.equal(r.status, 201);
  const v1 = r.data.etag;
  assert.equal(e.VAULT.meta("Notes/n.md").customMetadata.mtime, "1700000001");

  r = await req(e, "PUT", file("Notes/n.md"), { body: "again", headers: { "If-None-Match": "*" } });
  assert.equal(r.status, 412, "create refuses an existing file");
  assert.equal(r.data.etag, v1);

  r = await req(e, "GET", file("Notes/n.md"));
  assert.equal(r.status, 200);
  assert.equal(r.data, "one");
  assert.equal(r.headers.get("ETag"), `"${v1}"`);
  assert.equal(r.headers.get("X-Mtime"), "1700000001");

  r = await req(e, "PUT", file("Notes/n.md"), { body: "two", headers: { "If-Match": `"${v1}"` } });
  assert.equal(r.status, 200);
  const v2 = r.data.etag;
  assert.notEqual(v2, v1);
  assert.equal(e.VAULT.meta("Notes/n.md").customMetadata.ctime, "1700000001", "ctime kept");

  r = await req(e, "PUT", file("Notes/n.md"), { body: "stale", headers: { "If-Match": v1 } });
  assert.equal(r.status, 412, "stale etag refused");
  assert.equal(r.data.etag, v2);

  r = await req(e, "DELETE", file("Notes/n.md"), { headers: { "If-Match": v1 } });
  assert.equal(r.status, 412);
  r = await req(e, "DELETE", file("Notes/n.md"), { headers: { "If-Match": v2 } });
  assert.equal(r.status, 200);
  assert.equal(e.VAULT.meta("Notes/n.md"), undefined);

  const history = [...e.VAULT.objects.keys()].filter((k) => k.startsWith(".history/Notes/n.md/"));
  assert.equal(history.length, 2, "the update and the delete each kept the old version");
  const reasons = history.map((k) => e.VAULT.meta(k).customMetadata.reason).sort();
  assert.deepEqual(reasons, ["sync", "sync-delete"]);

  r = await req(e, "GET", file("Notes/n.md"));
  assert.equal(r.status, 404);
});

test("binary bodies round-trip unchanged", async () => {
  const e = env();
  const bytes = new Uint8Array([0, 255, 1, 128, 10, 13]);
  await req(e, "PUT", file("img.png"), { body: bytes, headers: { "If-None-Match": "*" } });
  const res = await worker.fetch(new Request(`https://vault.example${file("img.png")}`, { headers: { "Cf-Access-Jwt-Assertion": SERVICE } }), e);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test("writes without a condition, hidden paths and bad paths are refused", async () => {
  const e = env();
  assert.equal((await req(e, "PUT", file("a.md"), { body: "x" })).status, 428);
  assert.equal((await req(e, "DELETE", file("a.md"))).status, 428);
  assert.equal((await req(e, "PUT", file(".history/a.md/x"), { body: "x", headers: { "If-None-Match": "*" } })).status, 400);
  assert.equal((await req(e, "PUT", file(".obsidian/app.json"), { body: "x", headers: { "If-None-Match": "*" } })).status, 400);
  assert.equal((await req(e, "GET", file("../etc"))).status, 400);
  assert.equal((await req(e, "GET", "/sync/file")).status, 400);
  assert.equal((await req(e, "POST", file("a.md"))).status, 405);
  assert.equal((await req(e, "GET", "/sync/other")).status, 404);
});

test("an MCP-style write in between is caught by the etag", async () => {
  const e = env();
  const { data } = await req(e, "PUT", file("Inbox.md"), { body: "device", headers: { "If-None-Match": "*" } });
  await e.VAULT.device("Inbox.md", "device\nadded by Claude");
  const r = await req(e, "PUT", file("Inbox.md"), { body: "device edit", headers: { "If-Match": data.etag } });
  assert.equal(r.status, 412);
  assert.equal(r.data.etag, e.VAULT.meta("Inbox.md").etag);
});

test("sync writes and deletes update the search index at once", async () => {
  const { FakeD1 } = await import("./helpers/fake-d1.js");
  const { SearchIndex } = await import("../src/search-index.js");
  const e = env({ SEARCH: new FakeD1() });
  const index = new SearchIndex(e.SEARCH);
  await index.reconcile(new Vault(e.VAULT)); // empty vault: index ready
  const { data } = await req(e, "PUT", file("Zoo.md"), { body: "an okapi appears", headers: { "If-None-Match": "*" } });
  assert.deepEqual((await index.search("okapi", "", 10)).map((r) => r.path), ["Zoo.md"]);
  await req(e, "DELETE", file("Zoo.md"), { headers: { "If-Match": data.etag } });
  assert.deepEqual(await index.search("okapi", "", 10), []);
});

test("a new file with ':' in its name is stored under a safe name; edits to an existing one still work", async () => {
  const e = env();
  const put = (p, body, headers) => req(e, "PUT", file(p), { body, headers });
  let r = await put("Lab/W:EGFR.pdf", "pdf", { "If-None-Match": "*" });
  assert.equal(r.status, 201);
  assert.deepEqual([r.data.path, r.data.renamed_from], ["Lab/W-EGFR.pdf", "Lab/W:EGFR.pdf"]);
  r = await put("Lab/W*EGFR.pdf", "other", { "If-None-Match": "*" });
  assert.equal(r.data.path, "Lab/W-EGFR 2.pdf", "a taken safe name gets a number");
  assert.deepEqual([...e.VAULT.objects.keys()].sort(), ["Lab/W-EGFR 2.pdf", "Lab/W-EGFR.pdf"]);
  // A file that already has a bad name (synced before this rule) can still be replaced in place.
  const old = await e.VAULT.put("Old:name.md", "a");
  r = await put("Old:name.md", "b", { "If-Match": `"${old.etag}"` });
  assert.equal(r.status, 200);
  assert.equal(r.data.path, "Old:name.md");
});

const move = (e, from, to, etag, headers = {}) =>
  req(e, "POST", "/sync/move", { body: JSON.stringify({ from, to }), headers: { "Content-Type": "application/json", ...(etag && { "If-Match": `"${etag}"` }), ...headers } });

test("a device's move: same bytes and etag at the new path, old copy in .history/, one plugin move row", async () => {
  const { FakeD1 } = await import("./helpers/fake-d1.js");
  const { ChangeLog } = await import("../src/change-log.js");
  const { SearchIndex } = await import("../src/search-index.js");
  const e = env({ SEARCH: new FakeD1() });
  e.VAULT.contentEtags = true; // as real R2
  await new SearchIndex(e.SEARCH).reconcile(new Vault(e.VAULT));
  const { data } = await req(e, "PUT", file("A/okapi.md"), { body: "striped legs", headers: { "If-None-Match": "*", "X-Mtime": "1700000001" } });
  await req(e, "PUT", file("Index.md"), { body: "see [[A/okapi]]", headers: { "If-None-Match": "*" } });

  const r = await move(e, "A/okapi.md", "B/C/okapi.md", data.etag, { "X-Mtime": "1700000002.5" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: "B/C/okapi.md", from: "A/okapi.md", etag: data.etag, size: 12, mtime: 1700000002.5 });
  assert.equal(e.VAULT.meta("A/okapi.md"), undefined);
  assert.deepEqual(e.VAULT.meta("B/C/okapi.md").customMetadata, { mtime: "1700000002.5", ctime: "1700000001" });
  assert.equal([...e.VAULT.objects.keys()].filter((k) => k.startsWith(".history/A/okapi.md/")).length, 1);
  assert.equal(await (await e.VAULT.get("Index.md")).text(), "see [[A/okapi]]", "the device updates links, not the server");
  assert.deepEqual((await new SearchIndex(e.SEARCH).search("striped", "", 10)).map((x) => x.path), ["B/C/okapi.md"]);
  const { changes } = await new ChangeLog(e.SEARCH).list({ op: "move" });
  assert.deepEqual(changes.map((c) => [c.source, c.path, c.new_path, c.old_etag, c.new_etag]), [["plugin", "A/okapi.md", "B/C/okapi.md", data.etag, data.etag]]);
  assert.deepEqual((await new ChangeLog(e.SEARCH).list({ path: "B/C/okapi.md" })).changes.map((c) => c.op), ["move"], "no create or delete rows");
});

test("a move needs the etag to hold and the new path to be free, and changes nothing otherwise", async () => {
  const e = env();
  const a = await e.VAULT.put("A.md", "a");
  const b = await e.VAULT.put("B.md", "b");
  const before = () => [...e.VAULT.objects.keys()].sort();
  assert.equal((await move(e, "A.md", "C.md")).status, 428);
  let r = await move(e, "A.md", "C.md", "stale");
  assert.deepEqual([r.status, r.data], [412, { error: "CHANGED", etag: a.etag }]);
  r = await move(e, "Gone.md", "C.md", "x");
  assert.deepEqual([r.status, r.data], [412, { error: "CHANGED", etag: null }]);
  r = await move(e, "A.md", "B.md", a.etag);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /^EXISTS/);
  assert.equal(e.VAULT.meta("B.md").etag, b.etag);
  for (const to of [".obsidian/x.md", "../x.md", "a:b.md", "A.md", ""]) assert.equal((await move(e, "A.md", to, a.etag)).status, 400, to);
  assert.equal((await move(e, ".history/A.md", "C.md", a.etag)).status, 400);
  assert.equal((await req(e, "POST", "/sync/move", { body: "nope", headers: { "If-Match": a.etag } })).status, 400);
  assert.equal((await req(e, "GET", "/sync/move")).status, 405);
  assert.deepEqual(before(), ["A.md", "B.md"]);
});
