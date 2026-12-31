import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContextKey,
  detectActiveProvider,
  encodeOmpCwd,
  encodeOmpCwdCandidates,
  extractSessionHints,
  isPathWithin,
  normalizePath,
  normalizeTitleForMatch,
  resolveActiveCwd,
  resolveFocusedAgentStatus,
  resolveFocusedPaneTitle,
  resolveFocusedTerminalAddress,
  selectActiveSession,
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
  assert.equal(isPathWithin("/study/demo", "/"), true);
  assert.equal(isPathWithin("c:/study/demo", "c:/"), true);
  assert.equal(isPathWithin("d:/study/demo", "c:/"), false);
});

test("encodeOmpCwd matches OMP session folder encoding", () => {
  assert.equal(encodeOmpCwd("Q:\\study\\herdr-coco"), "--q--study-herdr-coco--");
  assert.equal(encodeOmpCwd("/Users/dev/herdr-coco"), "--Users-dev-herdr-coco--");
  // Home-relative OMP >= 19.x encoding
  assert.equal(encodeOmpCwd("C:\\Users\\tanle\\study\\vnote-mobile", "C:\\Users\\tanle"), "-study-vnote-mobile");
  assert.equal(encodeOmpCwd("C:\\Users\\tanle", "C:\\Users\\tanle"), "-");
  assert.equal(encodeOmpCwd("/Users/dev/herdr-coco", "/Users/dev"), "-herdr-coco");
  assert.equal(encodeOmpCwd("/Users/dev", "/Users/dev"), "-");
  // Root home directory edge cases
  assert.equal(encodeOmpCwd("/study/demo", "/"), "-study-demo");
  assert.equal(encodeOmpCwd("C:\\study\\demo", "C:\\"), "-study-demo");
  // Outside home directory falls back to legacy absolute encoding
  assert.equal(encodeOmpCwd("Q:\\study\\herdr-coco", "C:\\Users\\tanle"), "--q--study-herdr-coco--");
  assert.equal(encodeOmpCwd("C:\\Users\\tanle-other\\proj", "C:\\Users\\tanle"), "--c--users-tanle-other-proj--");
});

test("encodeOmpCwdCandidates returns home-relative and legacy candidates when inside homeDir", () => {
  assert.deepEqual(
    encodeOmpCwdCandidates("C:\\Users\\tanle\\study\\vnote-mobile", "C:\\Users\\tanle"),
    ["-study-vnote-mobile", "--c--users-tanle-study-vnote-mobile--"]
  );
  assert.deepEqual(
    encodeOmpCwdCandidates("Q:\\study\\herdr-coco", "C:\\Users\\tanle"),
    ["--q--study-herdr-coco--"]
  );
  assert.deepEqual(encodeOmpCwdCandidates(""), []);
});

test("detectActiveProvider uses authoritative metadata and ignores shell panes with misleading titles", () => {
  // hc ls --json reports terminal.agent = "omp"
  assert.equal(
    detectActiveProvider(
      { pane: "p1", terminal: "t12" },
      [{ pane: "p1", terminal: "t12", title: "📓 AGENTS: Refine VNote notebook MCP routing" }],
      [{ address: "t12", agent: "omp" }]
    ),
    "omp"
  );

  // Copilot CLI terminal
  assert.equal(
    detectActiveProvider(
      { pane: "p2", terminal: "t2" },
      [{ pane: "p2", terminal: "t2", title: "GitHub Copilot" }],
      [{ address: "t2", agent: "copilot", argv: ["copilot"] }]
    ),
    "copilot"
  );

  // Plain PowerShell pane whose title mentions Copilot must NOT match Copilot
  assert.equal(
    detectActiveProvider(
      { pane: "p3", terminal: "t10" },
      [{ pane: "p3", terminal: "t10", title: "Working on Copilot and OMP", program: { shell: true, agent: false } }],
      [{ address: "t10", agent: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }]
    ),
    null
  );

  // Pane with authoritative shell program.key (without shell boolean) must NOT match title
  assert.equal(
    detectActiveProvider(
      { pane: "p4", terminal: "t11" },
      [{ pane: "p4", terminal: "t11", title: "Copilot notes", program: { key: "bash" } }],
      [{ address: "t11" }]
    ),
    null
  );
});

test("extractSessionHints separates live session ID from launch-time argv hints", () => {
  const hints = extractSessionHints(
    { terminal: "t1" },
    [{ pane: "p1", terminal: "t1", title: "Session 01a2bab1-c533-76ed-a301-0f4fa9be1edd" }],
    [{ address: "t1", argv: ["omp", "--resume", "f10a301b-6886-4852-93ce-9822f1b0fcd9"] }]
  );
  assert.equal(hints.liveSessionId, "01a2bab1-c533-76ed-a301-0f4fa9be1edd");
  assert.equal(hints.launchSessionHint, "f10a301b-6886-4852-93ce-9822f1b0fcd9");

  const opaque = extractSessionHints(
    { terminal: "t2" },
    [],
    [{ address: "t2", report: { sessionId: "opaque-session-42" }, argv: ["omp", "--session=legacy-99"] }]
  );
  assert.equal(opaque.liveSessionId, "opaque-session-42");
  assert.equal(opaque.launchSessionHint, "legacy-99");
});

test("resolveFocusedPaneTitle and resolveFocusedTerminalAddress use focused pane fallback", () => {
  const panes = [
    { pane: "p1", terminal: "t1", title: "📓 AGENTS: Refine VNote notebook MCP routing" },
    { pane: "p2", terminal: "t2", title: "Other" }
  ];
  assert.equal(resolveFocusedTerminalAddress({ pane: "p1", terminal: null }, panes), "t1");
  assert.equal(
    resolveFocusedPaneTitle({ pane: "p1", terminal: null }, panes),
    "📓 AGENTS: Refine VNote notebook MCP routing"
  );
  assert.notEqual(
    buildContextKey("Q:\\demo", "t1", "omp", "Title A", null, null),
    buildContextKey("Q:\\demo", "t1", "omp", "Title B", null, null)
  );
  assert.notEqual(
    buildContextKey("Q:\\demo", "t1", "omp", "Same Title", null, null),
    buildContextKey("Q:\\demo", "t2", "omp", "Same Title", null, null)
  );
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

test("selectActiveSession enforces explicit no-match policy and live title precedence", () => {
  const ompSessions = [
    { id: "omp-1", provider: "omp", title: "📓 AGENTS: Refine VNote notebook MCP routing", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" },
    { id: "omp-2", provider: "omp", title: "🐛 FIX: Resolve auth timeout", cwdExact: true, inUse: false, updatedAt: "2026-12-29T10:00:00Z" }
  ];

  // Unmatched liveSessionId returns null (never falls back to history)
  assert.equal(
    selectActiveSession(ompSessions, { provider: "omp", liveSessionId: "00000000-0000-0000-0000-000000000000" }),
    null
  );

  // Live pane title beats stale launch-time --resume hint (same-terminal session switch)
  assert.equal(
    selectActiveSession(ompSessions, {
      provider: "omp",
      launchSessionHint: "omp-1",
      paneTitle: "FIX: Resolve auth timeout"
    })?.id,
    "omp-2"
  );

  // Multiple OMP sessions with no title, no liveSessionId, and no hint returns null (no guessing)
  assert.equal(
    selectActiveSession(ompSessions, { provider: "omp", paneTitle: "" }),
    null
  );

  // Duplicate OMP titles without distinguishing hint return null (no guessing by recency)
  const dupOmp = [
    { id: "omp-a", provider: "omp", title: "Refactor parser", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" },
    { id: "omp-b", provider: "omp", title: "Refactor parser", cwdExact: true, inUse: false, updatedAt: "2026-12-29T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(dupOmp, { provider: "omp", paneTitle: "Refactor parser" }), null);
  assert.equal(
    selectActiveSession(dupOmp, { provider: "omp", paneTitle: "Refactor parser", launchSessionHint: "omp-b" })?.id,
    "omp-b"
  );

  // Short exact title (e.g. "Fix" or "调试") beats stale launch hint
  const shortTitleOmp = [
    { id: "omp-old-1", provider: "omp", title: "Old task", cwdExact: true, inUse: false, updatedAt: "2026-12-29T10:00:00Z" },
    { id: "omp-short", provider: "omp", title: "调试", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" }
  ];
  assert.equal(
    selectActiveSession(shortTitleOmp, { provider: "omp", launchSessionHint: "omp-old-1", paneTitle: "调试" })?.id,
    "omp-short"
  );

  // Authoritative opaque live ID must match exact only (never prefix-match even a single candidate)
  const singlePrefixOmp = [
    { id: "opaque-session-420", provider: "omp", title: "A", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(singlePrefixOmp, { provider: "omp", liveSessionId: "opaque-session-42" }), null);
  assert.equal(
    selectActiveSession(singlePrefixOmp, { provider: "omp", launchSessionHint: "opaque-session-42" })?.id,
    "opaque-session-420"
  );

  // Ambiguous launch prefix returns null
  const multiPrefixOmp = [
    ...singlePrefixOmp,
    { id: "opaque-session-421", provider: "omp", title: "B", cwdExact: true, inUse: false, updatedAt: "2026-12-29T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(multiPrefixOmp, { provider: "omp", launchSessionHint: "opaque-session-42" }), null);

  // Single unambiguous OMP session in exact cwd matches
  assert.equal(
    selectActiveSession([ompSessions[0]], { provider: "omp", paneTitle: "" })?.id,
    "omp-1"
  );

  // Inactive Copilot sessions must NEVER match even when ID, title, or launch hint matches
  const copInactive = [
    { id: "cop-old", provider: "copilot", title: "Debug auth", cwdExact: true, inUse: false, updatedAt: "2026-12-30T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(copInactive, { provider: "copilot" }), null);
  assert.equal(selectActiveSession(copInactive, { provider: "copilot", liveSessionId: "cop-old" }), null);
  assert.equal(selectActiveSession(copInactive, { provider: "copilot", paneTitle: "Debug auth" }), null);
  assert.equal(selectActiveSession(copInactive, { provider: "copilot", launchSessionHint: "cop-old" }), null);

  // Single locked Copilot session matches; two ambiguous locked Copilot sessions return null
  const copOneLive = [
    ...copInactive,
    { id: "cop-live-1", provider: "copilot", title: "Live 1", cwdExact: true, inUse: true, updatedAt: "2026-12-29T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(copOneLive, { provider: "copilot" })?.id, "cop-live-1");

  const copTwoLive = [
    ...copOneLive,
    { id: "cop-live-2", provider: "copilot", title: "Live 2", cwdExact: true, inUse: true, updatedAt: "2026-12-30T10:00:00Z" }
  ];
  assert.equal(selectActiveSession(copTwoLive, { provider: "copilot" }), null);
  assert.equal(
    selectActiveSession(copTwoLive, { provider: "copilot", paneTitle: "Live 2" })?.id,
    "cop-live-2"
  );
});

test("summarizeTools aggregates duplicate tool calls", () => {
  assert.deepEqual(summarizeTools(["read", "read", "bash", "read"]), ["read ×3", "bash"]);
});

test("normalizeTitleForMatch and buildContextKey ignore OMP pi spinner/status prefixes", () => {
  assert.equal(
    normalizeTitleForMatch("π > 󰆒 PASTE: Clarify code block paste behavior"),
    "paste: clarify code block paste behavior"
  );
  assert.equal(
    normalizeTitleForMatch("π ⠋ 󰆒 PASTE: Clarify code block paste behavior"),
    "paste: clarify code block paste behavior"
  );
  assert.equal(normalizeTitleForMatch("π ⣄ 调试"), "调试");
  assert.equal(normalizeTitleForMatch("π-calculus"), "π-calculus");

  assert.equal(
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π ⠋ 󰆒 PASTE: Clarify", null, null),
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π ⠙ 󰆒 PASTE: Clarify", null, null)
  );
  assert.equal(
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π ⠋ 󰆒 PASTE: Clarify", null, null),
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π > 󰆒 PASTE: Clarify", null, null)
  );

  // Short title with OMP spinner prefix still matches exactly
  const sessions = [
    { id: "omp-1", provider: "omp", title: "调试", cwdExact: true, inUse: false, updatedAt: "2026-12-31T10:00:00Z" }
  ];
  assert.equal(
    selectActiveSession(sessions, { provider: "omp", paneTitle: "π ⠋ 调试" })?.id,
    "omp-1"
  );
  assert.equal(
    normalizeTitleForMatch("π π ⟳ DELTA: Make updater script output more detailed"),
    "delta: make updater script output more detailed"
  );
  assert.equal(
    normalizeTitleForMatch("󰚰 DELTA: Make updater script output more detailed"),
    "delta: make updater script output more detailed"
  );
  assert.equal(
    normalizeTitleForMatch("π-calculus notes"),
    "π-calculus notes"
  );
  assert.equal(
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π π ⟳ DELTA: Make updater script output more detailed", null, null),
    buildContextKey("Q:\\study\\vnote", "t10", "omp", "π π ⠋ DELTA: Make updater script output more detailed", null, null)
  );
});

test("selectActiveSession suppresses uniqueness-dependent fallbacks when discovery is incomplete", () => {
  const singleOmp = [
    { id: "omp-unrelated-001", provider: "omp", title: "Unrelated huge session", cwdExact: true, inUse: false, updatedAt: "2026-12-31T10:00:00Z" }
  ];
  // Single-exact-CWD fallback must NOT fire on incomplete discovery
  assert.equal(
    selectActiveSession(singleOmp, { provider: "omp", paneTitle: "Other task", complete: false }),
    null
  );
  // Prefix launch hint must NOT fire on incomplete discovery
  assert.equal(
    selectActiveSession(singleOmp, { provider: "omp", launchSessionHint: "omp-unrelated", complete: false }),
    null
  );
  // Exact liveSessionId and exact title match still succeed on incomplete discovery
  assert.equal(
    selectActiveSession(singleOmp, { provider: "omp", liveSessionId: "omp-unrelated-001", complete: false })?.id,
    "omp-unrelated-001"
  );
  assert.equal(
    selectActiveSession(singleOmp, { provider: "omp", paneTitle: "π > Unrelated huge session", complete: false })?.id,
    "omp-unrelated-001"
  );
});

test("selectActiveSession defers substring title and stale launch hint when discovery is incomplete", () => {
  const partial = [
    { id: "omp-partial", provider: "omp", title: "Implement paste", cwdExact: true, inUse: false, updatedAt: "2026-12-31T10:00:00Z" }
  ];
  // Substring match (score === 1) must wait for complete discovery so an older exact title isn't shadowed
  assert.equal(
    selectActiveSession(partial, { provider: "omp", paneTitle: "Implement paste behavior", complete: false }),
    null
  );
  assert.equal(
    selectActiveSession(partial, { provider: "omp", paneTitle: "Implement paste behavior", complete: true })?.id,
    "omp-partial"
  );
  // Stale launch hint must not preempt a live pane title while discovery is incomplete
  assert.equal(
    selectActiveSession(partial, {
      provider: "omp",
      paneTitle: "Different live title",
      launchSessionHint: "omp-partial",
      complete: false
    }),
    null
  );
});

test("resolveFocusedAgentStatus reads focused agent/pane/terminal status", () => {
  assert.equal(
    resolveFocusedAgentStatus(
      { pane: "p1", terminal: "t10" },
      [{ pane: "p1", terminal: "t10", status: "idle" }],
      [{ address: "t10", status: "done" }],
      [{ address: "t10", status: "working" }]
    ),
    "done"
  );
  assert.equal(
    resolveFocusedAgentStatus(
      { pane: "p1", terminal: "t10" },
      [{ pane: "p1", terminal: "t10", status: "Working" }],
      [],
      []
    ),
    "working"
  );
  assert.equal(
    resolveFocusedAgentStatus(
      { pane: "p1", terminal: "t10" },
      [{ pane: "p1", terminal: "t10" }],
      [],
      [{ address: "t10", status: "  Done  " }]
    ),
    "done"
  );
  assert.equal(resolveFocusedAgentStatus({ pane: "p1" }, [], [], []), "");
});
