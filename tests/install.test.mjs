import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { patchMainLayout, patchSheetTabsSource, resolveHerdrHome } from "../scripts/install.mjs";

test("resolveHerdrHome prefers HERDR_APP_HOME and falls back to ~/.config/herdr-app", () => {
  assert.equal(resolveHerdrHome({ HERDR_APP_HOME: "C:\\herdr\\data" }, "C:\\Users\\u"), "C:\\herdr\\data");
  assert.equal(resolveHerdrHome({}, "/home/u"), path.join("/home/u", ".config", "herdr-app"));
});

test("patchSheetTabsSource replaces Files/Changes buttons with always-visible single toggle and per-space tab memory", () => {
  const sample = [
    "function savedPanels() {",
    "  return {};",
    "}",
    "if (checking() || panels[space] === value) return;",
    'localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));',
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
  assert.equal(patched.includes("const panelIcons = enabled.length > 0;"), true);
  assert.equal(patched.includes('id("panel-toggle")'), true);
  assert.equal(patched.includes("savedLastPanels()"), true);
  assert.equal(patched.includes("if (checking()) return;"), true);
  assert.equal(patched.includes('svg("mods/coco-panel/panel.svg").size(15)'), true);
  assert.equal(patched.includes("const panelWidths = 32;"), true);
  assert.equal(patched.includes("const iconWidths = 32;"), true);
});

test("patchSheetTabsSource throws when required upstream anchors are missing", () => {
  assert.throws(() => patchSheetTabsSource("const x = 1;"), /savedPanels/);
});

test("patchMainLayout adds panel-tabs above panel-body and coco inside panel-body idempotently", () => {
  const layout = {
    id: "root",
    type: "row",
    children: [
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
  assert.equal(once.children[0].content.mod, "coco-tabs");
  const panel = once.children[1];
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
  assert.equal(twice.children[1].children.length, 2);
  assert.equal(twice.children[1].children[1].children.length, 3);
});

test("patchMainLayout throws when panel column or panel-body stack types/relationship are invalid", () => {
  assert.throws(
    () =>
      patchMainLayout({
        id: "root",
        children: [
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
          { id: "tabs", content: { mod: "sheet-tabs" } },
          { id: "panel", type: "column", children: [{ id: "panel-body", type: "column", children: [] }] }
        ]
      }),
    /"panel-body" stack inside "panel"/
  );
});
