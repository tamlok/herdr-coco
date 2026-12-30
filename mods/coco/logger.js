function joinPath(base, ...parts) {
  const cleaned = String(base || "").replace(/[\\/]+$/, "");
  return [cleaned, ...parts.map((p) => String(p || "").replace(/^[\\/]+|[\\/]+$/g, ""))]
    .filter(Boolean)
    .join("/");
}

export function resolveCocoLogPath(appHomeDir) {
  if (!appHomeDir) return null;
  return joinPath(appHomeDir, "data", "coco", "coco.jsonl");
}

const ALLOWED_ERROR_CODES = new Set([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ETIMEDOUT",
  "EIO",
  "EINVAL",
  "CANCELLED",
  "SYNTAX_ERROR",
  "TYPE_ERROR"
]);

export function classifyLogError(err) {
  const code = typeof err?.code === "string" ? err.code.trim().toUpperCase() : "";
  if (ALLOWED_ERROR_CODES.has(code)) return code;
  if (err?.name === "SyntaxError") return "SYNTAX_ERROR";
  if (err?.name === "TypeError") return "TYPE_ERROR";
  const msg = String(err?.message || err || "").toLowerCase();
  if (msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file")) return "ENOENT";
  if (msg.includes("eacces") || msg.includes("eperm") || msg.includes("permission denied")) return "EACCES";
  if (msg.includes("timeout") || msg.includes("timed out")) return "ETIMEDOUT";
  if (msg.includes("cancel") || msg.includes("abort")) return "CANCELLED";
  return "UNKNOWN_ERROR";
}

function sanitizeFields(fields) {
  if (!fields || typeof fields !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function createCocoLogger({
  appHomeDir,
  fsAdapter,
  maxLines = 400,
  enabled = true,
  now = () => Date.now()
} = {}) {
  const logPath = enabled && appHomeDir && fsAdapter ? resolveCocoLogPath(appHomeDir) : null;
  if (!logPath || typeof fsAdapter.writeFile !== "function") {
    return {
      path: null,
      log() {},
      async flush() {}
    };
  }

  const logDir = joinPath(appHomeDir, "data", "coco");
  const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : 400;
  const lines = [];
  let dirReady = false;
  let dirty = false;
  let flushPromise = null;

  async function writeOnce() {
    try {
      if (!dirReady && typeof fsAdapter.mkdir === "function") {
        await fsAdapter.mkdir(logDir, { recursive: true });
        dirReady = true;
      }
      const payload = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      await fsAdapter.writeFile(logPath, payload);
    } catch {
      // Never let diagnostic logging disrupt the UI.
    }
  }

  function scheduleFlush() {
    dirty = true;
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      try {
        while (dirty) {
          dirty = false;
          await writeOnce();
        }
      } finally {
        flushPromise = null;
      }
    })();
    return flushPromise;
  }

  return {
    path: logPath,
    log(event, fields = {}) {
      const record = {
        ts: new Date(now()).toISOString(),
        event: String(event || "unknown"),
        ...sanitizeFields(fields)
      };
      try {
        lines.push(JSON.stringify(record));
      } catch {
        return;
      }
      if (lines.length > limit) {
        lines.splice(0, lines.length - limit);
      }
      scheduleFlush();
    },
    async flush() {
      while (flushPromise || dirty) {
        await (flushPromise || scheduleFlush());
      }
    }
  };
}
