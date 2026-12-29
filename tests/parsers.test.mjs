import test from "node:test";
import assert from "node:assert/strict";
import { parseOmpSession } from "../mods/coco/parsers/omp.js";
import { parseCopilotEvents, parseWorkspaceYaml } from "../mods/coco/parsers/copilot.js";
import { discoverSessionsForCwd, loadSessionThread } from "../mods/coco/loader.js";
import { selectActiveSession } from "../mods/coco/sessions.js";

test("parseOmpSession follows active branch, merges assistant turns, and ignores partial trailing line", () => {
  const lines = [
    JSON.stringify({ type: "session", id: "sess-1", cwd: "Q:\\study\\herdr-coco", timestamp: "2026-12-30T01:00:00Z" }),
    JSON.stringify({ type: "title", title: "Build chat panel", updatedAt: "2026-12-30T01:05:00Z" }),
    JSON.stringify({ type: "model_change", id: "n0", parentId: null, model: "gemini-4-neon" }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: "n0",
      timestamp: "2026-12-30T01:01:00Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "<system-reminder>ignore</system-reminder>Add chat threads" }]
      }
    }),
    JSON.stringify({
      type: "message",
      id: "a-abandoned",
      parentId: "u1",
      timestamp: "2026-12-30T01:01:10Z",
      message: { role: "assistant", content: [{ type: "text", text: "Old abandoned reply" }] }
    }),
    JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-30T01:01:20Z",
      message: { role: "assistant", content: [{ type: "toolCall", name: "read" }, { type: "toolCall", name: "read" }] }
    }),
    JSON.stringify({
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-12-30T01:01:21Z",
      message: { role: "toolResult", content: [{ type: "text", text: "file contents" }] }
    }),
    JSON.stringify({
      type: "message",
      id: "a2",
      parentId: "tr1",
      timestamp: "2026-12-30T01:01:30Z",
      message: { role: "assistant", content: [{ type: "text", text: "Done implementing the panel." }] }
    }),
    '{"type":"message","partial":true'
  ].join("\n");

  const thread = parseOmpSession(lines);
  assert.equal(thread.id, "sess-1");
  assert.equal(thread.provider, "omp");
  assert.equal(thread.title, "Build chat panel");
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[0].role, "user");
  assert.equal(thread.messages[0].text, "Add chat threads");
  assert.equal(thread.messages[1].role, "assistant");
  assert.equal(thread.messages[1].text, "Done implementing the panel.");
  assert.deepEqual(thread.messages[1].tools, ["read", "read"]);
  assert.equal(thread.messages[1].model, "gemini-4-neon");
});

test("parseWorkspaceYaml and parseCopilotEvents handle verbatim Windows paths and wrapper tags", () => {
  const yaml = [
    "id: cop-123",
    "cwd: \\\\?\\Q:\\study\\herdr-coco",
    "git_root: Q:\\study\\herdr-coco",
    "branch: main",
    "summary: Chat sidebar work",
    "updated_at: 2026-12-30T02:00:00Z"
  ].join("\n");

  const meta = parseWorkspaceYaml(yaml);
  assert.equal(meta.id, "cop-123");
  assert.equal(meta.cwd, "\\\\?\\Q:\\study\\herdr-coco");
  assert.equal(meta.summary, "Chat sidebar work");

  const events = [
    JSON.stringify({
      type: "session.start",
      timestamp: "2026-12-30T01:55:00Z",
      data: { sessionId: "cop-123", context: { cwd: "\\\\?\\Q:\\study\\herdr-coco" } }
    }),
    JSON.stringify({
      type: "user.message",
      id: "cu1",
      timestamp: "2026-12-30T01:56:00Z",
      data: { content: '<sheprd device="desktop">wrapper</sheprd>\nShow talking threads' }
    }),
    JSON.stringify({
      type: "assistant.message",
      id: "ca1",
      timestamp: "2026-12-30T01:56:10Z",
      data: { model: "gpt-6-luna", content: "", toolRequests: [{ name: "powershell" }] }
    }),
    JSON.stringify({
      type: "assistant.message",
      id: "ca2",
      timestamp: "2026-12-30T01:56:20Z",
      data: { model: "gpt-6-luna", content: "Here is the thread view.", toolRequests: [] }
    }),
    "{broken-trailing-line"
  ].join("\n");

  const thread = parseCopilotEvents(events, { title: meta.summary, inUse: true });
  assert.equal(thread.id, "cop-123");
  assert.equal(thread.provider, "copilot");
  assert.equal(thread.title, "Chat sidebar work");
  assert.equal(thread.inUse, true);
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[0].text, "Show talking threads");
  assert.equal(thread.messages[1].text, "Here is the thread view.");
  assert.deepEqual(thread.messages[1].tools, ["powershell"]);
  assert.equal(thread.messages[1].model, "gpt-6-luna");

  const truncatedWrapper = parseCopilotEvents(events, {
    title: '<sheprd device="desktop">\nThis note comes from Sheprd...'
  });
  assert.equal(truncatedWrapper.title, "Show talking threads");
});

test("discoverSessionsForCwd scopes I/O by active provider and enforces directional containment", async () => {
  const files = new Map();
  const ompDirFiles = [];

  for (let i = 1; i <= 15; i += 1) {
    const day = String(i).padStart(2, "0");
    const fname = `2026-12-${day}T01-00-00-000Z_omp${i}.jsonl`;
    ompDirFiles.push({ name: fname, isDirectory: false });
    const updatedAt = i === 1 ? "2026-12-30T09:00:00Z" : `2026-12-${day}T01:01:00Z`;
    files.set(
      `/home/u/.omp/agent/sessions/--q--study-demo--/${fname}`,
      [
        JSON.stringify({ type: "session", id: `omp${i}`, cwd: "Q:\\study\\demo", timestamp: `2026-12-${day}T01:00:00Z` }),
        JSON.stringify({ type: "title", title: `Session Title ${i}`, updatedAt }),
        JSON.stringify({ type: "message", id: `m${i}`, parentId: null, timestamp: updatedAt, message: { role: "user", content: [{ type: "text", text: `Hi OMP ${i}` }] } })
      ].join("\n")
    );
  }

  files.set(
    "/home/u/.copilot/session-state/cop-demo/workspace.yaml",
    "id: cop-demo\ncwd: \\\\?\\Q:\\study\\demo\ngit_root: Q:\\study\nupdated_at: 2026-12-30T02:00:00Z\n"
  );
  files.set(
    "/home/u/.copilot/session-state/cop-demo/events.jsonl",
    JSON.stringify({ type: "user.message", id: "u1", timestamp: "2026-12-30T02:00:00Z", data: { content: "Hi Copilot" } })
  );

  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    ["/home/u/.omp/agent/sessions/--q--study-demo--", ompDirFiles],
    ["/home/u/.copilot/session-state", [{ name: "cop-demo", isDirectory: true }]],
    ["/home/u/.copilot/session-state/cop-demo", [{ name: "workspace.yaml", isDirectory: false }, { name: "events.jsonl", isDirectory: false }, { name: "inuse.999.lock", isDirectory: false }]]
  ]);

  const touchedPaths = [];
  const fsAdapter = {
    async readFile(p) {
      touchedPaths.push(p);
      return files.get(p) ?? null;
    },
    async readdir(p) {
      touchedPaths.push(p);
      return (dirs.get(p) || []).map((e) => e.name);
    },
    async readdirWithTypes(p) {
      touchedPaths.push(p);
      return dirs.get(p) || [];
    }
  };

  // Null provider performs zero filesystem I/O
  const none = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, null);
  assert.equal(none.length, 0);
  assert.equal(touchedPaths.length, 0);

  // OMP provider accesses only .omp store and finds older resumed session by title
  const ompSessions = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  assert.equal(ompSessions.length, 15);
  assert.equal(touchedPaths.some((p) => p.includes(".copilot")), false);
  const matchedOmp = selectActiveSession(ompSessions, { provider: "omp", paneTitle: "Session Title 1" });
  assert.equal(matchedOmp.id, "omp1");
  const ompThread = await loadSessionThread(matchedOmp, fsAdapter);
  assert.equal(ompThread.messages[0].text, "Hi OMP 1");

  // Copilot provider accesses only .copilot store
  touchedPaths.length = 0;
  const subSessions = await discoverSessionsForCwd("Q:\\study\\demo\\src", "/home/u", fsAdapter, "copilot");
  assert.equal(subSessions.length, 1);
  assert.equal(subSessions[0].id, "cop-demo");
  assert.equal(touchedPaths.some((p) => p.includes(".omp")), false);

  // Focusing parent directory Q:\study must NOT match child project Q:\study\demo even with git_root: Q:\study
  const parentSessions = await discoverSessionsForCwd("Q:\\study", "/home/u", fsAdapter, "copilot");
  assert.equal(parentSessions.length, 0);
});
