// Every R2 call goes through Vault (src/vault.js): the guard below keeps it so,
// and the rest checks the Vault methods the sync API and upload links now use, and the etag races they close.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import syncWorker from "../src/sync-worker.js";
import { Conflict, HISTORY_PREFIX, Vault } from "../src/vault.js";
import { KEY_OBJECT, linkSecret } from "../src/upload-links.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { ACCESS_ENV, signToken } from "./helpers/access.js";

const SERVICE = await signToken({ email: undefined, common_name: "abc123.access", sub: "" });
const history = (r2, path) => [...r2.objects.keys()].filter((k) => k.startsWith(`${HISTORY_PREFIX}${path}/`));
const textOf = (r2, key) => new TextDecoder().decode(r2.objects.get(key).bytes);

async function sync(e, method, path, { body, headers = {} } = {}) {
  const res = await syncWorker.fetch(
    new Request(`https://vault.example/sync/file?path=${encodeURIComponent(path)}`, {
      method,
      body,
      headers: { "Cf-Access-Jwt-Assertion": SERVICE, ...headers },
    }),
    e,
  );
  return { status: res.status, data: await res.json() };
}

test("only src/vault.js calls the R2 binding", () => {
  const files = [
    ...readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js") && f !== "vault.js").map((f) => `../src/${f}`),
    "../web/src/index.js",
  ];
  const call = /\b(bucket|VAULT)\s*\??\.\s*(get|put|head|list|delete|createMultipartUpload)\s*\(/;
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    const hit = src.split("\n").find((line) => call.test(line));
    assert.equal(hit, undefined, `${f} calls R2 directly: ${hit}`);
    assert.doesNotMatch(src, /\bvault\.bucket\b/, `${f} reaches into Vault's bucket`);
  }
});

test("Vault keeps the bucket to itself", () => {
  const v = new Vault(new FakeR2());
  assert.equal(v.bucket, undefined);
});

test("writeIf: create-only, etag-conditional, device mtime kept, ctime carried over, .history labelled", async () => {
  const r2 = new FakeR2();
  const v = new Vault(r2, () => new Date(5_000_000));
  const a = await v.writeIf("N.md", "one", { mtime: "100" });
  assert.equal(a.created, true);
  assert.equal(a.mtime, 100);
  assert.deepEqual(r2.meta("N.md").customMetadata, { mtime: "100", ctime: "100" });
  await assert.rejects(v.writeIf("N.md", "x"), (e) => e instanceof Conflict && e.etag === a.version, "create over an existing file");
  await assert.rejects(v.writeIf("N.md", "x", { etag: "stale" }), (e) => e instanceof Conflict && e.etag === a.version);
  await assert.rejects(v.writeIf("Gone.md", "x", { etag: "stale" }), (e) => e instanceof Conflict && e.etag === null);
  const b = await v.writeIf("N.md", "two", { etag: a.version, reason: "sync" });
  assert.equal(b.created, false);
  assert.equal(b.mtime, 5000, "no mtime given: now");
  assert.deepEqual(r2.meta("N.md").customMetadata, { mtime: "5000", ctime: "100" });
  const [h] = history(r2, "N.md");
  assert.equal(r2.meta(h).customMetadata.reason, "sync");
  assert.equal(textOf(r2, h), "one");
});

test("createSafe numbers taken names and gives up after 100 (sync answers 409)", async () => {
  const r2 = new FakeR2();
  const v = new Vault(r2);
  assert.equal((await v.createSafe("a:b.md", "1", { mtime: "7" })).path, "a-b.md");
  assert.equal((await v.createSafe("a?b.md", "2")).path, "a-b 2.md");
  for (let n = 3; n <= 100; n++) await r2.put(`a-b ${n}.md`, "x");
  await assert.rejects(v.createSafe("a|b.md", "3"), /^Error: NO_FREE_NAME: 'a-b.md' and 99 numbered names are taken/);
  const r = await sync({ ...ACCESS_ENV, VAULT: r2 }, "PUT", "a*b.md", { body: "4", headers: { "If-None-Match": "*" } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /^NO_FREE_NAME/);
});

// A bucket where a device writes `path` right after the server's .history/ copy
// of it: the moment between the delete's etag check and the delete itself.
class RacyR2 extends FakeR2 {
  constructor(path) {
    super();
    this.racePath = path;
  }
  async put(key, body, opts) {
    const out = await super.put(key, body, opts);
    if (this.racePath && key.startsWith(`${HISTORY_PREFIX}${this.racePath}/`)) {
      const p = this.racePath;
      this.racePath = null;
      await this.device(p, "edited on the phone meanwhile");
    }
    return out;
  }
}

test("a delete never removes a version it didn't check: sync DELETE answers 412 with the new etag", async () => {
  const r2 = new RacyR2("N.md");
  const e = { ...ACCESS_ENV, VAULT: r2 };
  const first = await r2.put("N.md", "old");
  const r = await sync(e, "DELETE", "N.md", { headers: { "If-Match": `"${first.etag}"` } });
  assert.equal(r.status, 412);
  assert.equal(r.data.error, "CHANGED");
  assert.equal(r.data.etag, r2.meta("N.md").etag);
  assert.equal(textOf(r2, "N.md"), "edited on the phone meanwhile");
});

test("delete_note's delete is caught the same way", async () => {
  const r2 = new RacyR2("N.md");
  await r2.put("N.md", "old");
  const v = new Vault(r2);
  await assert.rejects(v.delete("N.md", r2.objects.get("N.md").etag), /^Error: CHANGED: 'N.md' changed while deleting/);
  assert.ok(r2.objects.has("N.md"));
});

test("an MCP create never overwrites a file a device created meanwhile", async () => {
  class LateCreate extends FakeR2 {
    async get(key) {
      const out = await super.get(key);
      if (key === "N.md" && !this.done) {
        this.done = true;
        await this.device("N.md", "from the phone");
      }
      return out;
    }
  }
  const r2 = new LateCreate();
  await assert.rejects(new Vault(r2).write("N.md", "agent"), /^Error: CHANGED: 'N.md' changed while writing/);
  assert.equal(textOf(r2, "N.md"), "from the phone");
});

test("a move never overwrites a destination created meanwhile", async () => {
  class LateDest extends FakeR2 {
    async head(key) {
      const out = await super.head(key);
      if (key === "B.md" && !this.done) {
        this.done = true;
        await this.device("B.md", "from the phone");
      }
      return out;
    }
  }
  const r2 = new LateDest();
  await r2.put("A.md", "a");
  await assert.rejects(new Vault(r2).move("A.md", "B.md", false, { updateLinks: false }), /^Error: EXISTS: 'B.md' already exists/);
  assert.equal(textOf(r2, "B.md"), "from the phone");
  assert.equal(textOf(r2, "A.md"), "a");
});

test("a file edited while it is being moved stays put with the edit, and the copy is undone", async () => {
  const r2 = new RacyR2("A.md");
  const e = { ...ACCESS_ENV, VAULT: r2 };
  const first = await r2.put("A.md", "old");
  const res = await syncWorker.fetch(
    new Request("https://vault.example/sync/move", {
      method: "POST",
      body: JSON.stringify({ from: "A.md", to: "B.md" }),
      headers: { "Cf-Access-Jwt-Assertion": SERVICE, "If-Match": `"${first.etag}"` },
    }),
    e,
  );
  assert.equal(res.status, 412);
  assert.equal((await res.json()).etag, r2.meta("A.md").etag);
  assert.equal(textOf(r2, "A.md"), "edited on the phone meanwhile");
  assert.equal(r2.objects.has("B.md"), false);
});

test("internal files: only .vault-mcp/, no .history/ copy", async () => {
  const r2 = new FakeR2();
  const v = new Vault(r2);
  await assert.rejects(v.writeInternal("Notes/A.md", "x"), /not an internal file/);
  await assert.rejects(v.writeInternal("Agents/Index logs.md", "x"), /not an internal file/);
  await assert.rejects(v.readInternal(".history/A.md/x"), /not an internal file/);
  await v.writeInternal(".vault-mcp/test", "one", { etag: null, contentType: "text/plain" });
  assert.equal(textOf(r2, ".vault-mcp/test"), "one");
  assert.equal(history(r2, ".vault-mcp/test").length, 0);
  assert.equal(await v.readKey(KEY_OBJECT), null, "readKey refuses hidden keys");
  const secret = await linkSecret("", v);
  assert.equal(await linkSecret(undefined, v), secret, "the stored key is made once");
  assert.equal(textOf(r2, KEY_OBJECT), secret);
  assert.equal(await linkSecret(" configured ", v), "configured");
});

test("Vault.delete refuses without a version, before touching the bucket", async () => {
  const r2 = new FakeR2();
  await r2.put("N.md", "keep");
  const v = new Vault(r2);
  await assert.rejects(v.delete("N.md"), /^Error: INVALID_ARGUMENTS: version is required/);
  await assert.rejects(v.delete("N.md", "", true), /^Error: INVALID_ARGUMENTS: version is required/);
  assert.ok(r2.objects.has("N.md"));
  assert.deepEqual([...r2.objects.keys()], ["N.md"], "no backup written");
});
