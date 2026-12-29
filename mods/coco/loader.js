import { encodeOmpCwd, isPathWithin, normalizePath, parseTimestampMs } from "./sessions.js";
import { parseOmpHeader, parseOmpSession } from "./parsers/omp.js";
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

async function discoverCopilotSessions(normCwd, homeDir, fsAdapter) {
  const root = joinPath(homeDir, ".copilot", "session-state");
  const dirEntries = await fsAdapter.readdirWithTypes(root);
  if (!dirEntries.length) return [];

  const sessions = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory || entry.name.startsWith(".")) continue;
    const dirPath = joinPath(root, entry.name);
    const yamlText = await fsAdapter.readFile(joinPath(dirPath, "workspace.yaml"));
    if (yamlText == null) continue;

    const meta = parseWorkspaceYaml(yamlText);
    const normSessionCwd = normalizePath(meta.cwd);
    const normGitRoot = normalizePath(meta.gitRoot);
    const matchRoot = normSessionCwd || normGitRoot;
    const cwdExact = Boolean(normSessionCwd && normSessionCwd === normCwd);

    if (!matchRoot || !isPathWithin(normCwd, matchRoot)) continue;

    const files = await fsAdapter.readdir(dirPath);
    const hasEvents = files.includes("events.jsonl");
    if (!hasEvents) continue;

    const inUse = files.some((f) => /^inuse\.\d+\.lock$/i.test(f));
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

export async function discoverSessionsForCwd(cwd, homeDir, fsAdapter, provider = null) {
  const normCwd = normalizePath(cwd);
  if (!normCwd || !homeDir || !provider) return [];

  let found = [];
  if (provider === "omp") {
    found = await discoverOmpSessions(normCwd, encodeOmpCwd(cwd), homeDir, fsAdapter);
  } else if (provider === "copilot") {
    found = await discoverCopilotSessions(normCwd, homeDir, fsAdapter);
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
