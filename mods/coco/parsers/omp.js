export function stripWrapperTags(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, "")
    .trim();
}

export function parseJsonlLines(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return [];
  const entries = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial/malformed trailing lines while the session is actively writing.
    }
  }
  return entries;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return stripWrapperTags(content);
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      const cleaned = stripWrapperTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n\n").trim();
}

function extractToolsFromContent(content) {
  if (!Array.isArray(content)) return [];
  const tools = [];
  for (const block of content) {
    if (block?.type === "toolCall" && typeof block.name === "string" && block.name) {
      tools.push(block.name);
    }
  }
  return tools;
}

function resolveActiveEntries(entries) {
  const byId = new Map();
  let lastNodeId = null;

  for (const entry of entries) {
    if (entry && typeof entry.id === "string") {
      byId.set(entry.id, entry);
      if (entry.type === "message") {
        lastNodeId = entry.id;
      }
    }
  }

  if (!lastNodeId) {
    return entries.filter((e) => e?.type === "message");
  }

  const chain = [];
  const visited = new Set();
  let curId = lastNodeId;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const node = byId.get(curId);
    if (!node) break;
    chain.push(node);
    curId = typeof node.parentId === "string" ? node.parentId : null;
  }
  chain.reverse();
  return chain.filter((e) => e?.type === "message");
}

export function parseOmpHeaderFromEntries(entries, fallbackId = "") {
  let id = fallbackId;
  let cwd = null;
  let title = "";
  let updatedAt = null;

  for (const entry of entries) {
    if (entry?.type === "session") {
      if (entry.id) id = String(entry.id);
      if (entry.cwd) cwd = String(entry.cwd);
      if (entry.timestamp && !updatedAt) updatedAt = String(entry.timestamp);
    } else if (entry?.type === "title" || entry?.type === "title_change") {
      if (typeof entry.title === "string" && entry.title.trim()) {
        title = entry.title.trim();
      }
      if (entry.updatedAt) updatedAt = String(entry.updatedAt);
      else if (entry.timestamp) updatedAt = String(entry.timestamp);
    } else if (entry?.timestamp) {
      updatedAt = String(entry.timestamp);
    }
  }

  return { id, cwd, title, updatedAt };
}

export function parseOmpHeader(rawText, fallbackId = "") {
  return parseOmpHeaderFromEntries(parseJsonlLines(rawText), fallbackId);
}

export function parseOmpSessionFromEntries(entries, fallbackMeta = {}) {
  const header = parseOmpHeaderFromEntries(entries, fallbackMeta.id || "");
  let currentModel = null;

  for (const entry of entries) {
    if (entry?.type === "model_change" && typeof entry.model === "string") {
      currentModel = entry.model;
    }
  }

  const activeMessages = resolveActiveEntries(entries);
  const messages = [];
  let pendingAssistant = null;

  const flushAssistant = () => {
    if (!pendingAssistant) return;
    if (pendingAssistant.text || pendingAssistant.tools.length > 0) {
      messages.push(pendingAssistant);
    }
    pendingAssistant = null;
  };

  for (const entry of activeMessages) {
    const role = entry?.message?.role;
    if (role === "user") {
      flushAssistant();
      const text = extractTextFromContent(entry.message.content);
      if (!text) continue;
      messages.push({
        id: entry.id || `omp-u-${messages.length}`,
        role: "user",
        text,
        timestamp: entry.timestamp || null,
        tools: [],
        model: null
      });
    } else if (role === "assistant") {
      const text = extractTextFromContent(entry.message.content);
      const tools = extractToolsFromContent(entry.message.content);
      if (!text && tools.length === 0) continue;

      if (!pendingAssistant) {
        pendingAssistant = {
          id: entry.id || `omp-a-${messages.length}`,
          role: "assistant",
          text,
          timestamp: entry.timestamp || null,
          tools: [...tools],
          model: entry.message.model || currentModel
        };
      } else {
        if (text) {
          pendingAssistant.text = pendingAssistant.text
            ? `${pendingAssistant.text}\n\n${text}`
            : text;
        }
        if (tools.length > 0) {
          pendingAssistant.tools.push(...tools);
        }
        if (entry.timestamp) {
          pendingAssistant.timestamp = entry.timestamp;
        }
        if (entry.message.model) {
          pendingAssistant.model = entry.message.model;
        }
      }
    }
  }
  flushAssistant();

  const firstUser = messages.find((m) => m.role === "user");
  const title =
    header.title ||
    fallbackMeta.title ||
    (firstUser ? firstUser.text.split(/\r?\n/)[0].slice(0, 64) : "OMP Session");

  return {
    id: header.id || fallbackMeta.id || "omp-session",
    provider: "omp",
    title,
    cwd: header.cwd || fallbackMeta.cwd || null,
    updatedAt: header.updatedAt || fallbackMeta.updatedAt || null,
    inUse: Boolean(fallbackMeta.inUse),
    messages
  };
}

export function parseOmpSession(rawText, fallbackMeta = {}) {
  return parseOmpSessionFromEntries(parseJsonlLines(rawText), fallbackMeta);
}
