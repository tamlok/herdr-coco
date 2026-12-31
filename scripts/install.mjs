import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_PANELS } from "../mods/coco-panel/panels.js";

export const TOGGLE_PANEL_ACTION = "coco-tabs.toggle_panel";
export const SEARCH_THREAD_ACTION = "coco.search";

export function resolveHerdrHome(env = process.env, homeDir = os.homedir()) {
  return env.HERDR_APP_HOME || path.join(homeDir, ".config", "herdr-app");
}

function replaceRequired(source, pattern, replacement, label, fileLabel = "sheet-tabs/main.js") {
  if (!pattern.test(source)) {
    throw new Error(`Could not locate ${label} in ${fileLabel}`);
  }
  return source.replace(pattern, replacement);
}

export function detectHerdrPrefix(keysObj) {
  const terminalKeys = keysObj && typeof keysObj.terminal === "object" && keysObj.terminal !== null
    ? keysObj.terminal
    : {};
  for (const [chord, action] of Object.entries(terminalKeys)) {
    if (typeof action !== "string" || !action.startsWith("terminal.send_key:")) continue;
    const sent = action.slice("terminal.send_key:".length).trim();
    const parts = chord.trim().split(/\s+/);
    if (parts.length === 2 && parts[0] === sent && parts[1] === sent) {
      return sent;
    }
  }

  const globalKeys = keysObj && typeof keysObj.global === "object" && keysObj.global !== null
    ? keysObj.global
    : {};

  for (const [chord, action] of Object.entries(globalKeys)) {
    if (action === "layout.toggle:sidebar" || action === "app.help") {
      const m = chord.trim().match(/^(\S+)\s+\S+$/);
      if (m) return m[1];
    }
  }

  const counts = new Map();
  for (const chord of Object.keys(globalKeys)) {
    const m = chord.trim().match(/^(\S+)\s+\S+$/);
    if (!m) continue;
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [prefix, count] of counts.entries()) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best || "ctrl-g";
}

function bindLayoutShortcut(section, globalSection, key, action, hasExplicitKey) {
  if (Object.prototype.hasOwnProperty.call(section, key)) {
    return {
      added: false,
      conflict: section[key] === action ? null : "layout:main-coco"
    };
  }
  if (!hasExplicitKey && Object.prototype.hasOwnProperty.call(globalSection, key)) {
    return {
      added: false,
      conflict: "global"
    };
  }
  section[key] = action;
  return { added: true, conflict: null };
}

export function patchKeysJson(keysObj, { toggleKey = null, searchKey = null } = {}) {
  if (!keysObj || typeof keysObj !== "object" || Array.isArray(keysObj)) {
    throw new Error("keys.json must be a JSON object");
  }
  const cloned = structuredClone(keysObj);
  const prefix = detectHerdrPrefix(cloned);
  const hasExplicitToggleKey = typeof toggleKey === "string" && toggleKey.trim().length > 0;
  const resolvedToggleKey = hasExplicitToggleKey ? toggleKey.trim() : `${prefix} r`;
  const hasExplicitSearchKey = typeof searchKey === "string" && searchKey.trim().length > 0;
  const resolvedSearchKey = hasExplicitSearchKey ? searchKey.trim() : "ctrl-f";

  const rawSection = cloned["layout:main-coco"];
  if (rawSection !== undefined && (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection))) {
    throw new Error('keys.json section "layout:main-coco" must be a JSON object');
  }
  const section = rawSection ? { ...rawSection } : {};
  const globalSection =
    cloned.global && typeof cloned.global === "object" && !Array.isArray(cloned.global)
      ? cloned.global
      : {};

  const toggleResult = bindLayoutShortcut(
    section,
    globalSection,
    resolvedToggleKey,
    TOGGLE_PANEL_ACTION,
    hasExplicitToggleKey
  );
  const searchResult = bindLayoutShortcut(
    section,
    globalSection,
    resolvedSearchKey,
    SEARCH_THREAD_ACTION,
    hasExplicitSearchKey
  );

  if (toggleResult.added || searchResult.added) {
    cloned["layout:main-coco"] = section;
  }

  return {
    keys: cloned,
    toggleKey: resolvedToggleKey,
    added: toggleResult.added || searchResult.added,
    toggleAdded: toggleResult.added,
    conflict: toggleResult.conflict,
    searchKey: resolvedSearchKey,
    searchAdded: searchResult.added,
    searchConflict: searchResult.conflict
  };
}

export function patchSheetTabsSource(source) {
  let out = source
    .replaceAll("mods/sheet-tabs/", "mods/coco-tabs/")
    .replaceAll('mod: "sheet-tabs"', 'mod: "coco-tabs"');

  out = replaceRequired(
    out,
    /import \{ ([^}]+) \} from "herdr";/,
    (_m, names) =>
      names.includes("nextCommand")
        ? `import { ${names} } from "herdr";`
        : `import { ${names}, nextCommand } from "herdr";`,
    "herdr import"
  );

  out = replaceRequired(
    out,
    /function savedPanels\(\) \{/,
    `function savedLastPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panel-last") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

function savedPanels() {`,
    "savedPanels helper"
  );

  out = replaceRequired(
    out,
    /this\.edges = \{ left: \[\], right: \[\] \};/,
    `this.edges = { left: [], right: [] };
    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "toggle_panel") {
            this.toggleCurrentPanel(cx);
          }
        }
      });
    }`,
    "Tabs init edges setup"
  );

  out = replaceRequired(
    out,
    /if \(checking\(\) \|\| panels\[space\] === value\) return;\s*\r?\n\s*localStorage\.setItem\("panels", JSON\.stringify\(\{ \.\.\.panels, \[space\]: value \}\)\);/,
    `if (checking()) return;
    if (typeof value === "string" && value) {
      const last = savedLastPanels();
      if (last[space] !== value) localStorage.setItem("panel-last", JSON.stringify({ ...last, [space]: value }));
    }
    if (panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));`,
    "savePanel persistence"
  );

  out = replaceRequired(
    out,
    /choosePanel\(space, value, cx\) \{\s*\r?\n\s*if \(space\) this\.savePanel\(space\.id, value\);\s*\r?\n\s*this\.showPanel\(value, cx\);\s*\r?\n\s*\}/,
    `choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  toggleCurrentPanel(cx) {
    const space = spaces().find(p => p.active);
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    const stackPanelIds = (body?.children ?? []).map(c => c.id).filter(Boolean);
    const enabled = stackPanelIds.length > 0 ? stackPanelIds : ["files", "changes", "coco"];
    if (!panel || enabled.length === 0) return;
    const panelOpen = Boolean(!panel.hidden);
    const lastForSpace = space ? savedLastPanels()[space.id] : null;
    const nextPanel =
      (lastForSpace && enabled.includes(lastForSpace) ? lastForSpace : null) ??
      (body?.active && enabled.includes(body.active) ? body.active : null) ??
      enabled[0];
    this.choosePanel(space, panelOpen ? null : nextPanel, cx);
  }`,
    "choosePanel method"
  );

  out = replaceRequired(
    out,
    /const enabled = shared\("workspace\.panels"\) \?\? \["files", "changes"\];/,
    'const stackPanelIds = (findNode(root, "panel-body")?.children ?? []).map(c => c.id).filter(Boolean);\n    const enabled = stackPanelIds.length > 0 ? stackPanelIds : ["files", "changes", "coco"];',
    "workspace.panels declaration"
  );

  out = replaceRequired(
    out,
    /const panelWidths = \(enabled\.includes\("files"\) \? 64 : 0\) \+ \(enabled\.includes\("changes"\) \? 86 : 0\);/,
    "const panelWidths = 32;",
    "panelWidths calculation"
  );

  out = replaceRequired(
    out,
    /const iconWidths = enabled\.filter\(panel => panel === "files" \|\| panel === "changes"\)\.length \* 32;/,
    "const iconWidths = 32;",
    "iconWidths calculation"
  );

  out = replaceRequired(
    out,
    /const panelIcons = panelLabels \|\| tabRoom >= 110 \+ iconWidths;/,
    "const panelIcons = enabled.length > 0;",
    "panelIcons visibility threshold"
  );

  const toggleButtonCode = [
    ".when(enabled.length > 0, el => {",
    "          const panelOpen = Boolean(panel && !panel.hidden);",
    '          return el.child(div().id("panel-toggle").size(28).flex_none().flex().items_center().justify_center().rounded(7)',
    '            .accessibility_label("Toggle side panel").tooltip("Toggle side panel")',
    "            .when(panelOpen, b => b.bg(t.selected)).text_color(panelOpen ? t.foreground : t.muted)",
    '            .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)',
    "            .on_click((_e, cx) => this.toggleCurrentPanel(cx))",
    '            .child(svg("mods/coco-panel/panel.svg").size(15)));',
    "        })"
  ].join("\n");

  out = replaceRequired(
    out,
    /\.when\(panelIcons && enabled\.includes\("files"\), el => el\.child\(panelButton\("files", "Files", "mods\/files\/file\.svg"\)\)\)\s*\r?\n\s*\.when\(panelIcons && enabled\.includes\("changes"\), el => el\.child\(panelButton\("changes", "Changes", "mods\/changes\/changes\.svg"\)\)\)/,
    toggleButtonCode,
    "Files and Changes top-right panel buttons"
  );

  return out;
}

export function patchSheetSideAgentsSource(source) {
  const fileLabel = "sheet-side/agents.js";
  let out = source;

  out = replaceRequired(
    out,
    /import \{ agents, terminals, panes, focused, spaces, hc, run, shared, setAgentOrder, window, layoutOptions \} from "herdr";/,
    [
      'import * as fs from "fs/promises";',
      'import { agents, appHome, exec, terminals, panes, focused, spaces, hc, home, run, shared, setAgentOrder, window, layoutOptions } from "herdr";',
      'import {',
      '  buildProvisionalPinnedRecord,',
      '  buildResumeTabArgs,',
      '  createFsAdapter,',
      '  detachPinnedSessionAddress,',
      '  formatPinnedSessionLabels,',
      '  getOfflinePinnedSessions,',
      '  inspectLiveAgent,',
      '  isRecoverablePinnedSession,',
      '  loadPinnedSessions,',
      '  matchRecoveringAgent,',
      '  reconcileLoadedPinnedSessions,',
      '  removePinnedSessionByAddress,',
      '  removePinnedSessionByKey,',
      '  resolvePinnedAgentSession,',
      '  resolveRecoverySpace,',
      '  savePinnedSessions,',
      '  upsertPinnedSession',
      '} from "./coco/pinned-sessions.js";'
    ].join("\n"),
    "herdr import",
    fileLabel
  );

  out = replaceRequired(
    out,
    /this\.restoringPins = new Set\(\);/,
    [
      "this.restoringPins = new Set();",
      "    this.cx = cx;",
      '    this.fsAdapter = createFsAdapter(fs, { exec, appHome, getSleep: () => (typeof this.cx?.sleep === "function" ? (ms) => this.cx.sleep(ms) : null) });',
      "    this.pinnedSessions = persist ? loadPinnedSessions(localStorage) : [];",
      "    this.reconciledInitialPins = false;",
      "    this.previouslyPinnedLive = new Set();",
      "    this.lastLiveInfo = new Map();",
      "    this.discoverySignatures = new Map();",
      "    this.discoveryGen = new Map();",
      "    this.discoveryAttempts = new Map();",
      "    this.recovering = new Map();",
      "    this.pendingAutoPins = new Set();",
      "    this.eventSeq = 0;",
      "    this.keyUnpinnedAt = new Map();"
    ].join("\n"),
    "AgentList constructor pin state",
    fileLabel
  );

  out = replaceRequired(
    out,
    /writePin\(address, pinned, cx\) \{\s*\r?\n\s*const request = \{ pinned, accepted: false, visible: true \};/,
    [
      "writePin(address, pinned, cx) {",
      "    if (!pinned && this.persist) {",
      "      this.invalidatePinnedAddress(address);",
      "    }",
      "    const request = { pinned, accepted: false, visible: true };"
    ].join("\n"),
    "writePin handler",
    fileLabel
  );

  const pinnedSessionMethods = [
    "  offlineSessionCount() {",
    "    return getOfflinePinnedSessions(this.pinnedSessions, agents()).length;",
    "  }",
    "",
    "  persistPinnedSessions() {",
    "    if (this.persist) savePinnedSessions(localStorage, this.pinnedSessions);",
    "  }",
    "",
    "  canonicalUnpinKey(key) {",
    "    if (typeof key !== \"string\") return \"\";",
    "    return key.startsWith(\"detached:\") || key.startsWith(\"addr:\") ? key : key.toLowerCase();",
    "  }",
    "",
    "  invalidatePinnedAddress(address) {",
    "    const nextGen = (this.discoveryGen.get(address) ?? 0) + 1;",
    "    this.discoveryGen.set(address, nextGen);",
    "    this.discoverySignatures.delete(address);",
    "    this.discoveryAttempts.delete(address);",
    "    this.lastLiveInfo.delete(address);",
    "    this.previouslyPinnedLive.delete(address);",
    "    this.pendingUnmatchedSeq?.delete(address);",
    "    for (const item of this.pinnedSessions) {",
    "      if (item.address === address || item.key === `addr:${address}`) {",
    "        this.keyUnpinnedAt.set(this.canonicalUnpinKey(item.key), ++this.eventSeq);",
    "      }",
    "    }",
    "    const next = removePinnedSessionByAddress(this.pinnedSessions, address);",
    "    if (next.length !== this.pinnedSessions.length) {",
    "      this.pinnedSessions = next;",
    "      this.persistPinnedSessions();",
    "    }",
    "  }",
    "",
    "  unpinSavedSession(record, cx) {",
    "    this.keyUnpinnedAt.set(this.canonicalUnpinKey(record.key), ++this.eventSeq);",
    "    if (record.address) {",
    "      const nextGen = (this.discoveryGen.get(record.address) ?? 0) + 1;",
    "      this.discoveryGen.set(record.address, nextGen);",
    "      this.discoverySignatures.delete(record.address);",
    "      this.discoveryAttempts.delete(record.address);",
    "      this.lastLiveInfo.delete(record.address);",
    "      this.previouslyPinnedLive.delete(record.address);",
    "    }",
    "    this.recovering.delete(record.key);",
    "    this.pinnedSessions = removePinnedSessionByKey(this.pinnedSessions, record.key);",
    "    this.persistPinnedSessions();",
    "    this.hovered = null;",
    "    cx.notify();",
    "  }",
    "",
    "  scheduleAutoPin(address) {",
    "    if (!this.persist || this.pendingAutoPins.has(address)) return;",
    "    this.pendingAutoPins.add(address);",
    "    // Never call writePin (which calls cx.notify) synchronously inside render().",
    "    this.cx.timer.after(0, innerCx => {",
    "      this.pendingAutoPins.delete(address);",
    "      const live = agents().find(a => a.address === address);",
    "      if (!live || live.pinned || this.pendingPins.has(address)) return;",
    "      this.writePin(address, true, innerCx);",
    "    });",
    "  }",
    "",
    "  isEffectivelyPinned(agent) {",
    "    if (!agent) return false;",
    "    const request = this.pendingPins.get(agent.address);",
    "    if (request?.visible) return request.pinned;",
    "    return Boolean(agent.pinned);",
    "  }",
    "",
    "  schedulePinnedDiscovery(info, existingRecord, attempt = 0, postExit = false, scanPass = 0, originSeq = null) {",
    "    const address = info.agent.address;",
    "    const originKey = existingRecord?.key || `addr:${address}`;",
    "    const startedAt = originSeq ?? ++this.eventSeq;",
    "    let gen = null;",
    "    if (!postExit) {",
    "      gen = (this.discoveryGen.get(address) ?? 0) + 1;",
    "      this.discoveryGen.set(address, gen);",
    "      this.discoverySignatures.set(address, info.signature);",
    "      this.discoveryAttempts.set(address, attempt + 1);",
    "      (this.pendingUnmatchedSeq ||= new Map()).set(address, startedAt);",
    "    }",
    "    const homeDir = home();",
    "    this.cx.spawn(async cx => {",
    "      let resolved = null;",
    "      const metaOut = { complete: true, cancelled: false, matched: false };",
    "      try {",
    "        resolved = await resolvePinnedAgentSession(info, homeDir, this.fsAdapter, existingRecord, Date.now(), {",
    "          postExit,",
    "          isCancelled: postExit ? null : () => this.discoveryGen.get(address) !== gen,",
    "          revalidateRecent: scanPass === 0,",
    "          metaOut",
    "        });",
    "      } catch {",
    "        return;",
    "      }",
    "      if (metaOut.cancelled) return;",
    "      if (!postExit && this.discoveryGen.get(address) !== gen) return;",
    "      if ((this.keyUnpinnedAt.get(this.canonicalUnpinKey(originKey)) ?? 0) > startedAt) return;",
    "      if (resolved?.key && (this.keyUnpinnedAt.get(this.canonicalUnpinKey(resolved.key)) ?? 0) > startedAt) return;",
    "      if (postExit) {",
    "        const orig = this.pinnedSessions.find(r => r.key === originKey);",
    "        if (!orig || orig.address !== null) return;",
    "      } else {",
    "        // Never commit a live-policy match after the originating agent has exited or been unpinned.",
    "        const liveAgent = agents().find(a => a.address === address);",
    "        if (!this.isEffectivelyPinned(liveAgent)) return;",
    "      }",
    "      if (resolved) {",
    "        const prevJson = JSON.stringify(this.pinnedSessions);",
    "        this.pinnedSessions = upsertPinnedSession(this.pinnedSessions, resolved, postExit",
    "          ? { replaceKey: originKey }",
    "          : { replaceAddress: address, replaceKey: originKey });",
    "        if (JSON.stringify(this.pinnedSessions) !== prevJson) {",
    "          this.persistPinnedSessions();",
    "          cx.notify();",
    "        }",
    "      }",
    "      if (!postExit && metaOut.matched) {",
    "        this.pendingUnmatchedSeq?.delete(address);",
    "      }",
    "      if (!metaOut.matched && !metaOut.complete) {",
    "        cx.timer.after(150, innerCx => {",
    "          if (!postExit && this.discoveryGen.get(address) !== gen) return;",
    "          if (postExit) {",
    "            const orig = this.pinnedSessions.find(r => r.key === originKey);",
    "            if (!orig || orig.address !== null) return;",
    "            this.schedulePinnedDiscovery(info, orig, attempt, true, scanPass + 1, startedAt);",
    "            return;",
    "          }",
    "          const liveList = agents();",
    "          const stillLive = liveList.find(a => a.address === address);",
    "          if (!this.isEffectivelyPinned(stillLive)) return;",
    "          const freshInfo = inspectLiveAgent(stillLive, panes(), terminals(), liveList, spaces());",
    "          if (!freshInfo) return;",
    "          const current = this.pinnedSessions.find(r => r.address === address) ?? null;",
    "          this.schedulePinnedDiscovery(freshInfo, current, attempt, false, scanPass + 1, startedAt);",
    "          innerCx.notify();",
    "        });",
    "        return;",
    "      }",
    "      const delays = [1500, 4000, 10000];",
    "      if (!postExit && !resolved?.resolved && attempt < delays.length) {",
    "        cx.timer.after(delays[attempt], innerCx => {",
    "          if (this.discoveryGen.get(address) !== gen) return;",
    "          const liveList = agents();",
    "          const stillLive = liveList.find(a => a.address === address);",
    "          if (!this.isEffectivelyPinned(stillLive)) return;",
    "          const freshInfo = inspectLiveAgent(stillLive, panes(), terminals(), liveList, spaces());",
    "          if (!freshInfo) return;",
    "          const current = this.pinnedSessions.find(r => r.address === address) ?? null;",
    "          if (current?.resolved) return;",
    "          this.schedulePinnedDiscovery(freshInfo, current, attempt + 1, false, 0, startedAt);",
    "          innerCx.notify();",
    "        });",
    "      }",
    "    });",
    "  }",
    "",
    "  syncPinnedSessions(list, all, paneList, spaceList) {",
    "    if (!this.persist) return;",
    "    let dirty = false;",
    "",
    "    if (!this.reconciledInitialPins) {",
    "      this.reconciledInitialPins = true;",
    "      const reconciled = reconcileLoadedPinnedSessions(this.pinnedSessions, list);",
    "      if (JSON.stringify(reconciled) !== JSON.stringify(this.pinnedSessions)) {",
    "        this.pinnedSessions = reconciled;",
    "        dirty = true;",
    "      }",
    "    }",
    "",
    "    for (const [key, state] of [...this.recovering.entries()]) {",
    "      const record = this.pinnedSessions.find(r => r.key === key);",
    "      if (!record) {",
    "        this.recovering.delete(key);",
    "        continue;",
    "      }",
    "      const matched = matchRecoveringAgent(record, {",
    "        existingAddresses: state.existingAddresses,",
    "        liveAgents: list,",
    "        paneList,",
    "        terminalList: all,",
    "        spaceList",
    "      });",
    "      if (matched) {",
    "        this.recovering.delete(key);",
    "        this.pinnedSessions = upsertPinnedSession(this.pinnedSessions, {",
    "          ...record,",
    "          address: matched.address,",
    "          spaceName: matched.space_name || record.spaceName,",
    "          updatedAt: Date.now()",
    "        });",
    "        dirty = true;",
    "        if (!matched.pinned && !this.pendingPins.has(matched.address)) {",
    "          this.scheduleAutoPin(matched.address);",
    "        }",
    "      }",
    "    }",
    "",
    "    const liveByAddr = new Map(list.map(a => [a.address, a]));",
    "    for (const addr of [...this.previouslyPinnedLive]) {",
    "      const live = liveByAddr.get(addr);",
    "      if (!live) {",
    "        // Agent exited: invalidate any in-flight live-policy discovery first, detach",
    "        // resolved records from terminal address, and run guarded post-exit discovery if needed.",
    "        const prevInfo = this.lastLiveInfo.get(addr);",
    "        const exitingRec = this.pinnedSessions.find(r => r.address === addr) || null;",
    "        const nextGen = (this.discoveryGen.get(addr) ?? 0) + 1;",
    "        this.discoveryGen.set(addr, nextGen);",
    "        this.previouslyPinnedLive.delete(addr);",
    "        this.discoverySignatures.delete(addr);",
    "        this.discoveryAttempts.delete(addr);",
    "        this.lastLiveInfo.delete(addr);",
    "        const pendingSeq = this.pendingUnmatchedSeq?.get(addr) ?? null;",
    "        this.pendingUnmatchedSeq?.delete(addr);",
    "        let detachedRec = null;",
    "        if (exitingRec) {",
    "          const beforeKeys = new Set(this.pinnedSessions.map(r => r.key));",
    "          this.pinnedSessions = detachPinnedSessionAddress(this.pinnedSessions, addr);",
    "          detachedRec = exitingRec.key.startsWith(\"addr:\")",
    "            ? this.pinnedSessions.find(r => !beforeKeys.has(r.key) && r.key.startsWith(\"detached:\")) || null",
    "            : this.pinnedSessions.find(r => r.key === exitingRec.key) || null;",
    "          dirty = true;",
    "        }",
    "        if (!exitingRec?.resolved && prevInfo) {",
    "          this.schedulePinnedDiscovery(prevInfo, detachedRec, 0, true, 0, pendingSeq);",
    "        } else if (exitingRec?.resolved && pendingSeq != null && prevInfo) {",
    "          const sameLiveId = Boolean(",
    "            prevInfo.liveSessionId &&",
    "              exitingRec.sessionId &&",
    "              prevInfo.liveSessionId.toLowerCase() === exitingRec.sessionId.toLowerCase()",
    "          );",
    "          if (sameLiveId && detachedRec) {",
    "            this.schedulePinnedDiscovery(prevInfo, detachedRec, 0, true, 0, pendingSeq);",
    "          } else {",
    "            const pendingB = buildProvisionalPinnedRecord(prevInfo, null);",
    "            if (pendingB) {",
    "              const detachedB = {",
    "                ...pendingB,",
    "                key: `detached:${Date.now()}:${++this.eventSeq}`,",
    "                address: null,",
    "                sessionId: prevInfo.liveSessionId || null,",
    "                filePath: null,",
    "                sessionCwd: null,",
    "                resolved: false",
    "              };",
    "              this.pinnedSessions = upsertPinnedSession(this.pinnedSessions, detachedB);",
    "              dirty = true;",
    "              this.schedulePinnedDiscovery(prevInfo, detachedB, 0, true, 0, pendingSeq);",
    "            }",
    "          }",
    "        }",
    "      } else if (!live.pinned && !this.pendingPins.has(addr)) {",
    "        this.invalidatePinnedAddress(addr);",
    "      }",
    "    }",
    "",
    "    for (const agent of list) {",
    "      if (!agent.pinned) continue;",
    "      this.previouslyPinnedLive.add(agent.address);",
    "      const info = inspectLiveAgent(agent, paneList, all, list, spaceList);",
    "      if (!info) continue;",
    "      this.lastLiveInfo.set(agent.address, info);",
    "      const existing =",
    "        this.pinnedSessions.find(r => r.address === agent.address) ||",
    "        (info.liveSessionId ? this.pinnedSessions.find(r => r.key === `${info.provider}:${info.liveSessionId}`) : null) ||",
    "        null;",
    "      const identityChanged = Boolean(",
    "        existing && info.liveSessionId && (!existing.sessionId || info.liveSessionId.toLowerCase() !== existing.sessionId.toLowerCase())",
    "      );",
    "      if (!existing || identityChanged) {",
    "        const provisional = buildProvisionalPinnedRecord(info, null);",
    "        if (provisional) {",
    "          this.pinnedSessions = upsertPinnedSession(this.pinnedSessions, provisional);",
    "          dirty = true;",
    "        }",
    "      } else if (existing.address !== agent.address || (agent.space_name && existing.spaceName !== agent.space_name)) {",
    "        this.pinnedSessions = upsertPinnedSession(this.pinnedSessions, {",
    "          ...existing,",
    "          address: agent.address,",
    "          spaceName: agent.space_name || existing.spaceName",
    "        });",
    "        dirty = true;",
    "      }",
    "      const current = this.pinnedSessions.find(r => r.address === agent.address) || existing;",
    "      const sigChanged = this.discoverySignatures.get(agent.address) !== info.signature;",
    "      const unresolved = !current?.resolved && (this.discoveryAttempts.get(agent.address) ?? 0) === 0;",
    "      if (sigChanged || unresolved) {",
    "        this.schedulePinnedDiscovery(info, current, 0, false);",
    "      }",
    "    }",
    "",
    "    if (dirty) this.persistPinnedSessions();",
    "  }",
    "",
    "  recoverSession(record, cx) {",
    "    if (!this.persist || !isRecoverablePinnedSession(record) || this.recovering.has(record.key)) return;",
    "    const targetSpace = resolveRecoverySpace(spaces());",
    "    if (!targetSpace) return;",
    "    const existingAddresses = new Set([",
    "      ...agents().map(a => a.address),",
    "      ...terminals().map(t => t.address)",
    "    ]);",
    "    const focusInfo = focused();",
    "    const fallbackFolder = targetSpace.folder || (!spaces().find(s => s.active)?.machine ? focusInfo?.cwd || \"\" : \"\");",
    "    const guard = { existingAddresses };",
    "    this.recovering.set(record.key, guard);",
    "    cx.notify();",
    "    cx.timer.after(15000, innerCx => {",
    "      if (this.recovering.get(record.key) === guard) {",
    "        this.recovering.delete(record.key);",
    "        innerCx.notify();",
    "      }",
    "    });",
    "    cx.spawn(async innerCx => {",
    "      try {",
    "        const sessionCwdStatus = record.sessionCwd ? await this.fsAdapter.probeDir(record.sessionCwd) : \"missing\";",
    "        const args = buildResumeTabArgs(record, {",
    "          activeSpaceId: targetSpace.id || null,",
    "          activeSpaceMachine: targetSpace.machine || null,",
    "          sessionCwdStatus,",
    "          fallbackFolder",
    "        });",
    "        if (this.recovering.get(record.key) !== guard) return;",
    "        if (!args) {",
    "          this.recovering.delete(record.key);",
    "          innerCx.notify();",
    "          return;",
    "        }",
    "        run(\"tab.new\", args);",
    "      } catch {",
    "        if (this.recovering.get(record.key) === guard) this.recovering.delete(record.key);",
    "        innerCx.notify();",
    "      }",
    "    });",
    "  }",
    "",
    "  sessionRow(t, record, rail) {",
    "    const recoverable = isRecoverablePinnedSession(record);",
    "    const starting = this.recovering.has(record.key);",
    "    const { primary, detail } = formatPinnedSessionLabels(record);",
    "    const pic = appIcon(record.program, 15, t);",
    "    const hoverId = `session:${record.key}`;",
    "    const tipParts = [",
    "      recoverable ? \"Click to resume session\" : \"Session not matched before exit\",",
    "      primary,",
    "      detail,",
    "      record.sessionCwd || record.displayCwd",
    "    ].filter(Boolean);",
    "    if (rail) {",
    "      return h_flex().flex_none().justify_center().child(",
    "        h_flex().id(`pinned-session-${record.key}`).w(36).h(26).px(1).gap(3)",
    "          .rounded(6).flex_none().items_center().hover(s => s.bg(t.hover))",
    "          .when(recoverable, el => el.cursor_pointer().on_click((_e, cx) => this.recoverSession(record, cx)))",
    "          .tooltip(tipParts.join(\" · \"))",
    "          .child(h_flex().flex_1().min_w(0).justify_end().child(pic ?? div().text_size(11).text_color(t.muted).child(\"S\")))",
    "          .child(h_flex().w(14).flex_none().items_center().justify_center().child(div().size(6).rounded_full().border(1.5).border_color(t.dim)))",
    "      );",
    "    }",
    "    const badgeLabel = starting ? \"Starting…\" : recoverable ? \"Session\" : \"Unmatched\";",
    "    return h_flex().id(`pinned-session-${record.key}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()",
    "      .hover(s => s.bg(t.hover))",
    "      .when(recoverable, el => el.cursor_pointer().on_click((_e, cx) => this.recoverSession(record, cx)))",
    "      .tooltip(tipParts.join(\" · \"))",
    "      .on_hover((over, cx) => {",
    "        if (over) this.hovered = hoverId;",
    "        else if (this.hovered === hoverId) this.hovered = null;",
    "        cx.notify();",
    "      })",
    "      .when(Boolean(pic), el => el.child(div().flex_none().opacity(0.75).child(pic)))",
    "      .child(h_flex().flex_1().min_w(0).items_center().gap(5)",
    "        .child(div().min_w(0).max_w(detail ? 112 : 200).truncate().text_color(t.muted).child(primary))",
    "        .when(Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))",
    "      .when(this.hovered === hoverId, el => el.child(",
    "        div().id(`unpin-session-${record.key}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()",
    "          .hover(s => s.bg(t.hover).text_color(t.foreground))",
    "          .tooltip(\"Unpin session\")",
    "          .on_click((_e, cx) => {",
    "            cx.stop_propagation();",
    "            this.unpinSavedSession(record, cx);",
    "          })",
    "          .child(svg(\"mods/workspace-chrome/pin-off.svg\").size(13))))",
    "      .child(h_flex().h(18).px(6).flex_none().items_center().justify_center().rounded(5)",
    "        .bg(t.hover).text_color(starting ? t.working : t.muted).text_size(10.5).font_medium().child(badgeLabel));",
    "  }",
    "",
    "  rows(t, rail) {"
  ].join("\n");

  out = replaceRequired(
    out,
    /  rows\(t, rail\) \{/,
    pinnedSessionMethods,
    "rows(t, rail) declaration",
    fileLabel
  );

  out = replaceRequired(
    out,
    /const listed = new Map\(list\.map\(a => \[a\.address, a\.status\]\)\);/,
    [
      "const paneList = panes();",
      "    const spaceList = spaces();",
      "    this.syncPinnedSessions(list, all, paneList, spaceList);",
      "    const offlineSessions = getOfflinePinnedSessions(this.pinnedSessions, list);",
      "    const listed = new Map(list.map(a => [a.address, a.status]));"
    ].join("\n"),
    "rows listed map",
    fileLabel
  );

  out = replaceRequired(
    out,
    /if \(rail\) return ordered\.map\(\(\{ agent: a \}, i\) => h_flex\(\)\.flex_none\(\)\.justify_center\(\)\.child\(h_flex\(\)\.id\(`agent-\$\{a\.address\}`\)\.w\(36\)\.h\(26\)\.px\(1\)\.gap\(3\)\s*\r?\n\s*\.rounded\(6\)\.flex_none\(\)\.items_center\(\)\.when\(a\.focused, el => el\.bg\(t\.selected\)\)\.hover\(s => s\.bg\(t\.hover\)\)\s*\r?\n\s*\.tooltip\(`\$\{a\.space_name\} · \$\{a\.tab_name\}`\)\.on_click\(\(\) => run\("pane\.focus", \{ pane: a\.pane \}\)\)\s*\r?\n\s*\.child\(h_flex\(\)\.flex_1\(\)\.min_w\(0\)\.justify_end\(\)\.child\(appIcon\(a\.program, 15, t\) \?\? div\(\)\.text_color\(a\.focused \? t\.foreground : t\.muted\)\.child\(String\(i \+ 1\)\)\)\)\s*\r?\n\s*\.child\(mark\(t, a\.status, true\)\)\)\);/,
    [
      "if (rail) return [",
      "      ...ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)",
      "        .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))",
      "        .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run(\"pane.focus\", { pane: a.pane }))",
      "        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))",
      "        .child(mark(t, a.status, true)))),",
      "      ...offlineSessions.map(record => this.sessionRow(t, record, true))",
      "    ];"
    ].join("\n"),
    "rail return block",
    fileLabel
  );

  out = replaceRequired(
    out,
    /const groups = pinned\.length \? \[\{ id: "pinned", label: "Pinned", members: pinned \}\] : \[\];/,
    'const groups = (pinned.length || offlineSessions.length) ? [{ id: "pinned", label: "Pinned", members: pinned, offlineSessions }] : [];',
    "pinned group initialization",
    fileLabel
  );

  out = replaceRequired(
    out,
    /return groups\.flatMap\(\(\{ id, label, members, state \}\) => \{/,
    "return groups.flatMap(({ id, label, members, state, offlineSessions: groupSessions = [] }) => {",
    "groups flatMap signature",
    fileLabel
  );

  out = replaceRequired(
    out,
    /\.when\(byPriority \|\| !open, el => el\.child\(div\(\)\.text_color\(t\.dim\)\.child\(String\(members\.length\)\)\)\)/,
    ".when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length + groupSessions.length))))",
    "group header member count",
    fileLabel
  );

  out = replaceRequired(
    out,
    /return \[header, \.\.\.\(open \? members\.flatMap\(\(\{ agent: a \}\) => \{\s*\r?\n\s*const kids = helpers\.get\(a\.address\);\s*\r?\n\s*const forced = kids\.some\(k => k\.status === "blocked"\);\s*\r?\n\s*\/\/ Until the person chooses, the layout's option decides; a helper that needs you always shows\.\s*\r?\n\s*const folded = \(choices\[a\.address\] \?\? layoutOptions\(\)\.helpers === "folded"\) && !forced;\s*\r?\n\s*return \[this\.row\(t, a, titles\.get\(a\.address\), kids, now, byPriority, folded, forced\),\s*\r?\n\s*\.\.\.\(folded \? \[\] : kids\.map\(k => this\.subRow\(t, a\.address, k, shown, listed, byPriority\)\)\)\];\s*\r?\n\s*\}\) : \[\]\)\];/,
    [
      "return [header, ...(open ? [",
      "        ...members.flatMap(({ agent: a }) => {",
      "          const kids = helpers.get(a.address);",
      "          const forced = kids.some(k => k.status === \"blocked\");",
      "          // Until the person chooses, the layout's option decides; a helper that needs you always shows.",
      "          const folded = (choices[a.address] ?? layoutOptions().helpers === \"folded\") && !forced;",
      "          return [this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced),",
      "            ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];",
      "        }),",
      "        ...groupSessions.map(record => this.sessionRow(t, record, false))",
      "      ] : [])];"
    ].join("\n"),
    "group body rendering",
    fileLabel
  );

  return out;
}

export function patchSheetSideMainSource(source) {
  return replaceRequired(
    source,
    /\.when\(!narrow && agents\(\)\.length === 0, el =>/,
    ".when(!narrow && agents().length === 0 && this.agents.offlineSessionCount() === 0, el =>",
    "agents empty state guard",
    "sheet-side/main.js"
  );
}

export function patchMainLayout(layoutObj) {
  const cloned = structuredClone(layoutObj);
  let tabsUpdated = false;
  let agentsUpdated = false;
  let panelNode = null;
  let panelBodyNode = null;

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.id === "tabs" && node.content && typeof node.content === "object") {
      node.content.mod = "coco-tabs";
      tabsUpdated = true;
    }
    if (
      node.id === "agents" &&
      node.content &&
      typeof node.content === "object" &&
      (node.content.mod === "sheet-side" || node.content.mod === "coco-side")
    ) {
      node.content.mod = "coco-side";
      agentsUpdated = true;
    }
    if (node.id === "panel" && Array.isArray(node.children)) {
      panelNode = node;
    }
    if (node.id === "panel-body" && Array.isArray(node.children)) {
      panelBodyNode = node;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };

  visit(cloned);
  if (!tabsUpdated) throw new Error('Could not find "tabs" node in main layout');
  if (!agentsUpdated) throw new Error('Could not find "agents" sheet-side node in main layout');
  if (!panelNode || panelNode.type !== "column") {
    throw new Error('Could not find "panel" column node in main layout');
  }
  if (!panelBodyNode || panelBodyNode.type !== "stack" || !panelNode.children.includes(panelBodyNode)) {
    throw new Error('Could not find "panel-body" stack inside "panel" column');
  }

  if (!panelBodyNode.children.some((child) => child?.id === "coco")) {
    panelBodyNode.children.push({
      id: "coco",
      type: "block",
      content: {
        mod: "coco",
        props: {
          bare: true
        }
      }
    });
  }

  const panelTabsBlock = {
    id: "panel-tabs",
    type: "block",
    size: { px: 36 },
    content: {
      mod: "coco-panel",
      props: {
        stack: "panel-body",
        bare: true,
        panels: DEFAULT_PANELS.map((p) => ({ ...p }))
      }
    }
  };

  const existingTabsIdx = panelNode.children.findIndex((child) => child?.id === "panel-tabs");
  if (existingTabsIdx === -1) {
    panelNode.children.unshift(panelTabsBlock);
  } else {
    panelNode.children[existingTabsIdx] = panelTabsBlock;
  }

  return cloned;
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function readKeysFile(keysPath) {
  try {
    return JSON.parse(await fs.readFile(keysPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

export async function deploy({
  repoRoot,
  herdrHome,
  activate = true,
  toggleKey = process.env.COCO_TOGGLE_KEY,
  searchKey = process.env.COCO_SEARCH_KEY
} = {}) {
  const root = repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const targetHome = herdrHome || resolveHerdrHome();

  const cocoSrc = path.join(root, "mods", "coco");
  const cocoDest = path.join(targetHome, "mods", "coco");
  const panelSrc = path.join(root, "mods", "coco-panel");
  const panelDest = path.join(targetHome, "mods", "coco-panel");
  const sheetTabsSrc = path.join(targetHome, "mods", "sheet-tabs");
  const cocoTabsDest = path.join(targetHome, "mods", "coco-tabs");
  const sheetSideSrc = path.join(targetHome, "mods", "sheet-side");
  const cocoSideDest = path.join(targetHome, "mods", "coco-side");
  const mainLayoutPath = path.join(targetHome, "layouts", "main.json");
  const cocoLayoutPath = path.join(targetHome, "layouts", "main-coco.json");
  const keysPath = path.join(targetHome, "keys.json");

  // Read and patch all upstream inputs first so a schema/JSON mismatch never clobbers a working install.
  const patchedTabsMain = patchSheetTabsSource(
    await fs.readFile(path.join(sheetTabsSrc, "main.js"), "utf8")
  );
  const patchedSideAgents = patchSheetSideAgentsSource(
    await fs.readFile(path.join(sheetSideSrc, "agents.js"), "utf8")
  );
  const patchedSideMain = patchSheetSideMainSource(
    await fs.readFile(path.join(sheetSideSrc, "main.js"), "utf8")
  );
  const patchedLayout = patchMainLayout(
    JSON.parse(await fs.readFile(mainLayoutPath, "utf8"))
  );
  const keysPatch = patchKeysJson(await readKeysFile(keysPath), { toggleKey, searchKey });

  await copyDir(cocoSrc, cocoDest);
  await copyDir(panelSrc, panelDest);
  await copyDir(sheetTabsSrc, cocoTabsDest);
  await fs.writeFile(path.join(cocoTabsDest, "main.js"), patchedTabsMain, "utf8");

  await copyDir(sheetSideSrc, cocoSideDest);
  const cocoSideHelperDest = path.join(cocoSideDest, "coco");
  await fs.mkdir(cocoSideHelperDest, { recursive: true });
  for (const helperFile of ["sessions.js", "loader.js", "pinned-sessions.js", "fs-fallback.js"]) {
    await fs.copyFile(path.join(cocoSrc, helperFile), path.join(cocoSideHelperDest, helperFile));
  }
  await copyDir(path.join(cocoSrc, "parsers"), path.join(cocoSideHelperDest, "parsers"));
  await fs.writeFile(path.join(cocoSideDest, "agents.js"), patchedSideAgents, "utf8");
  await fs.writeFile(path.join(cocoSideDest, "main.js"), patchedSideMain, "utf8");

  await fs.writeFile(cocoLayoutPath, `${JSON.stringify(patchedLayout, null, 2)}\n`, "utf8");
  if (keysPatch.added) {
    await fs.writeFile(keysPath, `${JSON.stringify(keysPatch.keys, null, 2)}\n`, "utf8");
  }

  execFileSync("herdr-app", ["check", cocoDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", panelDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", cocoTabsDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", cocoSideDest], { stdio: "inherit" });

  if (activate) {
    execFileSync("herdr-app", ["do", "layout.switch", JSON.stringify({ name: "main-coco" })], {
      stdio: "inherit"
    });
  }

  return {
    cocoDest,
    panelDest,
    cocoTabsDest,
    cocoSideDest,
    cocoLayoutPath,
    keysPath,
    toggleKey: keysPatch.toggleKey,
    keyAdded: keysPatch.toggleAdded,
    keyConflict: keysPatch.conflict,
    searchKey: keysPatch.searchKey,
    searchKeyAdded: keysPatch.searchAdded,
    searchKeyConflict: keysPatch.searchConflict
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const result = await deploy();
  console.log(`Deployed Coco mod: ${result.cocoDest}`);
  console.log(`Deployed Side Panel tabs: ${result.panelDest}`);
  console.log(`Deployed Coco tab bar: ${result.cocoTabsDest}`);
  console.log(`Deployed layout: ${result.cocoLayoutPath}`);
  if (result.keyAdded) {
    console.log(`Added shortcut "${result.toggleKey}" -> ${TOGGLE_PANEL_ACTION} in ${result.keysPath}`);
  } else if (result.keyConflict) {
    console.log(`Skipped shortcut "${result.toggleKey}" (already bound in ${result.keyConflict})`);
  } else {
    console.log(`Shortcut "${result.toggleKey}" already configured in ${result.keysPath}`);
  }
  if (result.searchKeyAdded) {
    console.log(`Added shortcut "${result.searchKey}" -> ${SEARCH_THREAD_ACTION} in ${result.keysPath}`);
  } else if (result.searchKeyConflict) {
    console.log(`Skipped shortcut "${result.searchKey}" (already bound in ${result.searchKeyConflict})`);
  } else {
    console.log(`Shortcut "${result.searchKey}" already configured in ${result.keysPath}`);
  }
}
