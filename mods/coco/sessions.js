export function normalizePath(input) {
  if (typeof input !== "string") return "";
  let p = input.trim();
  if (!p) return "";
  p = p.replace(/^\\\\\?\\/, "").replace(/^\/\/\?\//, "");
  p = p.replace(/\\/g, "/");
  while (p.length > 1 && p.endsWith("/") && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.slice(0, -1);
  }
  if (/^[A-Za-z]:/.test(p)) {
    return p.toLowerCase();
  }
  return p;
}

export function isPathWithin(child, root) {
  if (!child || !root) return false;
  return child === root || child.startsWith(`${root}/`);
}

export function encodeOmpCwd(cwd) {
  const norm = normalizePath(cwd);
  if (!norm) return "";
  const stripped = norm.replace(/^\/+/, "");
  const encoded = stripped.replace(/[:/\\]/g, "-");
  return `--${encoded}--`;
}

export function baseName(input) {
  const norm = normalizePath(input);
  if (!norm) return "";
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] || norm;
}

export function resolveActiveCwd(focusInfo, paneList, spaceList) {
  if (focusInfo?.cwd) return focusInfo.cwd;
  const safePanes = Array.isArray(paneList) ? paneList : [];
  if (focusInfo?.pane) {
    const focusedPane = safePanes.find((p) => p.pane === focusInfo.pane);
    if (focusedPane?.cwd) return focusedPane.cwd;
  }
  if (focusInfo?.terminal) {
    const termPane = safePanes.find((p) => p.terminal === focusInfo.terminal);
    if (termPane?.cwd) return termPane.cwd;
  }
  const activePane = safePanes.find((p) => p.focused && p.cwd);
  if (activePane?.cwd) return activePane.cwd;

  const safeSpaces = Array.isArray(spaceList) ? spaceList : [];
  const activeSpace =
    (focusInfo?.space && safeSpaces.find((s) => s.id === focusInfo.space)) ||
    safeSpaces.find((s) => s.active) ||
    safeSpaces[0];
  return activeSpace?.folder || "";
}

export function resolveFocusedTerminalAddress(focusInfo, paneList) {
  const safePanes = Array.isArray(paneList) ? paneList : [];
  const pane =
    (focusInfo?.pane && safePanes.find((p) => p.pane === focusInfo.pane)) ||
    (focusInfo?.terminal && safePanes.find((p) => p.terminal === focusInfo.terminal)) ||
    safePanes.find((p) => p.focused) ||
    null;
  return focusInfo?.terminal || pane?.terminal || null;
}

function getFocusedTerminalAndPane(focusInfo, paneList, terminalList) {
  const safePanes = Array.isArray(paneList) ? paneList : [];
  const safeTerminals = Array.isArray(terminalList) ? terminalList : [];

  const pane =
    (focusInfo?.pane && safePanes.find((p) => p.pane === focusInfo.pane)) ||
    (focusInfo?.terminal && safePanes.find((p) => p.terminal === focusInfo.terminal)) ||
    safePanes.find((p) => p.focused) ||
    null;

  const terminalAddr = focusInfo?.terminal || pane?.terminal || null;
  const terminal = terminalAddr
    ? safeTerminals.find((t) => t.address === terminalAddr) || null
    : null;

  return { pane, terminal, terminalAddr };
}

function classifyProviderText(text) {
  if (typeof text !== "string" || !text) return null;
  const lower = text.toLowerCase();
  if (/\bomp\b/.test(lower) || lower.includes("oh-my-pi") || lower.includes("oh_my_pi")) {
    return "omp";
  }
  if (lower.includes("copilot")) {
    return "copilot";
  }
  return null;
}

export function detectPreferredProvider(focusInfo, paneList, terminalList) {
  const { pane, terminal } = getFocusedTerminalAndPane(focusInfo, paneList, terminalList);
  const candidates = [
    pane?.app,
    pane?.program?.key,
    pane?.program?.name,
    terminal?.program?.key,
    terminal?.program?.name,
    terminal?.report?.app,
    Array.isArray(terminal?.argv) ? terminal.argv.join(" ") : terminal?.argv,
    pane?.title,
    terminal?.name
  ];

  for (const item of candidates) {
    const provider = classifyProviderText(item);
    if (provider) return provider;
  }
  return null;
}

export function extractSessionHint(focusInfo, paneList, terminalList) {
  const { pane, terminal } = getFocusedTerminalAndPane(focusInfo, paneList, terminalList);
  const argv = Array.isArray(terminal?.argv) ? terminal.argv : [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if ((arg === "--resume" || arg === "--session" || arg === "-r") && argv[i + 1]) {
      return String(argv[i + 1]).trim();
    }
    const eq = arg.match(/^--(?:resume|session)=(.+)$/);
    if (eq && eq[1]) return eq[1].trim();
  }

  const uuidRegex = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
  for (const candidate of [terminal?.report?.sessionId, pane?.title, terminal?.name]) {
    if (typeof candidate === "string") {
      const m = candidate.match(uuidRegex);
      if (m) return m[0].toLowerCase();
    }
  }
  return null;
}

export function buildContextKey(cwd, terminalAddr, preferredProvider, sessionHint) {
  return `${normalizePath(cwd)}::${terminalAddr || ""}::${preferredProvider || ""}::${sessionHint || ""}`;
}

export function reconcileContext(prevKey, nextKey, manualSessionId) {
  const changed = prevKey !== null && prevKey !== nextKey;
  return {
    changed,
    nextContextKey: nextKey,
    manualSessionId: changed ? null : manualSessionId
  };
}

export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareSessions(a, b, preferredProvider) {
  if (preferredProvider) {
    const aMatch = a.provider === preferredProvider ? 1 : 0;
    const bMatch = b.provider === preferredProvider ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
  }

  const aExact = a.cwdExact ? 1 : 0;
  const bExact = b.cwdExact ? 1 : 0;
  if (aExact !== bExact) return bExact - aExact;

  const aInUse = a.inUse ? 1 : 0;
  const bInUse = b.inUse ? 1 : 0;
  if (aInUse !== bInUse) return bInUse - aInUse;

  const aTime = parseTimestampMs(a.updatedAt);
  const bTime = parseTimestampMs(b.updatedAt);
  if (aTime !== bTime) return bTime - aTime;

  return String(a.id || "").localeCompare(String(b.id || ""));
}

export function selectBestSession(sessions, options = {}) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  const { preferredProvider = null, sessionHint = null, manualSessionId = null } = options;

  if (manualSessionId) {
    const manual = sessions.find((s) => s.id === manualSessionId);
    if (manual) return manual;
  }

  if (typeof sessionHint === "string" && sessionHint.trim()) {
    const hint = sessionHint.trim().toLowerCase();
    const exact = sessions.find((s) => String(s.id || "").toLowerCase() === hint);
    if (exact) return exact;
    if (hint.length >= 8) {
      const prefix = sessions.find((s) => String(s.id || "").toLowerCase().startsWith(hint));
      if (prefix) return prefix;
    }
  }

  const sorted = [...sessions].sort((a, b) => compareSessions(a, b, preferredProvider));
  return sorted[0] || null;
}

export function selectVisibleSessions(sessions, activeSessionId, showAll, maxCollapsed = 5) {
  if (!Array.isArray(sessions)) return [];
  if (showAll || sessions.length <= maxCollapsed) return sessions;
  const visible = sessions.slice(0, maxCollapsed);
  if (activeSessionId && !visible.some((s) => s.id === activeSessionId)) {
    const active = sessions.find((s) => s.id === activeSessionId);
    if (active) {
      return [...visible.slice(0, maxCollapsed - 1), active];
    }
  }
  return visible;
}

export function formatTime(isoString) {
  const ms = parseTimestampMs(isoString);
  if (!ms) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function summarizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const counts = new Map();
  for (const name of tools) {
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) =>
    count > 1 ? `${name} ×${count}` : name
  );
}
