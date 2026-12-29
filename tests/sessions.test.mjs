import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContextKey,
  detectPreferredProvider,
  encodeOmpCwd,
  extractSessionHint,
  isPathWithin,
  normalizePath,
  reconcileContext,
  resolveActiveCwd,
  resolveFocusedTerminalAddress,
  selectBestSession,
  selectVisibleSessions,
  summarizeTools
} from "../mods/coco/sessions.js";

test("normalizePath handles Windows verbatim prefixes, slashes, and case", () => {
  assert.equal(normalizePath("\\\\?\\Q:\\study\\herdr-coco\\"), "q:/study/herdr-coco");
  assert.equal(normalizePath("Q:/study/herdr-coco"), "q:/study/herdr-coco");
  assert.equal(normalizePath("/Users/dev/project/"), "/Users/dev/project");
  assert.equal(normalizePath(""), "");
});

test("isPathWithin is directional (descendant inside root, not parent matching child)", () => {
  assert.equal(isPathWithin("q:/study/demo", "q:/study/demo"), true);
  assert.equal(isPathWithin("q:/study/demo/src", "q:/study/demo"), true);
  assert.equal(isPathWithin("q:/study", "q:/study/demo"), false);
  assert.equal(isPathWithin("q:/study/demo-other", "q:/study/demo"), false);
});

test("encodeOmpCwd matches OMP session folder encoding", () => {
  assert.equal(encodeOmpCwd("Q:\\study\\herdr-coco"), "--q--study-herdr-coco--");
  assert.equal(encodeOmpCwd("/Users/dev/herdr-coco"), "--Users-dev-herdr-coco--");
});

test("detectPreferredProvider identifies OMP and Copilot terminals", () => {
  assert.equal(
    detectPreferredProvider(
      { pane: "p1", terminal: "t1" },
      [{ pane: "p1", terminal: "t1", app: "omp", program: { key: "omp", name: "omp" } }],
      [{ address: "t1", argv: ["omp"] }]
    ),
    "omp"
  );

  assert.equal(
    detectPreferredProvider(
      { pane: "p2", terminal: "t2" },
      [{ pane: "p2", terminal: "t2", title: "GitHub Copilot" }],
      [{ address: "t2", argv: ["copilot"] }]
    ),
    "copilot"
  );

  assert.equal(
    detectPreferredProvider(
      { pane: "p3", terminal: "t3" },
      [{ pane: "p3", terminal: "t3", title: "pwsh" }],
      [{ address: "t3", argv: ["pwsh"] }]
    ),
    null
  );
});

test("extractSessionHint extracts resume/session flags or UUID from terminal metadata", () => {
  assert.equal(
    extractSessionHint(
      { terminal: "t1" },
      [],
      [{ address: "t1", argv: ["copilot", "--resume", "f10a301b-6886-4852-93ce-9822f1b0fcd9"] }]
    ),
    "f10a301b-6886-4852-93ce-9822f1b0fcd9"
  );

  assert.equal(
    extractSessionHint(
      { terminal: "t2" },
      [],
      [{ address: "t2", argv: ["omp", "--session=01a2bab1-c533-76ed-a301-0f4fa9be1edd"] }]
    ),
    "01a2bab1-c533-76ed-a301-0f4fa9be1edd"
  );
});

test("reconcileContext clears manual selection when only pane-derived terminal identity changes", () => {
  const panes = [
    { pane: "p1", terminal: "t1", cwd: "Q:\\study\\demo", app: "omp" },
    { pane: "p2", terminal: "t2", cwd: "Q:\\study\\demo", app: "omp" }
  ];
  const t1 = resolveFocusedTerminalAddress({ pane: "p1", terminal: null }, panes);
  const t2 = resolveFocusedTerminalAddress({ pane: "p2", terminal: null }, panes);
  assert.equal(t1, "t1");
  assert.equal(t2, "t2");

  const key1 = buildContextKey("Q:\\study\\demo", t1, "omp", null);
  const key2 = buildContextKey("Q:\\study\\demo", t2, "omp", null);

  const same = reconcileContext(key1, key1, "omp-old");
  assert.equal(same.changed, false);
  assert.equal(same.manualSessionId, "omp-old");

  const switched = reconcileContext(key1, key2, "omp-old");
  assert.equal(switched.changed, true);
  assert.equal(switched.manualSessionId, null);
  assert.equal(switched.nextContextKey, key2);
});

test("resolveActiveCwd falls back across focus, pane, and space", () => {
  assert.equal(resolveActiveCwd({ cwd: "Q:\\a" }, [], []), "Q:\\a");
  assert.equal(
    resolveActiveCwd({ pane: "p1", cwd: null }, [{ pane: "p1", cwd: "Q:\\b" }], []),
    "Q:\\b"
  );
  assert.equal(
    resolveActiveCwd({ space: "s1", cwd: null }, [], [{ id: "s1", folder: "Q:\\c", active: true }]),
    "Q:\\c"
  );
});

test("selectBestSession honors manual pick, session hint, provider, inUse, and recency", () => {
  const sessions = [
    { id: "omp-old", provider: "omp", cwdExact: true, inUse: false, updatedAt: "2026-12-28T10:00:00Z" },
    { id: "omp-new", provider: "omp", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" },
    { id: "cop-live", provider: "copilot", cwdExact: true, inUse: true, updatedAt: "2026-12-29T10:00:00Z" },
    { id: "cop-old", provider: "copilot", cwdExact: true, inUse: false, updatedAt: "2026-12-25T10:00:00Z" }
  ];

  assert.equal(
    selectBestSession(sessions, { preferredProvider: "omp", manualSessionId: "cop-old" }).id,
    "cop-old"
  );
  assert.equal(
    selectBestSession(sessions, { preferredProvider: "copilot", sessionHint: "omp-old" }).id,
    "omp-old"
  );
  assert.equal(
    selectBestSession(sessions, { preferredProvider: "omp" }).id,
    "omp-new"
  );
  assert.equal(
    selectBestSession(sessions, { preferredProvider: null }).id,
    "cop-live"
  );
  assert.equal(
    selectBestSession(sessions, { preferredProvider: "copilot", manualSessionId: "gone" }).id,
    "cop-live"
  );
});

test("selectVisibleSessions keeps active older session visible when collapsed", () => {
  const sessions = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}` }));
  const collapsed = selectVisibleSessions(sessions, "s7", false, 5);
  assert.equal(collapsed.length, 5);
  assert.equal(collapsed.some((s) => s.id === "s7"), true);

  const expanded = selectVisibleSessions(sessions, "s7", true, 5);
  assert.equal(expanded.length, 8);
});

test("summarizeTools aggregates duplicate tool calls", () => {
  assert.deepEqual(summarizeTools(["read", "read", "bash", "read"]), ["read ×3", "bash"]);
});
