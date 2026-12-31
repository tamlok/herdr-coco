import {
  baseName,
  encodeOmpCwdCandidates,
  isPathWithin,
  normalizePath,
  parseTimestampMs,
  selectActiveSession
} from "./sessions.js";
import {
  parseOmpEntries,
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

export const DEFAULT_OMP_SCAN_CHAR_BUDGET = 4 * 1024 * 1024;
export const DEFAULT_OMP_MAX_SCAN_FILES = 25;
const RECENT_OMP_REVALIDATE_COUNT = 3;
const ompHeaderCacheByAdapter = new WeakMap();
let ompCacheInvalidationSeq = 0;

function getOmpDirState(fsAdapter, dirPath) {
  if (!fsAdapter || (typeof fsAdapter !== "object" && typeof fsAdapter !== "function")) {
    return null;
  }
  let byDir = ompHeaderCacheByAdapter.get(fsAdapter);
  if (!byDir) {
    byDir = new Map();
    ompHeaderCacheByAdapter.set(fsAdapter, byDir);
  }
  const key = normalizePath(dirPath);
  let state = byDir.get(key);
  if (!state) {
    state = { gen: 0, entries: new Map(), fileGens: new Map(), knownHeaderIds: new Map() };
    byDir.set(key, state);
  }
  return state;
}

export function invalidateOmpCachePaths(fsAdapter, paths) {
  if (!fsAdapter || !paths) return;
  const byDir = ompHeaderCacheByAdapter.get(fsAdapter);
  if (!byDir || byDir.size === 0) return;
  for (const raw of paths) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    for (const [dirKey, state] of byDir.entries()) {
      if (isPathWithin(dirKey, norm)) {
        state.gen = ++ompCacheInvalidationSeq;
        state.entries.clear();
        state.fileGens.clear();
        continue;
      }
      if (isPathWithin(norm, dirKey)) {
        const nameLower = baseName(norm).toLowerCase();
        state.fileGens.set(nameLower, ++ompCacheInvalidationSeq);
        for (const cachedName of state.entries.keys()) {
          if (cachedName.toLowerCase() === nameLower) {
            state.entries.delete(cachedName);
          }
        }
      }
    }
  }
}

function buildOmpSession(entry, normCwd) {
  if (!entry) return null;
  const { header, fallbackId, filePath, watchDir, file } = entry;
  const normHeaderCwd = normalizePath(header.cwd);
  const cwdExact = !normHeaderCwd || normHeaderCwd === normCwd;
  if (normHeaderCwd && !isPathWithin(normCwd, normHeaderCwd)) return null;
  return {
    id: header.id || fallbackId,
    idFromHeader: Boolean(header.id),
    provider: "omp",
    title: header.title || "OMP Session",
    cwd: header.cwd || null,
    cwdExact,
    updatedAt: header.updatedAt || parseOmpFilenameTimestamp(file) || null,
    inUse: false,
    filePath,
    watchDir
  };
}

async function discoverOmpSessions(normCwd, encodedTargets, homeDir, fsAdapter, options = {}) {
  const {
    isCancelled = null,
    liveSessionId = null,
    preferredFilePath = null,
    invalidatePaths = null,
    revalidateRecent = false,
    maxScanChars = null,
    maxScanFiles = null,
    skipUncachedOlderThanKnown = false,
    metaOut = null,
    readTextsOut = null
  } = options;
  if (isCancelled?.()) {
    if (metaOut) {
      metaOut.complete = false;
      metaOut.cancelled = true;
    }
    return [];
  }

  const root = joinPath(homeDir, ".omp", "agent", "sessions");
  const dirEntries = await fsAdapter.readdirWithTypes(root);
  if (isCancelled?.()) {
    if (metaOut) {
      metaOut.complete = false;
      metaOut.cancelled = true;
    }
    return [];
  }
  if (!dirEntries.length) {
    if (metaOut) {
      metaOut.complete = true;
      metaOut.cancelled = false;
      metaOut.filesRead = 0;
      metaOut.charsRead = 0;
      metaOut.cacheHits = 0;
      metaOut.fastPathHit = false;
    }
    return [];
  }

  const targetList = Array.isArray(encodedTargets) ? encodedTargets : [encodedTargets];
  const targetSet = new Set(
    targetList.map((t) => String(t || "").toLowerCase()).filter(Boolean)
  );
  const matchingDirs = dirEntries.filter(
    (entry) => entry.isDirectory && targetSet.has(entry.name.toLowerCase())
  );

  const invalidSet = new Set();
  if (invalidatePaths) {
    for (const p of invalidatePaths) {
      const norm = normalizePath(p);
      if (norm) invalidSet.add(norm);
    }
  }
  const normPreferred = normalizePath(preferredFilePath);
  if (normPreferred) invalidSet.add(normPreferred);

  const sessions = [];
  let allComplete = true;
  let truncated = false;
  let charsRead = 0;
  let totalFilesRead = 0;
  let totalCharsRead = 0;
  let cacheHits = 0;
  let fastPathHit = false;
  const dirListings = [];
  for (const dir of matchingDirs) {
    if (isCancelled?.()) {
      if (metaOut) {
        metaOut.complete = false;
        metaOut.cancelled = true;
      }
      return [];
    }
    const dirPath = joinPath(root, dir.name);
    const files = await fsAdapter.readdir(dirPath);
    if (isCancelled?.()) {
      if (metaOut) {
        metaOut.complete = false;
        metaOut.cancelled = true;
      }
      return [];
    }
    const jsonlFiles = files
      .filter((f) => f.endsWith(".jsonl"))
      .sort((a, b) => b.localeCompare(a));
    const dirState = getOmpDirState(fsAdapter, dirPath);
    const dirCache = dirState?.entries || null;
    dirListings.push({
      dir,
      dirPath,
      jsonlFiles,
      dirState,
      dirCache,
      refreshedThisPass: new Set()
    });
  }

  if (invalidSet.size > 0 && dirListings.length > 0) {
    invalidateOmpCachePaths(fsAdapter, invalidSet);
  }
  for (const { jsonlFiles, dirState, dirCache } of dirListings) {
    const fileSet = new Set(jsonlFiles);
    if (dirCache) {
      for (const cachedName of dirCache.keys()) {
        if (!fileSet.has(cachedName)) {
          dirCache.delete(cachedName);
        }
      }
    }
    if (dirState?.knownHeaderIds) {
      for (const knownName of dirState.knownHeaderIds.keys()) {
        if (!fileSet.has(knownName)) {
          dirState.knownHeaderIds.delete(knownName);
        }
      }
    }
  }

  // Snapshot known matching header IDs (including those preserved across external invalidation).
  const liveIdNeedle = liveSessionId ? liveSessionId.trim().toLowerCase() : "";
  const preInvalidLiveIdHits = [];
  if (liveIdNeedle) {
    for (const listing of dirListings) {
      for (const file of listing.jsonlFiles) {
        const filenameMatches = parseOmpFilenameId(file).toLowerCase() === liveIdNeedle;
        const cached = listing.dirCache?.get(file);
        const knownId = cached?.header?.id || listing.dirState?.knownHeaderIds?.get(file) || "";
        const cachedHeaderMatches = Boolean(knownId && String(knownId).toLowerCase() === liveIdNeedle);
        if (!filenameMatches && !cachedHeaderMatches) continue;
        const fileLower = file.toLowerCase();
        preInvalidLiveIdHits.push({
          listing,
          file,
          fileLower,
          filenameMatches,
          startDirGen: listing.dirState?.gen ?? 0,
          startFileGen: listing.dirState?.fileGens.get(fileLower) ?? 0
        });
      }
    }
  }

  const trackedLiveIdHits = [...preInvalidLiveIdHits];
  let liveIdInvalidated = false;
  const hasLiveIdHitGenerationConflict = () =>
    liveIdInvalidated ||
    trackedLiveIdHits.some(({ listing, fileLower, startDirGen, startFileGen }) => {
      const dirState = listing.dirState;
      if (!dirState) return false;
      return dirState.gen !== startDirGen || (dirState.fileGens.get(fileLower) ?? 0) !== startFileGen;
    });
  const readAndCache = async (listing, file, { countBudget = true } = {}) => {
    if (isCancelled?.()) return { cancelled: true, entry: null };
    const { dirPath, dirState, dirCache } = listing;
    const fileLower = file.toLowerCase();
    const startDirGen = dirState?.gen ?? 0;
    const startFileGen = dirState?.fileGens.get(fileLower) ?? 0;
    const filePath = joinPath(dirPath, file);
    const text = await fsAdapter.readFile(filePath);
    if (isCancelled?.()) return { cancelled: true, entry: null };
    if (text == null) {
      if (dirState && dirState.gen === startDirGen && (dirState.fileGens.get(fileLower) ?? 0) === startFileGen) {
        dirCache?.delete(file);
      }
      const knownId = dirState?.knownHeaderIds?.get(file) || "";
      if (
        liveIdNeedle &&
        ((knownId && String(knownId).toLowerCase() === liveIdNeedle) ||
          parseOmpFilenameId(file).toLowerCase() === liveIdNeedle)
      ) {
        liveIdInvalidated = true;
      }
      return { cancelled: false, entry: null };
    }
    totalFilesRead += 1;
    totalCharsRead += text.length;
    if (countBudget) {
      charsRead += text.length;
    }
    const fallbackId = parseOmpFilenameId(file);
    const header = parseOmpHeader(text, "");
    const entry = { header, fallbackId, filePath, watchDir: dirPath, file };
    const matchesLiveNeedle =
      Boolean(liveIdNeedle) &&
      ((header?.id && String(header.id).toLowerCase() === liveIdNeedle) ||
        fallbackId.toLowerCase() === liveIdNeedle);
    const isFresh =
      !dirState ||
      (dirState.gen === startDirGen && (dirState.fileGens.get(fileLower) ?? 0) === startFileGen);
    if (!isFresh) {
      if (matchesLiveNeedle) {
        liveIdInvalidated = true;
      }
      return { cancelled: false, entry: null };
    }
    if (matchesLiveNeedle) {
      trackedLiveIdHits.push({
        listing,
        file,
        fileLower,
        filenameMatches: fallbackId.toLowerCase() === liveIdNeedle,
        startDirGen,
        startFileGen
      });
    }
    dirCache?.set(file, entry);
    if (dirState?.knownHeaderIds) {
      if (header?.id) {
        dirState.knownHeaderIds.set(file, String(header.id));
      } else {
        dirState.knownHeaderIds.delete(file);
      }
    }
    if (readTextsOut) {
      readTextsOut.set(normalizePath(filePath), text);
    }
    return { cancelled: false, entry };
  };

  // Authoritative liveSessionId lookup across all matching directories before normal scanning.
  // Revalidate every filename match and pre-invalidation cached-header match independently;
  // only take the 1-read fast path when there is a single total hit AND it matched by filename.
  if (preInvalidLiveIdHits.length > 0) {
    const verifiedLiveCandidates = [];
    for (const { listing, file } of preInvalidLiveIdHits) {
      const res = await readAndCache(listing, file, { countBudget: false });
      if (res.cancelled) {
        if (metaOut) {
          metaOut.complete = false;
          metaOut.cancelled = true;
        }
        return [];
      }
      const entry = res.entry;
      if (entry) listing.refreshedThisPass.add(file);
      const candidate = buildOmpSession(entry, normCwd);
      const parsedId = String(entry?.header?.id || "").toLowerCase();
      if (candidate && parsedId === liveIdNeedle) {
        verifiedLiveCandidates.push(candidate);
      }
    }
    if (
      preInvalidLiveIdHits.length === 1 &&
      preInvalidLiveIdHits[0].filenameMatches &&
      verifiedLiveCandidates.length === 1 &&
      !hasLiveIdHitGenerationConflict()
    ) {
      fastPathHit = true;
      if (metaOut) {
        metaOut.complete = true;
        metaOut.cancelled = false;
        metaOut.filesRead = totalFilesRead;
        metaOut.charsRead = totalCharsRead;
        metaOut.cacheHits = cacheHits;
        metaOut.fastPathHit = true;
      }
      return [verifiedLiveCandidates[0]];
    }
  }

  for (const listing of dirListings) {
    const { dirPath, jsonlFiles, dirCache, refreshedThisPass } = listing;

    // Refresh explicitly invalidated files, and (within the newest window) untitled entries or manual refreshes.
    for (let idx = 0; idx < jsonlFiles.length; idx += 1) {
      const file = jsonlFiles[idx];
      if (refreshedThisPass.has(file)) continue;
      const filePath = joinPath(dirPath, file);
      const cached = dirCache?.get(file);
      const explicitlyInvalid = invalidSet.has(normalizePath(filePath));
      const matchesLiveId = Boolean(
        liveIdNeedle && cached?.header?.id && String(cached.header.id).toLowerCase() === liveIdNeedle
      );
      const inRecentWindow = idx < RECENT_OMP_REVALIDATE_COUNT;
      const untitledRecent = Boolean(inRecentWindow && cached && !cached.header?.title);
      const recentManual = Boolean(revalidateRecent && inRecentWindow && cached);
      if (!explicitlyInvalid && !matchesLiveId && !untitledRecent && !recentManual) continue;
      const res = await readAndCache(listing, file, { countBudget: false });
      if (res.cancelled) {
        if (metaOut) {
          metaOut.complete = false;
          metaOut.cancelled = true;
        }
        return [];
      }
      if (res.entry) refreshedThisPass.add(file);
    }
    // Progressive newest-first scan for uncached files within the bounded window.
    const scanLimit =
      Number.isInteger(maxScanFiles) && maxScanFiles > 0
        ? Math.min(jsonlFiles.length, maxScanFiles)
        : jsonlFiles.length;
    let seenCached = false;
    for (let idx = 0; idx < scanLimit; idx += 1) {
      const file = jsonlFiles[idx];
      if (dirCache?.has(file)) {
        seenCached = true;
        continue;
      }
      if (skipUncachedOlderThanKnown && seenCached) {
        allComplete = false;
        break;
      }
      if (maxScanChars != null && charsRead >= maxScanChars) {
        allComplete = false;
        break;
      }
      const res = await readAndCache(listing, file, { countBudget: true });
      if (res.cancelled) {
        if (metaOut) {
          metaOut.complete = false;
          metaOut.cancelled = true;
        }
        return [];
      }
      if (res.entry) refreshedThisPass.add(file);
    }
    for (let idx = 0; idx < jsonlFiles.length; idx += 1) {
      const file = jsonlFiles[idx];
      const entry = dirCache?.get(file);
      if (!entry) {
        if (idx >= scanLimit) truncated = true;
        continue;
      }
      if (!refreshedThisPass.has(file)) {
        cacheHits += 1;
      }
      const session = buildOmpSession(entry, normCwd);
      if (session) sessions.push(session);
    }
  }

  if (liveIdNeedle && hasLiveIdHitGenerationConflict()) {
    if (metaOut) {
      metaOut.complete = false;
      metaOut.truncated = truncated;
      metaOut.cancelled = false;
      metaOut.filesRead = totalFilesRead;
      metaOut.charsRead = totalCharsRead;
      metaOut.cacheHits = cacheHits;
      metaOut.fastPathHit = false;
    }
    return [];
  }

  if (metaOut) {
    metaOut.complete = allComplete;
    metaOut.truncated = truncated;
    metaOut.cancelled = false;
    metaOut.filesRead = totalFilesRead;
    metaOut.charsRead = totalCharsRead;
    metaOut.cacheHits = cacheHits;
    metaOut.fastPathHit = fastPathHit;
  }
  return sessions;
}

const COPILOT_LOCK_RE = /^inuse\.\d+\.lock$/i;

export async function hasCopilotLock(watchDir, fsAdapter) {
  if (!watchDir || !fsAdapter) return false;
  const files = await fsAdapter.readdir(watchDir);
  return files.some((f) => COPILOT_LOCK_RE.test(f));
}

async function discoverCopilotSessions(normCwd, homeDir, fsAdapter, { inUseOnly = false, isCancelled = null, metaOut = null } = {}) {
  if (isCancelled?.()) {
    if (metaOut) {
      metaOut.complete = false;
      metaOut.cancelled = true;
    }
    return [];
  }
  const root = joinPath(homeDir, ".copilot", "session-state");
  const dirEntries = await fsAdapter.readdirWithTypes(root);
  if (isCancelled?.()) {
    if (metaOut) {
      metaOut.complete = false;
      metaOut.cancelled = true;
    }
    return [];
  }
  if (!dirEntries.length) {
    if (metaOut) {
      metaOut.complete = true;
      metaOut.cancelled = false;
      metaOut.filesRead = 0;
      metaOut.charsRead = 0;
      metaOut.cacheHits = 0;
      metaOut.fastPathHit = false;
    }
    return [];
  }

  let totalFilesRead = 0;
  let totalCharsRead = 0;

  const sessions = [];
  for (const entry of dirEntries) {
    if (isCancelled?.()) {
      if (metaOut) {
        metaOut.complete = false;
        metaOut.cancelled = true;
      }
      return [];
    }
    if (!entry.isDirectory || entry.name.startsWith(".")) continue;
    const dirPath = joinPath(root, entry.name);

    let files = null;
    let inUse = false;
    if (inUseOnly) {
      files = await fsAdapter.readdir(dirPath);
      if (isCancelled?.()) {
        if (metaOut) {
          metaOut.complete = false;
          metaOut.cancelled = true;
        }
        return [];
      }
      if (!files.includes("events.jsonl")) continue;
      inUse = files.some((f) => COPILOT_LOCK_RE.test(f));
      if (!inUse) continue;
    }

    const yamlText = await fsAdapter.readFile(joinPath(dirPath, "workspace.yaml"));
    if (isCancelled?.()) {
      if (metaOut) {
        metaOut.complete = false;
        metaOut.cancelled = true;
      }
      return [];
    }
    if (yamlText == null) continue;
    totalFilesRead += 1;
    totalCharsRead += yamlText.length;
    const meta = parseWorkspaceYaml(yamlText);
    const normSessionCwd = normalizePath(meta.cwd);
    const normGitRoot = normalizePath(meta.gitRoot);
    const matchRoot = normSessionCwd || normGitRoot;
    const cwdExact = Boolean(normSessionCwd && normSessionCwd === normCwd);

    if (!matchRoot || !isPathWithin(normCwd, matchRoot)) continue;

    if (!inUseOnly) {
      files = await fsAdapter.readdir(dirPath);
      if (isCancelled?.()) {
        if (metaOut) {
          metaOut.complete = false;
          metaOut.cancelled = true;
        }
        return [];
      }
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

  if (metaOut) {
    metaOut.complete = true;
    metaOut.cancelled = false;
    metaOut.filesRead = totalFilesRead;
    metaOut.charsRead = totalCharsRead;
    metaOut.cacheHits = 0;
    metaOut.fastPathHit = false;
  }
  return sessions;
}

export async function discoverSessionsForCwd(cwd, homeDir, fsAdapter, provider = null, options = {}) {
  const normCwd = normalizePath(cwd);
  if (!normCwd || !homeDir || !provider) return [];

  let found = [];
  if (provider === "omp") {
    found = await discoverOmpSessions(normCwd, encodeOmpCwdCandidates(cwd, homeDir), homeDir, fsAdapter, options);
  } else if (provider === "copilot") {
    found = await discoverCopilotSessions(normCwd, homeDir, fsAdapter, options);
  } else {
    return [];
  }

  return found.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
}

export async function loadSessionThread(session, fsAdapter, options = {}) {
  const { isCancelled = null, prefetchedText = null } = options;
  if (!session?.filePath || isCancelled?.()) return null;
  const text = typeof prefetchedText === "string" ? prefetchedText : await fsAdapter.readFile(session.filePath);
  if (text == null || isCancelled?.()) return null;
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
    isCancelled = null,
    invalidatePaths = null,
    isContinuation = false,
    maxScanChars = DEFAULT_OMP_SCAN_CHAR_BUDGET,
    maxScanFiles = DEFAULT_OMP_MAX_SCAN_FILES,
    revalidateRecent = null
  } = options;
  const activeSession = current?.activeSession || null;
  const currentThread = current?.thread || null;
  if (isCancelled?.()) {
    return {
      skipped: true,
      reconciled: false,
      complete: false,
      activeSession,
      thread: currentThread,
      debug: { path: "cancelled", reconcileDue: false }
    };
  }
  const hasError = Boolean(current?.hasError);
  const reconcileDue =
    !lastReconcileAt || now - lastReconcileAt >= reconcileIntervalMs;

  // 1. Idle timer fast-skip while folder watch is healthy and reconciliation is not due.
  if (
    source === "timer" &&
    !forceRediscover &&
    !isContinuation &&
    !reconcileDue &&
    watchActive &&
    activeSession?.filePath &&
    currentThread &&
    !hasError
  ) {
    if (activeSession.provider === "copilot") {
      const stillLocked = await hasCopilotLock(activeSession.watchDir, fsAdapter);
      if (isCancelled?.()) {
        return {
          skipped: true,
          reconciled: false,
          complete: false,
          activeSession,
          thread: currentThread,
          debug: { path: "cancelled", reconcileDue }
        };
      }
      if (stillLocked) {
        return {
          skipped: true,
          reconciled: false,
          complete: true,
          activeSession,
          thread: currentThread,
          debug: { path: "timer-fast-skip", reconcileDue }
        };
      }
    } else {
      return {
        skipped: true,
        reconciled: false,
        complete: true,
        activeSession,
        thread: currentThread,
        debug: { path: "timer-fast-skip", reconcileDue }
      };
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
    if (isCancelled?.()) {
      return {
        skipped: true,
        reconciled: false,
        complete: false,
        activeSession,
        thread: currentThread,
        debug: { path: "cancelled", reconcileDue }
      };
    }
    if (lockOk) {
      if (activeSession.provider === "omp") {
        const rawText = await fsAdapter.readFile(activeSession.filePath);
        if (isCancelled?.()) {
          return {
            skipped: true,
            reconciled: false,
            complete: false,
            activeSession,
            thread: currentThread,
            debug: { path: "cancelled", reconcileDue }
          };
        }
        if (rawText != null) {
          const entries = parseOmpEntries(rawText);
          const fallbackId = parseOmpFilenameId(baseName(activeSession.filePath));
          const freshHeader = parseOmpHeaderFromEntries(entries, "");
          const freshIdFromHeader = Boolean(freshHeader.id);
          const freshId = freshHeader.id || fallbackId;
          const freshTitle = freshHeader.title || "OMP Session";
          const lostAuthoritativeId =
            (activeSession.idFromHeader !== false || Boolean(ctx.liveSessionId)) && !freshIdFromHeader;
          const ompMetadataChanged =
            lostAuthoritativeId ||
            freshId !== activeSession.id ||
            normalizePath(freshHeader.cwd) !== normalizePath(activeSession.cwd) ||
            freshTitle !== activeSession.title;
          if (!ompMetadataChanged) {
            const thread = parseOmpSessionFromEntries(entries, activeSession);
            return {
              skipped: false,
              reconciled: false,
              complete: true,
              activeSession: {
                ...activeSession,
                idFromHeader: freshIdFromHeader,
                title: freshTitle,
                updatedAt: freshHeader.updatedAt || activeSession.updatedAt
              },
              thread,
              debug: {
                path: "watch-active-omp",
                reconcileDue,
                filesRead: 1,
                charsRead: rawText.length
              }
            };
          }
        }
      } else {
        const thread = await loadSessionThread(activeSession, fsAdapter, { isCancelled });
        if (isCancelled?.()) {
          return {
            skipped: true,
            reconciled: false,
            complete: false,
            activeSession,
            thread: currentThread,
            debug: { path: "cancelled", reconcileDue }
          };
        }
        if (thread != null) {
          return {
            skipped: false,
            reconciled: false,
            complete: true,
            activeSession: {
              ...activeSession,
              title: thread.title || activeSession.title,
              updatedAt: thread.updatedAt || activeSession.updatedAt
            },
            thread,
            debug: {
              path: "watch-active-copilot",
              reconcileDue,
              filesRead: 1
            }
          };
        }
      }
    }
  }

  // 3. Full/progressive discovery + selection + thread load.
  if (isCancelled?.()) {
    return {
      skipped: true,
      reconciled: false,
      complete: false,
      activeSession,
      thread: currentThread,
      debug: { path: "cancelled", reconcileDue }
    };
  }
  const discoveryMeta = {
    complete: true,
    truncated: false,
    cancelled: false,
    filesRead: 0,
    charsRead: 0,
    cacheHits: 0,
    fastPathHit: false
  };
  const readTexts = ctx.activeProvider === "omp" ? new Map() : null;
  const shouldRevalidateRecent =
    typeof revalidateRecent === "boolean"
      ? revalidateRecent
      : Boolean(
          (forceRediscover && source === "manual") ||
            (!activeSession?.filePath && source === "timer" && !isContinuation && reconcileDue)
        );
  const discovered = await discoverSessionsForCwd(
    ctx.cwd,
    homeDir,
    fsAdapter,
    ctx.activeProvider,
    {
      inUseOnly: ctx.activeProvider === "copilot",
      isCancelled,
      liveSessionId: ctx.liveSessionId,
      preferredFilePath: activeSession?.filePath || null,
      invalidatePaths,
      revalidateRecent: shouldRevalidateRecent,
      maxScanChars,
      maxScanFiles,
      skipUncachedOlderThanKnown: Boolean(
        activeSession?.filePath && source === "timer" && !forceRediscover && !isContinuation
      ),
      metaOut: discoveryMeta,
      readTextsOut: readTexts
    }
  );
  if (discoveryMeta.cancelled || isCancelled?.()) {
    return {
      skipped: true,
      reconciled: false,
      complete: false,
      activeSession,
      thread: currentThread,
      debug: { path: "cancelled", reconcileDue }
    };
  }
  const chosen = selectActiveSession(discovered, {
    provider: ctx.activeProvider,
    liveSessionId: ctx.liveSessionId,
    launchSessionHint: ctx.launchSessionHint,
    paneTitle: ctx.paneTitle,
    complete: Boolean(discoveryMeta.complete && !discoveryMeta.truncated)
  });
  const prefetchedText =
    chosen?.provider === "omp" && readTexts
      ? readTexts.get(normalizePath(chosen.filePath)) ?? null
      : null;
  readTexts?.clear();
  const thread = chosen
    ? await loadSessionThread(chosen, fsAdapter, { isCancelled, prefetchedText })
    : null;
  if (isCancelled?.()) {
    return {
      skipped: true,
      reconciled: false,
      complete: false,
      activeSession,
      thread: currentThread,
      debug: { path: "cancelled", reconcileDue }
    };
  }
  return {
    skipped: false,
    reconciled: Boolean(chosen || discoveryMeta.complete),
    complete: discoveryMeta.complete,
    activeSession: chosen,
    thread,
    debug: {
      path: "discovery",
      reconcileDue,
      discoveredCount: discovered.length,
      filesRead: discoveryMeta.filesRead || 0,
      charsRead: discoveryMeta.charsRead || 0,
      cacheHits: discoveryMeta.cacheHits || 0,
      fastPathHit: Boolean(discoveryMeta.fastPathHit),
      reusedReadText: prefetchedText != null,
      truncated: Boolean(discoveryMeta.truncated)
    }
  };
}
