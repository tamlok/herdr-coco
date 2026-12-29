import { View, div } from "gpui-kit";
import { ScrollHandle, TextView, h_flex, v_flex } from "gpui-base";
import * as fs from "fs/promises";
import {
  checking,
  closeOverlay,
  focused,
  home,
  panes,
  props,
  spaces,
  terminals,
  theme,
  watchFolder,
  window
} from "herdr";
import {
  baseName,
  buildContextKey,
  detectPreferredProvider,
  extractSessionHint,
  formatTime,
  reconcileContext,
  resolveActiveCwd,
  resolveFocusedTerminalAddress,
  selectBestSession,
  selectVisibleSessions,
  summarizeTools
} from "./sessions.js";
import { discoverSessionsForCwd, loadSessionThread } from "./loader.js";

function isNotFoundError(err) {
  const code = err?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("enoent") || msg.includes("not found") || msg.includes("no such file");
}

const herdrFsAdapter = {
  async readFile(filePath) {
    try {
      return await fs.readFile(filePath, "utf8");
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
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
  }
};

function providerLabel(provider) {
  if (provider === "omp") return "OMP";
  if (provider === "copilot") return "Copilot";
  return "Session";
}

function truncateText(text, maxLen) {
  if (typeof text !== "string") return "";
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export default class Coco extends View {
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    this.sessions = [];
    this.activeSession = null;
    this.thread = null;
    this.error = null;
    this.manualSessionId = null;
    this.showAllSessions = false;
    this.loading = false;
    this.refreshInFlight = false;
    this.pendingRefresh = false;
    this.loadGen = 0;
    this.watchGen = 0;
    this.watchHandle = null;
    this.watchedDir = null;
    this.lastContextKey = null;
    this.lastRenderedCount = 0;
    this.lastThreadId = null;

    if (checking()) return;

    cx.timer.every(3000, (cx) => {
      if (window()?.visible === false) return;
      this.scheduleRefresh(cx, { forceScroll: false, urgent: false });
    });
    this.scheduleRefresh(cx, { forceScroll: true, urgent: true });
  }

  async close() {
    this.stopWatch();
  }

  stopWatch() {
    this.watchGen += 1;
    if (this.watchHandle) {
      this.watchHandle.cancel();
      this.watchHandle = null;
    }
    this.watchedDir = null;
  }

  startWatch(dir, cx) {
    if (!dir) {
      this.stopWatch();
      return;
    }
    if (dir === this.watchedDir) return;
    this.stopWatch();
    this.watchedDir = dir;
    const token = this.watchGen;

    cx.spawn(async (cx) => {
      while (token === this.watchGen) {
        const handle = watchFolder(dir);
        this.watchHandle = handle;
        let changed;
        try {
          changed = await handle;
        } catch {
          break;
        }
        if (token !== this.watchGen) break;
        if (Array.isArray(changed) && changed.length > 0) {
          this.scheduleRefresh(cx, { forceScroll: false, urgent: false });
        }
      }
    });
  }

  readLiveContext() {
    const f = focused();
    const p = panes();
    const t = terminals();
    const s = spaces();
    const cwd = resolveActiveCwd(f, p, s);
    const preferredProvider = detectPreferredProvider(f, p, t);
    const sessionHint = extractSessionHint(f, p, t);
    const terminalAddr = resolveFocusedTerminalAddress(f, p);
    const key = buildContextKey(cwd, terminalAddr, preferredProvider, sessionHint);
    return { cwd, preferredProvider, sessionHint, terminalAddr, key };
  }

  syncContext(ctx) {
    const next = reconcileContext(this.lastContextKey, ctx.key, this.manualSessionId);
    this.lastContextKey = next.nextContextKey;
    this.manualSessionId = next.manualSessionId;
    if (next.changed) {
      this.sessions = [];
      this.activeSession = null;
      this.thread = null;
      this.error = null;
      this.lastThreadId = null;
      this.lastRenderedCount = 0;
      this.showAllSessions = false;
      this.stopWatch();
    }
    return next.changed;
  }

  isNearBottom() {
    const contentHeight = this.scroll.content_size().height;
    if (contentHeight <= 0) return true;
    const bottom = this.scroll.offset().y + this.scroll.viewport_size().height;
    return bottom >= contentHeight - 36;
  }

  scheduleRefresh(cx, options = {}) {
    const { forceScroll = false, urgent = false } = options;
    if (!urgent && this.refreshInFlight) {
      this.pendingRefresh = true;
      return;
    }
    cx.spawn(async (cx) => {
      await this.refreshNow(cx, forceScroll);
    });
  }

  async refreshNow(cx, forceScroll) {
    const gen = ++this.loadGen;
    this.refreshInFlight = true;
    this.pendingRefresh = false;

    const ctx = this.readLiveContext();
    const contextChanged = this.syncContext(ctx);

    if (!ctx.cwd) {
      if (gen !== this.loadGen) return;
      this.sessions = [];
      this.activeSession = null;
      this.thread = null;
      this.error = null;
      this.loading = false;
      this.refreshInFlight = false;
      this.stopWatch();
      cx.notify();
      return;
    }

    const wasNearBottom = forceScroll || contextChanged || this.isNearBottom();
    this.loading = true;
    cx.notify();

    try {
      const discovered = await discoverSessionsForCwd(ctx.cwd, home(), herdrFsAdapter);
      if (gen !== this.loadGen) return;

      const chosen = selectBestSession(discovered, {
        preferredProvider: ctx.preferredProvider,
        sessionHint: ctx.sessionHint,
        manualSessionId: this.manualSessionId
      });

      const thread = chosen ? await loadSessionThread(chosen, herdrFsAdapter) : null;
      if (gen !== this.loadGen) return;

      this.sessions = discovered;
      this.activeSession = chosen;
      this.thread = thread;
      this.error = null;
      this.loading = false;

      this.startWatch(chosen?.watchDir || null, cx);

      const msgCount = thread?.messages?.length || 0;
      const switchedThread = thread?.id !== this.lastThreadId;
      if (msgCount > 0 && (wasNearBottom || switchedThread)) {
        this.scroll.scroll_to_item(msgCount - 1);
      }
      this.lastRenderedCount = msgCount;
      this.lastThreadId = thread?.id || null;
      cx.notify();
    } catch (err) {
      if (gen !== this.loadGen) return;
      this.error = String(err?.message || err || "Failed to read session files.");
      this.loading = false;
      cx.notify();
    } finally {
      if (gen === this.loadGen) {
        this.refreshInFlight = false;
        if (this.pendingRefresh) {
          this.pendingRefresh = false;
          this.scheduleRefresh(cx, { forceScroll: false, urgent: false });
        }
      }
    }
  }

  selectSession(sessionId, cx) {
    this.manualSessionId = sessionId;
    this.scheduleRefresh(cx, { forceScroll: true, urgent: true });
  }

  render(cx) {
    const t = theme();
    const viewProps = props() ?? {};
    const bare = Boolean(viewProps.bare);
    const overlayId = typeof viewProps.overlay === "string" ? viewProps.overlay : null;
    const ctx = this.readLiveContext();

    if (!checking() && this.lastContextKey !== null && ctx.key !== this.lastContextKey) {
      this.syncContext(ctx);
      this.scheduleRefresh(cx, { forceScroll: true, urgent: true });
    }

    return v_flex()
      .id("coco-root")
      .size_full()
      .bg(bare ? t.background : t.surface)
      .text_color(t.foreground)
      .child(this.renderHeader(t, ctx, overlayId, bare))
      .when(this.sessions.length > 1, (el) => el.child(this.renderSessionBar(t, bare)))
      .when(Boolean(this.error), (el) => el.child(this.renderErrorBanner(t)))
      .child(this.renderThreadBody(t, ctx));
  }

  renderHeader(t, ctx, overlayId, bare) {
    const provider = this.thread?.provider || this.activeSession?.provider || ctx.preferredProvider;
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
                  .id("coco-refresh")
                  .px(6)
                  .py(3)
                  .rounded(4)
                  .text_size(11)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.scheduleRefresh(cx, { forceScroll: false, urgent: true }))
                  .child(this.loading ? "…" : "Refresh")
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

  renderSessionBar(t, bare) {
    const activeId = this.activeSession?.id || null;
    const visible = selectVisibleSessions(this.sessions, activeId, this.showAllSessions, 5);
    const hiddenCount = this.sessions.length - visible.length;
    const showToggle = hiddenCount > 0 || (this.showAllSessions && this.sessions.length > 5);

    const pills = h_flex()
      .flex_wrap()
      .gap(6)
      .children(
        visible.map((session) => {
          const isActive = session.id === activeId;
          const label = `${providerLabel(session.provider)} · ${truncateText(session.title || session.id, 18)}`;
          return div()
            .id(`coco-session-${session.id}`)
            .px(7)
            .py(3)
            .rounded(4)
            .text_size(11)
            .border(1)
            .border_color(isActive ? t.accent : t.border)
            .bg(isActive ? t.selected : t.raised)
            .text_color(isActive ? t.foreground : t.muted)
            .hover((s) => s.bg(isActive ? t.selected : t.hover))
            .on_click((_e, cx) => this.selectSession(session.id, cx))
            .child(label);
        })
      );

    return v_flex()
      .px(10)
      .py(6)
      .gap(6)
      .bg(bare ? t.background : t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        this.showAllSessions
          ? v_flex().id("coco-sessions-scroll").max_h(120).overflow_y_scrollbar().child(pills)
          : pills
      )
      .when(showToggle, (el) =>
        el.child(
          h_flex()
            .justify_end()
            .child(
              div()
                .id("coco-sessions-toggle")
                .px(7)
                .py(2)
                .rounded(4)
                .text_size(11)
                .text_color(t.accent)
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.showAllSessions = !this.showAllSessions;
                  cx.notify();
                })
                .child(this.showAllSessions ? "Show fewer" : `+${hiddenCount} more`)
            )
        )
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

  renderThreadBody(t, ctx) {
    if (!ctx.cwd) {
      return this.renderEmpty(
        t,
        "No active workspace",
        "Focus a terminal pane running an OMP or Copilot TUI session."
      );
    }

    if (!this.thread) {
      return this.renderEmpty(
        t,
        this.loading ? "Loading session…" : this.error ? "Could not load session" : "No session found",
        this.error || `No OMP or Copilot sessions matched ${baseName(ctx.cwd)}.`
      );
    }

    const messages = this.thread.messages || [];
    if (messages.length === 0) {
      return this.renderEmpty(
        t,
        "No talking turns yet",
        "Start a conversation in OMP or Copilot and it will appear here."
      );
    }

    return v_flex()
      .id("coco-thread-scroll")
      .flex_1()
      .overflow_y_scrollbar()
      .track_scroll(this.scroll)
      .p(12)
      .gap(10)
      .children(messages.map((msg, idx) => this.renderMessage(t, msg, idx)));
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

  renderMessage(t, msg, idx) {
    const isUser = msg.role === "user";
    const timeLabel = formatTime(msg.timestamp);
    const toolChips = summarizeTools(msg.tools);
    const sender = isUser
      ? "You"
      : msg.model
        ? `${providerLabel(this.thread?.provider)} · ${truncateText(msg.model, 28)}`
        : providerLabel(this.thread?.provider);

    const card = v_flex()
      .id(`coco-msg-${idx}-${msg.id}`)
      .p(10)
      .gap(6)
      .rounded(8)
      .border(1)
      .border_color(isUser ? t.accent : t.border)
      .bg(isUser ? t.selected : t.raised)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            div()
              .text_size(11)
              .font_semibold()
              .text_color(isUser ? t.accent : t.muted)
              .truncate()
              .child(sender)
          )
          .when(Boolean(timeLabel), (el) =>
            el.child(div().text_size(10).text_color(t.dim).child(timeLabel))
          )
      )
      .when(Boolean(msg.text), (el) =>
        el.child(
          isUser
            ? div().text_size(13).text_color(t.foreground).child(msg.text)
            : TextView.markdown(`coco-md-${idx}-${msg.id}`, msg.text)
                .raw_html(false)
                .selectable(true)
        )
      )
      .when(!msg.text && toolChips.length > 0, (el) =>
        el.child(div().text_size(12).text_color(t.muted).child("Working with tools…"))
      )
      .when(toolChips.length > 0, (el) =>
        el.child(
          h_flex()
            .flex_wrap()
            .gap(4)
            .children(
              toolChips.map((chip) =>
                div()
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .text_size(10)
                  .bg(t.surface)
                  .border(1)
                  .border_color(t.border)
                  .text_color(t.muted)
                  .child(chip)
              )
            )
        )
      );

    return h_flex()
      .w_full()
      .when(isUser, (el) => el.pl(20).justify_end())
      .when(!isUser, (el) => el.pr(12).justify_start())
      .child(card.flex_1());
  }
}
