export const EXIT_NOT_FOUND = 44;
export const EXIT_TOO_LARGE = 45;
export const DEFAULT_READ_TIMEOUT_MS = 2000;

export function isReadSizeLimitError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    (msg.includes("over the") && msg.includes("limit")) ||
    msg.includes("too large") ||
    msg.includes("exceeded")
  );
}

function normalizeCacheKey(filePath) {
  return String(filePath || "").replace(/\\/g, "/").toLowerCase();
}

export function createResilientReadFile({
  readFile,
  execReadJsonl,
  getSleep = () => null,
  isNotFoundError,
  onFallback = null,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  maxOversizedPaths = 64
}) {
  const oversizedPaths = new Set();

  function rememberOversized(key) {
    if (oversizedPaths.has(key)) {
      oversizedPaths.delete(key);
    }
    oversizedPaths.add(key);
    while (oversizedPaths.size > maxOversizedPaths) {
      const oldest = oversizedPaths.values().next().value;
      oversizedPaths.delete(oldest);
    }
  }

  async function runExecFallback(filePath, reason) {
    let result;
    try {
      result = await execReadJsonl(filePath);
    } catch (err) {
      onFallback?.({ reason, ok: false, exitCode: null });
      throw err;
    }
    if (result?.code === EXIT_NOT_FOUND) {
      oversizedPaths.delete(normalizeCacheKey(filePath));
      onFallback?.({ reason, ok: true, exitCode: EXIT_NOT_FOUND, chars: 0 });
      return null;
    }
    if (result?.code === 0 && typeof result.stdout === "string") {
      onFallback?.({ reason, ok: true, exitCode: 0, chars: result.stdout.length });
      return result.stdout;
    }
    onFallback?.({ reason, ok: false, exitCode: result?.code ?? -1 });
    const err = new Error(
      result?.code === EXIT_TOO_LARGE
        ? "Session file exceeded compacted output limit"
        : `Fallback JSONL reader exited with code ${result?.code ?? -1}`
    );
    err.code = result?.code === EXIT_TOO_LARGE ? "EIO" : "EIO";
    throw err;
  }

  return async function resilientReadFile(filePath) {
    const isJsonl = typeof filePath === "string" && filePath.toLowerCase().endsWith(".jsonl");
    const key = normalizeCacheKey(filePath);

    if (isJsonl && execReadJsonl && oversizedPaths.has(key)) {
      return runExecFallback(filePath, "remembered");
    }

    const sleepFn = isJsonl && execReadJsonl ? getSleep?.() : null;
    const TIMEOUT_SENTINEL = Symbol("read-timeout");

    try {
      const readPromise = Promise.resolve(readFile(filePath));
      // Prevent unhandled rejection if native read rejects after a timeout fallback.
      readPromise.catch(() => {});

      const value =
        typeof sleepFn === "function"
          ? await Promise.race([
              readPromise,
              Promise.resolve(sleepFn(timeoutMs)).then(() => TIMEOUT_SENTINEL)
            ])
          : await readPromise;

      if (value === TIMEOUT_SENTINEL) {
        rememberOversized(key);
        return runExecFallback(filePath, "timeout");
      }
      return value;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      if (isJsonl && execReadJsonl && isReadSizeLimitError(err)) {
        rememberOversized(key);
        return runExecFallback(filePath, "limit");
      }
      throw err;
    }
  };
}
