import fs from "node:fs";
import readline from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const EXIT_NOT_FOUND = 44;
export const EXIT_TOO_LARGE = 45;
export const MAX_COMPACT_OUTPUT_BYTES = 7 * 1024 * 1024;

function compactOmpContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "toolCall" && typeof block.name === "string" && block.name) {
      out.push({ type: "toolCall", name: block.name });
    }
  }
  return out;
}

export function compactJsonlLine(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  let entry;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;

  const type = entry.type;

  // OMP session / title headers: keep verbatim.
  if (type === "session" || type === "title" || type === "title_change") {
    return JSON.stringify(entry);
  }

  // OMP model_change: preserve model + tree/timestamp fields.
  if (type === "model_change") {
    const out = { type };
    if (typeof entry.id === "string") out.id = entry.id;
    if (typeof entry.parentId === "string") out.parentId = entry.parentId;
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    if (typeof entry.model === "string") out.model = entry.model;
    return JSON.stringify(out);
  }

  // OMP message entries: preserve user/assistant text + tool names; keep skeleton for other roles (e.g. toolResult) to preserve parentId chain.
  if (type === "message") {
    const role = entry.message?.role;
    const out = { type };
    if (typeof entry.id === "string") out.id = entry.id;
    if (typeof entry.parentId === "string") out.parentId = entry.parentId;
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    if (role === "user" || role === "assistant") {
      const msg = { role };
      if (typeof entry.message.model === "string") msg.model = entry.message.model;
      const content = compactOmpContent(entry.message.content);
      if (content !== undefined) msg.content = content;
      out.message = msg;
    } else if (typeof role === "string") {
      out.message = { role };
    }
    return JSON.stringify(out);
  }

  // Copilot events.jsonl entries.
  if (type === "session.start" || type === "session.title_changed") {
    return JSON.stringify(entry);
  }
  if (type === "session.model_change") {
    const out = { type };
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    if (typeof entry.data?.newModel === "string") out.data = { newModel: entry.data.newModel };
    return JSON.stringify(out);
  }
  if (type === "session.auto_mode_resolved") {
    const out = { type };
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    if (typeof entry.data?.chosenModel === "string") out.data = { chosenModel: entry.data.chosenModel };
    return JSON.stringify(out);
  }
  if (type === "user.message") {
    const out = { type };
    if (typeof entry.id === "string") out.id = entry.id;
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    const data = {};
    if (typeof entry.data?.content === "string") data.content = entry.data.content;
    out.data = data;
    return JSON.stringify(out);
  }
  if (type === "assistant.message") {
    const out = { type };
    if (typeof entry.id === "string") out.id = entry.id;
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    const data = {};
    if (typeof entry.data?.messageId === "string") data.messageId = entry.data.messageId;
    if (typeof entry.data?.content === "string") data.content = entry.data.content;
    if (typeof entry.data?.model === "string") data.model = entry.data.model;
    if (Array.isArray(entry.data?.toolRequests)) {
      data.toolRequests = entry.data.toolRequests
        .filter((req) => typeof req?.name === "string" && req.name)
        .map((req) => ({ name: req.name }));
    }
    out.data = data;
    return JSON.stringify(out);
  }

  // Preserve tree links (OMP) and timestamps (OMP & Copilot updatedAt) for all other entries.
  if (typeof entry.id === "string" || entry.timestamp !== undefined) {
    const out = {};
    if (typeof type === "string") out.type = type;
    if (typeof entry.id === "string") out.id = entry.id;
    if (typeof entry.parentId === "string") out.parentId = entry.parentId;
    if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;
    return JSON.stringify(out);
  }

  return null;
}

export async function streamCompactJsonl(
  filePath,
  writer,
  { maxOutputBytes = MAX_COMPACT_OUTPUT_BYTES } = {}
) {
  let bytesWritten = 0;
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const compacted = compactJsonlLine(line);
      if (!compacted) continue;
      const chunk = `${compacted}\n`;
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (bytesWritten + chunkBytes > maxOutputBytes) {
        const err = new Error("Compacted JSONL exceeded maximum output byte limit");
        err.code = "ETOOBIG";
        throw err;
      }
      bytesWritten += chunkBytes;
      if (!writer.write(chunk)) {
        await once(writer, "drain");
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return bytesWritten;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const targetPath = process.argv[2];
  if (!targetPath) {
    process.stderr.write("Usage: read-jsonl.mjs <filePath>\n");
    process.exit(2);
  }
  const maxBytesEnv = Number(process.env.COCO_MAX_COMPACT_BYTES);
  const maxOutputBytes =
    Number.isFinite(maxBytesEnv) && maxBytesEnv > 0
      ? Math.min(MAX_COMPACT_OUTPUT_BYTES, Math.floor(maxBytesEnv))
      : MAX_COMPACT_OUTPUT_BYTES;
  try {
    await streamCompactJsonl(targetPath, process.stdout, { maxOutputBytes });
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      process.exit(EXIT_NOT_FOUND);
    }
    if (err?.code === "ETOOBIG") {
      process.stderr.write("Compacted JSONL output exceeded byte limit\n");
      process.exit(EXIT_TOO_LARGE);
    }
    process.stderr.write(`${String(err?.message || err || "read failed")}\n`);
    process.exit(1);
  }
}
