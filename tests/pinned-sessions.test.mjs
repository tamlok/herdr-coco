import test from "node:test";
import assert from "node:assert/strict";
import {
  PINNED_SESSIONS_STORAGE_KEY,
  buildProvisionalPinnedRecord,
  buildResumeArgv,
  buildResumeTabArgs,
  createFsAdapter,
  detachPinnedSessionAddress,
  formatPinnedSessionLabels,
  getOfflinePinnedSessions,
  inspectLiveAgent,
  isLocalAgent,
  isRecoverablePinnedSession,
  loadPinnedSessions,
  matchRecoveringAgent,
  reconcileLoadedPinnedSessions,
  removePinnedSessionByAddress,
  removePinnedSessionByKey,
  resolveAgentCwd,
  resolvePinnedAgentSession,
  resolveRecoveryFolder,
  resolveRecoverySpace,
  savePinnedSessions,
  upsertPinnedSession
} from "../mods/coco/pinned-sessions.js";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    }
  };
}

function createFakeFs(files = {}, dirs = new Set()) {
  const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const dirSet = new Set([...dirs].map(norm));

  // Ensure all parent dirs of files exist in dirSet.
  for (const key of fileMap.keys()) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      dirSet.add(parts.slice(0, i).join("/"));
    }
  }

  return {
    async readdirWithTypes(dirPath) {
      const target = norm(dirPath);
      const children = new Map();
      for (const d of dirSet) {
        if (!d.startsWith(`${target}/`)) continue;
        const rest = d.slice(target.length + 1);
        const first = rest.split("/")[0];
        if (first) children.set(first, true);
      }
      for (const f of fileMap.keys()) {
        if (!f.startsWith(`${target}/`)) continue;
        const rest = f.slice(target.length + 1);
        if (!rest.includes("/")) {
          if (!children.has(rest)) children.set(rest, false);
        }
      }
      return [...children.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    async readdir(dirPath) {
      const entries = await this.readdirWithTypes(dirPath);
      return entries.map((e) => e.name);
    },
    async readFile(filePath) {
      return fileMap.get(norm(filePath)) ?? null;
    },
    async dirExists(dirPath) {
      return dirSet.has(norm(dirPath));
    }
  };
}

test("loadPinnedSessions and savePinnedSessions round-trip records and tolerate corrupt storage", () => {
  const storage = createMemoryStorage();
  const records = [
    {
      key: "omp:sess-1",
      address: "t1",
      provider: "omp",
      sessionId: "sess-1",
      filePath: "C:/Users/u/.omp/agent/sessions/--q-repo--/2026-12-30T10-00-00-000Z_sess-1.jsonl",
      sessionCwd: "Q:/repo",
      displayCwd: "Q:/repo",
      title: "Refactor auth",
      spaceName: "repo",
      program: { key: "omp", name: "OMP", icon: "icons/omp.svg", tint: true },
      pinnedAt: 1000,
      updatedAt: 2000
    }
  ];
  savePinnedSessions(storage, records);
  const loaded = loadPinnedSessions(storage);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].key, "omp:sess-1");
  assert.equal(loaded[0].sessionCwd, "Q:/repo");

  const corrupt = createMemoryStorage({ [PINNED_SESSIONS_STORAGE_KEY]: "{not valid json" });
  assert.deepEqual(loadPinnedSessions(corrupt), []);
});

test("resolveAgentCwd resolves pane -> terminal -> space and never steals an unrelated focused pane cwd", () => {
  const panes = [
    { pane: "p1", terminal: "t1", focused: true, cwd: "Q:/focused-other" },
    { pane: "p2", terminal: "t2", focused: false, cwd: "Q:/pane-two" },
    { pane: "p3", terminal: "t3", focused: false, cwd: "" }
  ];
  const terminals = [
    { address: "t2", cwd: "Q:/term-two" },
    { address: "t3", cwd: "Q:/term-three" },
    { address: "t4", cwd: "" }
  ];
  const spaces = [
    { id: "s1", folder: "Q:/space-one" },
    { id: "s2", folder: "Q:/space-two" }
  ];

  assert.equal(resolveAgentCwd({ pane: "p2", address: "t2", space: "s1" }, panes, terminals, spaces), "Q:/pane-two");
  assert.equal(resolveAgentCwd({ pane: "p3", address: "t3", space: "s1" }, panes, terminals, spaces), "Q:/term-three");
  assert.equal(resolveAgentCwd({ pane: "p4", address: "t4", space: "s2" }, panes, terminals, spaces), "Q:/space-two");
  // Never falls back to focused pane p1's cwd:
  assert.equal(resolveAgentCwd({ pane: "p5", address: "t5", space: "s9" }, panes, terminals, spaces), "");
});

test("isLocalAgent and inspectLiveAgent ignore remote machines and unsupported providers", () => {
  const spaces = [
    { id: "s1", folder: "Q:/repo", machine: null },
    { id: "s2", folder: "/srv/app", machine: "vps" }
  ];
  assert.equal(isLocalAgent({ address: "t1", space: "s1" }, spaces), true);
  assert.equal(isLocalAgent({ address: "vps/t1", space: "s1" }, spaces), false);
  assert.equal(isLocalAgent({ address: "t2", space: "s2" }, spaces), false);

  const unsupported = inspectLiveAgent(
    { address: "t3", pane: "p3", space: "s1", app: "claude-code", program: { key: "claude", name: "Claude Code" } },
    [{ pane: "p3", terminal: "t3", cwd: "Q:/repo" }],
    [{ address: "t3", argv: ["claude"] }],
    [],
    spaces
  );
  assert.equal(unsupported, null);
});

test("resolvePinnedAgentSession preserves recorded sessionCwd separately from live displayCwd", async () => {
  const homeDir = "C:/Users/u";
  const ompFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_abc12345.jsonl`;
  const fakeFs = createFakeFs({
    [ompFile]: [
      JSON.stringify({ type: "session", id: "abc12345", title: "Fix sidebar", cwd: "Q:/repo", timestamp: "2026-12-30T10:00:00Z" })
    ].join("\n")
  });

  const agent = {
    address: "t1",
    pane: "p1",
    space: "s1",
    space_name: "repo",
    title: "Fix sidebar",
    app: "omp",
    program: { key: "omp", name: "OMP", icon: "icons/omp.svg", tint: true }
  };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp"] }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, null, 5000);
  assert.equal(resolved.key, "omp:abc12345");
  assert.equal(resolved.sessionId, "abc12345");
  assert.equal(resolved.filePath.toLowerCase(), ompFile.toLowerCase());
  assert.equal(resolved.sessionCwd, "Q:/repo");
  assert.equal(resolved.displayCwd, "Q:/repo");

  // When a session header has NO recorded cwd, sessionCwd stays null (never polluted by displayCwd).
  const ompNoCwdFile = `${homeDir}/.omp/agent/sessions/--q--nocwd--/2026-12-30T10-00-00-000Z_nocwd123.jsonl`;
  const fakeFsNoCwd = createFakeFs({
    [ompNoCwdFile]: JSON.stringify({ type: "session", id: "nocwd123", title: "No CWD session" })
  });
  const agentNoCwd = { ...agent, address: "t2", pane: "p2", title: "No CWD session" };
  const infoNoCwd = inspectLiveAgent(
    agentNoCwd,
    [{ pane: "p2", terminal: "t2", cwd: "Q:/nocwd" }],
    [{ address: "t2", argv: ["omp"] }],
    [agentNoCwd],
    [{ id: "s1", folder: "Q:/nocwd" }]
  );
  const resolvedNoCwd = await resolvePinnedAgentSession(infoNoCwd, homeDir, fakeFsNoCwd, null, 5000);
  assert.equal(resolvedNoCwd.sessionId, "nocwd123");
  assert.equal(resolvedNoCwd.sessionCwd, null);
  assert.equal(resolvedNoCwd.displayCwd, "Q:/nocwd");
});

test("provisional record upgrades on resolution, persists after /exit, and clears on explicit unpin", () => {
  const agent = {
    address: "t1",
    pane: "p1",
    space: "s1",
    space_name: "repo",
    title: "Working",
    app: "copilot",
    program: { key: "copilot", name: "Copilot", icon: "icons/copilot.svg", tint: true }
  };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["copilot"] }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );

  // 1. Provisional record created immediately on pin before discovery finishes.
  const provisional = buildProvisionalPinnedRecord(info, null, 1000);
  assert.equal(provisional.key, "addr:t1");
  assert.equal(isRecoverablePinnedSession(provisional), false);

  let records = upsertPinnedSession([], provisional);
  assert.equal(records.length, 1);

  // 2. Upgraded once session is matched.
  records = upsertPinnedSession(records, {
    ...provisional,
    key: "copilot:11111111-2222-3333-4444-555555555555",
    sessionId: "11111111-2222-3333-4444-555555555555",
    sessionCwd: "Q:/repo",
    title: "Copilot task"
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "copilot:11111111-2222-3333-4444-555555555555");
  assert.equal(isRecoverablePinnedSession(records[0]), true);

  // 3. While live, not offline.
  assert.equal(getOfflinePinnedSessions(records, [agent]).length, 0);

  // 4. After /exit (t1 disappears from agents()), becomes an offline Session item.
  const offline = getOfflinePinnedSessions(records, []);
  assert.equal(offline.length, 1);
  assert.equal(offline[0].sessionId, "11111111-2222-3333-4444-555555555555");

  // 5. Explicit unpin removes it.
  assert.equal(removePinnedSessionByAddress(records, "t1").length, 0);
  assert.equal(removePinnedSessionByKey(records, records[0].key).length, 0);
});

test("buildResumeTabArgs prefers existing/unknown recorded sessionCwd, falls back on missing, and rejects remote spaces", () => {
  const ompRec = {
    key: "omp:abc12345",
    provider: "omp",
    sessionId: "abc12345",
    filePath: "C:/Users/u/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_abc12345.jsonl",
    sessionCwd: "Q:/repo",
    displayCwd: "Q:/other"
  };

  // Recorded CWD exists -> follow recorded workspace CWD first, opened in current workspace space.
  assert.deepEqual(
    buildResumeTabArgs(ompRec, {
      activeSpaceId: "space-current",
      sessionCwdStatus: "exists",
      fallbackFolder: "Q:/workspace-b"
    }),
    {
      space: "space-current",
      folder: "Q:/repo",
      argv: ["omp", "--resume", ompRec.filePath]
    }
  );

  // Recorded CWD outside sandbox ("unknown") -> keep recorded CWD rather than discarding it.
  assert.equal(
    resolveRecoveryFolder(ompRec, { sessionCwdStatus: "unknown", fallbackFolder: "Q:/workspace-b" }),
    "Q:/repo"
  );

  // Recorded CWD deleted/missing -> fall back to current workspace folder (NOT displayCwd).
  assert.equal(
    resolveRecoveryFolder(ompRec, { sessionCwdStatus: "missing", fallbackFolder: "Q:/workspace-b" }),
    "Q:/workspace-b"
  );
  assert.deepEqual(
    buildResumeTabArgs(ompRec, {
      activeSpaceId: "space-current",
      sessionCwdStatus: "missing",
      fallbackFolder: "Q:/workspace-b"
    }),
    {
      space: "space-current",
      folder: "Q:/workspace-b",
      argv: ["omp", "--resume", ompRec.filePath]
    }
  );

  // Remote machine space must be rejected for local session recovery.
  assert.equal(
    buildResumeTabArgs(ompRec, {
      activeSpaceId: "vps/s1",
      activeSpaceMachine: "vps",
      sessionCwdStatus: "exists",
      fallbackFolder: "/srv/app"
    }),
    null
  );
  assert.equal(
    resolveRecoverySpace([
      { id: "vps/s1", active: true, machine: "vps" },
      { id: "local-1", active: false, machine: null }
    ])?.id,
    "local-1"
  );

  // OMP without filePath falls back to sessionId.
  assert.deepEqual(buildResumeArgv({ provider: "omp", sessionId: "abc12345", filePath: null }), [
    "omp",
    "--resume",
    "abc12345"
  ]);

  // Copilot resumes by sessionId.
  assert.deepEqual(
    buildResumeTabArgs(
      {
        provider: "copilot",
        sessionId: "11111111-2222-3333-4444-555555555555",
        sessionCwd: null
      },
      { activeSpaceId: "space-current", sessionCwdStatus: "missing", fallbackFolder: "Q:/workspace-b" }
    ),
    {
      space: "space-current",
      folder: "Q:/workspace-b",
      argv: ["copilot", "--resume", "11111111-2222-3333-4444-555555555555"]
    }
  );
});

test("matchRecoveringAgent matches only newly spawned terminal with exact session identity", () => {
  const ompPath = "C:/Users/u/.omp/agent/sessions/--q-repo--/2026-12-30T10-00-00-000Z_abc12345.jsonl";
  const record = {
    key: "omp:abc12345",
    provider: "omp",
    sessionId: "abc12345",
    filePath: ompPath
  };

  const existingAgent = { address: "t1", pane: "p1", space: "s1", app: "omp" };
  const unrelatedNewAgent = { address: "t2", pane: "p2", space: "s1", app: "omp" };
  const resumedNewAgent = { address: "t3", pane: "p3", space: "s1", app: "omp" };

  const panes = [
    { pane: "p1", terminal: "t1", cwd: "Q:/repo" },
    { pane: "p2", terminal: "t2", cwd: "Q:/repo" },
    { pane: "p3", terminal: "t3", cwd: "Q:/repo" }
  ];
  const terminals = [
    { address: "t1", argv: ["omp", "--resume", ompPath] },
    { address: "t2", argv: ["omp"] },
    { address: "t3", argv: ["omp", "--resume", ompPath] }
  ];
  const spaces = [{ id: "s1", folder: "Q:/repo" }];

  // Two same-provider agents in the same directory: only newly launched t3 with exact resume hint matches!
  const matched = matchRecoveringAgent(record, {
    existingAddresses: new Set(["t1"]),
    liveAgents: [existingAgent, unrelatedNewAgent, resumedNewAgent],
    paneList: panes,
    terminalList: terminals,
    spaceList: spaces
  });
  assert.equal(matched?.address, "t3");
  // Conflicting live sessionId must never match even if launch argv matched.
  const conflictingTerminals = [
    ...terminals.slice(0, 2),
    { address: "t3", argv: ["omp", "--resume", ompPath], report: { sessionId: "different-session" } }
  ];
  const conflictResult = matchRecoveringAgent(record, {
    existingAddresses: new Set(["t1"]),
    liveAgents: [existingAgent, unrelatedNewAgent, resumedNewAgent],
    paneList: panes,
    terminalList: conflictingTerminals,
    spaceList: spaces
  });
  assert.equal(conflictResult, null);
});


test("stale OMP launch path does not override authoritative live sessionId and drops stale filePath", async () => {
  const homeDir = "C:/Users/u";
  const oldFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T09-00-00-000Z_old11111.jsonl`;
  const newFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_new22222.jsonl`;
  const fakeFs = createFakeFs({
    [oldFile]: JSON.stringify({ type: "session", id: "old11111", title: "Old session", cwd: "Q:/repo" }),
    [newFile]: JSON.stringify({ type: "session", id: "new22222", title: "New session", cwd: "Q:/repo" })
  });
  const agent = { address: "t1", pane: "p1", space: "s1", space_name: "repo", app: "omp", title: "New session" };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp", "--resume", oldFile], report: { sessionId: "new22222" } }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, {
    key: "omp:old11111",
    provider: "omp",
    sessionId: "old11111",
    filePath: oldFile,
    sessionCwd: "Q:/old-repo"
  });
  assert.equal(resolved.sessionId, "new22222");
  assert.equal(resolved.filePath.toLowerCase(), newFile.toLowerCase());
  assert.equal(resolved.sessionCwd, "Q:/repo");

  // Provisional update when liveSessionId changes clears stale filePath and sessionCwd.
  const prov = buildProvisionalPinnedRecord(info, {
    key: "omp:old11111",
    provider: "omp",
    sessionId: "old11111",
    filePath: oldFile,
    sessionCwd: "Q:/old-repo"
  });
  assert.equal(prov.sessionId, "new22222");
  assert.equal(prov.filePath, null);
  assert.equal(prov.sessionCwd, null);
});

test("detaching terminal address on exit prevents terminal reuse from hiding or deleting saved sessions", () => {
  let records = upsertPinnedSession([], {
    key: "omp:sess-1",
    address: "t1",
    provider: "omp",
    sessionId: "sess-1",
    filePath: "C:/Users/u/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_sess-1.jsonl",
    sessionCwd: "Q:/repo",
    title: "First session"
  });
  // Agent exits -> detach address t1.
  records = detachPinnedSessionAddress(records, "t1");
  assert.equal(records[0].address, null);

  // User starts another agent in the same shell terminal t1: saved session stays visible offline!
  const reusedLiveAgent = { address: "t1", pane: "p1", space: "s1", app: "omp" };
  assert.equal(getOfflinePinnedSessions(records, [reusedLiveAgent]).length, 1);

  // Unpinning the new agent on t1 does NOT delete the detached saved session!
  records = removePinnedSessionByAddress(records, "t1");
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "omp:sess-1");
});

test("post-exit Copilot discovery matches exited unlocked session by title and never steals another locked session", async () => {
  const homeDir = "C:/Users/u";
  const exitedDir = `${homeDir}/.copilot/session-state/11111111-1111-1111-1111-111111111111`;
  const otherActiveDir = `${homeDir}/.copilot/session-state/22222222-2222-2222-2222-222222222222`;
  const fakeFs = createFakeFs({
    [`${exitedDir}/workspace.yaml`]: "id: 11111111-1111-1111-1111-111111111111\ncwd: Q:/repo\nsummary: My exited task\n",
    [`${exitedDir}/events.jsonl`]: "{}\n",
    [`${otherActiveDir}/workspace.yaml`]: "id: 22222222-2222-2222-2222-222222222222\ncwd: Q:/repo\nsummary: Other active task\n",
    [`${otherActiveDir}/events.jsonl`]: "{}\n",
    [`${otherActiveDir}/inuse.999.lock`]: "999"
  });
  const agent = { address: "t1", pane: "p1", space: "s1", app: "copilot", title: "My exited task" };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["copilot"] }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, null, 5000, { postExit: true });
  assert.equal(resolved.sessionId, "11111111-1111-1111-1111-111111111111");
  assert.equal(resolved.address, null);

  // Without matching title/id, post-exit MUST NOT steal the other locked session!
  const unknownInfo = { ...info, paneTitle: "Unrelated title" };
  const unresolved = await resolvePinnedAgentSession(unknownInfo, homeDir, fakeFs, null, 5000, { postExit: true });
  assert.equal(unresolved.sessionId, null);
});

test("createFsAdapter.probeDir distinguishes missing directories from sandbox/access errors", async () => {
  const adapter = createFsAdapter({
    async exists(p) {
      if (p === "Q:/missing") return false;
      if (p === "Q:/sandboxed") throw new Error("EACCES: outside home");
      return true;
    },
    async readdir(p) {
      if (p === "Q:/exists") return [];
      const err = new Error("ENOENT: no such file");
      err.code = "ENOENT";
      throw err;
    },
    async readFile() {
      return null;
    }
  });
  assert.equal(await adapter.probeDir("Q:/exists"), "exists");
  assert.equal(await adapter.probeDir("Q:/missing"), "missing");
  assert.equal(await adapter.probeDir("Q:/sandboxed"), "unknown");
});

test("formatPinnedSessionLabels derives readable primary and detail labels", () => {
  assert.deepEqual(
    formatPinnedSessionLabels({ spaceName: "herdr-coco", sessionCwd: "Q:/study/herdr-coco", title: "Pin sessions" }),
    { primary: "herdr-coco", detail: "Pin sessions" }
  );
  assert.deepEqual(
    formatPinnedSessionLabels({ spaceName: "", sessionCwd: "Q:/study/herdr-coco", title: "herdr-coco" }),
    { primary: "herdr-coco", detail: "" }
  );
});

test("provisional -> exit -> post-exit discovery replaces addr:t1 atomically with exactly one offline row", async () => {
  const homeDir = "C:/Users/u";
  const ompFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_exit1234.jsonl`;
  const fakeFs = createFakeFs({
    [ompFile]: [
      JSON.stringify({ type: "session", id: "exit1234", cwd: "Q:/repo" }),
      JSON.stringify({ type: "title", title: "Quick exit" })
    ].join("\n")
  });
  const agent = { address: "t1", pane: "p1", space: "s1", space_name: "repo", app: "omp", title: "Quick exit" };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp"] }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );

  // Provisional record created before discovery completes.
  const provisional = buildProvisionalPinnedRecord(info, null, 1000);
  let records = upsertPinnedSession([], provisional);
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "addr:t1");
  assert.equal(records[0].resolved, false);

  // Agent exits before discovery completes; post-exit discovery resolves and replaces addr:t1 atomically.
  const postExitResolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, provisional, 2000, { postExit: true });
  assert.equal(postExitResolved.address, null);
  assert.equal(postExitResolved.resolved, true);

  records = upsertPinnedSession(records, postExitResolved, {
    replaceAddress: "t1",
    replaceKey: provisional.key
  });
  const offline = getOfflinePinnedSessions(records, []);
  assert.equal(offline.length, 1);
  assert.equal(offline[0].key, "omp:exit1234");
  assert.equal(offline[0].sessionCwd, "Q:/repo");
});

test("session identity change on same terminal supersedes provisional launch identity and keeps one live binding", async () => {
  const homeDir = "C:/Users/u";
  const oldFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T09-00-00-000Z_old11111.jsonl`;
  const newFile = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_new22222.jsonl`;
  const fakeFs = createFakeFs({
    [oldFile]: JSON.stringify({ type: "session", id: "old11111", title: "Old session", cwd: "Q:/repo" }),
    [newFile]: JSON.stringify({ type: "session", id: "new22222", title: "New session", cwd: "Q:/repo" })
  });

  // Terminal initially launched with --resume oldFile (hinted provisional record, resolved: false).
  let records = upsertPinnedSession([], {
    key: "omp:old11111",
    address: "t1",
    provider: "omp",
    sessionId: "old11111",
    filePath: oldFile,
    resolved: false
  });

  // Live agent now reports sessionId new22222.
  const agent = { address: "t1", pane: "p1", space: "s1", space_name: "repo", app: "omp", title: "New session" };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp", "--resume", oldFile], report: { sessionId: "new22222" } }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, records[0], 3000);
  records = upsertPinnedSession(records, resolved, { replaceAddress: "t1", replaceKey: records[0].key });

  // Superseded unresolved launch identity is removed; only omp:new22222 is bound to t1.
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "omp:new22222");
  assert.equal(records[0].address, "t1");
  assert.equal(records[0].resolved, true);

  // On exit, only omp:new22222 becomes an offline Session item.
  records = detachPinnedSessionAddress(records, "t1");
  const offline = getOfflinePinnedSessions(records, []);
  assert.equal(offline.length, 1);
  assert.equal(offline[0].key, "omp:new22222");
});

test("reconcileLoadedPinnedSessions detaches stale persisted addresses after reload and exit", () => {
  const loaded = [
    { key: "omp:exited-1", address: "t1", provider: "omp", sessionId: "exited-1", resolved: true },
    { key: "omp:still-live", address: "t2", provider: "omp", sessionId: "still-live", resolved: true }
  ];
  const reconciled = reconcileLoadedPinnedSessions(loaded, [
    { address: "t1", pinned: false }, // Terminal t1 reused by a new unpinned agent!
    { address: "t2", pinned: true }
  ]);
  assert.equal(reconciled[0].address, null);
  assert.equal(reconciled[1].address, "t2");
  // Exited session remains visible offline even though t1 is live with another agent.
  assert.equal(getOfflinePinnedSessions(reconciled, [{ address: "t1" }, { address: "t2" }]).length, 1);
});

test("switching from resolved session A to resolved session B on same terminal detaches A and binds B", () => {
  let records = upsertPinnedSession([], {
    key: "omp:sess-a",
    address: "t1",
    provider: "omp",
    sessionId: "sess-a",
    filePath: "C:/Users/u/.omp/agent/sessions/--q--repo--/2026-12-30T09-00-00-000Z_sess-a.jsonl",
    sessionCwd: "Q:/repo",
    resolved: true
  });
  records = upsertPinnedSession(
    records,
    {
      key: "omp:sess-b",
      address: "t1",
      provider: "omp",
      sessionId: "sess-b",
      filePath: "C:/Users/u/.omp/agent/sessions/--q--repo--/2026-12-30T10-00-00-000Z_sess-b.jsonl",
      sessionCwd: "Q:/repo",
      resolved: true
    },
    { replaceAddress: "t1", replaceKey: "omp:sess-a" }
  );
  assert.equal(records.length, 2);
  const recA = records.find((r) => r.key === "omp:sess-a");
  const recB = records.find((r) => r.key === "omp:sess-b");
  assert.equal(recA?.address, null);
  assert.equal(recB?.address, "t1");
});

test("inspectLiveAgent ignores unrelated focused pane UUID/title when target pane is absent", () => {
  const targetAgent = { address: "t2", pane: "p2", space: "s1", app: "copilot", title: "Background task" };
  const unrelatedFocusedPane = {
    pane: "p1",
    terminal: "t1",
    focused: true,
    cwd: "Q:/repo",
    title: "Session 99999999-9999-9999-9999-999999999999"
  };
  const info = inspectLiveAgent(
    targetAgent,
    [unrelatedFocusedPane],
    [{ address: "t2", argv: ["copilot"], cwd: "Q:/repo" }],
    [targetAgent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  assert.equal(info?.liveSessionId, null);
  assert.equal(info?.paneTitle, "Background task");
});

test("explicit OMP --resume file in another workspace reads header to recover recorded sessionCwd", async () => {
  const homeDir = "C:/Users/u";
  const origFile = `${homeDir}/.omp/agent/sessions/--q--workspace-a--/2026-12-30T10-00-00-000Z_cross999.jsonl`;
  const fakeFs = createFakeFs({
    [origFile]: [
      JSON.stringify({ type: "session", id: "cross999", cwd: "Q:/workspace-a" }),
      JSON.stringify({ type: "title", title: "Cross-workspace task" })
    ].join("\n")
  });
  const agent = { address: "t1", pane: "p1", space: "s2", space_name: "workspace-b", app: "omp", title: "Cross-workspace task" };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/workspace-b" }],
    [{ address: "t1", argv: ["omp", "--resume", origFile] }],
    [agent],
    [{ id: "s2", folder: "Q:/workspace-b" }]
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, null, 5000);
  assert.equal(resolved.sessionId, "cross999");
  assert.equal(resolved.sessionCwd, "Q:/workspace-a");
  assert.equal(resolved.displayCwd, "Q:/workspace-b");
  assert.equal(resolved.resolved, true);
});

test("detaching unresolved session A on exit protects A when B reuses t1 before A post-exit discovery finishes", () => {
  // Session A has recoverable ID but is unresolved on disk yet.
  let records = upsertPinnedSession([], {
    key: "omp:sess-a",
    address: "t1",
    provider: "omp",
    sessionId: "sess-a",
    resolved: false
  });
  // A exits -> synchronously detach A from t1 before post-exit discovery completes.
  records = detachPinnedSessionAddress(records, "t1");
  // New session B immediately reuses t1.
  records = upsertPinnedSession(records, {
    key: "omp:sess-b",
    address: "t1",
    provider: "omp",
    sessionId: "sess-b",
    resolved: false
  });
  assert.equal(records.length, 2);
  // A's post-exit discovery finishes using replaceKey only (no replaceAddress): upgrades A, leaves B bound to t1!
  records = upsertPinnedSession(
    records,
    {
      key: "omp:sess-a",
      address: null,
      provider: "omp",
      sessionId: "sess-a",
      sessionCwd: "Q:/repo-a",
      resolved: true
    },
    { replaceKey: "omp:sess-a" }
  );
  assert.equal(records.length, 2);
  const recA = records.find((r) => r.key === "omp:sess-a");
  const recB = records.find((r) => r.key === "omp:sess-b");
  assert.equal(recA?.resolved, true);
  assert.equal(recA?.sessionCwd, "Q:/repo-a");
  assert.equal(recA?.address, null);
  assert.equal(recB?.address, "t1");
});

test("two consecutive unresolved sessions without IDs on the same terminal do not collide on detach or unpin", () => {
  // First unresolved agent A on t1 (key addr:t1).
  let records = upsertPinnedSession([], {
    key: "addr:t1",
    address: "t1",
    provider: "omp",
    sessionId: null,
    resolved: false
  });
  // A exits -> detached with a unique detached:* key.
  records = detachPinnedSessionAddress(records, "t1");
  const detachedA = records[0];
  assert.match(detachedA.key, /^detached:/);
  assert.equal(detachedA.address, null);

  // Second unresolved agent B reuses t1 (key addr:t1).
  records = upsertPinnedSession(records, {
    key: "addr:t1",
    address: "t1",
    provider: "omp",
    sessionId: null,
    resolved: false
  });
  assert.equal(records.length, 2);

  // Unpinning B on t1 removes only addr:t1, leaving detached A intact.
  records = removePinnedSessionByAddress(records, "t1");
  assert.equal(records.length, 1);
  assert.equal(records[0].key, detachedA.key);

  // A's post-exit discovery completes using detachedA.key -> cleanly upgrades A.
  records = upsertPinnedSession(
    records,
    { key: "omp:first-a", address: null, provider: "omp", sessionId: "first-a", resolved: true },
    { replaceKey: detachedA.key }
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "omp:first-a");
});

test("unverified custom OMP filePath is cleared when an authoritative liveSessionId arrives", () => {
  const agent = { address: "t1", pane: "p1", space: "s1", app: "omp", title: "Active" };
  const existing = {
    key: "addr:t1",
    address: "t1",
    provider: "omp",
    sessionId: null,
    filePath: "C:/tmp/custom.jsonl",
    resolved: false
  };
  const info = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp", "--resume", "C:/tmp/custom.jsonl"], report: { sessionId: "auth-999" } }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const updated = buildProvisionalPinnedRecord(info, existing, 5000);
  assert.equal(updated.sessionId, "auth-999");
  assert.equal(updated.filePath, null);
  assert.deepEqual(buildResumeArgv(updated), ["omp", "--resume", "auth-999"]);
});

test("explicit OMP --resume file works for post-exit discovery even without a live CWD", async () => {
  const homeDir = "C:/Users/u";
  const origFile = `${homeDir}/.omp/agent/sessions/--q--workspace-a--/2026-12-30T10-00-00-000Z_post777.jsonl`;
  const fakeFs = createFakeFs({
    [origFile]: [
      JSON.stringify({ type: "session", id: "post777", cwd: "Q:/workspace-a" }),
      JSON.stringify({ type: "title", title: "Post-exit cross-workspace" })
    ].join("\n")
  });
  const agent = { address: "t1", pane: "p1", space: "s2", app: "omp", title: "Post-exit cross-workspace" };
  const info = inspectLiveAgent(
    agent,
    [],
    [{ address: "t1", argv: ["omp", "--resume", origFile] }],
    [agent],
    []
  );
  const resolved = await resolvePinnedAgentSession(info, homeDir, fakeFs, null, 5000, { postExit: true });
  assert.equal(resolved.sessionId, "post777");
  assert.equal(resolved.sessionCwd, "Q:/workspace-a");
  assert.equal(resolved.address, null);
  assert.equal(resolved.resolved, true);
});

test("unsuccessful post-exit discovery preserves detached key and never collides with agent B reusing t1", async () => {
  const homeDir = "C:/Users/u";
  const emptyFs = createFakeFs({});
  const agentA = { address: "t1", pane: "p1", space: "s1", app: "omp", title: "Session A" };
  const infoA = inspectLiveAgent(
    agentA,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", argv: ["omp"] }],
    [agentA],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  let records = upsertPinnedSession([], buildProvisionalPinnedRecord(infoA, null, 1000));
  // A exits -> detached with unique detached:* key.
  records = detachPinnedSessionAddress(records, "t1");
  const detachedA = records[0];
  assert.match(detachedA.key, /^detached:/);

  // Agent B reuses t1 and is pinned with addr:t1.
  records = upsertPinnedSession(records, {
    key: "addr:t1",
    address: "t1",
    provider: "omp",
    sessionId: null,
    resolved: false
  });
  assert.equal(records.length, 2);

  // A's post-exit discovery finds no matching files on disk.
  const unresolvedA = await resolvePinnedAgentSession(infoA, homeDir, emptyFs, detachedA, 2000, { postExit: true });
  assert.equal(unresolvedA.key, detachedA.key);
  assert.equal(unresolvedA.address, null);

  // Upserting A's unsuccessful post-exit result keeps both detached A and live B intact!
  records = upsertPinnedSession(records, unresolvedA, { replaceKey: detachedA.key });
  assert.equal(records.length, 2);
  assert.ok(records.some((r) => r.key === detachedA.key && r.address === null));
  assert.ok(records.some((r) => r.key === "addr:t1" && r.address === "t1"));
});

test("post-exit discovery resolving to an already-live session key preserves the live binding and removes detached origin", () => {
  let records = [
    { key: "detached:1000:1", address: null, provider: "omp", sessionId: null, resolved: false },
    { key: "omp:sess-x", address: "t2", provider: "omp", sessionId: "sess-x", sessionCwd: "Q:/repo", resolved: true }
  ];
  records = upsertPinnedSession(
    records,
    { key: "omp:sess-x", address: null, provider: "omp", sessionId: "sess-x", sessionCwd: "Q:/repo", resolved: true },
    { replaceKey: "detached:1000:1" }
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].key, "omp:sess-x");
  assert.equal(records[0].address, "t2");
  assert.equal(getOfflinePinnedSessions(records, [{ address: "t2" }]).length, 0);
});

test("inspectLiveAgent keeps signature stable across OMP spinner frames and post-exit matches pi-prefixed titles", async () => {
  const paneList = [{ pane: "p1", terminal: "t10", cwd: "Q:/study/vnote" }];
  const terminalList = [{ address: "t10", agent: "omp" }];
  const spaceList = [{ id: "s1", folder: "Q:/study/vnote" }];

  const a1 = { address: "t10", pane: "p1", space: "s1", app: "omp", title: "π ⠋ 󰆒 PASTE: Clarify code block paste behavior" };
  const a2 = { address: "t10", pane: "p1", space: "s1", app: "omp", title: "π ⠙ 󰆒 PASTE: Clarify code block paste behavior" };
  const a3 = { address: "t10", pane: "p1", space: "s1", app: "omp", title: "π > 󰆒 PASTE: Clarify code block paste behavior" };
  const a4 = { address: "t10", pane: "p1", space: "s1", app: "omp", title: "π > 󰆒 OTHER: New task" };

  const i1 = inspectLiveAgent(a1, paneList, terminalList, [a1], spaceList);
  const i2 = inspectLiveAgent(a2, paneList, terminalList, [a2], spaceList);
  const i3 = inspectLiveAgent(a3, paneList, terminalList, [a3], spaceList);
  const i4 = inspectLiveAgent(a4, paneList, terminalList, [a4], spaceList);

  assert.equal(i1.signature, i2.signature);
  assert.equal(i1.signature, i3.signature);
  assert.notEqual(i1.signature, i4.signature);
  // Display title stays verbatim
  assert.equal(i3.paneTitle, "π > 󰆒 PASTE: Clarify code block paste behavior");

  // Post-exit exact title match succeeds even when paneTitle carries the π > prefix
  const homeDir = "C:/Users/u";
  const ompFile = `${homeDir}/.omp/agent/sessions/--q--study-vnote--/2026-12-31T10-59-49-954Z_paste1234.jsonl`;
  const fakeFs = createFakeFs({
    [ompFile]: [
      JSON.stringify({ type: "title", title: "󰆒 PASTE: Clarify code block paste behavior" }),
      JSON.stringify({ type: "session", id: "paste1234", cwd: "Q:/study/vnote" })
    ].join("\n")
  });
  const resolved = await resolvePinnedAgentSession(i3, homeDir, fakeFs, null, 5000, { postExit: true });
  assert.equal(resolved.sessionId, "paste1234");
  assert.equal(resolved.resolved, true);
});

test("resolvePinnedAgentSession reports matched=false on incomplete A->B switch and rejects filename-only liveSessionId", async () => {
  const homeDir = "C:/Users/u";
  const dir = `${homeDir}/.omp/agent/sessions/--q--study-vnote--`;
  const fNew = `${dir}/2026-12-31T10-00-00-000Z_sess-a.jsonl`;
  const fMid = `${dir}/2026-12-30T15-00-00-000Z_sess-mid.jsonl`;
  const fOld = `${dir}/2026-12-30T10-00-00-000Z_sess-b.jsonl`;
  const fakeFs = createFakeFs({
    [fNew]: [
      JSON.stringify({ type: "title", title: "Session A" }),
      JSON.stringify({ type: "session", id: "sess-a", cwd: "Q:/study/vnote" })
    ].join("\n"),
    [fMid]: [
      JSON.stringify({ type: "title", title: "Unrelated Mid", pad: "x".repeat(400) }),
      JSON.stringify({ type: "session", id: "sess-mid", cwd: "Q:/study/vnote" })
    ].join("\n"),
    [fOld]: [
      JSON.stringify({ type: "title", title: "Session B" }),
      JSON.stringify({ type: "session", id: "sess-b", cwd: "Q:/study/vnote" })
    ].join("\n")
  });
  const existingResolvedA = {
    key: "omp:sess-a",
    address: "t10",
    provider: "omp",
    sessionId: "sess-a",
    filePath: fNew,
    sessionCwd: "Q:/study/vnote",
    resolved: true
  };
  const agentB = { address: "t10", pane: "p1", space: "s1", app: "omp", title: "π > Session B" };
  const infoB = inspectLiveAgent(
    agentB,
    [{ pane: "p1", terminal: "t10", cwd: "Q:/study/vnote" }],
    [{ address: "t10", agent: "omp" }],
    [agentB],
    [{ id: "s1", folder: "Q:/study/vnote" }]
  );

  // Pass 1: budget stops after fNew; metaOut.matched is false and metaOut.complete is false
  const meta1 = {};
  await resolvePinnedAgentSession(infoB, homeDir, fakeFs, existingResolvedA, 1000, { maxScanChars: 200, metaOut: meta1 });
  assert.equal(meta1.matched, false);
  assert.equal(meta1.complete, false);

  // Pass 2: reaches fOld and resolves Session B
  const meta2 = {};
  const res2 = await resolvePinnedAgentSession(infoB, homeDir, fakeFs, existingResolvedA, 2000, { maxScanChars: 200, metaOut: meta2 });
  assert.equal(meta2.matched, true);
  assert.equal(res2.sessionId, "sess-b");
});

test("unverified --resume filePath is not restored by upsertPinnedSession when authoritative liveSessionId arrives", () => {
  const homeDir = "C:/Users/u";
  const badPath = `${homeDir}/.omp/agent/sessions/--q--repo--/2026-12-31T10-00-00-000Z_target-id.jsonl`;
  const unverified = {
    key: "omp:target-id",
    address: "t1",
    provider: "omp",
    sessionId: "target-id",
    filePath: badPath,
    sessionCwd: "Q:/repo",
    resolved: false
  };
  const prov = buildProvisionalPinnedRecord(
    { agent: { address: "t1" }, provider: "omp", cwd: "Q:/repo", paneTitle: "", liveSessionId: "target-id", launchSessionHint: null },
    unverified,
    2000
  );
  assert.equal(prov.filePath, null);
  assert.equal(prov.sessionCwd, null);
  assert.equal(prov.resolved, false);
  const merged = upsertPinnedSession([unverified], prov, { replaceAddress: "t1", replaceKey: unverified.key });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].filePath, null);
  assert.equal(merged[0].sessionCwd, null);
  assert.deepEqual(buildResumeArgv(merged[0]), ["omp", "--resume", "target-id"]);
});

test("filename-only resolved record is not treated as verified when authoritative liveSessionId arrives", async () => {
  const homeDir = "C:/Users/u";
  const dir = `${homeDir}/.omp/agent/sessions/--q--repo--`;
  const fBad = `${dir}/2026-12-31T10-00-00-000Z_target-id.jsonl`;
  const fakeFs = createFakeFs({
    [fBad]: JSON.stringify({ type: "title", title: "Filename Only" })
  });
  const agent = { address: "t1", pane: "p1", space: "s1", app: "omp", title: "Filename Only" };
  const infoTitle = inspectLiveAgent(
    agent,
    [{ pane: "p1", terminal: "t1", cwd: "Q:/repo" }],
    [{ address: "t1", agent: "omp" }],
    [agent],
    [{ id: "s1", folder: "Q:/repo" }]
  );
  const first = await resolvePinnedAgentSession(infoTitle, homeDir, fakeFs, null, 1000);
  assert.equal(first.resolved, true);
  assert.equal(first.idVerified, false);

  // Unmatched provisional pass without liveSessionId must NOT promote idVerified to true.
  const interim = buildProvisionalPinnedRecord(infoTitle, first, 1500);
  assert.equal(interim.idVerified, false);

  // Now authoritative liveSessionId arrives matching filename, but file has no session record ID.
  const prov = buildProvisionalPinnedRecord(
    { ...infoTitle, liveSessionId: "target-id" },
    interim,
    2000
  );
  assert.equal(prov.filePath, null);
  assert.equal(prov.idVerified, false);
  const merged = upsertPinnedSession([interim], prov, { replaceAddress: "t1", replaceKey: interim.key });
  assert.equal(merged[0].filePath, null);
  assert.equal(merged[0].idVerified, false);
  assert.deepEqual(buildResumeArgv(merged[0]), ["omp", "--resume", "target-id"]);
});

test("incomplete post-exit pass on detachedB preserves sanitized identity instead of reapplying stale launch hint", async () => {
  const homeDir = "C:/Users/u";
  const dir = `${homeDir}/.omp/agent/sessions/--q--study-vnote--`;
  const fA = `${dir}/2026-12-31T10-00-00-000Z_sess-a.jsonl`;
  const fB = `${dir}/2026-12-30T10-00-00-000Z_sess-b.jsonl`;
  const fakeFs = createFakeFs({
    [fA]: [
      JSON.stringify({ type: "title", title: "Session A", pad: "x".repeat(400) }),
      JSON.stringify({ type: "session", id: "sess-a", cwd: "Q:/study/vnote" })
    ].join("\n"),
    [fB]: [
      JSON.stringify({ type: "title", title: "Session B" }),
      JSON.stringify({ type: "session", id: "sess-b", cwd: "Q:/study/vnote" })
    ].join("\n")
  });
  const detachedB = {
    key: "detached:1000:1",
    address: null,
    provider: "omp",
    sessionId: null,
    filePath: null,
    sessionCwd: null,
    resolved: false,
    title: "Session B"
  };
  const infoBWithStaleLaunchA = {
    agent: { address: "t10", space_name: "vnote" },
    provider: "omp",
    cwd: "Q:/study/vnote",
    paneTitle: "π > Session B",
    liveSessionId: null,
    launchSessionHint: fA
  };
  const meta1 = {};
  const p1 = await resolvePinnedAgentSession(infoBWithStaleLaunchA, homeDir, fakeFs, detachedB, 1000, {
    postExit: true,
    maxScanChars: 200,
    metaOut: meta1
  });
  assert.equal(meta1.complete, false);
  assert.equal(p1.key, "detached:1000:1");
  assert.equal(p1.sessionId, null);
  assert.equal(p1.filePath, null);

  const meta2 = {};
  const p2 = await resolvePinnedAgentSession(infoBWithStaleLaunchA, homeDir, fakeFs, p1, 2000, {
    postExit: true,
    maxScanChars: 200,
    metaOut: meta2
  });
  assert.equal(meta2.matched, true);
  assert.equal(p2.sessionId, "sess-b");
});

test("contradicted verified pin revokes stale filePath on complete unmatched liveSessionId discovery", async () => {
  const homeDir = "C:/Users/u";
  const dir = `${homeDir}/.omp/agent/sessions/--q--repo--`;
  const f = `${dir}/2026-12-31T10-00-00-000Z_auth-9.jsonl`;
  let content = [
    JSON.stringify({ type: "title", title: "Auth Nine" }),
    JSON.stringify({ type: "session", id: "auth-9", cwd: "Q:/repo" })
  ].join("\n");
  const fsAdapter = {
    async readFile(p) { return p === f ? content : null; },
    async readdir(p) { return p === dir ? ["2026-12-31T10-00-00-000Z_auth-9.jsonl"] : []; },
    async readdirWithTypes(p) { return p === `${homeDir}/.omp/agent/sessions` ? [{ name: "--q--repo--", isDirectory: true }] : []; }
  };
  const info = {
    agent: { address: "t1", space_name: "repo" },
    provider: "omp",
    cwd: "Q:/repo",
    paneTitle: "Auth Nine",
    liveSessionId: "auth-9",
    launchSessionHint: null
  };
  const verified = await resolvePinnedAgentSession(info, homeDir, fsAdapter, null, 1000);
  assert.equal(verified.resolved, true);
  assert.equal(verified.idVerified, true);
  assert.equal(verified.filePath, f);

  // Mixed-case existing verified pin with unreadable file keeps exactly 1 verified pin (no duplicate).
  const unreadableFs = {
    async readFile() { return null; },
    async readdir() { return []; },
    async readdirWithTypes() { return []; }
  };
  const mixedVerified = { ...verified, key: "omp:AUTH-9", sessionId: "AUTH-9" };
  const kept = await resolvePinnedAgentSession(info, homeDir, unreadableFs, mixedVerified, 1500);
  const mergedKept = upsertPinnedSession([mixedVerified], kept, { replaceAddress: "t1", replaceKey: mixedVerified.key });
  assert.equal(mergedKept.length, 1);
  assert.equal(mergedKept[0].filePath, f);
  assert.equal(mergedKept[0].resolved, true);

  // Mixed-case existing verified pin: file rewritten without internal session ID revokes cleanly to 1 record.
  content = JSON.stringify({ type: "title", title: "Auth Nine" });
  const revoked = await resolvePinnedAgentSession(info, homeDir, fsAdapter, mixedVerified, 2000);
  const merged = upsertPinnedSession([mixedVerified], revoked, { replaceAddress: "t1", replaceKey: mixedVerified.key });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].filePath, null);
  assert.equal(merged[0].resolved, false);
  assert.equal(merged[0].idVerified, false);
  assert.deepEqual(buildResumeArgv(merged[0]), ["omp", "--resume", "auth-9"]);
});

test("resolvePinnedAgentSession preserves duplicate-ID ambiguity across modern and legacy OMP dirs for both live and post-exit resolution", async () => {
  const homeDir = "C:/Users/tanle";
  const cwd = "C:\\Users\\tanle\\study\\vnote-mobile";
  const modernDir = `${homeDir}/.omp/agent/sessions/-study-vnote-mobile`;
  const legacyDir = `${homeDir}/.omp/agent/sessions/--c--users-tanle-study-vnote-mobile--`;
  const dupId = "01a2cc55-2f1f-736e-99d9-c674a09bb0ea";
  const modernFile = `${modernDir}/2026-12-31T13-41-04-415Z_${dupId}.jsonl`;
  const legacyFile = `${legacyDir}/2026-11-01T00-00-00-000Z_${dupId}.jsonl`;
  const content = [
    JSON.stringify({ type: "title", title: "UX: Redesign VNote Mobile UX", updatedAt: "2027-01-01T11:37:50.759Z" }),
    JSON.stringify({ type: "session", id: dupId, cwd, timestamp: "2026-12-31T13:41:04.415Z" })
  ].join("\n");

  const fsAdapter = {
    async readFile(p) {
      if (p === modernFile || p === legacyFile) return content;
      return null;
    },
    async readdir(p) {
      if (p === modernDir) return [`2026-12-31T13-41-04-415Z_${dupId}.jsonl`];
      if (p === legacyDir) return [`2026-11-01T00-00-00-000Z_${dupId}.jsonl`];
      return [];
    },
    async readdirWithTypes(p) {
      if (p === `${homeDir}/.omp/agent/sessions`) {
        return [
          { name: "-study-vnote-mobile", isDirectory: true },
          { name: "--c--users-tanle-study-vnote-mobile--", isDirectory: true }
        ];
      }
      return [];
    }
  };

  const info = {
    agent: { address: "t6", space_name: "vnote-mobile" },
    provider: "omp",
    cwd,
    paneTitle: "π > UX: Redesign VNote Mobile UX",
    liveSessionId: dupId,
    launchSessionHint: null
  };

  // Live resolution must not pick an arbitrary file when two distinct files share the same authoritative ID.
  const liveMeta = {};
  const liveRes = await resolvePinnedAgentSession(info, homeDir, fsAdapter, null, 1000, { metaOut: liveMeta });
  assert.equal(liveMeta.matched, false);
  assert.equal(liveRes.resolved, false);
  assert.equal(liveRes.filePath, null);

  // Post-exit resolution must also preserve ambiguity and not pick an arbitrary file.
  const postExitMeta = {};
  const postExitRes = await resolvePinnedAgentSession(info, homeDir, fsAdapter, null, 2000, {
    postExit: true,
    metaOut: postExitMeta
  });
  assert.equal(postExitMeta.matched, false);
  assert.equal(postExitRes.resolved, false);
  assert.equal(postExitRes.filePath, null);
});

test("createFsAdapter returns empty/null for ENOENT and propagates non-ENOENT I/O errors", async () => {
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });

  const missingAdapter = createFsAdapter({
    async readdir() { throw enoent; },
    async readFile() { throw enoent; }
  });
  assert.deepEqual(await missingAdapter.readdirWithTypes("/missing"), []);
  assert.deepEqual(await missingAdapter.readdir("/missing"), []);
  assert.equal(await missingAdapter.readFile("/missing/file.jsonl"), null);

  const deniedAdapter = createFsAdapter({
    async readdir() { throw eacces; },
    async readFile() { throw eacces; }
  });
  await assert.rejects(() => deniedAdapter.readdirWithTypes("/denied"), /permission denied/);
  await assert.rejects(() => deniedAdapter.readdir("/denied"), /permission denied/);
  await assert.rejects(() => deniedAdapter.readFile("/denied/file.jsonl"), /permission denied/);
});

test("createFsAdapter uses resilient JSONL fallback so an oversized unrelated file does not abort pinned discovery", async () => {
  const homeDir = "C:/Users/tanle";
  const cwd = "C:\\Users\\tanle\\study\\vnote-mobile";
  const modernDir = `${homeDir}/.omp/agent/sessions/-study-vnote-mobile`;
  const oversizedFile = `${modernDir}/2026-12-31T23-00-00-000Z_big-unrelated.jsonl`;
  const targetFile = `${modernDir}/2026-12-31T10-00-00-000Z_target-1.jsonl`;
  const targetContent = [
    JSON.stringify({ type: "title", title: "Target Mobile UX", updatedAt: "2026-12-31T11:00:00Z" }),
    JSON.stringify({ type: "session", id: "target-1", cwd, timestamp: "2026-12-31T10:00:00Z" })
  ].join("\n");
  const oversizedCompacted = [
    JSON.stringify({ type: "title", title: "Huge Unrelated", updatedAt: "2026-12-31T23:01:00Z" }),
    JSON.stringify({ type: "session", id: "big-unrelated", cwd, timestamp: "2026-12-31T23:00:00Z" })
  ].join("\n");

  const adapter = createFsAdapter(
    {
      async readdir(dirPath, opts) {
        if (dirPath === `${homeDir}/.omp/agent/sessions`) {
          return opts?.withFileTypes
            ? [{ name: "-study-vnote-mobile", isDirectory: () => true }]
            : ["-study-vnote-mobile"];
        }
        if (dirPath === modernDir) {
          return [
            "2026-12-31T23-00-00-000Z_big-unrelated.jsonl",
            "2026-12-31T10-00-00-000Z_target-1.jsonl"
          ];
        }
        return [];
      },
      async readFile(filePath) {
        if (filePath === oversizedFile) {
          throw new Error("file is over the 2048K limit");
        }
        if (filePath === targetFile) {
          return targetContent;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    },
    {
      appHome: () => "C:/herdr-home",
      exec: async (cmd, args) => {
        assert.equal(cmd, "node");
        assert.equal(args[0], "C:/herdr-home/mods/coco/read-jsonl.mjs");
        assert.equal(args[1], oversizedFile);
        return { code: 0, stdout: oversizedCompacted, stderr: "" };
      }
    }
  );

  const info = {
    agent: { address: "t6", space_name: "vnote-mobile" },
    provider: "omp",
    cwd,
    paneTitle: "π > Target Mobile UX",
    liveSessionId: null,
    launchSessionHint: null
  };
  const meta = {};
  const res = await resolvePinnedAgentSession(info, homeDir, adapter, null, 1000, { metaOut: meta });
  assert.equal(meta.matched, true);
  assert.equal(res.resolved, true);
  assert.equal(res.sessionId, "target-1");
  assert.equal(res.filePath, targetFile);
});
