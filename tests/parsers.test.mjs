import test from "node:test";
import assert from "node:assert/strict";
import {
  parseJsonlLines,
  parseOmpEntries,
  parseOmpHeader,
  parseOmpHeaderFromEntries,
  parseOmpSession,
  parseOmpSessionFromEntries
} from "../mods/coco/parsers/omp.js";
import { parseCopilotEvents, parseWorkspaceYaml } from "../mods/coco/parsers/copilot.js";
import {
  classifyWatchBatch,
  discoverSessionsForCwd,
  invalidateOmpCachePaths,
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

  // Pre-I/O cancellation skips discovery and thread loading with zero reads.
  ops.length = 0;
  const rCancelPre = await refreshActiveSession(
    ctx,
    { activeSession: null, thread: null, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "manual", forceRediscover: true, now: 9600, lastReconcileAt: 0, isCancelled: () => true }
  );
  assert.equal(rCancelPre.skipped, true);
  assert.equal(ops.filter((op) => op === `read:${ompFile}`).length, 0);

  // Cancellation triggered during discovery read skips parsing and thread loading.
  ops.length = 0;
  let cancelAfterFirstRead = false;
  const cancelFsAdapter = {
    ...fsAdapter,
    async readFile(p) {
      const res = await fsAdapter.readFile(p);
      cancelAfterFirstRead = true;
      return res;
    }
  };
  const rCancelMid = await refreshActiveSession(
    ctx,
    { activeSession: null, thread: null, hasError: false },
    "/home/u",
    cancelFsAdapter,
    { source: "manual", forceRediscover: true, now: 9650, lastReconcileAt: 0, isCancelled: () => cancelAfterFirstRead }
  );
  assert.equal(rCancelMid.skipped, true);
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

test("progressive OMP discovery skips oversized unrelated first file and finds older resumed session on next pass without re-reading", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const fNew = `${dir}/2026-12-31T10-00-00-000Z_huge-unrelated.jsonl`;
  const fOld = `${dir}/2026-12-30T10-00-00-000Z_older-resumed.jsonl`;
  const bigPad = "x".repeat(500);
  const files = new Map([
    [
      fNew,
      [
        JSON.stringify({ type: "session", id: "huge-unrelated", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" }),
        JSON.stringify({ type: "title", title: "Unrelated Big", updatedAt: "2026-12-31T10:00:00Z", pad: bigPad })
      ].join("\n")
    ],
    [
      fOld,
      [
        JSON.stringify({ type: "session", id: "older-resumed", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" }),
        JSON.stringify({ type: "title", title: "Resumed Target", updatedAt: "2026-12-30T10:00:00Z" }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-30T10:01:00Z", message: { role: "user", content: "Hello" } })
      ].join("\n")
    ]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    [
      dir,
      [
        { name: "2026-12-31T10-00-00-000Z_huge-unrelated.jsonl", isDirectory: false },
        { name: "2026-12-30T10-00-00-000Z_older-resumed.jsonl", isDirectory: false }
      ]
    ]
  ]);
  const readCounts = new Map();
  const fsAdapter = {
    async readFile(p) {
      readCounts.set(p, (readCounts.get(p) || 0) + 1);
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
    activeProvider: "omp",
    paneTitle: "π > Resumed Target",
    liveSessionId: null,
    launchSessionHint: null
  };

  // Pass 1: oversized fNew exceeds soft char budget (300 chars), must NOT falsely select fNew.
  const p1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual",
    forceRediscover: true,
    now: 1000,
    maxScanChars: 300
  });
  assert.equal(p1.activeSession, null);
  assert.equal(readCounts.get(fNew), 1);
  assert.equal(readCounts.get(fOld) || 0, 0);

  // Pass 2: fNew is cached (not re-read); fOld is read and matched.
  const p2 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "timer",
    forceRediscover: false,
    now: 4000,
    isContinuation: true,
    maxScanChars: 300
  });
  assert.equal(p2.activeSession?.id, "older-resumed");
  assert.equal(p2.thread?.messages?.[0]?.text, "Hello");
  assert.equal(readCounts.get(fNew), 1);
  assert.equal(readCounts.get(fOld), 1); // 1 discovery read reused by loadSessionThread
});

test("OMP liveSessionId filename fast path validates parsed header ID and falls back on disagreement", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const fMismatch = `${dir}/2026-12-31T10-00-00-000Z_target-id.jsonl`;
  const fReal = `${dir}/2026-12-30T10-00-00-000Z_other-name.jsonl`;
  const files = new Map([
    [
      fMismatch,
      JSON.stringify({ type: "session", id: "different-internal-id", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
    ],
    [
      fReal,
      JSON.stringify({ type: "session", id: "target-id", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" })
    ]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    [
      dir,
      [
        { name: "2026-12-31T10-00-00-000Z_target-id.jsonl", isDirectory: false },
        { name: "2026-12-30T10-00-00-000Z_other-name.jsonl", isDirectory: false }
      ]
    ]
  ]);
  const fsAdapter = {
    async readFile(p) {
      return files.get(p) ?? null;
    },
    async readdir(p) {
      return (dirs.get(p) || []).map((e) => e.name);
    },
    async readdirWithTypes(p) {
      return dirs.get(p) || [];
    }
  };
  const found = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp", {
    liveSessionId: "target-id"
  });
  assert.equal(found.some((s) => s.id === "target-id" && s.filePath === fReal), true);
});

test("parseOmpHeader handles long lines with many unicode escapes linearly without backtracking", () => {
  const ansiBurst = "\\u001b[32mok\\u001b[0m ".repeat(4000);
  const raw = [
    JSON.stringify({ type: "title", title: "Fast Header", updatedAt: "2026-12-31T00:01:00Z" }),
    JSON.stringify({ type: "session", id: "fast-1", cwd: "Q:\\study\\vnote", timestamp: "2026-12-31T00:00:00Z" }),
    `{"type":"message","id":"m1","timestamp":"2026-12-31T00:02:00Z","message":{"role":"assistant","content":"${ansiBurst}"}}`
  ].join("\n");
  const t0 = performance.now();
  const header = parseOmpHeader(raw, "fallback");
  const dt = performance.now() - t0;
  assert.equal(header.id, "fast-1");
  assert.equal(header.title, "Fast Header");
  assert.equal(header.updatedAt, "2026-12-31T00:02:00Z");
  assert.equal(dt < 500, true, `parseOmpHeader took too long: ${dt}ms`);
});

test("OMP header cache revalidates untitled sessions and clears on directory-level watch overflow", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-31T10-00-00-000Z_s1.jsonl`;
  const files = new Map([
    [
      f,
      [
        JSON.stringify({ type: "title", title: "", updatedAt: "2026-12-31T10:00:00Z" }),
        JSON.stringify({ type: "session", id: "s1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
      ].join("\n")
    ]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    [dir, [{ name: "2026-12-31T10-00-00-000Z_s1.jsonl", isDirectory: false }]]
  ]);
  const fsAdapter = {
    async readFile(p) { return files.get(p) ?? null; },
    async readdir(p) { return (dirs.get(p) || []).map((e) => e.name); },
    async readdirWithTypes(p) { return dirs.get(p) || []; }
  };
  const ctx = { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "Auto Title", liveSessionId: null, launchSessionHint: null };

  // Pass 1: file is untitled -> cached with empty title
  const r1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual",
    forceRediscover: true,
    now: 1000
  });
  assert.equal(r1.activeSession?.id, "s1"); // single exact-cwd fallback when complete

  // Title is now written on disk; untitled cached entry is revalidated automatically on next discovery
  files.set(
    f,
    [
      JSON.stringify({ type: "title", title: "Auto Title", updatedAt: "2026-12-31T10:01:00Z" }),
      JSON.stringify({ type: "session", id: "s1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
    ].join("\n")
  );
  const found = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  assert.equal(found[0].title, "Auto Title");

  // Directory-level watch overflow invalidates cached titled entry too
  files.set(
    f,
    [
      JSON.stringify({ type: "title", title: "Renamed After Overflow", updatedAt: "2026-12-31T10:02:00Z" }),
      JSON.stringify({ type: "session", id: "s1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
    ].join("\n")
  );
  const afterOverflow = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp", {
    invalidatePaths: [dir]
  });
  assert.equal(afterOverflow[0].title, "Renamed After Overflow");
});

test("OMP liveSessionId filename fast path requires an independently parsed header ID", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const fNoSessionRecord = `${dir}/2026-12-31T10-00-00-000Z_target-id.jsonl`;
  const fReal = `${dir}/2026-12-30T10-00-00-000Z_other-name.jsonl`;
  const files = new Map([
    [fNoSessionRecord, JSON.stringify({ type: "title", title: "Corrupt/no session record" })],
    [fReal, JSON.stringify({ type: "session", id: "target-id", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" })]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    [
      dir,
      [
        { name: "2026-12-31T10-00-00-000Z_target-id.jsonl", isDirectory: false },
        { name: "2026-12-30T10-00-00-000Z_other-name.jsonl", isDirectory: false }
      ]
    ]
  ]);
  const fsAdapter = {
    async readFile(p) { return files.get(p) ?? null; },
    async readdir(p) { return (dirs.get(p) || []).map((e) => e.name); },
    async readdirWithTypes(p) { return dirs.get(p) || []; }
  };
  const chosen = await refreshActiveSession(
    { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "", liveSessionId: "target-id", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "manual", forceRediscover: true, now: 1000 }
  );
  assert.equal(chosen.activeSession?.filePath, fReal);
  assert.equal(chosen.activeSession?.id, "target-id");
});

test("oversized invalid preferred file matching liveSessionId by filename does not stall progressive scan", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const fBad = `${dir}/2026-12-31T10-00-00-000Z_target-id.jsonl`;
  const fGood = `${dir}/2026-12-30T10-00-00-000Z_real-file.jsonl`;
  const files = new Map([
    [fBad, JSON.stringify({ type: "title", title: "Invalid no session", pad: "x".repeat(500) })],
    [fGood, JSON.stringify({ type: "session", id: "target-id", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" })]
  ]);
  const dirs = new Map([
    ["/home/u/.omp/agent/sessions", [{ name: "--q--study-demo--", isDirectory: true }]],
    [
      dir,
      [
        { name: "2026-12-31T10-00-00-000Z_target-id.jsonl", isDirectory: false },
        { name: "2026-12-30T10-00-00-000Z_real-file.jsonl", isDirectory: false }
      ]
    ]
  ]);
  const readCounts = new Map();
  const fsAdapter = {
    async readFile(p) {
      readCounts.set(p, (readCounts.get(p) || 0) + 1);
      return files.get(p) ?? null;
    },
    async readdir(p) { return (dirs.get(p) || []).map((e) => e.name); },
    async readdirWithTypes(p) { return dirs.get(p) || []; }
  };
  const res = await refreshActiveSession(
    { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "", liveSessionId: "target-id", launchSessionHint: null },
    { activeSession: { filePath: fBad, provider: "omp", id: "target-id" }, thread: null, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "manual", forceRediscover: true, now: 1000, maxScanChars: 200 }
  );
  assert.equal(res.activeSession?.filePath, fGood);
  assert.equal(res.complete, true);
  assert.equal(readCounts.get(fBad), 1);
});

test("invalidateOmpCachePaths prevents an in-flight read from writing stale metadata into cache", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-31T10-00-00-000Z_race1.jsonl`;
  let content = [
    JSON.stringify({ type: "title", title: "Old Title" }),
    JSON.stringify({ type: "session", id: "race1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  let releaseFirstRead;
  let reads = 0;
  const fsAdapter = {
    async readFile(p) {
      if (p !== f) return null;
      reads += 1;
      if (reads === 1) {
        const snapshot = content;
        await new Promise((resolve) => {
          releaseFirstRead = resolve;
        });
        return snapshot;
      }
      return content;
    },
    async readdir(p) {
      return p === dir ? ["2026-12-31T10-00-00-000Z_race1.jsonl"] : [];
    },
    async readdirWithTypes(p) {
      return p === "/home/u/.omp/agent/sessions" ? [{ name: "--q--study-demo--", isDirectory: true }] : [];
    }
  };

  const pending = discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  while (!releaseFirstRead) await new Promise((r) => setTimeout(r, 1));

  // File changes and watcher invalidates while the first read is still in flight.
  content = [
    JSON.stringify({ type: "title", title: "New Title" }),
    JSON.stringify({ type: "session", id: "race1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  invalidateOmpCachePaths(fsAdapter, [f]);
  releaseFirstRead();
  await pending;

  // Next discovery must NOT see stale "Old Title" from cache; it re-reads "New Title".
  const fresh = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  assert.equal(fresh[0].title, "New Title");
  assert.equal(reads, 2);
});

test("concurrent discoverSessionsForCwd with invalidatePaths prevents earlier uncached in-flight read from overwriting newer cache", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-31T10-00-00-000Z_race2.jsonl`;
  let content = [
    JSON.stringify({ type: "title", title: "Stale Concurrent" }),
    JSON.stringify({ type: "session", id: "race2", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  let releaseFirstRead;
  let reads = 0;
  const fsAdapter = {
    async readFile(p) {
      if (p !== f) return null;
      reads += 1;
      if (reads === 1) {
        const snapshot = content;
        await new Promise((resolve) => {
          releaseFirstRead = resolve;
        });
        return snapshot;
      }
      return content;
    },
    async readdir(p) {
      return p === dir ? ["2026-12-31T10-00-00-000Z_race2.jsonl"] : [];
    },
    async readdirWithTypes(p) {
      return p === "/home/u/.omp/agent/sessions" ? [{ name: "--q--study-demo--", isDirectory: true }] : [];
    }
  };

  const p1 = discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  while (!releaseFirstRead) await new Promise((r) => setTimeout(r, 1));

  content = [
    JSON.stringify({ type: "title", title: "Fresh Concurrent" }),
    JSON.stringify({ type: "session", id: "race2", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  const p2 = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp", {
    invalidatePaths: [f]
  });
  assert.equal(p2[0].title, "Fresh Concurrent");

  // Now release the earlier in-flight read; it must NOT overwrite "Fresh Concurrent" in cache.
  releaseFirstRead();
  await p1;

  const after = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  assert.equal(after[0].title, "Fresh Concurrent");
  assert.equal(reads, 2);
});

test("liveSessionId filename fast path revalidates cached title-only file once session header arrives", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-31T10-00-00-000Z_late-hdr.jsonl`;
  let content = JSON.stringify({ type: "title", title: "Arrived Early" });
  const fsAdapter = {
    async readFile(p) { return p === f ? content : null; },
    async readdir(p) { return p === dir ? ["2026-12-31T10-00-00-000Z_late-hdr.jsonl"] : []; },
    async readdirWithTypes(p) { return p === "/home/u/.omp/agent/sessions" ? [{ name: "--q--study-demo--", isDirectory: true }] : []; }
  };
  const ctx = { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "", liveSessionId: "late-hdr", launchSessionHint: null };

  // Pass 1: title-only file has no session record ID -> rejected.
  const r1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual", forceRediscover: true, now: 1000
  });
  assert.equal(r1.activeSession, null);

  // Pass 2: session record arrives on disk -> revalidated and matched.
  content = [
    JSON.stringify({ type: "title", title: "Arrived Early" }),
    JSON.stringify({ type: "session", id: "late-hdr", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  const r2 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "timer", forceRediscover: false, now: 4000
  });
  assert.equal(r2.activeSession?.id, "late-hdr");
  assert.equal(r2.activeSession?.idFromHeader, true);
});

test("watch-active OMP refresh forces rediscovery when authoritative session ID disappears from file", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-31T10-00-00-000Z_auth-1.jsonl`;
  let content = [
    JSON.stringify({ type: "title", title: "Same Title" }),
    JSON.stringify({ type: "session", id: "auth-1", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  const fsAdapter = {
    async readFile(p) { return p === f ? content : null; },
    async readdir(p) { return p === dir ? ["2026-12-31T10-00-00-000Z_auth-1.jsonl"] : []; },
    async readdirWithTypes(p) { return p === "/home/u/.omp/agent/sessions" ? [{ name: "--q--study-demo--", isDirectory: true }] : []; }
  };
  const ctx = { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "Same Title", liveSessionId: "auth-1", launchSessionHint: null };
  const r1 = await refreshActiveSession(ctx, { activeSession: null, thread: null, hasError: false }, "/home/u", fsAdapter, {
    source: "manual", forceRediscover: true, now: 1000
  });
  assert.equal(r1.activeSession?.id, "auth-1");

  // File rewritten without session record ID (title and cwd remain identical).
  content = [
    JSON.stringify({ type: "title", title: "Same Title" }),
    JSON.stringify({ type: "session", cwd: "Q:\\study\\demo", timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  const r2 = await refreshActiveSession(
    ctx,
    { activeSession: r1.activeSession, thread: r1.thread, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "watch-active", watchActive: true, now: 3000, lastReconcileAt: 1000, reconcileIntervalMs: 15000 }
  );
  assert.equal(r2.reconciled, true);
  assert.equal(r2.activeSession, null);
});

test("cached non-filename OMP match is revalidated when liveSessionId is requested after unwatched rewrite", async () => {
  const dir = "/home/u/.omp/agent/sessions/--q--study-demo--";
  const f = `${dir}/2026-12-30T10-00-00-000Z_other-name.jsonl`;
  let content = [
    JSON.stringify({ type: "title", title: "Cached Other" }),
    JSON.stringify({ type: "session", id: "live-99", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" })
  ].join("\n");
  const fsAdapter = {
    async readFile(p) { return p === f ? content : null; },
    async readdir(p) { return p === dir ? ["2026-12-30T10-00-00-000Z_other-name.jsonl"] : []; },
    async readdirWithTypes(p) { return p === "/home/u/.omp/agent/sessions" ? [{ name: "--q--study-demo--", isDirectory: true }] : []; }
  };
  // Warm cache via title discovery
  const warm = await discoverSessionsForCwd("Q:\\study\\demo", "/home/u", fsAdapter, "omp");
  assert.equal(warm[0].id, "live-99");

  // File rewritten while unwatched to a different internal ID
  content = [
    JSON.stringify({ type: "title", title: "Cached Other" }),
    JSON.stringify({ type: "session", id: "different-id", cwd: "Q:\\study\\demo", timestamp: "2026-12-30T10:00:00Z" })
  ].join("\n");
  const res = await refreshActiveSession(
    { cwd: "Q:\\study\\demo", activeProvider: "omp", paneTitle: "", liveSessionId: "live-99", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    "/home/u",
    fsAdapter,
    { source: "timer", forceRediscover: false, now: 5000 }
  );
  assert.equal(res.activeSession, null);
});

test("parseOmpEntries preserves full parity with parseJsonlLines including title parentId bridges, updatedAt, model_change, string content, and malformed tails", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "omp-parity-1", cwd: "Q:\\study\\vnote", timestamp: "2027-01-01T01:00:00.000Z" }),
    JSON.stringify({ type: "model_change", id: "m0", parentId: null, model: "gemini-4", timestamp: "2027-01-01T01:00:01.000Z" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: "m0",
      timestamp: "2027-01-01T01:00:02.000Z",
      message: { role: "user", content: "string user turn" }
    }),
    JSON.stringify({
      type: "title_change",
      id: "t1",
      parentId: "m1",
      title: "Bridged Title",
      updatedAt: "2027-01-01T01:00:03.000Z"
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "t1",
      timestamp: "2027-01-01T01:00:04.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t".repeat(4000) },
          { type: "text", text: "Calling tool" },
          { type: "toolCall", name: "read", arguments: { role: "toolResult", blob: "x".repeat(4000) } }
        ]
      }
    }),
    JSON.stringify({
      type: "message",
      id: "m3",
      parentId: "m2",
      timestamp: "2027-01-01T01:00:05.000Z",
      message: { role: "toolResult", content: [{ type: "text", text: "z".repeat(20000) }] }
    }),
    JSON.stringify({
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: "2027-01-01T01:00:06.000Z",
      message: { role: "assistant", model: 123, content: [{ type: "text", text: "Done." }] }
    }),
    JSON.stringify({ type: "title_change", title: "Final UpdatedAt Title", updatedAt: "2027-01-01T01:09:00.000Z" }),
    '{"type":"message","id":"partial","message":{"role":"toolResult"}}}'
  ].join("\n");

  const expectedHeader = parseOmpHeaderFromEntries(parseJsonlLines(raw), "");
  const actualHeader = parseOmpHeaderFromEntries(parseOmpEntries(raw), "");
  assert.deepEqual(actualHeader, expectedHeader);
  assert.equal(actualHeader.title, "Final UpdatedAt Title");
  assert.equal(actualHeader.updatedAt, "2027-01-01T01:09:00.000Z");

  const expectedSession = parseOmpSessionFromEntries(parseJsonlLines(raw), { id: "omp-parity-1", filePath: "/tmp/s.jsonl" });
  const actualSession = parseOmpSessionFromEntries(parseOmpEntries(raw), { id: "omp-parity-1", filePath: "/tmp/s.jsonl" });
  assert.deepEqual(actualSession, expectedSession);
  assert.equal(actualSession.messages.length, 2);
  assert.equal(actualSession.messages[0].text, "string user turn");
  assert.equal(actualSession.messages[1].model, 123);
  assert.deepEqual(actualSession.messages[1].tools, ["read"]);
});
