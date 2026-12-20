import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MAX_READS } from "../src/runner.js";
import { ChangeLog } from "../../src/change-log.js";
import { SearchIndex } from "../../src/search-index.js";
import { FakeR2 } from "../../test/helpers/fake-r2.js";
import { FakeD1 } from "../../test/helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "../../test/helpers/access.js";

function setup(extra = {}) {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), COMPANIONS: new FakeD1(), ...extra };
  env.VAULT.contentEtags = true;
  const rpc = async (method, params, headers = { "Cf-Access-Jwt-Assertion": TOKEN }) => {
    const res = await worker.fetch(
      new Request("https://companions.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    );
    return res;
  };
  const call = async (name, args = {}) => {
    const r = (await (await rpc("tools/call", { name, arguments: args })).json()).result;
    return { error: r.isError ? r.content[0].text : null, out: r.structuredContent, content: r.content };
  };
  const work = async (args) => {
    const r = await call("get_companion_work", args);
    assert.equal(r.error, null, r.error);
    return r.out;
  };
  const text = async (key) => (await env.VAULT.get(key))?.text();
  const etag = (key) => env.VAULT.objects.get(key).etag;
  return { env, r2: env.VAULT, rpc, call, work, text, etag };
}

test("five tools, and Access in front of them", async () => {
  const { rpc } = setup();
  const init = await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json();
  assert.match(init.result.instructions, /Call start first/);
  const list = await (await rpc("tools/list", {})).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ["start", "get_companion_work", "read_companion_source", "write_companion", "list_companion_logs"]);
  assert.equal((await rpc("tools/list", {}, {})).status, 401, "no Access token");
  const bare = setup({ COMPANIONS: undefined });
  assert.equal((await bare.rpc("tools/list", {})).status, 500, "missing COMPANIONS binding");
});

test("new files: list, read, write, and the list empties", async () => {
  const { r2, call, work, text, etag, env } = setup();
  await r2.device("Health/scan.pdf", "%PDF-1 scan");
  await r2.device("photo.png", "png bytes");
  await r2.device("plain.md", "a note");
  await r2.device("a.txt", "text search holds");
  let w = await work();
  assert.equal(w.total, 2);
  assert.deepEqual(w.items.map((i) => [i.type, i.file]).sort(), [["new", "Health/scan.pdf"], ["new", "photo.png"]]);
  assert.match(w.how_to_write, /Why there is no text/);
  const pdf = w.items.find((i) => i.file === "Health/scan.pdf");
  assert.equal(pdf.etag, etag("Health/scan.pdf"));

  const img = await call("read_companion_source", { file: "photo.png" });
  assert.equal(img.error, null, img.error);
  assert.equal(img.content.at(-1).type, "image");
  const src = await call("read_companion_source", { file: "Health/scan.pdf" });
  assert.equal(src.content.at(-1).type, "resource");
  assert.equal(Buffer.from(src.content.at(-1).resource.blob, "base64").toString(), "%PDF-1 scan");
  assert.match((await call("read_companion_source", { file: "plain.md" })).error, /^NOT_OPEN/);
  assert.match((await call("read_companion_source", { file: "nope.pdf" })).error, /^NOT_FOUND/);

  const wrote = await call("write_companion", { file: "Health/scan.pdf", etag: pdf.etag, text: "extracted", content: "> Text of the scan.\n\nHello." });
  assert.equal(wrote.error, null, wrote.error);
  assert.deepEqual(wrote.out, { note: "Health/scan.pdf.comp.md", file: "Health/scan.pdf", action: "created", text: "extracted" });
  assert.equal(await text("Health/scan.pdf.comp.md"), [
    "---", "companion: true", 'source: "[[Health/scan.pdf]]"', `source_etag: ${pdf.etag}`, "orphan: false", "text: extracted", "---",
    "![[Health/scan.pdf]]", "", "> Text of the scan.\n\nHello.", "",
  ].join("\n"));
  assert.match((await call("write_companion", { file: "Health/scan.pdf", etag: pdf.etag, text: "extracted", content: "again" })).error, /^NOT_OPEN/, "up to date now");

  w = await work();
  assert.deepEqual(w.items.map((i) => i.file), ["photo.png"]);

  const { changes } = await new ChangeLog(env.SEARCH).list({ source: "companion" });
  assert.deepEqual(changes.map((c) => [c.op, c.path, c.reason]), [["create", "Health/scan.pdf.comp.md", "companion"]]);
  const hits = await new SearchIndex(env.SEARCH).search("Hello", "", 10);
  assert.ok(JSON.stringify(hits).includes("Health/scan.pdf.comp.md"), "the companion is in the search index");
});

test("a changed file is stale; the rewrite keeps My notes", async () => {
  const { r2, call, work, text } = setup();
  await r2.device("r.pdf", "v1");
  let [item] = (await work()).items;
  await call("write_companion", { file: "r.pdf", etag: item.etag, text: "extracted", content: "old text" });
  await r2.put("r.pdf.comp.md", `${await text("r.pdf.comp.md")}\n## My notes\nMine, keep this.\n`);
  await r2.device("r.pdf", "v2");
  [item] = (await work()).items;
  assert.equal(item.type, "stale");
  assert.match((await call("write_companion", { file: "r.pdf", etag: "wrong", text: "extracted", content: "x" })).error, /^CHANGED/);
  const r = await call("write_companion", { file: "r.pdf", etag: item.etag, text: "extracted", content: "new text" });
  assert.equal(r.out.action, "updated");
  const t = await text("r.pdf.comp.md");
  assert.match(t, new RegExp(`source_etag: ${item.etag}`));
  assert.match(t, /new text\n\n## My notes\nMine, keep this\.\n$/);
  assert.doesNotMatch(t, /old text/);
  assert.equal((await work()).total, 0);
});

test("moves, orphan marks and regular notes in the way are done without the agent", async () => {
  const { r2, call, work, text } = setup();
  await r2.device("old name.pdf", "same bytes");
  await r2.device("gone.png", "png");
  for (const i of (await work()).items) await call("write_companion", { file: i.file, etag: i.etag, text: "described", content: `About ${i.file}` });
  // On a device: rename the PDF (same bytes), delete the image, and a regular note takes a companion's name.
  await r2.delete("old name.pdf");
  await r2.device("Folder/new name.pdf", "same bytes");
  await r2.delete("gone.png");
  await r2.device("plan.docx", "docx");
  await r2.device("plan.docx.comp.md", "my own note about the plan");

  const w = await work();
  assert.deepEqual(w.done.moved, [{ from: "old name.pdf.comp.md", to: "Folder/new name.pdf.comp.md", file: "Folder/new name.pdf" }]);
  assert.deepEqual(w.done.orphaned, [{ note: "gone.png.comp.md", file: "gone.png" }]);
  assert.deepEqual(w.done.renamed, [{ from: "plan.docx.comp.md", to: "plan.docx (note).md" }]);
  assert.deepEqual(w.done.failed, []);
  assert.deepEqual(w.items.map((i) => [i.type, i.file]), [["new", "plan.docx"]]);

  const moved = await text("Folder/new name.pdf.comp.md");
  assert.match(moved, /source: "\[\[Folder\/new name\.pdf\]\]"/);
  assert.match(moved, /^!\[\[Folder\/new name\.pdf\]\]$/m);
  assert.match(moved, /About old name\.pdf/);
  assert.equal(r2.objects.has("old name.pdf.comp.md"), false);
  assert.match(await text("gone.png.comp.md"), /orphan: true/);
  assert.equal(await text("plan.docx (note).md"), "my own note about the plan");

  const again = await work();
  assert.equal(again.done, undefined, "nothing routine left");
  assert.equal(again.total, 1);
});

test("a file and its companion moved together by hand: front matter fixed, no move, logged without an error", async () => {
  const { r2, call, work, text } = setup();
  await r2.device("Health/Mom/scan.pdf", "same bytes");
  for (const i of (await work()).items) await call("write_companion", { file: i.file, etag: i.etag, text: "extracted", content: `About ${i.file}` });
  const written = await text("Health/Mom/scan.pdf.comp.md");
  // On a device: move both into a subfolder; the companion keeps its old front matter.
  await r2.delete("Health/Mom/scan.pdf");
  await r2.delete("Health/Mom/scan.pdf.comp.md");
  await r2.device("Health/Mom/TestResults/scan.pdf", "same bytes");
  await r2.device("Health/Mom/TestResults/scan.pdf.comp.md", written);

  const w = await work();
  assert.deepEqual(w.done.moved, []);
  assert.deepEqual(w.done.repointed, [{ note: "Health/Mom/TestResults/scan.pdf.comp.md", file: "Health/Mom/TestResults/scan.pdf", from_file: "Health/Mom/scan.pdf" }]);
  assert.deepEqual(w.done.failed, []);
  assert.deepEqual(w.done.orphaned, []);
  assert.deepEqual(w.items, [], "same bytes: nothing to rewrite");
  const t = await text("Health/Mom/TestResults/scan.pdf.comp.md");
  assert.match(t, /source: "\[\[Health\/Mom\/TestResults\/scan\.pdf\]\]"/);
  assert.match(t, /^!\[\[Health\/Mom\/TestResults\/scan\.pdf\]\]$/m);
  assert.match(t, /About Health\/Mom\/scan\.pdf/, "the text stays");

  const logs = (await call("list_companion_logs", { op: "move" })).out.logs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].error, undefined);
  assert.equal(logs[0].note, "Health/Mom/TestResults/scan.pdf.comp.md");
  assert.match(logs[0].detail, /already next to its file/);

  assert.equal((await work()).done, undefined, "nothing routine left");
});

test("notes with other names are never companions", async () => {
  const { r2, work, text } = setup();
  await r2.device("a.pdf", "pdf");
  await r2.device("a.pdf.md", "---\ncompanion: true\nsource: \"[[a.pdf]]\"\n---\nOld text.");
  await r2.device("Meeting 2.5.md", "a regular note");
  const w = await work();
  assert.deepEqual(w.items.map((i) => [i.type, i.file]), [["new", "a.pdf"]]);
  assert.equal(w.done, undefined);
  assert.match(await text("a.pdf.md"), /Old text\./, "left as it is");
});

test("what the agent sends is checked", async () => {
  const { r2, call, work } = setup();
  await r2.device("x.pdf", "x");
  const [i] = (await work()).items;
  const send = (args) => call("write_companion", { file: "x.pdf", etag: i.etag, text: "extracted", content: "ok", ...args });
  assert.match((await send({ text: "none", content: "nothing" })).error, /Why there is no text/);
  assert.match((await send({ content: "---\na: 1\n---\nbody" })).error, /front matter/);
  assert.match((await send({ content: "body\n## My notes\nx" })).error, /My notes/);
  assert.match((await send({ text: "maybe" })).error, /^INVALID_ARGUMENTS/);
  assert.match((await call("write_companion", { file: "x.pdf" })).error, /required/);
  const ok = await send({ text: "none", content: "![[x.pdf]]\n> Nothing.\n\n## Why there is no text\nEncrypted." });
  assert.equal(ok.error, null, ok.error);
  assert.equal((await r2.get("x.pdf.comp.md").then((o) => o.text())).match(/!\[\[x\.pdf\]\]/g).length, 1, "the agent's embed line isn't doubled");
});

test("with many notes unread, no list until they are all read", async () => {
  const { r2, work } = setup();
  for (let n = 0; n <= MAX_READS; n++) await r2.device(`f${n}.png.comp.md`, "---\ncompanion: true\n---\nx");
  const first = await work();
  assert.equal(first.total, null);
  assert.equal(first.pending, 1);
  const second = await work();
  assert.equal(second.pending, undefined);
  assert.equal(second.total, 0, "all orphans, now marked");
  assert.equal(second.done.orphaned.length, Math.min(MAX_READS + 1, 30));
});

test("every operation is logged, and list_companion_logs and /api/logs show it", async () => {
  const { r2, env, call, work } = setup();
  await r2.device("a.pdf", "pdf");
  await r2.device("gone.png", "png");
  for (const i of (await work()).items) await call("write_companion", { file: i.file, etag: i.etag, text: "extracted", content: `About ${i.file}` });
  await call("read_companion_source", { file: "a.pdf" }); // up to date now: refused
  await r2.delete("gone.png");
  await work();

  const all = await call("list_companion_logs", { limit: 500 });
  assert.equal(all.error, null, all.error);
  const rows = all.out.logs.map((l) => [l.op, l.note ?? l.file, Boolean(l.error)]);
  assert.deepEqual(rows, [
    ["list", undefined, false],
    ["orphan", "gone.png.comp.md", false],
    ["read", "a.pdf", true],
    ["write", "gone.png.comp.md", false],
    ["write", "a.pdf.comp.md", false],
    ["list", undefined, false],
  ]);
  assert.match(all.out.logs.at(-1).detail, /^2 to write/);
  assert.match(all.out.logs[0].detail, /marked 1 orphan/);
  assert.match(all.out.logs.find((l) => l.op === "read").error, /^NOT_OPEN/);
  assert.match(all.out.logs.find((l) => l.op === "write").detail, /^created \(text: extracted/);

  const failed = await call("list_companion_logs", { failed: true });
  assert.deepEqual(failed.out.logs.map((l) => l.op), ["read"]);
  const paged = await call("list_companion_logs", { op: "write", limit: 1 });
  assert.equal(paged.out.more, true);
  const page2 = await call("list_companion_logs", { op: "write", before: paged.out.next });
  assert.deepEqual(page2.out.logs.map((l) => l.note), ["a.pdf.comp.md"]);
  assert.match((await call("list_companion_logs", { op: "nope" })).error, /^INVALID_ARGUMENTS/);

  const get = (path, headers = { "Cf-Access-Jwt-Assertion": TOKEN }) =>
    worker.fetch(new Request(`https://companions.example${path}`, { headers }), env);
  const api = await get("/api/logs?path=gone&op=orphan");
  assert.equal(api.status, 200);
  assert.deepEqual((await api.json()).logs.map((l) => l.note), ["gone.png.comp.md"]);
  assert.equal((await get("/api/logs?limit=0")).status, 400);
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /Companion log/);
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script), "the page's script parses");
  assert.match(script, /function renderRun/, "runs of one op show as groups");
  assert.equal((await get("/", {})).status, 401, "the page needs Access too");
  assert.equal((await get("/api/logs", {})).status, 401);
  assert.equal((await get("/health", {})).status, 200);
});

test("log rows older than 90 days are deleted", async () => {
  const { env, work } = setup();
  const { CompanionLog } = await import("../src/log.js");
  const old = new CompanionLog(env.COMPANIONS, () => new Date(Date.now() - 91 * 86_400_000));
  await old.record({ op: "list", detail: "long ago" });
  const recent = new CompanionLog(env.COMPANIONS, () => new Date(Date.now() - 89 * 86_400_000));
  await recent.record({ op: "list", detail: "not so long ago" });
  await work();
  const { logs } = await new CompanionLog(env.COMPANIONS).list();
  assert.deepEqual(logs.map((l) => l.detail), ["0 to write", "not so long ago"]);
});

test("start gives an agent with no context the whole run", async () => {
  const { call } = setup();
  const r = await call("start");
  assert.equal(r.error, null, r.error);
  const text = r.content[0].text;
  for (const want of [/get_companion_work/, /read_companion_source/, /write_companion/, /until `total` is 0/, /- new: No companion yet/, /- stale: The file changed/, /Why there is no text/, /short summary/]) {
    assert.match(text, want);
  }
  assert.deepEqual(r.out, { next: "get_companion_work" });
  const { logs } = (await call("list_companion_logs")).out;
  assert.deepEqual(logs.map((l) => l.op), ["start"]);
});
