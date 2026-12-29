import {
  baseName,
  detectActiveProvider,
  extractSessionHints,
  normalizePath,
  normalizeTitleForMatch,
  resolveFocusedPaneTitle,
  selectActiveSession
} from "./sessions.js";
import { discoverSessionsForCwd } from "./loader.js";
import { parseOmpHeader } from "./parsers/omp.js";

export const PINNED_SESSIONS_STORAGE_KEY = "coco.pinnedSessions";
export const PINNED_SESSIONS_VERSION = 1;
export const SUPPORTED_PROVIDERS = new Set(["omp", "copilot"]);

function parseOmpPathSessionId(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const norm = value.trim().replace(/\\/g, "/");
  const base = norm.split("/").pop() || "";
  const m = base.match(/_([^_.]+)\.jsonl$/i);
  return m ? m[1].toLowerCase() : "";
}

function sanitizeProgram(program) {
  if (!program || typeof program !== "object") return null;
  return {
    key: typeof program.key === "string" ? program.key : "",
    name: typeof program.name === "string" ? program.name : "",
    icon: typeof program.icon === "string" ? program.icon : null,
    tint: Boolean(program.tint)
  };
}

function sanitizeRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const provider = SUPPORTED_PROVIDERS.has(raw.provider) ? raw.provider : null;
  if (!provider) return null;

  const sessionId = typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : null;
  const filePath = typeof raw.filePath === "string" && raw.filePath.trim() ? raw.filePath.trim() : null;
  const address = typeof raw.address === "string" && raw.address.trim() ? raw.address.trim() : null;
  const key =
    typeof raw.key === "string" && raw.key.trim()
      ? raw.key.trim()
      : sessionId
        ? `${provider}:${sessionId}`
        : address
          ? `addr:${address}`
          : null;
  if (!key) return null;

  return {
    key,
    address,
    provider,
    sessionId,
    filePath,
    resolved: Boolean(raw.resolved),
    sessionCwd: typeof raw.sessionCwd === "string" && raw.sessionCwd.trim() ? raw.sessionCwd.trim() : null,
    displayCwd: typeof raw.displayCwd === "string" && raw.displayCwd.trim() ? raw.displayCwd.trim() : null,
    title: typeof raw.title === "string" ? raw.title.trim() : "",
    spaceName: typeof raw.spaceName === "string" ? raw.spaceName.trim() : "",
    program: sanitizeProgram(raw.program),
    pinnedAt: typeof raw.pinnedAt === "number" && Number.isFinite(raw.pinnedAt) ? raw.pinnedAt : 0,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  };
}

export function loadPinnedSessions(storage) {
  if (!storage || typeof storage.getItem !== "function") return [];
  try {
    const raw = storage.getItem(PINNED_SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
    const deduped = [];
    const seen = new Set();
    for (const item of items) {
      const clean = sanitizeRecord(item);
      if (!clean || seen.has(clean.key)) continue;
      seen.add(clean.key);
      deduped.push(clean);
    }
    return deduped;
  } catch {
    return [];
  }
}

export function savePinnedSessions(storage, records) {
  if (!storage || typeof storage.setItem !== "function") return;
  const items = (Array.isArray(records) ? records : [])
    .map(sanitizeRecord)
    .filter(Boolean);
  try {
    storage.setItem(
      PINNED_SESSIONS_STORAGE_KEY,
      JSON.stringify({ version: PINNED_SESSIONS_VERSION, items })
    );
  } catch {
    // Ignore storage quota or serialization failures.
  }
}

export function isLocalAgent(agent, spaceList = []) {
  if (!agent || typeof agent.address !== "string" || !agent.address) return false;
  if (agent.address.includes("/")) return false;
  const safeSpaces = Array.isArray(spaceList) ? spaceList : [];
  const space = safeSpaces.find((s) => s.id === agent.space);
  if (space?.machine) return false;
  return true;
}

export function resolveAgentCwd(agent, paneList = [], terminalList = [], spaceList = []) {
  if (!agent) return "";
  const safePanes = Array.isArray(paneList) ? paneList : [];
  const pane =
    (agent.pane && safePanes.find((p) => p.pane === agent.pane)) ||
    (agent.address && safePanes.find((p) => p.terminal === agent.address)) ||
    null;
  if (typeof pane?.cwd === "string" && pane.cwd.trim()) return pane.cwd.trim();

  const safeTerminals = Array.isArray(terminalList) ? terminalList : [];
  const terminal = agent.address ? safeTerminals.find((t) => t.address === agent.address) : null;
  if (typeof terminal?.cwd === "string" && terminal.cwd.trim()) return terminal.cwd.trim();

  const safeSpaces = Array.isArray(spaceList) ? spaceList : [];
  const space = agent.space ? safeSpaces.find((s) => s.id === agent.space) : null;
  if (typeof space?.folder === "string" && space.folder.trim()) return space.folder.trim();

  return "";
}

export function inspectLiveAgent(agent, paneList = [], terminalList = [], agentList = [], spaceList = []) {
  if (!isLocalAgent(agent, spaceList)) return null;
  const cwd = resolveAgentCwd(agent, paneList, terminalList, spaceList);
  const targetFocus = {
    pane: agent.pane || null,
    terminal: agent.address,
    space: agent.space || null,
    cwd
  };
  const safePanes = Array.isArray(paneList) ? paneList : [];
  // Scope panes strictly to this agent so a missing pane never falls back to another focused pane.
  const scopedPanes = safePanes.filter(
    (p) => (agent.pane && p.pane === agent.pane) || (agent.address && p.terminal === agent.address)
  );
  const provider = detectActiveProvider(targetFocus, scopedPanes, terminalList, agentList);
  if (!provider || !SUPPORTED_PROVIDERS.has(provider)) return null;

  const paneTitle = resolveFocusedPaneTitle(targetFocus, scopedPanes, agentList, terminalList);
  const { liveSessionId, launchSessionHint } = extractSessionHints(
    targetFocus,
    scopedPanes,
    terminalList,
    agentList
  );

  const signature = [
    agent.address,
    provider,
    normalizePath(cwd),
    paneTitle,
    liveSessionId || "",
    launchSessionHint || ""
  ].join("::");

  return {
    agent,
    provider,
    cwd,
    paneTitle,
    liveSessionId,
    launchSessionHint,
    signature
  };
}

export function buildProvisionalPinnedRecord(info, existing = null, now = Date.now()) {
  if (!info?.agent || !SUPPORTED_PROVIDERS.has(info.provider)) return null;
  const { agent, provider, cwd, paneTitle, liveSessionId, launchSessionHint } = info;

  let sessionId = existing?.sessionId || null;
  let filePath = existing?.filePath || null;
  let sessionCwd = existing?.sessionCwd || null;
  let resolved = Boolean(existing?.resolved);

  if (liveSessionId) {
    const sameConfirmedId = Boolean(sessionId && sessionId.toLowerCase() === liveSessionId.toLowerCase());
    sessionId = liveSessionId;
    if (!sameConfirmedId) {
      // Authoritative liveSessionId arrived without a matching prior sessionId:
      // drop any unverified/stale filePath and sessionCwd.
      filePath = null;
      sessionCwd = null;
      resolved = false;
    }
  } else if (!sessionId && launchSessionHint) {
    if (provider === "omp" && /\.jsonl$/i.test(launchSessionHint)) {
      filePath = launchSessionHint;
      sessionId = parseOmpPathSessionId(launchSessionHint) || null;
    } else {
      sessionId = launchSessionHint;
    }
    resolved = false;
  }

  const key = sessionId ? `${provider}:${sessionId}` : `addr:${agent.address}`;
  return sanitizeRecord({
    key,
    address: agent.address,
    provider,
    sessionId,
    filePath,
    resolved,
    sessionCwd,
    displayCwd: cwd || existing?.displayCwd || null,
    title: existing?.title || paneTitle || agent.tab_name || agent.program?.name || "",
    spaceName: agent.space_name || existing?.spaceName || "",
    program: sanitizeProgram(agent.program) || existing?.program || null,
    pinnedAt: existing?.pinnedAt || now,
    updatedAt: now
  });
}

function selectPostExitSession(discovered, { provider, liveSessionId, launchSessionHint, paneTitle }) {
  // Post-exit matching: never rely on Copilot's inUse lock (the exited session is unlocked,
  // and another active session in the same workspace might still be locked).
  const candidates = discovered.filter((s) => s.provider === provider && !s.inUse);
  if (candidates.length === 0) return null;

  if (liveSessionId) {
    const needle = liveSessionId.toLowerCase();
    const exact = candidates.filter((s) => String(s.id || "").toLowerCase() === needle);
    return exact.length === 1 ? exact[0] : null;
  }

  if (paneTitle) {
    const target = normalizeTitleForMatch(paneTitle);
    if (target) {
      const exactTitle = candidates.filter((s) => normalizeTitleForMatch(s.title) === target);
      if (exactTitle.length === 1) return exactTitle[0];
    }
  }

  if (launchSessionHint) {
    if (provider === "omp" && /\.jsonl$/i.test(launchSessionHint)) {
      const normHint = normalizePath(launchSessionHint);
      const byPath = candidates.filter((s) => s.filePath && normalizePath(s.filePath) === normHint);
      if (byPath.length === 1) return byPath[0];
    }
    const hintId = (parseOmpPathSessionId(launchSessionHint) || launchSessionHint).toLowerCase();
    const byId = candidates.filter((s) => String(s.id || "").toLowerCase() === hintId);
    if (byId.length === 1) return byId[0];
  }

  return null;
}

export async function resolvePinnedAgentSession(
  info,
  homeDir,
  fsAdapter,
  existing = null,
  now = Date.now(),
  { postExit = false } = {}
) {
  if (!info?.agent || !SUPPORTED_PROVIDERS.has(info.provider)) return null;
  const { agent, provider, cwd, paneTitle, liveSessionId, launchSessionHint } = info;
  const searchCwds = [];
  if (cwd) searchCwds.push(cwd);
  if (existing?.sessionCwd && normalizePath(existing.sessionCwd) !== normalizePath(cwd)) {
    searchCwds.push(existing.sessionCwd);
  }

  let matched = null;
  if (searchCwds.length > 0 && homeDir && fsAdapter) {
    const allDiscovered = [];
    const seenIds = new Set();
    for (const dir of searchCwds) {
      const found = await discoverSessionsForCwd(dir, homeDir, fsAdapter, provider);
      for (const s of found) {
        const k = `${s.provider}:${s.id}`;
        if (seenIds.has(k)) continue;
        seenIds.add(k);
        allDiscovered.push(s);
      }
    }

    if (postExit) {
      matched = selectPostExitSession(allDiscovered, {
        provider,
        liveSessionId,
        launchSessionHint,
        paneTitle
      });
    } else {
      // Honor sessions.js precedence strictly: liveSessionId -> paneTitle -> launchSessionHint.
      const effectiveLaunchHint =
        provider === "omp" && launchSessionHint && /\.jsonl$/i.test(launchSessionHint)
          ? parseOmpPathSessionId(launchSessionHint) || launchSessionHint
          : launchSessionHint;
      matched = selectActiveSession(allDiscovered, {
        provider,
        liveSessionId,
        launchSessionHint: effectiveLaunchHint,
        paneTitle
      });
      // Fall back to exact OMP .jsonl filePath match from discovered candidates when not yet matched.
      if (!matched && provider === "omp" && launchSessionHint && /\.jsonl$/i.test(launchSessionHint)) {
        const normHintPath = normalizePath(launchSessionHint);
        const byPath = allDiscovered.filter((s) => s.filePath && normalizePath(s.filePath) === normHintPath);
        if (byPath.length === 1 && (!liveSessionId || String(byPath[0].id || "").toLowerCase() === liveSessionId.toLowerCase())) {
          matched = byPath[0];
        }
      }
    }
  }

  // Direct explicit OMP .jsonl fallback works for both live and post-exit discovery,
  // even when live CWD differs from the session's recorded workspace or is unavailable.
  if (!matched && provider === "omp" && launchSessionHint && /\.jsonl$/i.test(launchSessionHint) && fsAdapter) {
    const rawText = await fsAdapter.readFile(launchSessionHint);
    if (rawText != null) {
      const header = parseOmpHeader(rawText, parseOmpPathSessionId(launchSessionHint));
      if (header.id && (!liveSessionId || header.id.toLowerCase() === liveSessionId.toLowerCase())) {
        matched = {
          id: header.id,
          provider: "omp",
          title: header.title || "",
          cwd: header.cwd || null,
          filePath: launchSessionHint
        };
      }
    }
  }

  if (matched) {
    return sanitizeRecord({
      key: `${provider}:${matched.id}`,
      address: postExit ? null : agent.address,
      provider,
      sessionId: matched.id,
      filePath: matched.filePath || null,
      resolved: true,
      // Strictly preserve the session's own recorded workspace CWD (never substitute live pane CWD).
      sessionCwd: matched.cwd || null,
      displayCwd: cwd || existing?.displayCwd || null,
      title: matched.title || paneTitle || agent.tab_name || existing?.title || "",
      spaceName: agent.space_name || existing?.spaceName || "",
      program: sanitizeProgram(agent.program) || existing?.program || null,
      pinnedAt: existing?.pinnedAt || now,
      updatedAt: now
    });
  }

  const provisional = buildProvisionalPinnedRecord(info, existing, now);
  if (postExit && provisional) {
    const preservedKey =
      !provisional.sessionId && existing?.key?.startsWith("detached:")
        ? existing.key
        : provisional.key.startsWith("addr:")
          ? `detached:${now}:${++detachedKeySeq}`
          : provisional.key;
    return { ...provisional, key: preservedKey, address: null };
  }
  return provisional;
}

export function upsertPinnedSession(
  records,
  nextRecord,
  { replaceAddress = null, replaceKey = null } = {}
) {
  const clean = sanitizeRecord(nextRecord);
  if (!clean) return Array.isArray(records) ? [...records] : [];
  const list = Array.isArray(records) ? [...records] : [];

  const targetAddr = clean.address || replaceAddress || null;
  const prevByKey = list.find((item) => item.key === clean.key) || null;
  const prev =
    prevByKey ||
    (replaceKey ? list.find((item) => item.key === replaceKey) : null) ||
    (targetAddr ? list.find((item) => item.address === targetAddr) : null) ||
    null;
  const nextList = [];
  for (const item of list) {
    // Replace exact key match.
    if (item.key === clean.key) continue;
    // Atomically replace explicit originating provisional/unresolved key (never delete a resolved session).
    if (replaceKey && item.key === replaceKey && !item.resolved) continue;
    if (replaceAddress && item.key === `addr:${replaceAddress}`) continue;
    if (replaceAddress && item.address === replaceAddress && !item.resolved) continue;
    // Enforce at most ONE current session binding per live terminal address:
    if (clean.address && item.address === clean.address) {
      // Unresolved provisional/hinted record on the same terminal is superseded and dropped.
      if (!item.resolved || item.key === `addr:${clean.address}`) continue;
      // Previously resolved session on the same terminal is detached so it stays preserved offline
      // without colliding with the new live session binding.
      nextList.push({ ...item, address: null });
      continue;
    }

    nextList.push(item);
  }

  const sameIdentity =
    prev &&
    prev.sessionId &&
    clean.sessionId &&
    prev.sessionId.toLowerCase() === clean.sessionId.toLowerCase();

  const merged = prev
    ? sanitizeRecord({
        ...prev,
        ...clean,
        // Never allow a detached/post-exit record (address: null) to overwrite an active live binding on the same key.
        address: clean.address ?? (prevByKey?.address || null),
        pinnedAt: prev.pinnedAt || clean.pinnedAt,
        resolved: Boolean(clean.resolved || (sameIdentity && prev.resolved)),
        sessionCwd: clean.sessionCwd || (sameIdentity ? prev.sessionCwd : null) || null,
        filePath: clean.filePath || (sameIdentity ? prev.filePath : null) || null,
        program: clean.program || prev.program || null
      })
    : clean;
  return [...nextList, merged];
}

let detachedKeySeq = 0;

function detachItem(item) {
  const nextKey = item.key.startsWith("addr:") ? `detached:${Date.now()}:${++detachedKeySeq}` : item.key;
  return { ...item, key: nextKey, address: null };
}

export function reconcileLoadedPinnedSessions(records, liveAgents = []) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const livePinnedAddresses = new Set(
    (Array.isArray(liveAgents) ? liveAgents : [])
      .filter((a) => a?.address && a.pinned)
      .map((a) => a.address)
  );
  return records.map((item) => {
    if (item.address && !livePinnedAddresses.has(item.address)) {
      return detachItem(item);
    }
    return item;
  });
}

export function detachPinnedSessionAddress(records, address) {
  if (!address || !Array.isArray(records)) return Array.isArray(records) ? [...records] : [];
  return records.map((item) => (item.address === address ? detachItem(item) : item));
}

export function removePinnedSessionByAddress(records, address) {
  if (!address || !Array.isArray(records)) return Array.isArray(records) ? [...records] : [];
  return records.filter((item) => item.address !== address && item.key !== `addr:${address}`);
}

export function removePinnedSessionByKey(records, key) {
  if (!key || !Array.isArray(records)) return Array.isArray(records) ? [...records] : [];
  return records.filter((item) => item.key !== key);
}

export function getOfflinePinnedSessions(records, liveAgents = []) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const liveAddresses = new Set(
    (Array.isArray(liveAgents) ? liveAgents : [])
      .map((a) => a?.address)
      .filter(Boolean)
  );
  return records.filter((item) => !item.address || !liveAddresses.has(item.address));
}

export function isRecoverablePinnedSession(record) {
  if (!record || !SUPPORTED_PROVIDERS.has(record.provider)) return false;
  if (record.provider === "omp") {
    return Boolean(record.filePath || record.sessionId);
  }
  if (record.provider === "copilot") {
    return Boolean(record.sessionId);
  }
  return false;
}

export function buildResumeArgv(record) {
  if (!isRecoverablePinnedSession(record)) return null;
  if (record.provider === "omp") {
    return ["omp", "--resume", record.filePath || record.sessionId];
  }
  if (record.provider === "copilot") {
    return ["copilot", "--resume", record.sessionId];
  }
  return null;
}

export function resolveRecoverySpace(spaceList = []) {
  const safeSpaces = Array.isArray(spaceList) ? spaceList : [];
  const active = safeSpaces.find((s) => s.active) || null;
  if (active && !active.machine) return active;
  return safeSpaces.find((s) => !s.machine) || null;
}

export function resolveRecoveryFolder(record, { sessionCwdStatus = "missing", fallbackFolder = "" } = {}) {
  // Use the session's recorded CWD when it exists OR when fs probe is sandboxed ("unknown").
  // Only fall back to current workspace when recorded CWD is absent or confirmed missing ("missing").
  if (record?.sessionCwd && sessionCwdStatus !== "missing") {
    return record.sessionCwd;
  }
  if (typeof fallbackFolder === "string" && fallbackFolder.trim()) {
    return fallbackFolder.trim();
  }
  return "";
}

export function buildResumeTabArgs(
  record,
  {
    activeSpaceId = null,
    activeSpaceMachine = null,
    sessionCwdStatus = "missing",
    fallbackFolder = ""
  } = {}
) {
  if (activeSpaceMachine) return null;
  const argv = buildResumeArgv(record);
  if (!argv) return null;

  const args = { argv };
  if (typeof activeSpaceId === "string" && activeSpaceId.trim()) {
    args.space = activeSpaceId.trim();
  }
  const folder = resolveRecoveryFolder(record, { sessionCwdStatus, fallbackFolder });
  if (folder) {
    args.folder = folder;
  }
  return args;
}

export function formatPinnedSessionLabels(record) {
  const primary =
    record?.spaceName ||
    baseName(record?.sessionCwd || record?.displayCwd || "") ||
    record?.program?.name ||
    record?.provider ||
    "Session";
  const detail = record?.title && record.title !== primary ? record.title : "";
  return { primary, detail };
}

function hintMatchesRecord(hint, record) {
  if (typeof hint !== "string" || !hint.trim() || !record) return false;
  const trimmed = hint.trim();
  const lower = trimmed.toLowerCase();

  if (record.sessionId && lower === record.sessionId.toLowerCase()) {
    return true;
  }
  if (record.provider === "omp") {
    if (record.filePath && normalizePath(trimmed) === normalizePath(record.filePath)) {
      return true;
    }
    const hintPathId = parseOmpPathSessionId(trimmed);
    if (hintPathId && record.sessionId && hintPathId === record.sessionId.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export function matchRecoveringAgent(
  record,
  {
    existingAddresses = new Set(),
    liveAgents = [],
    paneList = [],
    terminalList = [],
    spaceList = []
  } = {}
) {
  if (!record || !isRecoverablePinnedSession(record)) return null;
  const candidates = [];

  for (const agent of Array.isArray(liveAgents) ? liveAgents : []) {
    if (!agent?.address || existingAddresses.has(agent.address)) continue;
    const info = inspectLiveAgent(agent, paneList, terminalList, liveAgents, spaceList);
    if (!info || info.provider !== record.provider) continue;

    // Never match a terminal reporting a conflicting live session ID.
    if (info.liveSessionId && record.sessionId && info.liveSessionId.toLowerCase() !== record.sessionId.toLowerCase()) {
      continue;
    }

    const exactLive = Boolean(info.liveSessionId && hintMatchesRecord(info.liveSessionId, record));
    const exactLaunch = Boolean(info.launchSessionHint && hintMatchesRecord(info.launchSessionHint, record));
    if (exactLive || exactLaunch) {
      candidates.push(agent);
    }
  }

  return candidates.length === 1 ? candidates[0] : null;
}

export function createFsAdapter(fsModule) {
  const isNotFound = (err) => {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    const msg = String(err?.message || err || "").toLowerCase();
    return msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file");
  };

  return {
    async readdirWithTypes(dirPath) {
      try {
        const entries = await fsModule.readdir(dirPath, { withFileTypes: true });
        return entries.map((e) => ({
          name: e.name,
          isDirectory: typeof e.isDirectory === "function" ? e.isDirectory() : Boolean(e.isDirectory)
        }));
      } catch (err) {
        if (isNotFound(err)) return [];
        return [];
      }
    },
    async readdir(dirPath) {
      try {
        return await fsModule.readdir(dirPath);
      } catch (err) {
        if (isNotFound(err)) return [];
        return [];
      }
    },
    async readFile(filePath) {
      try {
        return await fsModule.readFile(filePath, "utf8");
      } catch (err) {
        if (isNotFound(err)) return null;
        return null;
      }
    },
    async probeDir(dirPath) {
      if (typeof dirPath !== "string" || !dirPath.trim()) return "missing";
      try {
        if (typeof fsModule.exists === "function") {
          const exists = await fsModule.exists(dirPath);
          if (!exists) return "missing";
        }
        await fsModule.readdir(dirPath);
        return "exists";
      } catch (err) {
        if (isNotFound(err)) return "missing";
        // Outside sandbox / permission error: do not falsely discard a recorded workspace path.
        return "unknown";
      }
    }
  };
}
