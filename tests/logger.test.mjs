import test from "node:test";
import assert from "node:assert/strict";
import { classifyLogError, createCocoLogger, resolveCocoLogPath } from "../mods/coco/logger.js";
import { refreshActiveSession } from "../mods/coco/loader.js";
import { encodeOmpCwd } from "../mods/coco/sessions.js";

function createMemoryFs(tree = {}) {
  const files = new Map();
  for (const [k, v] of Object.entries(tree)) {
    files.set(k.replace(/\\/g, "/"), v);
  }
  const mkdirCalls = [];
  const writeCalls = [];

  return {
    files,
    mkdirCalls,
    writeCalls,
    async readFile(filePath) {
      const key = filePath.replace(/\\/g, "/");
      return files.has(key) ? files.get(key) : null;
    },
    async readdir(dirPath) {
      const prefix = dirPath.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
      const names = new Set();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const head = rest.split("/")[0];
        if (head) names.add(head);
      }
      return [...names];
    },
    async readdirWithTypes(dirPath) {
      const prefix = dirPath.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
      const map = new Map();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const parts = rest.split("/");
        const head = parts[0];
        if (!head) continue;
        map.set(head, parts.length > 1 || map.get(head) === true);
      }
      return [...map.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    async mkdir(dirPath, options) {
      mkdirCalls.push({ dirPath, options });
    },
    async writeFile(filePath, content) {
      const key = filePath.replace(/\\/g, "/");
      writeCalls.push({ filePath: key, content });
      files.set(key, content);
    }
  };
}

function makeOmpJsonl({ id, cwd, title, timestamp, padding = "" }) {
  const lines = [
    JSON.stringify({ type: "session", id, cwd, timestamp }),
    JSON.stringify({
      type: "message",
      timestamp,
      message: { role: "user", content: [{ type: "text", text: `hello ${padding}` }] }
    })
  ];
  if (title) {
    lines.push(JSON.stringify({ type: "title", title, timestamp }));
  }
  return `${lines.join("\n")}\n`;
}

test("resolveCocoLogPath normalizes Windows and POSIX appHome paths", () => {
  assert.equal(
    resolveCocoLogPath("C:\\Users\\dev\\.config\\herdr-app\\"),
    "C:\\Users\\dev\\.config\\herdr-app/data/coco/coco.jsonl"
  );
  assert.equal(
    resolveCocoLogPath("/Users/dev/.config/herdr-app"),
    "/Users/dev/.config/herdr-app/data/coco/coco.jsonl"
  );
  assert.equal(resolveCocoLogPath(""), null);
});

test("createCocoLogger writes bounded JSONL, creates dir once, and omits undefined fields", async () => {
  const mem = createMemoryFs();
  let tick = 1_700_000_000_000;
  const logger = createCocoLogger({
    appHomeDir: "/app-home",
    fsAdapter: mem,
    maxLines: 3,
    now: () => (tick += 1000)
  });

  assert.equal(logger.path, "/app-home/data/coco/coco.jsonl");

  logger.log("init", { a: 1, ignored: undefined });
  logger.log("ev2", { n: 2 });
  logger.log("ev3", { n: 3 });
  logger.log("ev4", { n: 4 });
  await logger.flush();

  assert.equal(mem.mkdirCalls.length, 1);
  const raw = mem.files.get("/app-home/data/coco/coco.jsonl");
  const records = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 3);
  assert.deepEqual(
    records.map((r) => r.event),
    ["ev2", "ev3", "ev4"]
  );
  assert.equal("ignored" in records[0], false);
  assert.ok(records[0].ts);
});

test("createCocoLogger serializes coalesced writes and flush waits for follow-up writes", async () => {
  let releaseFirstWrite;
  let writeCount = 0;
  let lastContent = "";
  const fsAdapter = {
    async mkdir() {},
    async writeFile(_path, content) {
      writeCount += 1;
      lastContent = content;
      if (writeCount === 1) {
        await new Promise((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
    }
  };

  const logger = createCocoLogger({
    appHomeDir: "/app-home",
    fsAdapter,
    maxLines: 10
  });

  logger.log("first");
  // Wait a microtask so the first writeFile starts and blocks on releaseFirstWrite.
  await Promise.resolve();
  logger.log("second");
  logger.log("third");

  let flushed = false;
  const flushDone = logger.flush().then(() => {
    flushed = true;
  });
  await Promise.resolve();
  assert.equal(flushed, false);

  releaseFirstWrite();
  await flushDone;

  assert.equal(flushed, true);
  assert.equal(writeCount, 2);
  const events = lastContent
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).event);
  assert.deepEqual(events, ["first", "second", "third"]);
});

test("createCocoLogger is a no-op when disabled and swallows fs write errors", async () => {
  const mem = createMemoryFs();
  const disabled = createCocoLogger({
    appHomeDir: "/app-home",
    fsAdapter: mem,
    enabled: false
  });
  assert.equal(disabled.path, null);
  disabled.log("init");
  await disabled.flush();
  assert.equal(mem.writeCalls.length, 0);

  const failing = createCocoLogger({
    appHomeDir: "/app-home",
    fsAdapter: {
      async mkdir() {
        throw new Error("EACCES");
      },
      async writeFile() {
        throw new Error("EACCES");
      }
    }
  });
  failing.log("init");
  await assert.doesNotReject(() => failing.flush());
});

test("refreshActiveSession reports independent discovery debug telemetry for fast-path, warm-cache, budget-limited, and idle-skip", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const encoded = encodeOmpCwd(cwd);
  const dir = `${homeDir}/.omp/agent/sessions/${encoded}`;

  const fileA = `${dir}/2026-12-31T10-00-00-000Z_aaa111.jsonl`;
  const fileB = `${dir}/2026-12-31T09-00-00-000Z_bbb222.jsonl`;
  const fileC = `${dir}/2026-12-31T08-00-00-000Z_ccc333.jsonl`;

  const textA = makeOmpJsonl({ id: "aaa111", cwd, title: "Alpha", timestamp: "2026-12-31T10:00:00.000Z" });
  const textB = makeOmpJsonl({ id: "bbb222", cwd, title: "Beta", timestamp: "2026-12-31T09:00:00.000Z", padding: "x".repeat(400) });
  const textC = makeOmpJsonl({ id: "ccc333", cwd, title: "Gamma", timestamp: "2026-12-31T08:00:00.000Z", padding: "y".repeat(400) });

  // 1. Fast path via liveSessionId
  const fastFs = createMemoryFs({ [fileA]: textA, [fileB]: textB });
  const fastRes = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: "aaa111", paneTitle: "", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    fastFs,
    { forceRediscover: true, source: "manual", now: 1000 }
  );
  assert.equal(fastRes.activeSession?.id, "aaa111");
  assert.equal(fastRes.debug.path, "discovery");
  assert.equal(fastRes.debug.fastPathHit, true);
  assert.equal(fastRes.debug.filesRead, 1);
  assert.equal(fastRes.debug.charsRead, textA.length);
  assert.equal(fastRes.debug.cacheHits, 0);

  // 2. Idle timer fast-skip is tagged distinctly from cancellation
  const skipRes = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: "aaa111", paneTitle: "", launchSessionHint: null },
    { activeSession: fastRes.activeSession, thread: fastRes.thread, hasError: false },
    homeDir,
    fastFs,
    { forceRediscover: false, source: "timer", watchActive: true, now: 4000, lastReconcileAt: 1000 }
  );
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.debug.path, "timer-fast-skip");

  // 3. Budget-limited scan followed by warm-cache continuation
  const budgetFs = createMemoryFs({ [fileA]: textA, [fileB]: textB, [fileC]: textC });
  const firstPass = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Gamma", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    budgetFs,
    { forceRediscover: true, source: "manual", maxScanChars: textA.length + 10, now: 1000 }
  );
  assert.equal(firstPass.complete, false);
  assert.equal(firstPass.debug.path, "discovery");
  assert.equal(firstPass.debug.fastPathHit, false);
  assert.equal(firstPass.debug.filesRead, 2);
  assert.equal(firstPass.debug.cacheHits, 0);

  const secondPass = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Gamma", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    budgetFs,
    { forceRediscover: false, source: "timer", isContinuation: true, maxScanChars: 10000, now: 1200 }
  );
  assert.equal(secondPass.complete, true);
  assert.equal(secondPass.activeSession?.id, "ccc333");
  assert.equal(secondPass.debug.filesRead, 1);
  assert.equal(secondPass.debug.cacheHits, 2);
});

test("classifyLogError returns allowlisted categories without leaking filesystem paths or arbitrary codes", () => {
  assert.equal(classifyLogError({ code: "ENOENT", message: "C:\\Users\\secret\\file.jsonl" }), "ENOENT");
  assert.equal(classifyLogError({ code: "PRIVATE_PROJECT_123", message: "secret" }), "UNKNOWN_ERROR");
  assert.equal(classifyLogError(new Error("permission denied: /Users/alice/private")), "EACCES");
  assert.equal(classifyLogError(new SyntaxError("Unexpected token in C:\\secret")), "SYNTAX_ERROR");
  assert.equal(classifyLogError(new Error("failed reading Q:\\secret\\repo\\file.jsonl")), "UNKNOWN_ERROR");
});

test("refreshActiveSession counts reused older cached entries even when progressive scan stops on budget", async () => {
  const cwd = "Q:\\study\\demo";
  const homeDir = "C:/Users/dev";
  const encoded = encodeOmpCwd(cwd);
  const dir = `${homeDir}/.omp/agent/sessions/${encoded}`;

  const olderFile = `${dir}/2026-12-31T08-00-00-000Z_old111.jsonl`;
  const newerFile1 = `${dir}/2026-12-31T10-00-00-000Z_new111.jsonl`;
  const newerFile2 = `${dir}/2026-12-31T09-00-00-000Z_new222.jsonl`;

  const olderText = makeOmpJsonl({ id: "old111", cwd, title: "Older Cached", timestamp: "2026-12-31T08:00:00.000Z" });
  const newerText1 = makeOmpJsonl({ id: "new111", cwd, title: "Newer One", timestamp: "2026-12-31T10:00:00.000Z", padding: "x".repeat(400) });
  const newerText2 = makeOmpJsonl({ id: "new222", cwd, title: "Newer Two", timestamp: "2026-12-31T09:00:00.000Z", padding: "y".repeat(400) });

  // Seed cache with only the older file first.
  const mem = createMemoryFs({ [olderFile]: olderText });
  const seedRes = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Older Cached", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    mem,
    { forceRediscover: true, source: "manual", now: 1000 }
  );
  assert.equal(seedRes.activeSession?.id, "old111");

  // Now two newer uncached files appear, and budget only allows reading one of them.
  mem.files.set(newerFile1, newerText1);
  mem.files.set(newerFile2, newerText2);
  const res = await refreshActiveSession(
    { cwd, activeProvider: "omp", liveSessionId: null, paneTitle: "Older Cached", launchSessionHint: null },
    { activeSession: null, thread: null, hasError: false },
    homeDir,
    mem,
    { forceRediscover: true, source: "watch", maxScanChars: 10, now: 2000 }
  );
  assert.equal(res.complete, false);
  assert.equal(res.activeSession?.id, "old111");
  assert.equal(res.debug.filesRead, 1);
  assert.equal(res.debug.cacheHits, 1);
});
