import { parseJsonlLines } from "./omp.js";

export function stripCopilotWrappers(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/<sheprd\b[^>]*>[\s\S]*?<\/sheprd>/gi, "")
    .replace(/<sheprd\b[^>]*>[\s\S]*$/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, "")
    .trim();
}

export function parseWorkspaceYaml(rawText) {
  const result = {
    id: "",
    cwd: "",
    gitRoot: "",
    branch: "",
    name: "",
    summary: "",
    createdAt: "",
    updatedAt: ""
  };
  if (typeof rawText !== "string" || !rawText.trim()) return result;

  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || /^\s/.test(line)) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();

    if (val === "|-" || val === "|" || val === ">-" || val === ">") {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === "")) {
        i += 1;
        block.push(lines[i].replace(/^  /, ""));
      }
      val = block.join("\n").trim();
    } else if (
      (val.startsWith("\"") && val.endsWith("\"")) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }

    if (key === "id") result.id = val;
    else if (key === "cwd") result.cwd = val;
    else if (key === "git_root") result.gitRoot = val;
    else if (key === "branch") result.branch = val;
    else if (key === "name") result.name = val;
    else if (key === "summary") result.summary = val;
    else if (key === "created_at") result.createdAt = val;
    else if (key === "updated_at") result.updatedAt = val;
  }

  return result;
}

export function parseCopilotEvents(rawText, fallbackMeta = {}) {
  const entries = parseJsonlLines(rawText);
  let id = fallbackMeta.id || "";
  let cwd = fallbackMeta.cwd || null;
  let updatedAt = fallbackMeta.updatedAt || null;
  let currentModel = null;

  const messages = [];
  let pendingAssistant = null;

  const flushAssistant = () => {
    if (!pendingAssistant) return;
    if (pendingAssistant.text || pendingAssistant.tools.length > 0) {
      messages.push(pendingAssistant);
    }
    pendingAssistant = null;
  };

  for (const entry of entries) {
    if (entry?.timestamp) {
      updatedAt = String(entry.timestamp);
    }

    if (entry?.type === "session.start") {
      if (entry.data?.sessionId) id = String(entry.data.sessionId);
      if (entry.data?.context?.cwd) cwd = String(entry.data.context.cwd);
      if (entry.data?.startTime && !updatedAt) updatedAt = String(entry.data.startTime);
    } else if (entry?.type === "session.model_change" && entry.data?.newModel) {
      currentModel = String(entry.data.newModel);
    } else if (entry?.type === "session.auto_mode_resolved" && entry.data?.chosenModel) {
      currentModel = String(entry.data.chosenModel);
    } else if (entry?.type === "user.message") {
      flushAssistant();
      const rawContent = typeof entry.data?.content === "string" ? entry.data.content : "";
      const text = stripCopilotWrappers(rawContent);
      if (!text) continue;
      messages.push({
        id: entry.id || `copilot-u-${messages.length}`,
        role: "user",
        text,
        timestamp: entry.timestamp || null,
        tools: [],
        model: null
      });
    } else if (entry?.type === "assistant.message") {
      const text = typeof entry.data?.content === "string" ? entry.data.content.trim() : "";
      const tools = Array.isArray(entry.data?.toolRequests)
        ? entry.data.toolRequests.map((t) => t?.name).filter(Boolean)
        : [];
      const model = entry.data?.model || currentModel;
      if (!text && tools.length === 0) continue;

      if (!pendingAssistant) {
        pendingAssistant = {
          id: entry.id || entry.data?.messageId || `copilot-a-${messages.length}`,
          role: "assistant",
          text,
          timestamp: entry.timestamp || null,
          tools: [...tools],
          model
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
        if (model) {
          pendingAssistant.model = model;
        }
      }
    }
  }
  flushAssistant();

  const cleanedMetaTitle = stripCopilotWrappers(fallbackMeta.title || "");
  const firstUser = messages.find((m) => m.role === "user");
  const title =
    (cleanedMetaTitle && cleanedMetaTitle.split(/\r?\n/)[0].slice(0, 64)) ||
    (firstUser ? firstUser.text.split(/\r?\n/)[0].slice(0, 64) : "Copilot Session");

  return {
    id: id || "copilot-session",
    provider: "copilot",
    title,
    cwd,
    updatedAt,
    inUse: Boolean(fallbackMeta.inUse),
    messages
  };
}
