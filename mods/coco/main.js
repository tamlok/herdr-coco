import { View, div, svg } from "gpui-kit";
import { Input, InputState, ScrollHandle, TextView, h_flex, v_flex } from "gpui-base";
import * as fs from "fs/promises";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  home,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  watchFolder,
  window
} from "herdr";
import {
  baseName,
  buildContextKey,
  detectActiveProvider,
  extractSessionHints,
  formatTime,
  resolveActiveCwd,
  resolveFocusedAgentStatus,
  resolveFocusedPaneTitle,
  resolveFocusedTerminalAddress,
  summarizeTools
} from "./sessions.js";
import {
  classifyWatchBatch,
  invalidateOmpCachePaths,
  mergePendingRefresh,
  refreshActiveSession,
  resolveQueuedRefresh
} from "./loader.js";
import { classifyLogError, createCocoLogger, resolveCocoLogPath } from "./logger.js";
import {
  buildHeaderMenuItems,
  buildMessageViewId,
  buildThreadContextMenuItems,
  formatBubbleMarkdown,
  formatPlainTextHtml,
  getContextMenuDimensions,
  reconcileSelectionWithThread,
  updateSelectionState
} from "./selection.js";
import { createContextCache } from "./cache.js";
import { createResilientReadFile } from "./fs-fallback.js";
import {
  findThreadMatches,
  formatSearchCount,
  reconcileSearchIndex,
  stepSearchIndex,
  withAlphaHex
} from "./search.js";
import { computeScrollNavPlan, parseScrollNavAction } from "./scroll-nav.js";
function isNotFoundError(err) {
  const code = err?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file");
}
const COCO_REFRESH_REQUEST_KEY = "coco.refresh_request";
let cocoInstanceSeq = 0;
let activeRuntimeSleep = null;
let activeRuntimeLogger = null;

function resolveReadJsonlScriptPath() {
  const base = String(appHome() || "").replace(/[\\/]+$/, "");
  return base ? `${base}/mods/coco/read-jsonl.mjs` : null;
}

const resilientReadFile = createResilientReadFile({
  readFile: (filePath) => fs.readFile(filePath, "utf8"),
  execReadJsonl: async (filePath) => {
    const scriptPath = resolveReadJsonlScriptPath();
    if (!scriptPath) {
      throw new Error("Could not resolve read-jsonl helper path");
    }
    return exec("node", [scriptPath, filePath], { timeout: 5000 });
  },
  getSleep: () => activeRuntimeSleep,
  isNotFoundError,
  onFallback: (info) => {
    activeRuntimeLogger?.log("read.fallback", info);
  }
});

const herdrFsAdapter = {
  async readFile(filePath) {
    return resilientReadFile(filePath);
  },
  async readdir(dirPath) {
    try {
      return await fs.readdir(dirPath);
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  },
  async readdirWithTypes(dirPath) {
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  },
  async writeFile(filePath, content) {
    await fs.writeFile(filePath, content);
  },
  async mkdir(dirPath, options) {
    await fs.mkdir(dirPath, options);
  }
};

function contextLogFields(ctx) {
  return {
    cwd: ctx?.cwd ? baseName(ctx.cwd) : null,
    provider: ctx?.activeProvider || null,
    terminalAddr: ctx?.terminalAddr || null,
    liveSessionId: ctx?.liveSessionId || null,
    hasLaunchHint: Boolean(ctx?.launchSessionHint),
    hasPaneTitle: Boolean(ctx?.paneTitle),
    agentStatus: ctx?.agentStatus || null
  };
}

function providerLabel(provider) {
  if (provider === "omp") return "OMP";
  if (provider === "copilot") return "Copilot";
  return "Session";
}

function truncateText(text, maxLen) {
  if (typeof text !== "string") return "";
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function threadsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.provider !== b.provider || a.id !== b.id || a.title !== b.title || a.updatedAt !== b.updatedAt) {
    return false;
  }
  const am = a.messages || [];
  const bm = b.messages || [];
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i += 1) {
    const x = am[i];
    const y = bm[i];
    if (x.id !== y.id || x.role !== y.role || x.text !== y.text || x.timestamp !== y.timestamp || x.model !== y.model) {
      return false;
    }
    const xt = x.tools || [];
    const yt = y.tools || [];
    if (xt.length !== yt.length) return false;
    for (let j = 0; j < xt.length; j += 1) {
      if (xt[j] !== yt[j]) return false;
    }
  }
  return true;
}

export default class Coco extends View {
  init(initProps, cx) {
    const viewProps = initProps ?? props() ?? {};
    this.isContextMenu = viewProps.view === "context-menu";
    if (this.isContextMenu) return;

    this.scroll = ScrollHandle.new();
    this.activeSession = null;
    this.thread = null;
    this.error = null;
    this.loading = false;
    this.refreshInFlight = false;
    this.pendingRefresh = null;
    this.loadGen = 0;
    this.watchGen = 0;
    this.watchHandle = null;
    this.watchedDir = null;
    this.watchActive = false;
    this.lastReconcileAt = 0;
    this.lastContextKey = null;
    this.lastThreadId = null;
    this.lastAgentStatus = null;
    this.activeSelection = null;
    this.copiedBubbleKey = null;
    this.copiedBubbleGen = 0;
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchResult = findThreadMatches(null, "");
    this.searchActiveIndex = -1;
    this.searchInput = null;
    this.focusHandle = null;
    this.instanceId = `coco-${Date.now()}-${++cocoInstanceSeq}`;
    this.searchInputFocused = false;
    this.scrollAnchorY = null;
    this.pendingScrollTargetTop = null;
    this.scrollAnchorGen = 0;
    const initialRefreshReq = shared(COCO_REFRESH_REQUEST_KEY);
    this.lastRefreshSeq = typeof initialRefreshReq?.seq === "number" ? initialRefreshReq.seq : null;
    this.needsContinuation = false;
    this.contextCache = createContextCache({ maxEntries: 12 });
    this.logger = createCocoLogger({
      appHomeDir: appHome(),
      fsAdapter: herdrFsAdapter,
      enabled: !checking()
    });

    if (checking()) return;

    this.focusHandle = cx.focus_handle();
    this.searchInput = InputState.new({ placeholder: "Search thread…" });
    this.searchInput.on("change", (_ev, innerCx) => {
      if (!this.searchOpen) return;
      const nextQuery = this.searchInput?.value?.() ?? "";
      if (nextQuery === this.searchQuery) return;
      this.searchQuery = nextQuery;
      this.recomputeSearchMatches({ resetIndex: true });
      this.scrollToActiveSearchMatch();
      innerCx.notify();
    });
    this.searchInput.on("submit", (ev, innerCx) => {
      this.stepSearch(ev?.shift ? -1 : 1, innerCx);
    });
    this.searchInput.on("focus", () => {
      this.searchInputFocused = true;
    });
    this.searchInput.on("blur", () => {
      this.searchInputFocused = false;
    });
    cx.spawn(async (innerCx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          if (this.searchOpen) {
            this.searchInput?.focus?.();
          } else {
            this.focusHandle?.focus?.();
          }
        } else if (cmd === "search") {
          run("layout.show", { id: "panel" });
          run("layout.select", { stack: "panel-body", child: "coco" });
          const ctx = this.readLiveContext();
          if (this.lastContextKey !== null && ctx.key !== this.lastContextKey) {
            const { cacheRestored } = this.syncContext(ctx);
            this.searchInput?.set_value?.("");
            this.openSearch(innerCx);
            const expectedGen = ++this.loadGen;
            this.refreshInFlight = false;
            this.loading = Boolean(ctx.cwd && ctx.activeProvider && !this.thread);
            this.scheduleRefresh(innerCx, {
              forceScroll: !cacheRestored,
              urgent: true,
              showLoading: false,
              forceRediscover: true,
              source: "manual",
              trigger: "context-change",
              revalidateRecent: cacheRestored ? false : null
            });
            if (this.loadGen === expectedGen) {
              innerCx.notify();
            }
          } else {
            this.openSearch(innerCx);
          }
        }
      }
    });
    activeRuntimeSleep = typeof cx?.sleep === "function" ? (ms) => cx.sleep(ms) : null;
    activeRuntimeLogger = this.logger;
    this.logger.log("init", {
      visible: window()?.visible !== false
    });

    cx.timer.every(3000, (cx) => {
      if (window()?.visible === false) return;
      this.scheduleRefresh(cx, {
        forceScroll: false,
        urgent: false,
        showLoading: false,
        source: "timer",
        trigger: "timer"
      });
    });
    this.scheduleRefresh(cx, {
      forceScroll: true,
      urgent: true,
      showLoading: true,
      forceRediscover: true,
      source: "manual",
      trigger: "init"
    });
  }

  async close() {
    if (this.isContextMenu) return;
    this.stopWatch();
    this.searchInput?.release?.();
    this.searchInput = null;
    this.focusHandle?.release?.();
    this.focusHandle = null;
    this.logger?.log("close");
    await this.logger?.flush();
  }

  stopWatch() {
    const prevDir = this.watchedDir;
    const wasActive = this.watchActive;
    this.watchGen += 1;
    if (this.watchHandle) {
      this.watchHandle.cancel();
      this.watchHandle = null;
    }
    this.watchedDir = null;
    this.watchActive = false;
    if (prevDir || wasActive) {
      this.logger?.log("watch.stop", { provider: this.activeSession?.provider || null });
    }
  }

  startWatch(dir, cx) {
    if (!dir) {
      this.stopWatch();
      return;
    }
    if (dir === this.watchedDir && this.watchActive) return;
    this.stopWatch();
    this.watchedDir = dir;
    this.watchActive = true;
    const token = this.watchGen;
    this.logger?.log("watch.start", { provider: this.activeSession?.provider || null });

    cx.spawn(async (cx) => {
      try {
        while (token === this.watchGen) {
          const handle = watchFolder(dir);
          this.watchHandle = handle;
          let changed;
          try {
            changed = await handle;
          } catch (err) {
            if (token === this.watchGen) {
              this.logger?.log("watch.error", {
                provider: this.activeSession?.provider || null,
                errorCode: classifyLogError(err)
              });
            }
            break;
          }
          if (token !== this.watchGen) break;
          const activeFilePath = this.activeSession?.filePath || null;
          const kind = classifyWatchBatch(changed, activeFilePath);
          if (kind !== "none") {
            this.logger?.log("watch.event", {
              provider: this.activeSession?.provider || null,
              kind,
              changedCount: Array.isArray(changed) ? changed.length : 0,
              activeFile: activeFilePath ? baseName(activeFilePath) : null
            });
          }
          if (kind === "active-only") {
            this.scheduleRefresh(cx, {
              forceScroll: false,
              urgent: false,
              forceRediscover: false,
              source: "watch-active",
              trigger: "watch-active",
              activeFilePath
            });
          } else if (kind === "rediscover") {
            invalidateOmpCachePaths(herdrFsAdapter, changed);
            this.scheduleRefresh(cx, {
              forceScroll: false,
              urgent: false,
              forceRediscover: true,
              source: "watch",
              trigger: "watch"
            });
          }
        }
      } finally {
        if (token === this.watchGen) {
          this.watchActive = false;
          this.watchHandle = null;
          this.watchedDir = null;
        }
      }
    });
  }

  readLiveContext() {
    const f = focused();
    const p = panes();
    const t = terminals();
    const s = spaces();
    const a = agents();
    const cwd = resolveActiveCwd(f, p, s);
    const activeProvider = detectActiveProvider(f, p, t, a);
    const paneTitle = resolveFocusedPaneTitle(f, p, a, t);
    const agentStatus = resolveFocusedAgentStatus(f, p, a, t);
    const { liveSessionId, launchSessionHint } = extractSessionHints(f, p, t, a);
    const terminalAddr = resolveFocusedTerminalAddress(f, p);
    const key = buildContextKey(cwd, terminalAddr, activeProvider, paneTitle, liveSessionId, launchSessionHint);
    return { cwd, activeProvider, paneTitle, agentStatus, liveSessionId, launchSessionHint, terminalAddr, key };
  }

  syncContext(ctx) {
    const prevKey = this.lastContextKey;
    const changed = prevKey !== null && prevKey !== ctx.key;
    this.lastContextKey = ctx.key;
    this.lastAgentStatus = ctx.agentStatus;
    let cacheRestored = false;
    if (changed) {
      const prevActiveFile = this.activeSession?.filePath || null;
      const prevSessionId = this.activeSession?.id || null;
      if (prevKey && this.activeSession && this.thread) {
        this.contextCache.set(prevKey, {
          activeSession: this.activeSession,
          thread: this.thread,
          cachedAt: Date.now()
        });
      }
      const cached = ctx.key ? this.contextCache.get(ctx.key) : null;
      cacheRestored = Boolean(cached);
      this.logger?.log("context.change", {
        ...contextLogFields(ctx),
        prevSessionId,
        cacheRestored
      });
      this.activeSession = cached ? cached.activeSession : null;
      this.thread = cached ? cached.thread : null;
      this.error = null;
      this.lastThreadId = cached?.thread?.id || null;
      this.lastReconcileAt = 0;
      this.pendingRefresh = null;
      this.needsContinuation = false;
      this.activeSelection = null;
      this.copiedBubbleKey = null;
      this.copiedBubbleGen += 1;
      this.clearSearchData();
      this.clearScrollAnchor();
      if (prevActiveFile) {
        invalidateOmpCachePaths(herdrFsAdapter, [prevActiveFile]);
      }
      this.stopWatch();
    }
    return { changed, cacheRestored };
  }

  isNearBottom() {
    const contentHeight = this.scroll.content_size().height;
    if (contentHeight <= 0) return true;
    const bottom = this.scroll.offset().y + this.scroll.viewport_size().height;
    return bottom >= contentHeight - 36;
  }

  scheduleRefresh(cx, options = {}) {
    const {
      forceScroll = false,
      urgent = false,
      showLoading = false,
      forceRediscover = false,
      source = "manual",
      trigger = source,
      activeFilePath = null,
      isContinuation = false,
      revalidateRecent = null
    } = options;
    if (!urgent && this.refreshInFlight) {
      this.pendingRefresh = mergePendingRefresh(this.pendingRefresh, {
        forceScroll,
        showLoading,
        forceRediscover,
        source,
        activeFilePath
      });
      this.logger?.log("refresh.queued", {
        trigger,
        source,
        mergedSource: this.pendingRefresh.source,
        forceRediscover: this.pendingRefresh.forceRediscover
      });
      return;
    }
    if (urgent) {
      this.pendingRefresh = null;
    }
    cx.spawn(async (cx) => {
      await this.refreshNow(cx, {
        forceScroll,
        showLoading,
        forceRediscover,
        source,
        trigger,
        isContinuation,
        revalidateRecent
      });
    });
  }

  async refreshNow(
    cx,
    {
      forceScroll = false,
      showLoading = false,
      forceRediscover = false,
      source = "manual",
      trigger = source,
      isContinuation = false,
      revalidateRecent = null
    } = {}
  ) {
    const gen = ++this.loadGen;
    const startedAt = Date.now();
    this.refreshInFlight = true;
    let ctx = null;

    try {
      ctx = this.readLiveContext();
      const statusChanged =
        this.lastContextKey !== null &&
        this.lastContextKey === ctx.key &&
        this.lastAgentStatus !== null &&
        ctx.agentStatus !== this.lastAgentStatus;
      const { changed: contextChanged, cacheRestored } = this.syncContext(ctx);
      if (contextChanged) {
        this.searchInput?.blur?.();
        this.searchInput?.set_value?.("");
      }
      const effectiveSource =
        statusChanged && source === "timer" && this.activeSession?.filePath ? "watch-active" : source;
      if (!ctx.cwd || !ctx.activeProvider) {
        if (gen !== this.loadGen) {
          this.logger?.log("refresh.cancelled", {
            gen,
            loadGen: this.loadGen,
            source,
            trigger,
            durationMs: Date.now() - startedAt,
            stage: "empty-context"
          });
          return;
        }
        const hadState = Boolean(
          this.activeSession || this.thread || this.error || this.loading || this.watchedDir || this.searchOpen
        );
        this.activeSession = null;
        this.thread = null;
        this.error = null;
        this.loading = false;
        this.lastThreadId = null;
        this.lastReconcileAt = 0;
        this.pendingRefresh = null;
        this.needsContinuation = false;
        this.activeSelection = null;
        this.copiedBubbleKey = null;
        this.copiedBubbleGen += 1;
        this.resetSearchState();
        this.clearScrollAnchor();
        this.stopWatch();
        if (hadState || contextChanged || trigger === "button" || trigger === "init") {
          this.logger?.log("refresh.empty_context", {
            gen,
            source,
            trigger,
            ...contextLogFields(ctx),
            hadState,
            contextChanged
          });
        }
        if (hadState || contextChanged) cx.notify();
        return;
      }

      const wasNearBottom = forceScroll || (contextChanged && !cacheRestored) || this.isNearBottom();
      if (cacheRestored) {
        this.loading = false;
        cx.notify();
      } else if (showLoading) {
        this.loading = true;
        cx.notify();
      }

      const now = Date.now();
      const effectiveContinuation = Boolean(isContinuation || (this.needsContinuation && effectiveSource === "timer"));
      const effectiveRevalidateRecent =
        typeof revalidateRecent === "boolean"
          ? revalidateRecent
          : cacheRestored
            ? false
            : null;
      if (trigger !== "timer" || effectiveContinuation) {
        this.logger?.log("refresh.start", {
          gen,
          source,
          effectiveSource,
          trigger,
          isContinuation: effectiveContinuation,
          ...contextLogFields(ctx)
        });
      }
      activeRuntimeSleep = typeof cx?.sleep === "function" ? (ms) => cx.sleep(ms) : activeRuntimeSleep;
      activeRuntimeLogger = this.logger;
      const result = await refreshActiveSession(
        ctx,
        {
          activeSession: this.activeSession,
          thread: this.thread,
          hasError: Boolean(this.error)
        },
        home(),
        herdrFsAdapter,
        {
          forceRediscover: forceRediscover || contextChanged,
          source: effectiveSource,
          watchActive: this.watchActive,
          now,
          lastReconcileAt: this.lastReconcileAt,
          isContinuation: effectiveContinuation,
          revalidateRecent: effectiveRevalidateRecent,
          isCancelled: () => gen !== this.loadGen
        }
      );
      if (gen !== this.loadGen) {
        this.logger?.log("refresh.cancelled", {
          gen,
          loadGen: this.loadGen,
          source,
          effectiveSource,
          trigger,
          isContinuation,
          durationMs: Date.now() - startedAt,
          stage: "superseded"
        });
        return;
      }
      if (result.skipped) {
        if (result.debug?.path === "cancelled") {
          this.logger?.log("refresh.cancelled", {
            gen,
            source,
            effectiveSource,
            trigger,
            isContinuation,
            durationMs: Date.now() - startedAt,
            stage: "loader-cancelled"
          });
        }
        return;
      }
      const { activeSession: chosen, thread, reconciled, complete = true } = result;
      if (reconciled) {
        this.lastReconcileAt = now;
      }
      const ranDiscovery = result.debug?.path === "discovery";
      const continueScanning = ranDiscovery ? Boolean(!chosen && !complete) : Boolean(this.needsContinuation);
      this.needsContinuation = continueScanning;
      const keepRestoredThread = Boolean(ranDiscovery && continueScanning && this.activeSession && this.thread);
      const nextActiveSession = keepRestoredThread ? this.activeSession : chosen;
      const nextThread = keepRestoredThread ? this.thread : thread;
      const nextLoading = Boolean(continueScanning && !nextThread);
      if (chosen && thread) {
        this.contextCache.set(ctx.key, { activeSession: chosen, thread, cachedAt: now });
      } else if (!chosen && complete) {
        this.contextCache.delete(ctx.key);
      }

      const changed =
        contextChanged ||
        !threadsEqual(this.thread, nextThread) ||
        nextActiveSession?.id !== this.activeSession?.id ||
        Boolean(this.error) ||
        this.loading !== nextLoading;

      const switchedThread = nextThread?.id !== this.lastThreadId;
      this.activeSession = nextActiveSession;
      this.thread = nextThread;
      this.error = null;
      this.loading = nextLoading;
      this.activeSelection = switchedThread ? null : reconcileSelectionWithThread(this.activeSelection, nextThread);
      if (switchedThread) {
        this.copiedBubbleKey = null;
        this.copiedBubbleGen += 1;
      }
      if (switchedThread) {
        this.clearScrollAnchor();
      }
      if (switchedThread) {
        this.recomputeSearchMatches({ resetIndex: true });
      } else if (changed && this.hasActiveSearchQuery()) {
        this.recomputeSearchMatches({ resetIndex: false });
      }
      this.startWatch(nextActiveSession?.watchDir || null, cx);

      this.logger?.log("refresh.done", {
        gen,
        source,
        effectiveSource,
        trigger,
        isContinuation,
        forceRediscover: forceRediscover || contextChanged,
        contextChanged,
        statusChanged,
        watchActive: this.watchActive,
        durationMs: Date.now() - startedAt,
        ...contextLogFields(ctx),
        path: result.debug?.path || null,
        reconcileDue: result.debug?.reconcileDue,
        reconciled,
        complete,
        continueScanning,
        changed,
        discoveredCount: result.debug?.discoveredCount,
        filesRead: result.debug?.filesRead,
        charsRead: result.debug?.charsRead,
        cacheHits: result.debug?.cacheHits,
        fastPathHit: result.debug?.fastPathHit,
        reusedReadText: result.debug?.reusedReadText,
        truncated: result.debug?.truncated,
        chosenId: nextActiveSession?.id || null,
        chosenFile: nextActiveSession?.filePath ? baseName(nextActiveSession.filePath) : null,
        msgCount: nextThread?.messages?.length || 0
      });

      if (changed) {
        const msgCount = nextThread?.messages?.length || 0;
        if (msgCount > 0) {
          if (this.hasActiveSearchQuery()) {
            if (switchedThread) {
              this.scrollToActiveSearchMatch();
            }
          } else if (wasNearBottom || switchedThread) {
            this.scroll.scroll_to_item(msgCount - 1);
          }
        }
        this.lastThreadId = nextThread?.id || null;
        cx.notify();
      }
      if (continueScanning) {
        cx.timer.after(150, (innerCx) => {
          if (gen !== this.loadGen) return;
          this.scheduleRefresh(innerCx, {
            forceScroll: false,
            urgent: false,
            showLoading: !this.thread,
            forceRediscover: false,
            source: "timer",
            trigger: "continuation",
            isContinuation: true
          });
        });
      }
    } catch (err) {
      if (gen !== this.loadGen) return;
      const errMsg = String(err?.message || err || "Failed to read session files.");
      this.logger?.log("refresh.error", {
        gen,
        source,
        trigger,
        isContinuation,
        durationMs: Date.now() - startedAt,
        ...contextLogFields(ctx),
        errorCode: classifyLogError(err)
      });
      this.error = errMsg;
      this.loading = false;
      cx.notify();
    } finally {
      if (gen === this.loadGen) {
        this.refreshInFlight = false;
        const queued = resolveQueuedRefresh(this.pendingRefresh, this.activeSession?.filePath);
        this.pendingRefresh = null;
        if (queued) {
          const carryContinuation = Boolean(this.needsContinuation && queued.source === "timer");
          this.scheduleRefresh(cx, {
            ...queued,
            urgent: false,
            isContinuation: carryContinuation || Boolean(queued.isContinuation),
            trigger: carryContinuation ? "continuation" : `queued-${queued.source}`
          });
        }
      }
    }
  }

  copyBubbleMessage(copyKey, text, cx) {
    if (typeof text !== "string" || text.length === 0) return;
    cx?.write_to_clipboard?.(text);
    this.copiedBubbleKey = copyKey;
    const gen = ++this.copiedBubbleGen;
    cx?.notify?.();
    cx?.timer?.after(1500, (innerCx) => {
      if (this.copiedBubbleGen !== gen) return;
      this.copiedBubbleKey = null;
      innerCx.notify();
    });
  }

  hasActiveSearchQuery() {
    return this.searchOpen && this.searchQuery.trim().length > 0;
  }

  recomputeSearchMatches({ resetIndex = false } = {}) {
    if (!this.hasActiveSearchQuery()) {
      this.searchResult = findThreadMatches(null, "");
      this.searchActiveIndex = -1;
      return;
    }
    this.searchResult = findThreadMatches(this.thread, this.searchQuery);
    const total = this.searchResult.matches.length;
    this.searchActiveIndex = resetIndex
      ? (total > 0 ? 0 : -1)
      : reconcileSearchIndex(this.searchActiveIndex, total);
  }

  clearSearchData() {
    this.searchOpen = false;
    this.searchQuery = "";
    this.searchResult = findThreadMatches(null, "");
    this.searchActiveIndex = -1;
  }

  resetSearchState() {
    this.clearSearchData();
    this.searchInput?.blur?.();
    this.searchInput?.set_value?.("");
  }

  scrollToActiveSearchMatch() {
    const hit = this.searchResult.matches[this.searchActiveIndex];
    if (!hit) return;
    this.scroll.scroll_to_item(hit.messageIndex);
  }

  openSearch(cx) {
    if (this.searchOpen) {
      this.searchInput?.focus?.();
      cx?.notify?.();
      return;
    }
    this.searchOpen = true;
    if ((this.searchInput?.value?.() ?? "") !== this.searchQuery) {
      this.searchInput?.set_value?.(this.searchQuery);
    }
    this.recomputeSearchMatches({ resetIndex: false });
    this.searchInput?.focus?.();
    this.scrollToActiveSearchMatch();
    cx?.notify?.();
  }

  closeSearch(cx) {
    this.resetSearchState();
    this.focusHandle?.focus?.();
    cx?.notify?.();
  }

  toggleSearch(cx) {
    if (this.searchOpen) {
      this.closeSearch(cx);
    } else {
      this.openSearch(cx);
    }
  }

  stepSearch(delta, cx) {
    const total = this.searchResult.matches.length;
    if (total <= 0) return;
    this.searchActiveIndex = stepSearchIndex(this.searchActiveIndex, total, delta);
    this.scrollToActiveSearchMatch();
    cx?.notify?.();
  }

  clearScrollAnchor() {
    this.scrollAnchorY = null;
    this.pendingScrollTargetTop = null;
    this.scrollAnchorGen += 1;
  }

  handleScrollNav(action, cx) {
    const messages = this.thread?.messages || [];
    if (messages.length === 0) return;
    const offsetY = this.scroll.offset().y;
    const viewportHeight = this.scroll.viewport_size().height;
    const contentHeight = this.scroll.content_size().height;
    const plan = computeScrollNavPlan(action, {
      offsetY,
      viewportHeight,
      contentHeight,
      pendingTargetTop: this.pendingScrollTargetTop
    });
    if (!plan) return;
    this.scrollAnchorY = plan.anchorY;
    this.pendingScrollTargetTop = plan.targetTop;
    const gen = ++this.scrollAnchorGen;
    this.scroll.scroll_to_item(messages.length);
    cx?.notify?.();
    cx?.timer?.after(60, (innerCx) => {
      if (this.scrollAnchorGen !== gen) return;
      this.scrollAnchorY = null;
      this.pendingScrollTargetTop = null;
      innerCx.notify();
    });
  }

  openPopupMenu(items, e, extraProps = {}) {
    if (!Array.isArray(items) || items.length === 0) return;
    const viewProps = props() ?? {};
    const at = viewProps.overlay && e?.position ? e.position : "pointer";
    const { width, height } = getContextMenuDimensions(items.length);
    openOverlay({
      mod: "coco",
      kind: "popup",
      at,
      width,
      height,
      props: { view: "context-menu", items, ...extraProps }
    });
  }

  openThreadContextMenu(e, cx) {
    const items = buildThreadContextMenuItems(this.activeSelection);
    if (items.length === 0) return;
    cx?.stop_propagation?.();
    this.openPopupMenu(items, e);
  }

  openHeaderMenu(e, cx) {
    cx?.stop_propagation?.();
    this.openPopupMenu(buildHeaderMenuItems({ loading: this.loading }), e, {
      ownerId: this.instanceId
    });
  }

  renderContextMenu(t, viewProps) {
    const items = Array.isArray(viewProps.items) ? viewProps.items : [];
    const overlayId = typeof viewProps.overlay === "string" ? viewProps.overlay : null;
    const ownerId = typeof viewProps.ownerId === "string" ? viewProps.ownerId : null;
    return v_flex()
      .id("coco-context-menu")
      .size_full()
      .p(6)
      .gap(0)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .rounded(8)
      .children(
        items.map((item, idx) =>
          h_flex()
            .id(`coco-menu-item-${idx}-${item.id || idx}`)
            .h(28)
            .px(10)
            .items_center()
            .rounded(6)
            .text_size(13)
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (item.action === "copy-log") {
                cx.spawn(async (asyncCx) => {
                  try {
                    const logPath = resolveCocoLogPath(appHome());
                    let text = "";
                    let readFailedCode = null;
                    if (logPath) {
                      try {
                        text = await fs.readFile(logPath, "utf8");
                      } catch (err) {
                        if (!isNotFoundError(err)) {
                          readFailedCode = classifyLogError(err);
                        }
                      }
                    }
                    if (readFailedCode) {
                      notify({
                        title: "Failed to read Coco log",
                        body: readFailedCode,
                        level: "error",
                        timeout: 3000
                      });
                    } else if (text) {
                      asyncCx?.write_to_clipboard?.(text);
                      notify({ title: "Coco log copied", level: "success", timeout: 2500 });
                    } else {
                      notify({ title: "Coco log is empty", level: "info", timeout: 2500 });
                    }
                  } finally {
                    if (overlayId) closeOverlay(overlayId);
                  }
                });
                return;
              }
              if (item.action === "refresh") {
                setShared(COCO_REFRESH_REQUEST_KEY, { ownerId, seq: Date.now() });
                if (overlayId) closeOverlay(overlayId);
                return;
              }
              if (typeof item.text === "string") {
                cx?.write_to_clipboard?.(item.text);
              }
              if (overlayId) closeOverlay(overlayId);
            })
            .child(div().truncate().child(item.label || ""))
        )
      );
  }

  render(cx) {
    const t = theme();
    const viewProps = props() ?? {};
    if (this.isContextMenu || viewProps.view === "context-menu") {
      return this.renderContextMenu(t, viewProps);
    }
    const bare = Boolean(viewProps.bare);
    const overlayId = typeof viewProps.overlay === "string" ? viewProps.overlay : null;
    const ctx = this.readLiveContext();

    const refreshReq = shared(COCO_REFRESH_REQUEST_KEY);
    const refreshSeq = typeof refreshReq?.seq === "number" ? refreshReq.seq : null;
    if (
      !checking() &&
      refreshSeq !== null &&
      refreshSeq !== this.lastRefreshSeq &&
      refreshReq?.ownerId === this.instanceId
    ) {
      this.lastRefreshSeq = refreshSeq;
      cx.timer.after(0, (innerCx) => {
        this.scheduleRefresh(innerCx, {
          forceScroll: false,
          urgent: true,
          showLoading: true,
          forceRediscover: true,
          source: "manual",
          trigger: "button",
          revalidateRecent: true
        });
      });
    }
    if (!checking() && this.lastContextKey !== null && ctx.key !== this.lastContextKey) {
      const { cacheRestored } = this.syncContext(ctx);
      const expectedGen = ++this.loadGen;
      this.refreshInFlight = false;
      this.loading = Boolean(ctx.cwd && ctx.activeProvider && !this.thread);
      cx.timer.after(0, (innerCx) => {
        if (!this.searchOpen) {
          this.searchInput?.blur?.();
          this.searchInput?.set_value?.("");
        }
        if (this.loadGen !== expectedGen) return;
        this.scheduleRefresh(innerCx, {
          forceScroll: !cacheRestored,
          urgent: true,
          showLoading: false,
          forceRediscover: true,
          source: "manual",
          trigger: "context-change",
          revalidateRecent: cacheRestored ? false : null
        });
      });
    } else if (!checking() && this.lastAgentStatus !== null && ctx.agentStatus !== this.lastAgentStatus) {
      const prevStatus = this.lastAgentStatus;
      this.lastAgentStatus = ctx.agentStatus;
      const expectedContextKey = this.lastContextKey;
      this.logger?.log("status.change", {
        from: prevStatus,
        to: ctx.agentStatus,
        hasActiveSession: Boolean(this.activeSession?.filePath),
        refreshInFlight: this.refreshInFlight
      });
      cx.timer.after(0, (innerCx) => {
        if (this.lastContextKey !== expectedContextKey) return;
        const activeFilePath = this.activeSession?.filePath || null;
        if (activeFilePath) {
          this.scheduleRefresh(innerCx, {
            forceScroll: false,
            urgent: false,
            showLoading: false,
            forceRediscover: false,
            source: "watch-active",
            trigger: "status-change",
            activeFilePath
          });
        } else if (this.refreshInFlight && ctx.cwd && ctx.activeProvider) {
          this.scheduleRefresh(innerCx, {
            forceScroll: false,
            urgent: false,
            showLoading: false,
            forceRediscover: false,
            source: "watch-active",
            trigger: "status-change",
            activeFilePath: null
          });
        }
      });
    }
    return v_flex()
      .id("coco-root")
      .size_full()
      .when(Boolean(this.focusHandle), (el) => el.track_focus(this.focusHandle))
      .on_mouse_down("left", () => {
        this.focusHandle?.focus?.();
      })
      .on_key_down((e, innerCx) => {
        const ks = e?.keystroke;
        if (this.searchOpen && (ks === "escape" || e?.key === "escape")) {
          innerCx.stop_propagation();
          this.closeSearch(innerCx);
          return;
        }
        const isSearchChord = ks === "ctrl-f" || (window()?.platform === "macos" && ks === "cmd-f");
        if (isSearchChord) {
          innerCx.stop_propagation();
          this.openSearch(innerCx);
          return;
        }
        const navAction = parseScrollNavAction(e);
        if (navAction) {
          if ((navAction === "home" || navAction === "end") && this.searchInputFocused) {
            return;
          }
          innerCx.stop_propagation();
          this.handleScrollNav(navAction, innerCx);
        }
      })
      .bg(bare ? t.background : t.surface)
      .text_color(t.foreground)
      .child(this.renderHeader(t, ctx, overlayId, bare))
      .when(Boolean(this.error), (el) => el.child(this.renderErrorBanner(t)))
      .child(
        v_flex()
          .relative()
          .flex_1()
          .min_h(0)
          .w_full()
          .min_w(0)
          .when(this.searchOpen && Boolean(this.searchInput), (el) => el.pt(48))
          .child(this.renderThreadBody(t, ctx))
          .when(this.searchOpen && Boolean(this.searchInput), (el) => el.child(this.renderSearchOverlay(t)))
      );
  }

  renderHeader(t, ctx, overlayId, bare) {
    const provider = this.thread?.provider || this.activeSession?.provider || ctx.activeProvider;
    const title = this.thread?.title || this.activeSession?.title || "Talking Threads";
    const workspace = baseName(ctx.cwd) || "No workspace";

    return v_flex()
      .px(12)
      .py(10)
      .gap(4)
      .bg(bare ? t.background : t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(div().text_size(14).font_semibold().child("Coco"))
              .when(Boolean(provider), (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(1)
                    .rounded(4)
                    .text_size(10)
                    .font_semibold()
                    .bg(t.selected)
                    .text_color(t.accent)
                    .child(providerLabel(provider))
                )
              )
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(
                div()
                  .id("coco-search")
                  .px(6)
                  .py(3)
                  .rounded(4)
                  .flex()
                  .items_center()
                  .justify_center()
                  .when(this.searchOpen, (el) => el.bg(t.selected))
                  .text_color(this.searchOpen ? t.accent : t.muted)
                  .accessibility_label("Search thread")
                  .tooltip("Search thread (Ctrl+F)")
                  .hover((s) => s.bg(this.searchOpen ? t.selected : t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.toggleSearch(cx))
                  .child(svg("mods/coco/search.svg").size(13))
              )
              .child(
                div()
                  .id("coco-menu")
                  .px(6)
                  .py(3)
                  .rounded(4)
                  .text_size(13)
                  .text_color(t.muted)
                  .tooltip("Actions")
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((e, cx) => this.openHeaderMenu(e, cx))
                  .child("⋮")
              )
              .when(Boolean(overlayId), (el) =>
                el.child(
                  div()
                    .id("coco-close")
                    .px(6)
                    .py(3)
                    .rounded(4)
                    .text_size(11)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click(() => closeOverlay(overlayId))
                    .child("Close")
                )
              )
          )
      )
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(div().flex_1().text_size(12).text_color(t.foreground).truncate().child(title))
          .child(div().text_size(11).text_color(t.dim).truncate().child(workspace))
      );
  }

  renderErrorBanner(t) {
    return h_flex()
      .px(12)
      .py(6)
      .gap(8)
      .items_center()
      .justify_between()
      .bg(t.raised)
      .border_b(1)
      .border_color(t.blocked)
      .child(
        div()
          .flex_1()
          .text_size(11)
          .text_color(t.blocked)
          .truncate()
          .child(`Read error: ${this.error}`)
      );
  }

  renderSearchOverlay(t) {
    const hasQuery = this.searchQuery.trim().length > 0;
    const total = this.searchResult.matches.length;
    const countLabel = formatSearchCount(this.searchActiveIndex, total, hasQuery);
    const hasMatches = total > 0;
    return h_flex()
      .id("coco-search-overlay")
      .absolute()
      .top(8)
      .left(12)
      .right(12)
      .max_w(320)
      .ml("auto")
      .px(8)
      .py(5)
      .gap(6)
      .items_center()
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .rounded(8)
      .shadow_md()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_key_down((e, cx) => {
        if (e?.keystroke === "escape" || e?.key === "escape") {
          cx.stop_propagation();
          this.closeSearch(cx);
        }
      })
      .child(
        div()
          .flex_1()
          .min_w(0)
          .child(
            Input.new(this.searchInput)
              .w_full()
              .h(24)
              .px(6)
              .rounded(4)
              .bg(t.background)
              .border(1)
              .border_color(t.border)
              .text_size(12)
              .text_color(t.foreground)
          )
      )
      .when(Boolean(countLabel), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(hasMatches ? t.muted : t.blocked)
            .child(countLabel)
        )
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(2)
          .child(
            div()
              .id("coco-search-prev")
              .px(5)
              .py(2)
              .rounded(4)
              .text_size(12)
              .text_color(hasMatches ? t.muted : t.dim)
              .accessibility_label("Previous match")
              .tooltip("Previous match (Shift+Enter)")
              .when(hasMatches, (el) =>
                el
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.stepSearch(-1, cx))
              )
              .child("↑")
          )
          .child(
            div()
              .id("coco-search-next")
              .px(5)
              .py(2)
              .rounded(4)
              .text_size(12)
              .text_color(hasMatches ? t.muted : t.dim)
              .accessibility_label("Next match")
              .tooltip("Next match (Enter)")
              .when(hasMatches, (el) =>
                el
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.stepSearch(1, cx))
              )
              .child("↓")
          )
          .child(
            div()
              .id("coco-search-close")
              .px(5)
              .py(2)
              .rounded(4)
              .text_size(12)
              .text_color(t.muted)
              .accessibility_label("Close search")
              .tooltip("Close search (Esc)")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.closeSearch(cx))
              .child("×")
          )
      );
  }

  renderThreadBody(t, ctx) {
    if (!ctx.cwd || !ctx.activeProvider) {
      return this.renderEmpty(
        t,
        "No active OMP or Copilot session",
        "Focus a pane running OMP or Copilot TUI to view its talking thread."
      );
    }

    if (!this.thread) {
      return this.renderEmpty(
        t,
        this.loading ? "Loading active session…" : this.error ? "Could not load session" : "No matching session",
        this.error ||
          (this.loading
            ? `Scanning active ${providerLabel(ctx.activeProvider)} session in ${baseName(ctx.cwd)}…`
            : `Could not match the active ${providerLabel(ctx.activeProvider)} pane in ${baseName(ctx.cwd)}.`)
      );
    }

    const messages = this.thread.messages || [];
    if (messages.length === 0) {
      return this.renderEmpty(
        t,
        "No talking turns yet",
        "Start a conversation in this pane and it will appear here."
      );
    }

    const children = messages.map((msg, idx) => this.renderMessage(t, msg, idx, messages.length));
    if (this.scrollAnchorY !== null) {
      children.push(
        div()
          .id("coco-scroll-anchor")
          .absolute()
          .top(this.scrollAnchorY)
          .left(0)
          .w(1)
          .h(1)
      );
    }

    return v_flex()
      .id("coco-thread-scroll")
      .relative()
      .flex_1()
      .w_full()
      .min_w(0)
      .overflow_y_scrollbar()
      .overflow_x_hidden()
      .track_scroll(this.scroll)
      .on_mouse_down("right", (e, cx) => this.openThreadContextMenu(e, cx))
      .gap(10)
      .children(children);
  }

  renderEmpty(t, heading, detail) {
    return v_flex()
      .flex_1()
      .items_center()
      .justify_center()
      .p(20)
      .gap(6)
      .child(div().text_size(13).font_semibold().text_color(t.muted).child(heading))
      .child(div().text_size(12).text_color(t.dim).child(detail));
  }

  renderMessage(t, msg, idx, totalMessages = 0) {
    const isUser = msg.role === "user";
    const timeLabel = formatTime(msg.timestamp);
    const toolChips = summarizeTools(msg.tools);
    const viewId = buildMessageViewId(msg, idx);
    const bubbleMarkdown = formatBubbleMarkdown(msg, toolChips);
    const isCopied = this.copiedBubbleKey === viewId;
    const searchInfo = this.hasActiveSearchQuery() ? this.searchResult.matchesByMessageIndex.get(idx) || null : null;
    const activeHit = this.hasActiveSearchQuery() ? this.searchResult.matches[this.searchActiveIndex] || null : null;
    const isActiveMatchMessage = Boolean(activeHit && activeHit.messageIndex === idx);
    const matchCountInMessage = searchInfo ? searchInfo.entries.length : 0;
    const activeMatchBadge = isActiveMatchMessage
      ? matchCountInMessage > 1
        ? `Match ${activeHit.localIndex + 1}/${matchCountInMessage}`
        : "Match"
      : matchCountInMessage > 0
        ? `${matchCountInMessage} ${matchCountInMessage === 1 ? "match" : "matches"}`
        : null;
    const sender = isUser
      ? "You"
      : msg.model
        ? `${providerLabel(this.thread?.provider)} · ${truncateText(msg.model, 28)}`
        : providerLabel(this.thread?.provider);

    const card = v_flex()
      .id(`coco-msg-${idx}-${msg.id}`)
      .w_full()
      .min_w(0)
      .p(10)
      .gap(6)
      .rounded(8)
      .border(isActiveMatchMessage ? 2 : 1)
      .border_color(isActiveMatchMessage ? t.accent : isUser ? t.accent : t.border)
      .bg(isUser ? t.selected : t.raised)
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            div()
              .min_w(0)
              .text_size(11)
              .font_semibold()
              .text_color(isUser ? t.accent : t.muted)
              .truncate()
              .child(sender)
          )
          .child(
            h_flex()
              .flex_none()
              .items_center()
              .gap(6)
              .when(Boolean(activeMatchBadge), (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .text_size(10)
                    .font_semibold()
                    .bg(isActiveMatchMessage ? t.accent : t.surface)
                    .text_color(isActiveMatchMessage ? t.background : t.accent)
                    .child(activeMatchBadge)
                )
              )
              .when(Boolean(timeLabel), (el) =>
                el.child(div().text_size(10).text_color(t.dim).child(timeLabel))
              )
          )
      )
      .when(Boolean(msg.text), (el) => {
        return el.child(
          isUser
            ? div()
                .w_full()
                .min_w(0)
                .whitespace_normal()
                .text_size(13)
                .text_color(t.foreground)
                .child(
                  TextView.html(viewId, formatPlainTextHtml(msg.text))
                    .selectable(true)
                    .on_selection_change((selection) => {
                      this.activeSelection = updateSelectionState(this.activeSelection, {
                        viewId,
                        selection,
                        isMarkdown: false,
                        sourceText: msg.text
                      });
                    })
                )
            : div()
                .w_full()
                .min_w(0)
                .whitespace_normal()
                .child((() => {
                  const mdView = TextView.markdown(viewId, msg.text)
                    .raw_html(false)
                    .selectable(true)
                    .on_selection_change((selection) => {
                      this.activeSelection = updateSelectionState(this.activeSelection, {
                        viewId,
                        selection,
                        isMarkdown: true,
                        sourceText: msg.text
                      });
                    });
                  if (searchInfo && searchInfo.textRanges.length > 0) {
                    const passiveColor = withAlphaHex(t.accent, "33");
                    const activeColor = withAlphaHex(t.accent, "77");
                    for (let i = 0; i < searchInfo.textRanges.length; i += 1) {
                      const range = searchInfo.textRanges[i];
                      const isActiveRange = Boolean(activeHit && range.globalIndex === activeHit.globalIndex);
                      mdView.highlight_range(range.start, range.end, isActiveRange ? activeColor : passiveColor);
                    }
                  }
                  return mdView;
                })())
        );
      })
      .when(!msg.text && toolChips.length > 0, (el) =>
        el.child(div().text_size(12).text_color(t.muted).child("Working with tools…"))
      )
      .when(toolChips.length > 0 || Boolean(bubbleMarkdown), (el) =>
        el.child(
          h_flex()
            .w_full()
            .min_w(0)
            .items_end()
            .justify_between()
            .gap(8)
            .child(
              toolChips.length > 0
                ? h_flex()
                    .flex_1()
                    .min_w(0)
                    .flex_wrap()
                    .gap(4)
                    .children(
                      toolChips.map((chip, toolIdx) => {
                        const isToolMatched = Boolean(searchInfo?.matchedToolIndices?.has(toolIdx));
                        const isToolActive = Boolean(
                          isActiveMatchMessage && activeHit?.source === "tool" && activeHit.toolIndex === toolIdx
                        );
                        return div()
                          .px(6)
                          .py(2)
                          .rounded(4)
                          .text_size(10)
                          .bg(isToolActive ? t.selected : t.surface)
                          .border(1)
                          .border_color(isToolActive || isToolMatched ? t.accent : t.border)
                          .text_color(isToolActive || isToolMatched ? t.accent : t.muted)
                          .child(chip);
                      })
                    )
                : div().flex_1()
            )
            .when(Boolean(bubbleMarkdown), (el) =>
              el.child(
                div()
                  .id(`coco-copy-msg-${idx}-${msg.id}`)
                  .flex_none()
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .text_size(10)
                  .text_color(isCopied ? t.accent : t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => this.copyBubbleMessage(viewId, bubbleMarkdown, cx))
                  .child(isCopied ? "Copied" : "Copy")
              )
            )
        )
      );
    return h_flex()
      .w_full()
      .min_w(0)
      .px(12)
      .when(idx === 0, (el) => el.pt(12))
      .when(totalMessages > 0 && idx === totalMessages - 1, (el) => el.pb(12))
      .when(isUser, (el) => el.pl(32).justify_end())
      .when(!isUser, (el) => el.pr(24).justify_start())
      .child(card.flex_1().min_w(0));
  }
}
