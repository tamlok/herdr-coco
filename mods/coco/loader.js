import {
  baseName,
  encodeOmpCwd,
  isPathWithin,
  normalizePath,
  parseTimestampMs,
  selectActiveSession
} from "./sessions.js";
import {
  parseJsonlLines,
  parseOmpHeader,
  parseOmpHeaderFromEntries,
  parseOmpSession,
  parseOmpSessionFromEntries
} from "./parsers/omp.js";
import { parseCopilotEvents, parseWorkspaceYaml, stripCopilotWrappers } from "./parsers/copilot.js";

function joinPath(base, ...parts) {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  return [trimmedBase, ...parts.map((p) => String(p).replace(/^[\\/]+|[\\/]+$/g, ""))].join(sep);
}

function parseOmpFilenameTimestamp(filename) {
  const m = filename.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/);
  if (!m) return "";
  return `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
}

function parseOmpFilenameId(filename) {
  const m = filename.match(/_([^_.]+)\.jsonl$/i);
  return m ? m[1] : filename.replace(/\.jsonl$/i, "");
}

async function discoverOmpSessions(normCwd, encodedTarget, homeDir, fsAdapter) {
  const root = joinPath(homeDir, ".omp", "agent", "sessions");
  const dirEntries = await fsAdapter.readdirWithTypes(root);
  if (!dirEntries.length) return [];

  const targetLower = encodedTarget.toLowerCase();
  const matchingDirs = dirEntries.filter(
    (entry) => entry.isDirectory && entry.name.toLowerCase() === targetLower
  );

  const sessions = [];
  for (const dir of matchingDirs) {
    const dirPath = joinPath(root, dir.name);
    const files = await fsAdapter.readdir(dirPath);
    const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));

    for (const file of jsonlFiles) {
      const filePath = joinPath(dirPath, file);
      const text = await fsAdapter.readFile(filePath);
      if (text == null) continue;
      const fallbackId = parseOmpFilenameId(file);
      const header = parseOmpHeader(text, fallbackId);
      const normHeaderCwd = normalizePath(header.cwd);
      const cwdExact = !normHeaderCwd || normHeaderCwd === normCwd;
      if (normHeaderCwd && !isPathWithin(normCwd, normHeaderCwd)) continue;

      sessions.push({
        id: header.id || fallbackId,
        provider: "omp",
        title: header.title || "OMP Session",
        cwd: header.cwd || null,
        cwdExact,
        updatedAt: header.updatedAt || parseOmpFilenameTimestamp(file) || null,
        inUse: false,
        filePath,
        watchDir: dirPath
      });
    }
  }

  return sessions;
}

const COPILOT_LOCK_RE = /^inuse\.\d+\.lock$/i;

export async function hasCopilotLock(watchDir, fsAdapter) {
  if (!watchDir || !fsAdapter) return false;
  const files = await fsAdapter.readdir(watchDir);
  return files.some((f) => COPILOT_LOCK_RE.test(f));
}

async function discoverCopilotSessions(normCwd, homeDir, fsAdapter, { inUseOnly = false } = {}) {
  const root = joinPath(homeDir, ".copilot", "session-state");
  const dirEntries = await fsAdapter.readdirWithTypes(root);
  if (!dirEntries.length) return [];

  const sessions = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory || entry.name.startsWith(".")) continue;
    const dirPath = joinPath(root, entry.name);

    let files = null;
    let inUse = false;
    if (inUseOnly) {
      files = await fsAdapter.readdir(dirPath);
      if (!files.includes("events.jsonl")) continue;
      inUse = files.some((f) => COPILOT_LOCK_RE.test(f));
      if (!inUse) continue;
    }

    const yamlText = await fsAdapter.readFile(joinPath(dirPath, "workspace.yaml"));
    if (yamlText == null) continue;

    const meta = parseWorkspaceYaml(yamlText);
    const normSessionCwd = normalizePath(meta.cwd);
    const normGitRoot = normalizePath(meta.gitRoot);
    const matchRoot = normSessionCwd || normGitRoot;
    const cwdExact = Boolean(normSessionCwd && normSessionCwd === normCwd);

    if (!matchRoot || !isPathWithin(normCwd, matchRoot)) continue;

    if (!inUseOnly) {
      files = await fsAdapter.readdir(dirPath);
      if (!files.includes("events.jsonl")) continue;
      inUse = files.some((f) => COPILOT_LOCK_RE.test(f));
    }

    sessions.push({
      id: meta.id || entry.name,
      provider: "copilot",
      title: stripCopilotWrappers(meta.summary || meta.name || "") || "Copilot Session",
      cwd: meta.cwd || meta.gitRoot || null,
      cwdExact,
      updatedAt: meta.updatedAt || meta.createdAt || null,
      inUse,
      filePath: joinPath(dirPath, "events.jsonl"),
      watchDir: dirPath
    });
  }

  return sessions;
}

export async function discoverSessionsForCwd(cwd, homeDir, fsAdapter, provider = null, options = {}) {
  const normCwd = normalizePath(cwd);
  if (!normCwd || !homeDir || !provider) return [];

  let found = [];
  if (provider === "omp") {
    found = await discoverOmpSessions(normCwd, encodeOmpCwd(cwd), homeDir, fsAdapter);
  } else if (provider === "copilot") {
    found = await discoverCopilotSessions(normCwd, homeDir, fsAdapter, options);
  } else {
    return [];
  }

  return found.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
}

export async function loadSessionThread(session, fsAdapter) {
  if (!session?.filePath) return null;
  const text = await fsAdapter.readFile(session.filePath);
  if (text == null) return null;

  if (session.provider === "omp") {
    return parseOmpSession(text, session);
  }
  if (session.provider === "copilot") {
    return parseCopilotEvents(text, session);
  }
  return null;
}

export const DEFAULT_RECONCILE_INTERVAL_MS = 15000;

const SOURCE_PRIORITY = {
  timer: 0,
  "watch-active": 1,
  watch: 2,
  manual: 3
};

export function mergePendingRefresh(existing, incoming = {}) {
  const prev = existing || {
    forceScroll: false,
    showLoading: false,
    forceRediscover: false,
    source: "timer",
    activeFilePath: null
  };
  const nextSource = incoming.source || "timer";
  const prevRank = SOURCE_PRIORITY[prev.source] ?? 0;
  const nextRank = SOURCE_PRIORITY[nextSource] ?? 0;
  const prevFile = normalizePath(prev.activeFilePath);
  const nextFile = normalizePath(incoming.activeFilePath);
  const activeFileMismatch =
    prev.source === "watch-active" &&
    nextSource === "watch-active" &&
    Boolean(prevFile && nextFile && prevFile !== nextFile);

  const forceRediscover = Boolean(
    prev.forceRediscover || incoming.forceRediscover || activeFileMismatch
  );
  const source = activeFileMismatch
    ? "watch"
    : nextRank >= prevRank
      ? nextSource
      : prev.source;
  const activeFilePath =
    source === "watch-active"
      ? incoming.activeFilePath || prev.activeFilePath || null
      : null;

  return {
    forceScroll: Boolean(prev.forceScroll || incoming.forceScroll),
    showLoading: Boolean(prev.showLoading || incoming.showLoading),
    forceRediscover,
    source,
    activeFilePath
  };
}

export function resolveQueuedRefresh(queued, currentActiveFilePath) {
  if (!queued) return null;
  if (
    queued.source === "watch-active" &&
    !queued.forceRediscover &&
    normalizePath(queued.activeFilePath) !== normalizePath(currentActiveFilePath)
  ) {
    return {
      ...queued,
      forceRediscover: true,
      source: "watch",
      activeFilePath: null
    };
  }
  return queued;
}

export function classifyWatchBatch(changedPaths, activeFilePath) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return "none";
  const normActive = normalizePath(activeFilePath);
  if (!normActive) return "rediscover";
  for (const p of changedPaths) {
    if (normalizePath(p) !== normActive) {
      return "rediscover";
    }
  }
  return "active-only";
}

export async function refreshActiveSession(ctx, current, homeDir, fsAdapter, options = {}) {
  const {
    forceRediscover = false,
    source = "manual",
    watchActive = false,
    now = Date.now(),
    lastReconcileAt = 0,
    reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
    isCancelled = null
  } = options;

  const activeSession = current?.activeSession || null;
  const currentThread = current?.thread || null;
  const hasError = Boolean(current?.hasError);
  const reconcileDue =
    !lastReconcileAt || now - lastReconcileAt >= reconcileIntervalMs;

  // 1. Idle timer fast-skip while folder watch is healthy and reconciliation is not due.
  if (
    source === "timer" &&
    !forceRediscover &&
    !reconcileDue &&
    watchActive &&
    activeSession?.filePath &&
    currentThread &&
    !hasError
  ) {
    if (activeSession.provider === "copilot") {
      const stillLocked = await hasCopilotLock(activeSession.watchDir, fsAdapter);
      if (stillLocked) {
        return { skipped: true, reconciled: false, activeSession, thread: currentThread };
      }
    } else {
      return { skipped: true, reconciled: false, activeSession, thread: currentThread };
    }
  }

  // 2. Active-file-only watch event: reload only the active session file without re-scanning all sessions.
  if (
    source === "watch-active" &&
    !forceRediscover &&
    !reconcileDue &&
    activeSession?.filePath
  ) {
    const lockOk =
      activeSession.provider !== "copilot" ||
      (await hasCopilotLock(activeSession.watchDir, fsAdapter));
    if (lockOk) {
      if (activeSession.provider === "omp") {
        const rawText = await fsAdapter.readFile(activeSession.filePath);
        if (rawText != null) {
          const entries = parseJsonlLines(rawText);
          const fallbackId = parseOmpFilenameId(baseName(activeSession.filePath));
          const freshHeader = parseOmpHeaderFromEntries(entries, fallbackId);
          const freshId = freshHeader.id || fallbackId;
          const freshTitle = freshHeader.title || "OMP Session";
          const ompMetadataChanged =
            freshId !== activeSession.id ||
            normalizePath(freshHeader.cwd) !== normalizePath(activeSession.cwd) ||
            freshTitle !== activeSession.title;
          if (!ompMetadataChanged) {
            const thread = parseOmpSessionFromEntries(entries, activeSession);
            return {
              skipped: false,
              reconciled: false,
              activeSession: {
                ...activeSession,
                title: freshTitle,
                updatedAt: freshHeader.updatedAt || activeSession.updatedAt
              },
              thread
            };
          }
        }
      } else {
        const thread = await loadSessionThread(activeSession, fsAdapter);
        if (thread != null) {
          return {
            skipped: false,
            reconciled: false,
            activeSession: {
              ...activeSession,
              title: thread.title || activeSession.title,
              updatedAt: thread.updatedAt || activeSession.updatedAt
            },
            thread
          };
        }
      }
    }
  }

  // 3. Full discovery + selection + thread load.
  const discovered = await discoverSessionsForCwd(
    ctx.cwd,
    homeDir,
    fsAdapter,
    ctx.activeProvider,
    { inUseOnly: ctx.activeProvider === "copilot" }
  );
  if (isCancelled?.()) {
    return { skipped: true, reconciled: false, activeSession, thread: currentThread };
  }
  const chosen = selectActiveSession(discovered, {
    provider: ctx.activeProvider,
    liveSessionId: ctx.liveSessionId,
    launchSessionHint: ctx.launchSessionHint,
    paneTitle: ctx.paneTitle
  });
  const thread = chosen ? await loadSessionThread(chosen, fsAdapter) : null;
  return { skipped: false, reconciled: true, activeSession: chosen, thread };
}
