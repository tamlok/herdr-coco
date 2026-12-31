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
  if (child === root) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return child.startsWith(prefix);
}

export function encodeOmpCwd(cwd, homeDir = "") {
  const norm = normalizePath(cwd);
  if (!norm) return "";
  const normHome = normalizePath(homeDir);
  if (normHome && isPathWithin(norm, normHome)) {
    const rel = norm === normHome ? "" : norm.slice(normHome.length).replace(/^\/+/, "");
    return rel ? `-${rel.replace(/[:/\\]/g, "-")}` : "-";
  }
  const stripped = norm.replace(/^\/+/, "");
  const encoded = stripped.replace(/[:/\\]/g, "-");
  return `--${encoded}--`;
}

export function encodeOmpCwdCandidates(cwd, homeDir = "") {
  const primary = encodeOmpCwd(cwd, homeDir);
  if (!primary) return [];
  const legacy = encodeOmpCwd(cwd);
  if (legacy && legacy.toLowerCase() !== primary.toLowerCase()) {
    return [primary, legacy];
  }
  return [primary];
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

function getFocusedEntities(focusInfo, paneList, terminalList, agentList) {
  const safePanes = Array.isArray(paneList) ? paneList : [];
  const safeTerminals = Array.isArray(terminalList) ? terminalList : [];
  const safeAgents = Array.isArray(agentList) ? agentList : [];

  const pane =
    (focusInfo?.pane && safePanes.find((p) => p.pane === focusInfo.pane)) ||
    (focusInfo?.terminal && safePanes.find((p) => p.terminal === focusInfo.terminal)) ||
    safePanes.find((p) => p.focused) ||
    null;

  const terminalAddr = focusInfo?.terminal || pane?.terminal || null;
  const terminal = terminalAddr
    ? safeTerminals.find((t) => t.address === terminalAddr) || null
    : null;
  const agent = terminalAddr
    ? safeAgents.find((a) => a.address === terminalAddr) || null
    : null;

  return { pane, terminal, agent, terminalAddr };
}

const SHELL_EXECUTABLES = new Set([
  "pwsh",
  "pwsh.exe",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
  "bash",
  "bash.exe",
  "zsh",
  "fish",
  "sh",
  "nu",
  "nushell",
  "elvish"
]);

function executableName(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const norm = value.trim().replace(/\\/g, "/");
  const base = norm.split("/").pop() || "";
  return base.toLowerCase();
}

function isKnownShell(value) {
  return SHELL_EXECUTABLES.has(executableName(value));
}

function classifyProviderText(text) {
  if (typeof text !== "string" || !text) return null;
  const lower = text.toLowerCase();
  const base = executableName(lower).replace(/\.exe$/, "");
  if (base === "omp" || /\bomp\b/.test(lower) || lower.includes("oh-my-pi") || lower.includes("oh_my_pi")) {
    return "omp";
  }
  if (base === "copilot" || /\bcopilot\b/.test(lower)) {
    return "copilot";
  }
  return null;
}

export function detectActiveProvider(focusInfo, paneList, terminalList, agentList = []) {
  const { pane, terminal, agent } = getFocusedEntities(focusInfo, paneList, terminalList, agentList);

  const authoritative = [
    terminal?.agent,
    agent?.app,
    pane?.app,
    terminal?.report?.app,
    agent?.program?.key,
    agent?.program?.name,
    pane?.program?.key,
    pane?.program?.name,
    terminal?.program?.key,
    terminal?.program?.name,
    Array.isArray(terminal?.argv) ? terminal.argv[0] : null
  ];

  for (const item of authoritative) {
    const provider = classifyProviderText(item);
    if (provider) return provider;
  }

  // If authoritative metadata confirms a plain shell, do not fall back to free-form titles.
  if (
    authoritative.some((item) => isKnownShell(item)) ||
    (pane?.program?.shell && !pane?.program?.agent) ||
    (terminal?.program?.shell && !terminal?.program?.agent)
  ) {
    return null;
  }

  const fallback = [
    Array.isArray(terminal?.argv) ? terminal.argv.join(" ") : terminal?.argv,
    agent?.title,
    pane?.title,
    terminal?.name
  ];
  for (const item of fallback) {
    const provider = classifyProviderText(item);
    if (provider) return provider;
  }

  return null;
}

export function resolveFocusedPaneTitle(focusInfo, paneList, agentList = [], terminalList = []) {
  const { pane, terminal, agent } = getFocusedEntities(focusInfo, paneList, terminalList, agentList);
  for (const candidate of [agent?.title, pane?.title, terminal?.title, terminal?.name]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

export function resolveFocusedAgentStatus(focusInfo, paneList, agentList = [], terminalList = []) {
  const { pane, terminal, agent } = getFocusedEntities(focusInfo, paneList, terminalList, agentList);
  for (const candidate of [agent?.status, pane?.status, terminal?.status]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().toLowerCase();
    }
  }
  return "";
}

export function extractSessionHints(focusInfo, paneList, terminalList, agentList = []) {
  const { pane, terminal, agent } = getFocusedEntities(focusInfo, paneList, terminalList, agentList);
  const uuidRegex = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

  let liveSessionId = null;
  if (typeof terminal?.report?.sessionId === "string" && terminal.report.sessionId.trim()) {
    liveSessionId = terminal.report.sessionId.trim();
  } else {
    for (const candidate of [agent?.title, pane?.title, terminal?.title, terminal?.name]) {
      if (typeof candidate === "string") {
        const m = candidate.match(uuidRegex);
        if (m) {
          liveSessionId = m[0].toLowerCase();
          break;
        }
      }
    }
  }

  let launchSessionHint = null;
  const argv = Array.isArray(terminal?.argv) ? terminal.argv : [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if ((arg === "--resume" || arg === "--session" || arg === "-r") && argv[i + 1]) {
      launchSessionHint = String(argv[i + 1]).trim();
      break;
    }
    const eq = arg.match(/^--(?:resume|session)=(.+)$/);
    if (eq && eq[1]) {
      launchSessionHint = eq[1].trim();
      break;
    }
  }

  return { liveSessionId, launchSessionHint };
}

export function normalizeTitleForMatch(text) {
  if (typeof text !== "string") return "";
  return text
    .trim()
    .replace(/^(?:(?:π(?=\s|$)|[^\p{L}\p{N}])+\s*)+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function scoreTitleMatch(sessionTitle, paneTitle) {
  const s = normalizeTitleForMatch(sessionTitle);
  const p = normalizeTitleForMatch(paneTitle);
  if (!s || !p) return 0;
  if (s === p) return 2;
  if (s.length >= 6 && p.length >= 6 && (s.includes(p) || p.includes(s))) return 1;
  return 0;
}

function findSessionById(sessions, hint, { allowPrefix = false } = {}) {
  if (typeof hint !== "string" || !hint.trim()) return null;
  const needle = hint.trim().toLowerCase();
  const exact = sessions.filter((s) => String(s.id || "").toLowerCase() === needle);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  if (allowPrefix && needle.length >= 8) {
    const prefix = sessions.filter((s) => String(s.id || "").toLowerCase().startsWith(needle));
    return prefix.length === 1 ? prefix[0] : null;
  }
  return null;
}

export function buildContextKey(cwd, terminalAddr, activeProvider, paneTitle, liveSessionId, launchSessionHint) {
  return [
    normalizePath(cwd),
    terminalAddr || "",
    activeProvider || "",
    normalizeTitleForMatch(paneTitle),
    liveSessionId || "",
    launchSessionHint || ""
  ].join("::");
}

export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function selectActiveSession(sessions, options = {}) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  const {
    provider = null,
    liveSessionId = null,
    launchSessionHint = null,
    paneTitle = "",
    complete = true
  } = options;

  let candidates = provider ? sessions.filter((s) => s.provider === provider) : sessions;
  if (provider === "copilot") {
    // Only actively locked (inUse) Copilot sessions can match a live pane.
    candidates = candidates.filter((s) => s.inUse);
  }
  if (candidates.length === 0) return null;

  // 1. Authoritative live session ID must match an independently parsed session ID (never filename fallback).
  if (liveSessionId) {
    const authoritative = candidates.filter((s) => s.idFromHeader !== false);
    return findSessionById(authoritative, liveSessionId, { allowPrefix: false });
  }

  // 2. Live pane title match beats stale launch-time --resume arguments.
  if (paneTitle) {
    const scored = candidates
      .map((s) => ({ session: s, score: scoreTitleMatch(s.title, paneTitle) }))
      .filter((x) => x.score > 0);
    if (scored.length > 0) {
      const maxScore = Math.max(...scored.map((x) => x.score));
      // When discovery is incomplete, only accept exact title matches (score === 2) so a newer
      // partial-title session cannot shadow an older exact-title session.
      if (complete || maxScore === 2) {
        const topTier = scored.filter((x) => x.score === maxScore).map((x) => x.session);
        if (topTier.length === 1) return topTier[0];
        if (!complete) return null;
        if (launchSessionHint) {
          const byHint = findSessionById(topTier, launchSessionHint, { allowPrefix: true });
          if (byHint) return byHint;
        }
        const exactCwd = topTier.filter((s) => s.cwdExact);
        if (exactCwd.length === 1) return exactCwd[0];
        return null;
      }
    }
  }

  // 3. Explicit launch-time session hint must match unambiguously or return null.
  // When a live pane title is present and discovery is incomplete, do not let a stale launch
  // hint preempt a not-yet-scanned live title match.
  if (launchSessionHint && (complete || !paneTitle)) {
    return findSessionById(candidates, launchSessionHint, { allowPrefix: complete });
  }
  if (!complete) return null;
  if (provider === "copilot") {
    if (candidates.length === 1) return candidates[0];
    const exactCwd = candidates.filter((s) => s.cwdExact);
    return exactCwd.length === 1 ? exactCwd[0] : null;
  }

  if (provider === "omp") {
    const exact = candidates.filter((s) => s.cwdExact);
    return exact.length === 1 ? exact[0] : null;
  }

  return null;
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
