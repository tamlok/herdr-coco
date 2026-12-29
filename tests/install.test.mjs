import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { patchMainLayout, patchSheetTabsSource, resolveHerdrHome } from "../scripts/install.mjs";

test("resolveHerdrHome prefers HERDR_APP_HOME and falls back to ~/.config/herdr-app", () => {
  assert.equal(resolveHerdrHome({ HERDR_APP_HOME: "C:\\herdr\\data" }, "C:\\Users\\u"), "C:\\herdr\\data");
  assert.equal(resolveHerdrHome({}, "/home/u"), path.join("/home/u", ".config", "herdr-app"));
});

test("patchSheetTabsSource adds icon-only Coco button and rewrites sheet-tabs asset refs", () => {
  const sample = [
    'const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`);',
    'openOverlay({ mod: "sheet-tabs", kind: "popup" });',
    'const enabled = shared("workspace.panels") ?? ["files", "changes"];',
    'const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);',
    'const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;',
    '.when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))',
    '.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))'
  ].join("\n");

  const patched = patchSheetTabsSource(sample);
  assert.equal(patched.includes("mods/sheet-tabs/"), false);
  assert.equal(patched.includes("mods/coco-tabs/foot-"), true);
  assert.equal(patched.includes('mod: "coco-tabs"'), true);
  assert.equal(patched.includes('basePanels.includes("coco")'), true);
  assert.equal(patched.includes('id("panel-coco")'), true);
  assert.equal(patched.includes('svg("mods/coco/icon.svg").size(14)'), true);
  assert.equal(patched.includes('this.choosePanel(space, cocoOn ? null : "coco", cx)'), true);
});

test("patchMainLayout switches tabs to coco-tabs and adds coco block to panel-body idempotently", () => {
  const layout = {
    id: "root",
    type: "row",
    children: [
      { id: "tabs", type: "block", content: { mod: "sheet-tabs" } },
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
  };

  const once = patchMainLayout(layout);
  assert.equal(once.children[0].content.mod, "coco-tabs");
  assert.equal(once.children[1].children.length, 3);
  assert.deepEqual(once.children[1].children[2], {
    id: "coco",
    type: "block",
    content: { mod: "coco", props: { bare: true } }
  });

  const twice = patchMainLayout(once);
  assert.equal(twice.children[1].children.length, 3);
});
