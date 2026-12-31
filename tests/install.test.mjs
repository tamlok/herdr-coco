import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SEARCH_THREAD_ACTION,
  TOGGLE_PANEL_ACTION,
  detectHerdrPrefix,
  patchKeysJson,
  patchMainLayout,
  patchSheetSideAgentsSource,
  patchSheetSideMainSource,
  patchSheetTabsSource,
  resolveHerdrHome
} from "../scripts/install.mjs";

test("resolveHerdrHome prefers HERDR_APP_HOME and falls back to ~/.config/herdr-app", () => {
  assert.equal(resolveHerdrHome({ HERDR_APP_HOME: "C:\\herdr\\data" }, "C:\\Users\\u"), "C:\\herdr\\data");
  assert.equal(resolveHerdrHome({}, "/home/u"), path.join("/home/u", ".config", "herdr-app"));
});

test("detectHerdrPrefix detects Herdr prefix from terminal passthrough, sidebar/help chords, or fallback", () => {
  assert.equal(
    detectHerdrPrefix({
      terminal: { "ctrl-b ctrl-b": "terminal.send_key:ctrl-b" },
      global: { "ctrl-g b": "layout.toggle:sidebar" }
    }),
    "ctrl-b"
  );
  assert.equal(
    detectHerdrPrefix({ global: { "ctrl-g t": "tab.new", "ctrl-g n": "tab.next", "ctrl-a b": "layout.toggle:sidebar" } }),
    "ctrl-a"
  );
  assert.equal(
    detectHerdrPrefix({ global: { "ctrl-g t": "tab.new", "ctrl-g n": "tab.next", "ctrl-a ?": "app.help" } }),
    "ctrl-a"
  );
  assert.equal(detectHerdrPrefix({ global: { "ctrl-b t": "tab.new", "ctrl-b n": "tab.next" } }), "ctrl-b");
  assert.equal(detectHerdrPrefix({ global: {} }), "ctrl-g");
});

test("patchKeysJson binds prefix+r and ctrl-f in layout:main-coco and respects global/layout conflicts", () => {
  const fresh = patchKeysJson({ global: { "ctrl-g b": "layout.toggle:sidebar" } });
  assert.equal(fresh.added, true);
  assert.equal(fresh.toggleAdded, true);
  assert.equal(fresh.searchAdded, true);
  assert.equal(fresh.toggleKey, "ctrl-g r");
  assert.equal(fresh.searchKey, "ctrl-f");
  assert.equal(fresh.keys["layout:main-coco"]["ctrl-g r"], TOGGLE_PANEL_ACTION);
  assert.equal(fresh.keys["layout:main-coco"]["ctrl-f"], SEARCH_THREAD_ACTION);

  // Idempotent when both are already bound
  const again = patchKeysJson(fresh.keys);
  assert.equal(again.added, false);
  assert.equal(again.toggleAdded, false);
  assert.equal(again.searchAdded, false);
  assert.equal(again.conflict, null);
  assert.equal(again.searchConflict, null);

  // Mixed outcome: toggle already configured, search newly added
  const mixed = patchKeysJson({
    global: { "ctrl-g b": "layout.toggle:sidebar" },
    "layout:main-coco": { "ctrl-g r": TOGGLE_PANEL_ACTION }
  });
  assert.equal(mixed.added, true);
  assert.equal(mixed.toggleAdded, false);
  assert.equal(mixed.conflict, null);
  assert.equal(mixed.searchAdded, true);
  assert.equal(mixed.searchConflict, null);
  assert.equal(mixed.keys["layout:main-coco"]["ctrl-f"], SEARCH_THREAD_ACTION);

  // Does not overwrite existing global bindings by default
  const globalConflict = patchKeysJson({
    global: { "ctrl-g b": "layout.toggle:sidebar", "ctrl-g r": "tab.rename", "ctrl-f": "terminal.search" }
  });
  assert.equal(globalConflict.added, false);
  assert.equal(globalConflict.toggleAdded, false);
  assert.equal(globalConflict.searchAdded, false);
  assert.equal(globalConflict.conflict, "global");
  assert.equal(globalConflict.searchConflict, "global");
  assert.equal(globalConflict.keys["layout:main-coco"], undefined);

  // Preserves existing layout:main-coco bindings to different actions
  const layoutConflict = patchKeysJson({
    global: { "ctrl-g b": "layout.toggle:sidebar" },
    "layout:main-coco": { "ctrl-g r": "pane.rename", "ctrl-f": "other.search" }
  });
  assert.equal(layoutConflict.added, false);
  assert.equal(layoutConflict.conflict, "layout:main-coco");
  assert.equal(layoutConflict.searchConflict, "layout:main-coco");
  assert.equal(layoutConflict.keys["layout:main-coco"]["ctrl-g r"], "pane.rename");
  assert.equal(layoutConflict.keys["layout:main-coco"]["ctrl-f"], "other.search");

  // Explicit override keys bind under layout:main-coco even if occupied in global
  const custom = patchKeysJson(
    { global: { "ctrl-g b": "layout.toggle:sidebar", "ctrl-shift-r": "tab.rename", "alt-f": "other.find" } },
    { toggleKey: "ctrl-shift-r", searchKey: "alt-f" }
  );
  assert.equal(custom.added, true);
  assert.equal(custom.toggleAdded, true);
  assert.equal(custom.searchAdded, true);
  assert.equal(custom.toggleKey, "ctrl-shift-r");
  assert.equal(custom.searchKey, "alt-f");
  assert.equal(custom.keys["layout:main-coco"]["ctrl-shift-r"], TOGGLE_PANEL_ACTION);
  assert.equal(custom.keys["layout:main-coco"]["alt-f"], SEARCH_THREAD_ACTION);
  assert.equal(custom.keys.global["ctrl-shift-r"], "tab.rename");
  assert.equal(custom.keys.global["alt-f"], "other.find");

  // Rejects malformed non-object layout:main-coco section instead of overwriting it
  assert.throws(
    () => patchKeysJson({ global: {}, "layout:main-coco": ["bad"] }),
    /layout:main-coco.*JSON object/
  );
});

test("patchSheetTabsSource wires toggleCurrentPanel for both button click and nextCommand", () => {
  const sample = [
    'import { spaces, panes, checking, run, layout } from "herdr";',
    "function savedPanels() {",
    "  return {};",
    "}",
    "this.edges = { left: [], right: [] };",
    "if (checking() || panels[space] === value) return;",
    'localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));',
    "choosePanel(space, value, cx) {",
    "  if (space) this.savePanel(space.id, value);",
    "  this.showPanel(value, cx);",
    "}",
    'const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`);',
    'openOverlay({ mod: "sheet-tabs", kind: "popup" });',
    'const enabled = shared("workspace.panels") ?? ["files", "changes"];',
    'const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);',
    'const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;',
    "const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;",
    '        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))',
    '        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))'
  ].join("\n");

  const patched = patchSheetTabsSource(sample);
  assert.equal(patched.includes("mods/sheet-tabs/"), false);
  assert.equal(patched.includes("mods/coco-tabs/foot-"), true);
  assert.equal(patched.includes('mod: "coco-tabs"'), true);
  assert.equal(patched.includes("nextCommand"), true);
  assert.equal(patched.includes('cmd === "toggle_panel"'), true);
  assert.equal(patched.includes("toggleCurrentPanel(cx)"), true);
  assert.equal(patched.includes('panelButton("files"'), false);
  assert.equal(patched.includes('panelButton("changes"'), false);
  assert.equal(patched.includes("const panelIcons = enabled.length > 0;"), true);
  assert.equal(patched.includes('id("panel-toggle")'), true);
  assert.equal(patched.includes("savedLastPanels()"), true);
  assert.equal(patched.includes("if (checking()) return;"), true);
  assert.equal(patched.includes('svg("mods/coco-panel/panel.svg").size(15)'), true);
  assert.equal(patched.includes("const panelWidths = 32;"), true);
  assert.equal(patched.includes("const iconWidths = 32;"), true);
});

test("patchSheetTabsSource throws when required upstream anchors are missing", () => {
  assert.throws(() => patchSheetTabsSource("const x = 1;"), /herdr import/);
});

test("patchSheetSideAgentsSource and patchSheetSideMainSource wire pinned session recovery", () => {
  const sampleAgents = [
    'import { agents, terminals, panes, focused, spaces, hc, run, shared, setAgentOrder, window, layoutOptions } from "herdr";',
    "export class AgentList {",
    "  constructor(cx, persist) {",
    "    this.restoringPins = new Set();",
    "  }",
    "  writePin(address, pinned, cx) {",
    "    const request = { pinned, accepted: false, visible: true };",
    "  }",
    "  rows(t, rail) {",
    "    const listed = new Map(list.map(a => [a.address, a.status]));",
    '    if (rail) return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)',
    "      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))",
    '      .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))',
    "      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))",
    "      .child(mark(t, a.status, true))));",
    '    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];',
    "    return groups.flatMap(({ id, label, members, state }) => {",
    "      const header = h_flex().when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))));",
    "      return [header, ...(open ? members.flatMap(({ agent: a }) => {",
    "        const kids = helpers.get(a.address);",
    '        const forced = kids.some(k => k.status === "blocked");',
    "        // Until the person chooses, the layout's option decides; a helper that needs you always shows.",
    '        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;',
    "        return [this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced),",
    "          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];",
    "      }) : [])];",
    "    });",
    "  }",
    "}"
  ].join("\n");

  const patchedAgents = patchSheetSideAgentsSource(sampleAgents);
  assert.match(patchedAgents, /from "\.\/coco\/pinned-sessions\.js"/);
  assert.match(patchedAgents, /this\.syncPinnedSessions\(list, all, paneList, spaceList\)/);
  assert.match(patchedAgents, /this\.sessionRow\(t, record, false\)/);
  assert.match(patchedAgents, /this\.sessionRow\(t, record, true\)/);
  assert.match(patchedAgents, /run\("tab\.new", args\)/);
  assert.match(patchedAgents, /typeof this\.cx\?\.sleep === "function" \? \(ms\) => this\.cx\.sleep\(ms\) : null/);
  assert.doesNotMatch(patchedAgents, /getSleep:.*timer\.after/);
  assert.throws(() => patchSheetSideAgentsSource("const x = 1;"), /sheet-side\/agents\.js/);

  const sampleMain = '.when(!narrow && agents().length === 0, el => el.child("empty"))';
  const patchedMain = patchSheetSideMainSource(sampleMain);
  assert.match(patchedMain, /this\.agents\.offlineSessionCount\(\) === 0/);
  assert.throws(() => patchSheetSideMainSource("const x = 1;"), /sheet-side\/main\.js/);
});

test("patchMainLayout rewires tabs and agents block only, adds panel-tabs and coco idempotently", () => {
  const layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "sidebar",
        type: "column",
        children: [
          { id: "sidebar-top", type: "block", content: { mod: "sheet-side", props: { part: "top" } } },
          { id: "spaces", type: "block", content: { mod: "sheet-side", props: { part: "spaces" } } },
          { id: "agents", type: "block", content: { mod: "sheet-side", props: { part: "agents" } } },
          { id: "sidebar-footer", type: "block", content: { mod: "sheet-side", props: { part: "foot" } } }
        ]
      },
      { id: "tabs", type: "block", content: { mod: "sheet-tabs" } },
      {
        id: "panel",
        type: "column",
        hidden: true,
        children: [
          {
            id: "panel-body",
            type: "stack",
            active: "files",
            children: [
              { id: "files", type: "block", content: { mod: "files", props: { bare: true } } },
              { id: "changes", type: "block", content: { mod: "changes", props: { bare: true } } }
            ]
          }
        ]
      }
    ]
  };

  const once = patchMainLayout(layout);
  const sidebar = once.children[0];
  assert.equal(sidebar.children[0].content.mod, "sheet-side");
  assert.equal(sidebar.children[1].content.mod, "sheet-side");
  assert.equal(sidebar.children[2].content.mod, "coco-side");
  assert.equal(sidebar.children[3].content.mod, "sheet-side");
  assert.equal(once.children[1].content.mod, "coco-tabs");

  const panel = once.children[2];
  assert.equal(panel.children.length, 2);
  assert.equal(panel.children[0].id, "panel-tabs");
  assert.equal(panel.children[0].content.mod, "coco-panel");
  assert.deepEqual(
    panel.children[0].content.props.panels.map((p) => p.id),
    ["files", "changes", "coco"]
  );
  assert.equal(panel.children[1].id, "panel-body");
  assert.equal(panel.children[1].children.length, 3);
  assert.deepEqual(panel.children[1].children[2], {
    id: "coco",
    type: "block",
    content: { mod: "coco", props: { bare: true } }
  });

  const twice = patchMainLayout(once);
  assert.equal(twice.children[0].children[2].content.mod, "coco-side");
  assert.equal(twice.children[2].children.length, 2);
  assert.equal(twice.children[2].children[1].children.length, 3);
});

test("patchMainLayout throws when required nodes or types are missing/invalid", () => {
  assert.throws(
    () =>
      patchMainLayout({
        id: "root",
        children: [
          { id: "tabs", content: { mod: "sheet-tabs" } },
          { id: "panel", type: "column", children: [{ id: "panel-body", type: "stack", children: [] }] }
        ]
      }),
    /"agents" sheet-side/
  );
  assert.throws(
    () =>
      patchMainLayout({
        id: "root",
        children: [
          { id: "agents", content: { mod: "sheet-side", props: { part: "agents" } } },
          { id: "tabs", content: { mod: "sheet-tabs" } },
          { id: "panel", type: "row", children: [{ id: "panel-body", type: "stack", children: [] }] }
        ]
      }),
    /"panel" column/
  );
  assert.throws(
    () =>
      patchMainLayout({
        id: "root",
        children: [
          { id: "agents", content: { mod: "sheet-side", props: { part: "agents" } } },
          { id: "tabs", content: { mod: "sheet-tabs" } },
          { id: "panel", type: "column", children: [{ id: "panel-body", type: "column", children: [] }] }
        ]
      }),
    /"panel-body" stack inside "panel"/
  );
});
