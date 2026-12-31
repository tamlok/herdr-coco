import test from "node:test";
import assert from "node:assert/strict";
import { createContextCache } from "../mods/coco/cache.js";
import { invalidateOmpCachePaths, refreshActiveSession } from "../mods/coco/loader.js";
import { encodeOmpCwd } from "../mods/coco/sessions.js";

function createCountingFs(initialFiles = {}) {
  const files = new Map();
  const readCounts = new Map();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k.replace(/\\/g, "/"), v);
  }
  return {
    files,
    readCounts,
    async readFile(filePath) {
      const key = filePath.replace(/\\/g, "/");
      readCounts.set(key, (readCounts.get(key) || 0) + 1);
      return files.has(key) ? files.get(key) : null;
    },
    async readdir(dirPath) {
      const prefix = dirPath.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
      const names = new Set();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const head = key.slice(prefix.length).split("/")[0];
        if (head) names.add(head);
      }
      return [...names];
    },
    async readdirWithTypes(dirPath) {
      const prefix = dirPath.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
      const map = new Map();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const parts = key.slice(prefix.length).split("/");
        const head = parts[0];
        if (!head) continue;
        map.set(head, parts.length > 1 || map.get(head) === true);
      }
      return [...map.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
    }
  };
}

function makeOmpJsonl({ id, cwd, title, timestamp, text = "hello" }) {
  const lines = [
    JSON.stringify({ type: "session", id, cwd, timestamp }),
    JSON.stringify({
      type: "message",
      timestamp,
      message: { role: "user", content: [{ type: "text", text }] }
    })
  ];
  if (title) {
    lines.push(JSON.stringify({ type: "title", title, timestamp }));
  }
  return `${lines.join("\n")}\n`;
}

test("createContextCache enforces LRU eviction, refreshes recency on get, and ignores incomplete entries", () => {
  const cache = createContextCache({ maxEntries: 2 });
  const mk = (id) => ({ activeSession: { id }, thread: { id, messages: [] }, cachedAt: 100 });

  cache.set("k1", mk("s1"));
  cache.set("k2", mk("s2"));
  assert.equal(cache.size(), 2);

  // Touch k1 so k2 becomes least-recently-used.
  assert.equal(cache.get("k1")?.activeSession?.id, "s1");

  cache.set("k3", mk("s3"));
  assert.equal(cache.size(), 2);
  assert.equal(cache.get("k2"), null);
  assert.equal(cache.get("k1")?.activeSession?.id, "s1");
  assert.equal(cache.get("k3")?.activeSession?.id, "s3");

  // Incomplete entries are ignored.
  cache.set("bad", { activeSession: { id: "x" }, thread: null });
  assert.equal(cache.get("bad"), null);

  assert.equal(cache.delete("k1"), true);
  assert.equal(cache.get("k1"), null);
  cache.clear();
  assert.equal(cache.size(), 0);
});

test("refreshActiveSession reuses prefetched OMP text without re-reading the chosen file", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const dir = `${homeDir}/.omp/agent/sessions/${encodeOmpCwd(cwd)}`;
  const fileA = `${dir}/2026-12-31T10-00-00-000Z_aaa111.jsonl`;
  const fileB = `${dir}/2026-12-31T09-00-00-000Z_bbb222.jsonl`;

  const fsAdapter = createCountingFs({
    [fileA]: makeOmpJsonl({ id: "aaa111", cwd, title: "Alpha", timestamp: "2026-12-31T10:00:00.000Z", text: "from alpha" }),
    [fileB]: makeOmpJsonl({ id: "bbb222", cwd, title: "Beta", timestamp: "2026-12-31T09:00:00.000Z", text: "from beta" })
  });

  const res = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Alpha", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", now: 1000 }
  );

  assert.equal(res.activeSession?.id, "aaa111");
  assert.equal(res.thread?.messages?.[0]?.text, "from alpha");
  assert.equal(res.debug.reusedReadText, true);
  // Each file read exactly once: discovery read for fileA was reused by loadSessionThread.
  assert.equal(fsAdapter.readCounts.get(fileA), 1);
  assert.equal(fsAdapter.readCounts.get(fileB), 1);
});

test("revalidateRecent: false skips re-reading other warm titled files while still refreshing preferred file and detecting new files", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const dir = `${homeDir}/.omp/agent/sessions/${encodeOmpCwd(cwd)}`;
  const fileA = `${dir}/2026-12-31T10-00-00-000Z_aaa111.jsonl`;
  const fileB = `${dir}/2026-12-31T09-00-00-000Z_bbb222.jsonl`;
  const fileC = `${dir}/2026-12-31T08-00-00-000Z_ccc333.jsonl`;

  const fsAdapter = createCountingFs({
    [fileA]: makeOmpJsonl({ id: "aaa111", cwd, title: "Alpha", timestamp: "2026-12-31T10:00:00.000Z", text: "alpha v1" }),
    [fileB]: makeOmpJsonl({ id: "bbb222", cwd, title: "Beta", timestamp: "2026-12-31T09:00:00.000Z", text: "beta v1" }),
    [fileC]: makeOmpJsonl({ id: "ccc333", cwd, title: "Gamma", timestamp: "2026-12-31T08:00:00.000Z", text: "gamma v1" })
  });

  // Warm the cache on initial load.
  const initial = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Alpha", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", now: 1000 }
  );
  assert.equal(initial.activeSession?.id, "aaa111");
  fsAdapter.readCounts.clear();

  // Simulate message appended to Alpha while user was away, then switch back with cached Alpha and revalidateRecent: false.
  fsAdapter.files.set(
    fileA,
    makeOmpJsonl({ id: "aaa111", cwd, title: "Alpha", timestamp: "2026-12-31T10:05:00.000Z", text: "alpha v2" })
  );

  const switchBack = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Alpha", launchSessionHint: null },
    { activeSession: initial.activeSession, thread: initial.thread, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", revalidateRecent: false, now: 2000 }
  );

  assert.equal(switchBack.activeSession?.id, "aaa111");
  assert.equal(switchBack.thread?.messages?.[0]?.text, "alpha v2");
  assert.equal(switchBack.debug.reusedReadText, true);
  assert.equal(fsAdapter.readCounts.get(fileA), 1);
  assert.equal(fsAdapter.readCounts.get(fileB) || 0, 0);
  assert.equal(fsAdapter.readCounts.get(fileC) || 0, 0);

  // Explicit Refresh button (revalidateRecent: true) re-reads the 3 recent files.

  // A brand-new uncached file created while away is discovered without revalidating unrelated warm titled files.
  fsAdapter.readCounts.clear();
  const fileNew = `${dir}/2026-12-31T10-10-00-000Z_ddd444.jsonl`;
  fsAdapter.files.set(
    fileNew,
    makeOmpJsonl({ id: "ddd444", cwd, title: "Delta", timestamp: "2026-12-31T10:10:00.000Z", text: "from delta" })
  );
  const switchToNew = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Delta", launchSessionHint: null },
    { activeSession: switchBack.activeSession, thread: switchBack.thread, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", revalidateRecent: false, now: 2500 }
  );
  assert.equal(switchToNew.activeSession?.id, "ddd444");
  assert.equal(switchToNew.thread?.messages?.[0]?.text, "from delta");
  assert.equal(switchToNew.debug.reusedReadText, true);
  assert.equal(fsAdapter.readCounts.get(fileNew), 1);
  assert.equal(fsAdapter.readCounts.get(fileA), 1); // preferredFilePath
  assert.equal(fsAdapter.readCounts.get(fileB) || 0, 0);
  assert.equal(fsAdapter.readCounts.get(fileC) || 0, 0);
  fsAdapter.readCounts.clear();
  const manualRefresh = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Alpha", launchSessionHint: null },
    { activeSession: switchBack.activeSession, thread: switchBack.thread, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", revalidateRecent: true, now: 3000 }
  );
  assert.equal(manualRefresh.activeSession?.id, "aaa111");
  assert.equal(fsAdapter.readCounts.get(fileNew), 1);
  assert.equal(fsAdapter.readCounts.get(fileA), 1);
  assert.equal(fsAdapter.readCounts.get(fileB), 1);
  assert.equal(fsAdapter.readCounts.get(fileC) || 0, 0); // 4th newest stays cached
});

test("continuation scan still advances past cached boundary when restored activeSession is retained", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const dir = `${homeDir}/.omp/agent/sessions/${encodeOmpCwd(cwd)}`;
  const fileNew = `${dir}/2026-12-31T10-00-00-000Z_new111.jsonl`;
  const fileOld = `${dir}/2026-12-31T08-00-00-000Z_old222.jsonl`;

  const fsAdapter = createCountingFs({
    [fileNew]: makeOmpJsonl({ id: "new111", cwd, title: "Newest", timestamp: "2026-12-31T10:00:00.000Z", text: "x".repeat(400) }),
    [fileOld]: makeOmpJsonl({ id: "old222", cwd, title: "Older Target", timestamp: "2026-12-31T08:00:00.000Z", text: "older body" })
  });

  // Pass 1 stops on budget after caching fileNew.
  const p1 = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Older Target", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", maxScanChars: 100, now: 1000 }
  );
  assert.equal(p1.complete, false);
  assert.equal(p1.activeSession, null);
  // Pass 2 continuation with a retained placeholder activeSession, active watcher, and recent lastReconcileAt
  // must NOT hit the idle-timer fast-skip and must STILL scan fileOld.
  const retainedSession = { id: "stale", provider: "omp", filePath: fileNew, watchDir: dir };
  const p2 = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Older Target", launchSessionHint: null },
    { activeSession: retainedSession, thread: { id: "stale", messages: [] }, hasError: false },
    homeDir,
    fsAdapter,
    {
      forceRediscover: false,
      source: "timer",
      isContinuation: true,
      watchActive: true,
      lastReconcileAt: 1000,
      maxScanChars: 10000,
      now: 1200
    }
  );
  assert.equal(p2.skipped, false);
  assert.equal(p2.complete, true);
  assert.equal(p2.activeSession?.id, "old222");
  assert.equal(p2.thread?.messages?.[0]?.text, "older body");
});

test("maxScanFiles caps progressive scan across continuations, blocks unsafe partial matches when truncated, and preserves liveSessionId fast-path", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const dir = `${homeDir}/.omp/agent/sessions/${encodeOmpCwd(cwd)}`;

  const f1 = `${dir}/2027-01-01T10-00-00-000Z_id111111.jsonl`;
  const f2 = `${dir}/2027-01-01T09-00-00-000Z_id222222.jsonl`;
  const f3 = `${dir}/2027-01-01T08-00-00-000Z_id333333.jsonl`;
  const f4 = `${dir}/2027-01-01T07-00-00-000Z_id444444.jsonl`;

  const fsAdapter = createCountingFs({
    [f1]: makeOmpJsonl({ id: "id111111", cwd, title: "Fix updater", timestamp: "2027-01-01T10:00:00.000Z", text: "x".repeat(300) }),
    [f2]: makeOmpJsonl({ id: "id222222", cwd, title: "Unrelated two", timestamp: "2027-01-01T09:00:00.000Z", text: "body 2" }),
    [f3]: makeOmpJsonl({ id: "id333333", cwd, title: "Fix updater script output", timestamp: "2027-01-01T08:00:00.000Z", text: "body 3" }),
    [f4]: makeOmpJsonl({ id: "id444444", cwd, title: "Ancient resumed", timestamp: "2027-01-01T07:00:00.000Z", text: "ancient body" })
  });

  // Pass 1: budget stops after reading f1 within maxScanFiles=2 -> incomplete.
  const p1 = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Fix updater script output", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", maxScanChars: 100, maxScanFiles: 2, now: 1000 }
  );
  assert.equal(p1.complete, false);
  assert.equal(p1.activeSession, null);
  assert.equal(fsAdapter.readCounts.get(f1), 1);
  assert.equal(fsAdapter.readCounts.get(f2) || 0, 0);

  // Pass 2: continuation reads f2, reaches maxScanFiles=2 -> complete:true (stops scanning),
  // truncated:true, f3 & f4 are NEVER read, and partial title "Fix updater" in f1 must NOT falsely win.
  const p2 = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Fix updater script output", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: false, source: "timer", isContinuation: true, maxScanChars: 10000, maxScanFiles: 2, now: 1200 }
  );
  assert.equal(p2.complete, true);
  assert.equal(p2.debug.truncated, true);
  assert.equal(p2.activeSession, null);
  assert.equal(fsAdapter.readCounts.get(f2), 1);
  assert.equal(fsAdapter.readCounts.get(f3) || 0, 0);
  assert.equal(fsAdapter.readCounts.get(f4) || 0, 0);

  // liveSessionId filename fast-path STILL finds f4 beyond maxScanFiles in 1 read.
  const pLive = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: "id444444", paneTitle: "", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", maxScanFiles: 2, now: 2000 }
  );
  assert.equal(pLive.activeSession?.id, "id444444");
  assert.equal(pLive.thread?.messages?.[0]?.text, "ancient body");
  assert.equal(fsAdapter.readCounts.get(f4), 1);
  assert.equal(fsAdapter.readCounts.get(f3) || 0, 0);
});

test("truncated is computed after reads so concurrent invalidation of an out-of-window cached file blocks partial match", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const dir = `${homeDir}/.omp/agent/sessions/${encodeOmpCwd(cwd)}`;

  const f1 = `${dir}/2027-01-01T10-00-00-000Z_id111111.jsonl`;
  const f2 = `${dir}/2027-01-01T09-00-00-000Z_id222222.jsonl`;
  const f3 = `${dir}/2027-01-01T08-00-00-000Z_id333333.jsonl`;

  const base = createCountingFs({
    [f1]: makeOmpJsonl({ id: "id111111", cwd, title: "Fix updater", timestamp: "2027-01-01T10:00:00.000Z" }),
    [f2]: makeOmpJsonl({ id: "id222222", cwd, title: "Other", timestamp: "2027-01-01T09:00:00.000Z" }),
    [f3]: makeOmpJsonl({ id: "id333333", cwd, title: "Fix updater script output", timestamp: "2027-01-01T08:00:00.000Z" })
  });
  let invalidateDuringF1 = false;
  const fsAdapter = {
    ...base,
    async readFile(filePath) {
      const res = await base.readFile(filePath);
      if (invalidateDuringF1 && filePath.replace(/\\/g, "/") === f1) {
        invalidateDuringF1 = false;
        invalidateOmpCachePaths(fsAdapter, [f3]);
      }
      return res;
    }
  };

  // Warm all 3 files so f3 is initially cached.
  await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Fix updater script output", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", maxScanFiles: 10, now: 1000 }
  );

  // Now invalidate f1 so it is read during the progressive scan (not recent revalidation),
  // and invalidate cached f3 during that progressive read of f1.
  invalidateOmpCachePaths(fsAdapter, [f1]);
  invalidateDuringF1 = true;
  const res = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Fix updater script output", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fsAdapter,
    { forceRediscover: true, source: "manual", revalidateRecent: false, maxScanFiles: 2, now: 2000 }
  );
  assert.equal(res.complete, true);
  assert.equal(res.debug.truncated, true);
  assert.equal(res.activeSession, null);
});
