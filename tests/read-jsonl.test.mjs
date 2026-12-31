import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  EXIT_NOT_FOUND,
  EXIT_TOO_LARGE,
  compactJsonlLine,
  streamCompactJsonl
} from "../mods/coco/read-jsonl.mjs";
import { createResilientReadFile } from "../mods/coco/fs-fallback.js";
import { parseOmpHeader, parseOmpSession } from "../mods/coco/parsers/omp.js";
import { parseCopilotEvents } from "../mods/coco/parsers/copilot.js";

const execFileAsync = promisify(execFile);

function compactText(raw) {
  return `${raw
    .split(/\r?\n/)
    .map((line) => compactJsonlLine(line))
    .filter(Boolean)
    .join("\n")}\n`;
}

test("compactJsonlLine preserves OMP header, model_change, string content, parentId chains through toolResult, and ID-less timestamps", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "sess-1", cwd: "Q:\\study\\vnote", timestamp: "2027-01-01T01:00:00.000Z" }),
    JSON.stringify({ type: "title", title: "RENAME: Fix regression", timestamp: "2027-01-01T01:00:01.000Z" }),
    JSON.stringify({ type: "model_change", id: "n1", parentId: null, model: "claude-sonnet", timestamp: "2027-01-01T01:00:02.000Z" }),
    JSON.stringify({
      type: "message",
      id: "n2",
      parentId: "n1",
      timestamp: "2027-01-01T01:00:03.000Z",
      message: { role: "user", content: "plain string prompt" }
    }),
    JSON.stringify({
      type: "message",
      id: "n3",
      parentId: "n2",
      timestamp: "2027-01-01T01:00:04.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "x".repeat(5000) },
          { type: "text", text: "Checking file" },
          { type: "toolCall", name: "read", arguments: { path: "big.txt", blob: "y".repeat(5000) } }
        ]
      }
    }),
    JSON.stringify({
      type: "message",
      id: "n4",
      parentId: "n3",
      timestamp: "2027-01-01T01:00:05.000Z",
      message: { role: "toolResult", content: [{ type: "text", text: "z".repeat(20000) }] }
    }),
    JSON.stringify({
      type: "message",
      id: "n5",
      parentId: "n4",
      timestamp: "2027-01-01T01:00:06.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "All fixed." }] }
    }),
    JSON.stringify({ type: "usage_tick", timestamp: "2027-01-01T01:05:00.000Z", tokens: 9999 })
  ].join("\n");

  const compacted = compactText(raw);
  assert.ok(compacted.length < raw.length / 10);

  assert.deepEqual(parseOmpHeader(compacted, ""), parseOmpHeader(raw, ""));
  assert.deepEqual(
    parseOmpSession(compacted, { id: "sess-1", filePath: "/tmp/s.jsonl" }),
    parseOmpSession(raw, { id: "sess-1", filePath: "/tmp/s.jsonl" })
  );
});

test("compactJsonlLine preserves Copilot message IDs, model changes, tool request names, and trailing event timestamps", () => {
  const raw = [
    JSON.stringify({ type: "session.start", timestamp: "2027-01-01T02:00:00.000Z", data: { sessionId: "cop-1" } }),
    JSON.stringify({ type: "session.model_change", timestamp: "2027-01-01T02:00:01.000Z", data: { newModel: "gpt-5" } }),
    JSON.stringify({
      type: "user.message",
      id: "u-evt-1",
      timestamp: "2027-01-01T02:00:02.000Z",
      data: { content: "hi", transformedContent: "huge-transformed-".repeat(500) }
    }),
    JSON.stringify({
      type: "assistant.message",
      id: "a-evt-1",
      timestamp: "2027-01-01T02:00:03.000Z",
      data: {
        content: "working",
        toolRequests: [{ name: "bash", arguments: "a".repeat(10000) }]
      }
    }),
    JSON.stringify({
      type: "user.message",
      id: "u-evt-2",
      timestamp: "2027-01-01T02:00:03.500Z",
      data: { content: "next" }
    }),
    JSON.stringify({
      type: "assistant.message",
      timestamp: "2027-01-01T02:00:04.000Z",
      data: {
        messageId: "a-msg-2",
        content: "done"
      }
    }),
    JSON.stringify({
      type: "tool.execution_complete",
      timestamp: "2027-01-01T02:09:59.000Z",
      data: { output: "b".repeat(20000) }
    })
  ].join("\n");

  const compacted = compactText(raw);
  assert.ok(compacted.length < raw.length / 10);
  const expected = parseCopilotEvents(raw, { id: "cop-1", title: "Copilot" });
  const actual = parseCopilotEvents(compacted, { id: "cop-1", title: "Copilot" });
  assert.deepEqual(actual, expected);
  assert.equal(actual.messages[0].id, "u-evt-1");
  assert.equal(actual.messages[1].id, "a-evt-1");
  assert.equal(actual.messages[2].id, "u-evt-2");
  assert.equal(actual.messages[3].id, "a-msg-2");
});

test("read-jsonl.mjs CLI streams compacted JSONL, returns EXIT_NOT_FOUND for missing files, and EXIT_TOO_LARGE on overflow", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "coco-read-jsonl-"));
  const scriptPath = path.resolve("mods/coco/read-jsonl.mjs");
  try {
    const filePath = path.join(tmpDir, "session.jsonl");
    const raw = `${JSON.stringify({ type: "session", id: "cli-1", cwd: "/repo", timestamp: "2027-01-01T00:00:00Z" })}\n${JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2027-01-01T00:00:01Z",
      message: { role: "user", content: [{ type: "text", text: "hello world" }] }
    })}\n`;
    await fs.writeFile(filePath, raw, "utf8");

    const { stdout } = await execFileAsync(process.execPath, [scriptPath, filePath]);
    assert.equal(parseOmpHeader(stdout, "").id, "cli-1");

    // Missing file -> EXIT_NOT_FOUND (44)
    await assert.rejects(
      () => execFileAsync(process.execPath, [scriptPath, path.join(tmpDir, "missing.jsonl")]),
      (err) => err.code === EXIT_NOT_FOUND
    );

    // Output overflow -> EXIT_TOO_LARGE (45)
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [scriptPath, filePath], {
          env: { ...process.env, COCO_MAX_COMPACT_BYTES: "20" }
        }),
      (err) => err.code === EXIT_TOO_LARGE
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("createResilientReadFile falls back on timeout and size-limit error, remembers oversized paths, and propagates exec failures", async () => {
  const events = [];
  let nativeCalls = 0;
  let execCalls = 0;
  let mode = "hang";

  const readFile = createResilientReadFile({
    readFile: () => {
      nativeCalls += 1;
      if (mode === "hang") return new Promise(() => {});
      if (mode === "limit") return Promise.reject(new Error("file is 3345722 bytes, over the 2048K-byte limit for fs.readFile"));
      if (mode === "enoent") return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      return Promise.resolve("native-ok");
    },
    execReadJsonl: async (filePath) => {
      execCalls += 1;
      if (filePath.includes("missing")) return { code: EXIT_NOT_FOUND, stdout: "", stderr: "" };
      if (filePath.includes("overflow")) return { code: EXIT_TOO_LARGE, stdout: "partial", stderr: "too big" };
      if (filePath.includes("no-node")) throw Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" });
      return { code: 0, stdout: "compacted-ok\n", stderr: "" };
    },
    getSleep: () => () => Promise.resolve(),
    isNotFoundError: (err) => err?.code === "ENOENT",
    onFallback: (info) => events.push(info)
  });

  // 1. Hanging native read triggers timeout fallback and remembers path.
  assert.equal(await readFile("C:/s/big.jsonl"), "compacted-ok\n");
  assert.equal(nativeCalls, 1);
  assert.equal(execCalls, 1);
  assert.equal(events.at(-1)?.reason, "timeout");

  // 2. Subsequent read of same path bypasses native read directly.
  assert.equal(await readFile("C:/s/big.jsonl"), "compacted-ok\n");
  assert.equal(nativeCalls, 1);
  assert.equal(execCalls, 2);
  assert.equal(events.at(-1)?.reason, "remembered");

  // 3. Explicit size-limit error triggers limit fallback.
  mode = "limit";
  assert.equal(await readFile("C:/s/big2.jsonl"), "compacted-ok\n");
  assert.equal(events.at(-1)?.reason, "limit");

  // 4. EXIT_NOT_FOUND returns null.
  assert.equal(await readFile("C:/s/missing.jsonl"), null);

  // 5. EXIT_TOO_LARGE and exec launch ENOENT propagate as errors (never returning partial stdout or null).
  await assert.rejects(() => readFile("C:/s/overflow.jsonl"), /compacted output limit/i);
  await assert.rejects(() => readFile("C:/s/no-node.jsonl"), /spawn node ENOENT/);

  // 6. Regular ENOENT on native read returns null.
  mode = "enoent";
  assert.equal(await readFile("C:/s/gone.jsonl"), null);
});
