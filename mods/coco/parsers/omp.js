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

function compactOmpEntryContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "toolCall" && typeof block.name === "string" && block.name) {
      out.push({ type: "toolCall", name: block.name });
    }
  }
  return out;
}

function projectOmpEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const type = entry.type;
  const out = {};
  if (typeof type === "string") out.type = type;
  if (entry.id !== undefined) out.id = entry.id;
  if (typeof entry.parentId === "string") out.parentId = entry.parentId;
  if (entry.timestamp !== undefined) out.timestamp = entry.timestamp;

  if (type === "session") {
    if (entry.cwd !== undefined) out.cwd = entry.cwd;
    return out;
  }
  if (type === "title" || type === "title_change") {
    if (typeof entry.title === "string") out.title = entry.title;
    if (entry.updatedAt !== undefined) out.updatedAt = entry.updatedAt;
    return out;
  }
  if (type === "model_change") {
    if (typeof entry.model === "string") out.model = entry.model;
    return out;
  }
  if (type === "message") {
    const role = entry.message?.role;
    if (role === "user" || role === "assistant") {
      const msg = { role };
      if (entry.message.model !== undefined) msg.model = entry.message.model;
      const content = compactOmpEntryContent(entry.message.content);
      if (content !== undefined) msg.content = content;
      out.message = msg;
    } else if (typeof role === "string") {
      out.message = { role };
    }
    return out;
  }
  if (typeof entry.id === "string" || entry.timestamp !== undefined) {
    return out;
  }
  return null;
}

export function parseOmpEntries(rawText) {
  if (typeof rawText !== "string" || !rawText) return [];
  const entries = [];
  const len = rawText.length;
  let lineStart = 0;
  while (lineStart < len) {
    const nl = rawText.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;
    const trimmed = rawText.slice(lineStart, lineEnd).trim();
    if (trimmed) {
      try {
        const projected = projectOmpEntry(JSON.parse(trimmed));
        if (projected) entries.push(projected);
      } catch {
        // Ignore partial/malformed trailing lines while the session is actively writing.
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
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

const OMP_HEADER_LINE_RE = /"type"\s*:\s*"(?:session|title(?:_change)?)"/;
const MAX_ESCAPED_TOKEN_LEN = 80;

function isUnescapedQuote(line, idx) {
  if (line.charCodeAt(idx) !== 34) return false;
  let bs = 0;
  for (let k = idx - 1; k >= 0 && line.charCodeAt(k) === 92; k -= 1) bs += 1;
  return bs % 2 === 0;
}

function hasEscapedHeaderToken(line) {
  let pos = 0;
  while (true) {
    const uIdx = line.indexOf("\\u", pos);
    if (uIdx === -1) return false;

    let openQuote = -1;
    const minStart = Math.max(0, uIdx - MAX_ESCAPED_TOKEN_LEN);
    for (let i = uIdx - 1; i >= minStart; i -= 1) {
      if (isUnescapedQuote(line, i)) {
        openQuote = i;
        break;
      }
    }

    let closeQuote = -1;
    const maxEnd = Math.min(line.length, uIdx + MAX_ESCAPED_TOKEN_LEN);
    for (let i = uIdx + 2; i < maxEnd; i += 1) {
      if (isUnescapedQuote(line, i)) {
        closeQuote = i;
        break;
      }
    }

    if (openQuote !== -1 && closeQuote !== -1) {
      // Case 1: escaped JSON key ("ty\u0070e": ...)
      let after = closeQuote + 1;
      while (after < line.length && (line.charCodeAt(after) === 32 || line.charCodeAt(after) === 9)) {
        after += 1;
      }
      if (after < line.length && line.charCodeAt(after) === 58) {
        return true;
      }
      // Case 2: escaped "type" value ("type": "sess\u0069on")
      let before = openQuote - 1;
      while (before >= 0 && (line.charCodeAt(before) === 32 || line.charCodeAt(before) === 9)) {
        before -= 1;
      }
      if (before >= 0 && line.charCodeAt(before) === 58) {
        before -= 1;
        while (before >= 0 && (line.charCodeAt(before) === 32 || line.charCodeAt(before) === 9)) {
          before -= 1;
        }
        if (before >= 5 && line.slice(before - 5, before + 1) === '"type"') {
          return true;
        }
      }
      pos = closeQuote + 1;
    } else {
      // Long string value (e.g. tool output with ANSI \u001b): skip past its closing quote in O(1) scan.
      let skipTo = line.indexOf('"', uIdx + 2);
      while (skipTo !== -1 && !isUnescapedQuote(line, skipTo)) {
        skipTo = line.indexOf('"', skipTo + 1);
      }
      if (skipTo === -1) return false;
      pos = skipTo + 1;
    }
  }
}

function couldBeHeaderLine(trimmed) {
  if (OMP_HEADER_LINE_RE.test(trimmed)) return true;
  return trimmed.includes("\\u") && hasEscapedHeaderToken(trimmed);
}

export function parseOmpHeader(rawText, fallbackId = "") {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { id: fallbackId, cwd: null, title: "", updatedAt: null };
  }

  const len = rawText.length;
  let id = fallbackId;
  let cwd = null;
  let title = "";
  let headerUpdatedAt = null;
  let lastHeaderLineEnd = -1;

  let nextSession = rawText.indexOf('"session"');
  let nextTitle = rawText.indexOf('"title');
  let nextEsc = rawText.indexOf("\\u");

  let lineStart = 0;
  while (lineStart < len) {
    const nl = rawText.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;

    while (nextSession !== -1 && nextSession < lineStart) {
      nextSession = rawText.indexOf('"session"', lineStart);
    }
    while (nextTitle !== -1 && nextTitle < lineStart) {
      nextTitle = rawText.indexOf('"title', lineStart);
    }
    while (nextEsc !== -1 && nextEsc < lineStart) {
      nextEsc = rawText.indexOf("\\u", lineStart);
    }

    const hasCandidate =
      (nextSession !== -1 && nextSession < lineEnd) ||
      (nextTitle !== -1 && nextTitle < lineEnd) ||
      (nextEsc !== -1 && nextEsc < lineEnd);

    if (hasCandidate) {
      const trimmed = rawText.slice(lineStart, lineEnd).trim();
      if (trimmed && couldBeHeaderLine(trimmed)) {
        let entry;
        try {
          entry = JSON.parse(trimmed);
        } catch {
          entry = null;
        }
        if (entry?.type === "session") {
          if (entry.id) id = String(entry.id);
          if (entry.cwd) cwd = String(entry.cwd);
          if (entry.timestamp) {
            const ts = String(entry.timestamp);
            if (!ts) {
              return parseOmpHeaderFromEntries(parseOmpEntries(rawText), fallbackId);
            }
            if (!headerUpdatedAt) headerUpdatedAt = ts;
          }
        } else if (entry?.type === "title" || entry?.type === "title_change") {
          if (typeof entry.title === "string" && entry.title.trim()) {
            title = entry.title.trim();
          }
          const rawTs = entry.updatedAt || entry.timestamp;
          if (rawTs) {
            const ts = String(rawTs);
            if (!ts) {
              return parseOmpHeaderFromEntries(parseOmpEntries(rawText), fallbackId);
            }
            headerUpdatedAt = ts;
            lastHeaderLineEnd = lineEnd;
          }
        }
      }
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  let updatedAt = headerUpdatedAt;
  let scanEnd = len;
  while (scanEnd > lastHeaderLineEnd + 1) {
    const prevNl = rawText.lastIndexOf("\n", scanEnd - 1);
    const segStart = prevNl === -1 ? 0 : prevNl + 1;
    if (segStart <= lastHeaderLineEnd) break;
    const trimmed = rawText.slice(segStart, scanEnd).trim();
    if (trimmed && (trimmed.includes('"timestamp"') || trimmed.includes("\\u"))) {
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        entry = null;
      }
      if (entry && entry.type !== "session" && entry.type !== "title" && entry.type !== "title_change") {
        if (entry.timestamp) {
          const ts = String(entry.timestamp);
          if (!ts) {
            return parseOmpHeaderFromEntries(parseOmpEntries(rawText), fallbackId);
          }
          updatedAt = ts;
          break;
        }
      }
    }
    if (prevNl === -1) break;
    scanEnd = prevNl;
  }

  return { id, cwd, title, updatedAt };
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
  return parseOmpSessionFromEntries(parseOmpEntries(rawText), fallbackMeta);
}
