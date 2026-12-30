export function createContextCache({ maxEntries = 12 } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 12;
  const entries = new Map();

  return {
    get(key) {
      if (!key || !entries.has(key)) return null;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, entry) {
      if (!key || !entry?.activeSession || !entry?.thread) return;
      if (entries.has(key)) {
        entries.delete(key);
      }
      entries.set(key, {
        activeSession: entry.activeSession,
        thread: entry.thread,
        cachedAt: entry.cachedAt ?? Date.now()
      });
      while (entries.size > limit) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
    },
    delete(key) {
      if (!key) return false;
      return entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    }
  };
}
