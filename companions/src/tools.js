// The companion Worker's MCP server: three tools for the work, one to read
// this Worker's own log, and only the instructions for the work they hand
// out. An agent connected here can see which files need a companion, read
// those files, and write their companions; nothing else in the vault.
import { UserError } from "../../src/errors.js";
import { OPS, RETENTION_DAYS, logFilters } from "./log.js";
import { MAX_CONTENT, TEXT_KINDS } from "./runner.js";

export const VERSION = "0.1.0";
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const INSTRUCTIONS =
  "Write companion notes for files in an Obsidian vault: a note next to a PDF, image or other file that holds its text " +
  "or a description of it. Call start first: it returns everything you need to do a run.";

/** How to write a companion's text; returned with every work list. */
export const HOW_TO_WRITE = [
  "For each item: read the file with read_companion_source, then call write_companion with the item's `file` and `etag` unchanged, `text` and `content`.",
  "`content` is the note's body only. The front matter, the embed line and any '## My notes' section are added for you; don't include them.",
  "Start `content` with a one-line quote saying what follows, e.g. `> Text transcribed from the scanned PDF (2 pages).`",
  "PDFs, Word, slides, spreadsheets: the full text, in its order and its language. Use `## Page N` headings for multi-page documents and Markdown tables for tables. For scans with no text layer, transcribe what you see. text: extracted.",
  "Images and screenshots: a short description of what the image shows, then every piece of visible text, transcribed. text: described.",
  "Audio and video: a transcript if you can make one (text: extracted); otherwise text: none.",
  "text: none when no text can be produced: add a `## Why there is no text` section with the concrete reason (an unsupported format such as .pages, an encrypted or corrupt file, a file over 25 MB, or the exact error).",
].join("\n");

const ITEM_STEPS = {
  new: "No companion yet: read the file and write its companion.",
  stale: "The file changed since its companion was written: read it again and write the companion again. The old text is replaced.",
};

/** What the start tool returns: the whole run, for an agent that knows nothing else. */
export const START = [
  "You write companion notes for files in an Obsidian vault: a note next to a PDF, image or other file that holds its text or a description of it, so search can find it.",
  "This server does everything else: it finds the work, moves, renames and marks notes, and writes each note's path, front matter and embed line.",
  "",
  "How a run goes:",
  "1. Call get_companion_work. Each item has `file`, `etag`, `type` and `step`.",
  "2. Do every item: read_companion_source with its `file`, then write_companion with its `file` and `etag` unchanged, `text` and `content`.",
  "3. Call get_companion_work again until `total` is 0. If it says it is still reading notes, call it again.",
  "4. End with a short summary of the run.",
  "",
  "Steps:",
  `- new: ${ITEM_STEPS.new}`,
  `- stale: ${ITEM_STEPS.stale}`,
  "",
  "How to write a companion:",
  HOW_TO_WRITE,
].join("\n");

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5_000_000; // larger images come back as a file instead

function encodeBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const str = (description, maxLength) => ({ type: "string", description, maxLength });
const file = str("The item's `file`, exactly as get_companion_work gave it", 512);

export const TOOLS = [
  {
    name: "start",
    title: "Start a companion run",
    description: "Call this first. Returns the instructions for a companion run: what to do, in what order, and how to write a companion note. Doesn't change anything.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    annotations: { title: "Start a companion run", readOnlyHint: true, openWorldHint: false },
    async run(args, companions) {
      await companions.log.record({ op: "start", detail: "instructions sent" });
      return { summary: START, data: { next: "get_companion_work" } };
    },
  },
  {
    name: "get_companion_work",
    title: "Get companion work",
    description:
      "The files that need a companion note written now, each with its step, and how to write one (`how_to_write`). " +
      "Moving, renaming and marking companions is done for you before the list is made; `done` says what this call did. " +
      "Your own writes drop out at once: call again until `total` is 0.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 50, description: "Most items to return (default 10); `total` counts all" } },
      required: [],
      additionalProperties: false,
    },
    annotations: { title: "Get companion work", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, companions) {
      const limit = args.limit ?? 10;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new UserError("INVALID_ARGUMENTS: limit must be a whole number from 1 to 50");
      const r = await companions.next();
      if (r.pending) {
        return {
          summary: `Still reading ${r.pending} note(s) to make an exact list: call get_companion_work again.`,
          data: { total: null, items: [], pending: r.pending, ...(r.done ? { done: r.done } : {}) },
        };
      }
      const items = r.items.slice(0, limit).map((i) => ({ ...i, step: ITEM_STEPS[i.type] }));
      const data = { total: r.items.length, items, how_to_write: HOW_TO_WRITE };
      if (r.done) data.done = r.done;
      if (r.routine_left) data.routine_left = r.routine_left;
      const did = r.done ? [
        r.done.moved.length && `moved ${r.done.moved.length}`,
        r.done.repointed.length && `pointed ${r.done.repointed.length} companion(s) moved by hand at their file`,
        r.done.renamed.length && `renamed ${r.done.renamed.length} regular note(s)`,
        r.done.orphaned.length && `marked ${r.done.orphaned.length} orphan`,
        r.done.failed.length && `${r.done.failed.length} failed`,
      ].filter(Boolean) : [];
      const head = r.items.length ? `${r.items.length} companion(s) to write; showing ${items.length}.` : "Nothing left to write.";
      const more = r.routine_left ? ` ${r.routine_left} move(s) or mark(s) wait for the next call.` : "";
      return { summary: `${head}${did.length ? ` Done for you: ${did.join(", ")}.` : ""}${more}`, data };
    },
  },
  {
    name: "read_companion_source",
    title: "Read a file to describe",
    description:
      "Get the file of an item from get_companion_work: an image comes back as an image you can see, anything else as an embedded file. " +
      "Only files that need a companion now can be read.",
    inputSchema: { type: "object", properties: { file }, required: ["file"], additionalProperties: false },
    annotations: { title: "Read a file to describe", readOnlyHint: true, openWorldHint: false },
    async run(args, companions) {
      const f = await companions.readSource(args.file);
      const data = encodeBase64(f.bytes);
      const block = IMAGE_TYPES.has(f.mimeType) && f.size <= MAX_IMAGE_BYTES
        ? { type: "image", data, mimeType: f.mimeType }
        : { type: "resource", resource: { uri: `obsidian-vault:///${f.path.split("/").map(encodeURIComponent).join("/")}`, mimeType: f.mimeType, blob: data } };
      return {
        summary: `${f.path} (${f.mimeType}, ${f.size} bytes)`,
        data: { file: f.path, etag: f.etag, size: f.size, mimeType: f.mimeType },
        blocks: [block],
      };
    },
  },
  {
    name: "write_companion",
    title: "Write a companion note",
    description:
      "Write the companion note of an item from get_companion_work. Send only the body: the note's path, front matter, " +
      "embed line and any '## My notes' section are handled for you. Refused if the file changed since get_companion_work.",
    inputSchema: {
      type: "object",
      properties: {
        file,
        etag: str("The item's `etag`, unchanged", 128),
        text: { type: "string", enum: TEXT_KINDS, description: "extracted (the file's own text), described (a description plus visible text) or none" },
        content: str(`The note's body (at most ${MAX_CONTENT} characters)`, MAX_CONTENT),
      },
      required: ["file", "etag", "text", "content"],
      additionalProperties: false,
    },
    annotations: { title: "Write a companion note", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run(args, companions) {
      const r = await companions.write(args);
      return { summary: `${r.action === "created" ? "Created" : "Rewrote"} the companion of ${r.file}`, data: r };
    },
  },
  {
    name: "list_companion_logs",
    title: "List companion logs",
    description:
      `What this server did, newest first, kept ${RETENTION_DAYS} days: each work list (list), move, rename, orphan mark, ` +
      "file read (read) and companion write (write), with `error` on the ones that failed. Doesn't change anything.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: OPS, description: `Only this operation: ${OPS.join(", ")}` },
        path: str("Only rows whose file or note contains this text", 512),
        failed: { type: "boolean", description: "Only operations that failed" },
        since: str("Only rows at or after this time (ISO date or time, UTC unless it says otherwise)", 64),
        until: str("Only rows at or before this time (ISO date or time)", 64),
        before: str("The `next` value of an earlier call, to get the page after it", 64),
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Most rows to return (default 50)" },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: { title: "List companion logs", readOnlyHint: true, openWorldHint: false },
    async run(args, companions) {
      const r = await companions.log.list(logFilters(args));
      const failed = r.logs.filter((l) => l.error).length;
      return {
        summary: `${r.logs.length} row(s), newest first${failed ? `, ${failed} failed` : ""}` +
          `${r.more ? "; more match: pass `next` as `before` for the next page" : ""}`,
        data: r,
      };
    },
  },
];

/** Checks arguments against a tool's inputSchema (strings, integers, enums). */
function checkArgs(tool, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw new UserError("INVALID_ARGUMENTS: arguments must be an object");
  const { properties, required } = tool.inputSchema;
  for (const k of Object.keys(args)) if (!(k in properties)) throw new UserError(`INVALID_ARGUMENTS: unknown argument ${k}`);
  for (const k of required) if (args[k] === undefined || args[k] === null) throw new UserError(`INVALID_ARGUMENTS: ${k} is required`);
  for (const [k, spec] of Object.entries(properties)) {
    const v = args[k];
    if (v === undefined || v === null) continue;
    if (spec.type === "string") {
      if (typeof v !== "string") throw new UserError(`INVALID_ARGUMENTS: ${k} must be a string`);
      if (spec.maxLength !== undefined && v.length > spec.maxLength) throw new UserError(`INVALID_ARGUMENTS: ${k} must be at most ${spec.maxLength} characters`);
      if (spec.enum && !spec.enum.includes(v)) throw new UserError(`INVALID_ARGUMENTS: ${k} must be one of ${spec.enum.join(", ")}`);
    } else if (spec.type === "integer" && !Number.isInteger(v)) {
      throw new UserError(`INVALID_ARGUMENTS: ${k} must be an integer`);
    } else if (spec.type === "boolean" && typeof v !== "boolean") {
      throw new UserError(`INVALID_ARGUMENTS: ${k} must be true or false`);
    }
  }
  return args;
}

async function runTool(tool, rawArgs, companions) {
  const started = Date.now();
  try {
    const { summary, data, blocks = [] } = await tool.run(checkArgs(tool, rawArgs), companions);
    console.log(`tool ${tool.name}: ok (${Date.now() - started} ms)`);
    return { content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(data, null, 2) }, ...blocks], structuredContent: data };
  } catch (e) {
    if (e instanceof UserError) {
      console.log(`tool ${tool.name}: error (${Date.now() - started} ms)`);
      return { content: [{ type: "text", text: e.message }], isError: true };
    }
    console.error(`tool ${tool.name}: failed (${Date.now() - started} ms)`, e);
    return { content: [{ type: "text", text: `Unexpected error: ${e?.message ?? e}` }], isError: true };
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, msg) => ({ jsonrpc: "2.0", id, error: { code, message: msg } });

async function handleMessage(msg, companions) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && "id" in msg ? fail(msg.id ?? null, -32600, "Invalid request") : null;
  }
  if (!("id" in msg)) return null; // notification
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "obsidian-vault-companions", title: "Obsidian vault companion notes", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(msg.id, {});
    case "tools/list":
      return ok(msg.id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${msg.params?.name}`);
      return ok(msg.id, await runTool(tool, msg.params.arguments ?? {}, companions));
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Minimal stateless MCP over Streamable HTTP (JSON responses only), as src/mcp.js. */
export async function handleMcp(request, companions) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(fail(null, -32700, "Parse error"), 400);
  }
  const batch = Array.isArray(body);
  const replies = [];
  for (const msg of batch ? body : [body]) {
    const reply = await handleMessage(msg, companions);
    if (reply) replies.push(reply);
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return json(batch ? replies : replies[0]);
}
