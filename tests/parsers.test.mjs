import test from "node:test";
import assert from "node:assert/strict";
import {
  parseJsonlLines,
  parseOmpHeader,
  parseOmpHeaderFromEntries,
  parseOmpSession
} from "../mods/coco/parsers/omp.js";
import { parseCopilotEvents, parseWorkspaceYaml } from "../mods/coco/parsers/copilot.js";
import {
  classifyWatchBatch,
  discoverSessionsForCwd,
  loadSessionThread,
  mergePendingRefresh,
  refreshActiveSession,
  resolveQueuedRefresh
} from "../mods/coco/loader.js";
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

test("parseOmpHeader matches parseOmpHeaderFromEntries across edge cases", () => {
  const cases = [
    // Repeated session records: later session timestamp must not override prior message timestamp.
    [
      JSON.stringify({ type: "session", id: "s1", cwd: "Q:\\study\\a", timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "message", id: "m1", timestamp: "2026-01-03T00:00:00Z", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "session", id: "s2", cwd: "Q:\\study\\b", timestamp: "2026-01-04T00:00:00Z" })
    ].join("\n"),
    // Title with updatedAt followed by timestamp-less title_change and malformed tail.
    [
      JSON.stringify({ type: "session", id: "s3", cwd: "Q:\\study\\c", timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "title", title: "Initial", updatedAt: "2026-01-02T00:00:00Z" }),
      JSON.stringify({ type: "title_change", title: "Renamed" }),
      '{"type":"message","timestamp":"2026-01-09T00:00:00Z"'
    ].join("\n"),
    // Message content mentioning "type":"session" literal.
    [
      JSON.stringify({ type: "session", id: "s4", cwd: "Q:\\study\\d", timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-01-05T00:00:00Z",
        message: { role: "user", content: 'Check {"type":"session","id":"fake"} in logs' }
      })
    ].join("\n"),
    // Unicode-escaped JSON keys and type values.
    [
      '{"type":"sess\\u0069on","id":"esc-id","cwd":"Q:\\\\study\\\\esc","timestamp":"2026-01-01T00:00:00Z"}',
      '{"type":"message","time\\u0073tamp":"2026-01-06T00:00:00Z"}'
    ].join("\n"),
    // Non-scalar truthy timestamp stringifying to empty string (both orderings).
    [
      JSON.stringify({ type: "session", id: "s5", cwd: "Q:\\study\\e", timestamp: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "message", id: "m1", timestamp: [] })
    ].join("\n"),
    [
      JSON.stringify({ type: "message", id: "m1", timestamp: [] }),
      JSON.stringify({ type: "session", id: "s6", cwd: "Q:\\study\\f", timestamp: "2026-01-04T00:00:00Z" })
    ].join("\n"),
    // Ordinary message containing \u001b ANSI escape should still parse identically via fast path.
    [
      JSON.stringify({ type: "session", id: "s7", cwd: "Q:\\study\\g", timestamp: "2026-01-01T00:00:00Z" }),
      '{"type":"message","id":"m1","timestamp":"2026-01-07T00:00:00Z","message":{"role":"assistant","content":"\\u001b[32mok\\u001b[0m"}}'
    ].join("\n"),
    // Duplicate escaped "type" key overriding an initial "message" type.
    [
      '{"type":"message","ty\\u0070e":"session","id":"dup-id","cwd":"Q:/study/dup","timestamp":"2026-01-08T00:00:00Z"}'
    ].join("\n"),
    ""
  ];

  for (const raw of cases) {
    assert.deepEqual(
      parseOmpHeader(raw, "fallback-id"),
      parseOmpHeaderFromEntries(parseJsonlLines(raw), "fallback-id")
    );
  }
  assert.deepEqual(parseOmpHeader(null, "fallback-id"), {
    id: "fallback-id",
    cwd: null,
    title: "",
    updatedAt: null
  });
});

test("discoverSessionsForCwd with inUseOnly skips workspace.yaml reads for inactive Copilot sessions", async () => {
  const files = new Map([
    [
      "/home/u/.copilot/session-state/cop-live/workspace.yaml",
      "id: cop-live\ncwd: Q:\\study\\demo\nupdated_at: 2026-12-30T02:00:00Z\n"
    ],
    [
      "/home/u/.copilot/session-state/cop-idle/workspace.yaml",
      "id: cop-idle\ncwd: Q:\\study\\demo\nupdated_at: 2026-12-30T01:00:00Z\n"
    ]
  ]);
  const dirs = new Map([
    [
      "/home/u/.copilot/session-state",
      [
        { name: "cop-live", isDirectory: true },
        { name: "cop-idle", isDirectory: true }
      ]
    ],
    [
      "/home/u/.copilot/session-state/cop-live",
      [
        { name: "workspace.yaml", isDirectory: false },
        { name: "events.jsonl", isDirectory: false },
        { name: "inuse.1234.lock", isDirectory: false }
      ]
    ],
    [
      "/home/u/.copilot/session-state/cop-idle",
      [
        { name: "workspace.yaml", isDirectory: false },
        { name: "events.jsonl", isDirectory: false }
      ]
    ]
  ]);

  const readPaths = [];
  const fsAdapter = {
    async readFile(p) {
      readPaths.push(p);
      return files.get(p) ?? null;
    },
    async readdir(p) {
      return (dirs.get(p) || []).map((e) => e.name);
    },
    async readdirWithTypes(p) {
      return dirs.get(p) || [];
    }
  };

  const liveOnly = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "copilot", {
    inUseOnly: true
  });
  assert.deepEqual(
    liveOnly.map((s) => s.id),
    ["cop-live"]
  );
  assert.deepEqual(readPaths, ["/home/u/.copilot/session-state/cop-live/workspace.yaml"]);

  // Default inUseOnly: false still discovers inactive sessions (required for post-exit pinned recovery).
  readPaths.length = 0;
  const all = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "copilot");
  assert.deepEqual(
    all.map((s) => s.id),
    ["cop-live", "cop-idle"]
  );
  assert.equal(readPaths.length, 2);
});

test("classifyWatchBatch and mergePendingRefresh enforce full-path matching and OR-accumulation", () => {
  assert.equal(classifyWatchBatch([], "Q:\\sessions\\a.jsonl"), "none");
  assert.equal(classifyWatchBatch(["q:/sessions/a.jsonl"], "Q:\\sessions\\a.jsonl"), "active-only");
  assert.equal(classifyWatchBatch(["Q:\\sessions\\a.jsonl", "q:/sessions/a.jsonl"], "Q:\\sessions\\a.jsonl"), "active-only");
  // Root overflow signal, sibling file, nested same-basename file, or mixed batch must force rediscovery.
  assert.equal(classifyWatchBatch(["Q:\\sessions"], "Q:\\sessions\\a.jsonl"), "rediscover");
  assert.equal(classifyWatchBatch(["Q:\\sessions\\b.jsonl"], "Q:\\sessions\\a.jsonl"), "rediscover");
  assert.equal(classifyWatchBatch(["Q:\\sessions\\sub\\a.jsonl"], "Q:\\sessions\\a.jsonl"), "rediscover");
  assert.equal(classifyWatchBatch(["Q:\\sessions\\a.jsonl", "Q:\\sessions\\inuse.1.lock"], "Q:\\sessions\\a.jsonl"), "rediscover");
  assert.equal(classifyWatchBatch(["Q:\\sessions\\a.jsonl"], null), "rediscover");

  let pending = mergePendingRefresh(null, { forceRediscover: true, source: "watch" });
  pending = mergePendingRefresh(pending, { forceRediscover: false, forceScroll: true, source: "timer" });
  assert.deepEqual(pending, {
    forceScroll: true,
    showLoading: false,
    forceRediscover: true,
    source: "watch",
    activeFilePath: null
  });

  // Queued watch-active for session A promotes to forced rediscovery if session switched to B before draining.
  const queuedA = mergePendingRefresh(null, {
    source: "watch-active",
    activeFilePath: "Q:\\sessions\\a.jsonl"
  });
  assert.equal(resolveQueuedRefresh(queuedA, "q:/sessions/a.jsonl").forceRediscover, false);
  const promoted = resolveQueuedRefresh(queuedA, "Q:\\sessions\\b.jsonl");
  assert.equal(promoted.forceRediscover, true);
  assert.equal(promoted.source, "watch");
});

test("refreshActiveSession skips idle reads, reloads active appends directly, and bounds reconciliation", async () => {
  const ompFile = "/home/u/.omp/agent/sessions/--q--study-demo--/2026-12-30T01-00-00-000Z_omp1.jsonl";
  const files = new Map([
    [
      ompFile,
      [
        JSON.stringify({ type: "session", id: "omp1", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T01:00:00Z" }),
        JSON.stringify({ type: "title", title: "Demo Task", updatedAt: "2026-12-30T01:01:00Z" }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-30T01:01:00Z", message: { role: "user", content: "First" } })
      ].join("\n")
    ]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    ["/home/u/.omp/agent/sessions/--q--study-demo--", [{ name: "2026-12-30T01-00-00-000Z_omp1.jsonl", isDirectory: false }]]
  ]);

  const ops = [];
  const fsAdapter = {
    async readFile(p) {
      ops.push(`read:${p}`);
      return files.get(p) ?? null;
    },
    async readdir(p) {
      ops.push(`readdir:${p}`);
      return (dirs.get(p) || []).map((e) => e.name);
    },
    async readdirWithTypes(p) {
      ops.push(`readdirTypes:${p}`);
      return dirs.get(p) || [];
    }
  };

  const ctx = {
    cwd: "Q:\\study\\demo",
    activeProvider: "omp",
    paneTitle: "Demo Task",
    liveSessionId: null,
    launchSessionHint: null
  };

  // Initial full discovery.
  const r1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual",
    forceRediscover: true,
    watchActive: false,
    now: 1000,
    lastReconcileAt: 0
  });
  assert.equal(r1.reconciled, true);
  assert.equal(r1.activeSession.id, "omp1");
  assert.equal(r1.thread.messages.length, 1);

  // Idle timer tick while watching performs zero filesystem I/O.
  ops.length = 0;
  const r2 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "timer", watchActive: true, now: 4000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r2.skipped, true);
  assert.equal(ops.length, 0);

  // Active-file-only watch event reloads only the active file without re-running discovery.
  files.set(
    ompFile,
    `${files.get(ompFile)}\n${JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-30T01:02:00Z",
      message: { role: "assistant", content: [{ type: "text", text: "Reply" }] }
    })}`
  );
  ops.length = 0;
  const r3 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 7000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r3.skipped, false);
  assert.equal(r3.reconciled, false);
  assert.equal(r3.thread.messages.length, 2);
  assert.deepEqual(ops, [`read:${ompFile}`]);

  // OMP title_change in active file forces full reconciliation even when paneTitle is empty.
  files.set(
    ompFile,
    `${files.get(ompFile)}\n${JSON.stringify({
      type: "title_change",
      title: "Completely Different",
      updatedAt: "2026-12-30T01:03:00Z"
    })}`
  );
  const r4 = await refreshActiveSession(
    { ...ctx, paneTitle: "" },
    { activeSession: r3.activeSession, thread: r3.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 9000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r4.reconciled, true);

  // Rewritten OMP file with removed title record forces full reconciliation instead of inheriting stale fallback title.
  files.set(
    ompFile,
    [
      JSON.stringify({ type: "session", id: "omp1", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T01:00:00Z" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-30T01:01:00Z", message: { role: "user", content: "First" } })
    ].join("\n")
  );
  const r4b = await refreshActiveSession(
    ctx,
    { activeSession: r3.activeSession, thread: r3.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 9500, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r4b.reconciled, true);

  // Intermediate cancellation after discovery skips loading the chosen thread.
  ops.length = 0;
  const rCancel = await refreshActiveSession(
    ctx,
    { activeSession: null, thread: null, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "manual", forceRediscover: true, now: 9600, lastReconcileAt: 0, isCancelled: () => true }
  );
  assert.equal(rCancel.skipped, true);
  assert.equal(ops.filter((op) => op === `read:${ompFile}`).length, 1);

  // File disappearance during watch-active falls back to full discovery.
  files.delete(ompFile);
  dirs.set("/home/u/.omp/agent/sessions/--q--study-demo--", []);
  const r5 = await refreshActiveSession(
    ctx,
    { activeSession: r3.activeSession, thread: r3.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 10000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r5.reconciled, true);
  assert.equal(r5.activeSession, null);
  assert.equal(r5.thread, null);
});

test("refreshActiveSession revalidates Copilot locks and reconciles sibling activation under sustained streaming", async () => {
  const files = new Map([
    [
      "/home/u/.copilot/session-state/cop-1/workspace.yaml",
      "id: cop-1\ncwd: Q:\\study\\demo\nupdated_at: 2026-12-30T02:00:00Z\n"
    ],
    [
      "/home/u/.copilot/session-state/cop-1/events.jsonl",
      JSON.stringify({ type: "user.message", id: "u1", timestamp: "2026-12-30T02:00:00Z", data: { content: "Hi 1" } })
    ],
    [
      "/home/u/.copilot/session-state/cop-2/workspace.yaml",
      "id: cop-2\ncwd: Q:\\study\\demo\nupdated_at: 2026-12-30T02:05:00Z\n"
    ],
    [
      "/home/u/.copilot/session-state/cop-2/events.jsonl",
      JSON.stringify({ type: "user.message", id: "u2", timestamp: "2026-12-30T02:05:00Z", data: { content: "Hi 2" } })
    ]
  ]);
  const dirs = new Map([
    ["/home/u/.copilot/session-state", [{ name: "cop-1", isDirectory: true }]],
    [
      "/home/u/.copilot/session-state/cop-1",
      [
        { name: "workspace.yaml", isDirectory: false },
        { name: "events.jsonl", isDirectory: false },
        { name: "inuse.111.lock", isDirectory: false }
      ]
    ]
  ]);

  const readPaths = [];
  const fsAdapter = {
    async readFile(p) {
      readPaths.push(p);
      return files.get(p) ?? null;
    },
    async readdir(p) {
      return (dirs.get(p) || []).map((e) => e.name);
    },
    async readdirWithTypes(p) {
      return dirs.get(p) || [];
    }
  };

  const ctx = {
    cwd: "Q:\\study\\demo",
    activeProvider: "copilot",
    paneTitle: "",
    liveSessionId: null,
    launchSessionHint: null
  };

  const r1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual",
    forceRediscover: true,
    watchActive: false,
    now: 1000,
    lastReconcileAt: 0
  });
  assert.equal(r1.activeSession.id, "cop-1");

  // Idle timer tick checks lock without calling readFile.
  readPaths.length = 0;
  const r2 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "timer", watchActive: true, now: 4000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r2.skipped, true);
  assert.equal(readPaths.length, 0);

  // Even under sustained watch-active streaming, reaching reconcileIntervalMs forces reconciliation
  // and detects a newly locked sibling Copilot session (ambiguity -> null).
  dirs.set("/home/u/.copilot/session-state", [
    { name: "cop-1", isDirectory: true },
    { name: "cop-2", isDirectory: true }
  ]);
  dirs.set("/home/u/.copilot/session-state/cop-2", [
    { name: "workspace.yaml", isDirectory: false },
    { name: "events.jsonl", isDirectory: false },
    { name: "inuse.222.lock", isDirectory: false }
  ]);
  const r3 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 16000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r3.reconciled, true);
  assert.equal(r3.activeSession, null);

  // Lock removal on cop-1 immediately triggers rediscovery on idle timer tick.
  dirs.set("/home/u/.copilot/session-state", [{ name: "cop-1", isDirectory: true }]);
  dirs.set("/home/u/.copilot/session-state/cop-1", [
    { name: "workspace.yaml", isDirectory: false },
    { name: "events.jsonl", isDirectory: false }
  ]);
  const r4 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "timer", watchActive: true, now: 4000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r4.reconciled, true);
  assert.equal(r4.activeSession, null);
});
