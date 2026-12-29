import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PANELS, findNode, resolvePanelTabs } from "../mods/coco-panel/panels.js";

test("findNode locates nested layout nodes by id", () => {
  const tree = {
    id: "root",
    children: [
      { id: "sidebar" },
      { id: "panel", children: [{ id: "panel-tabs" }, { id: "panel-body", active: "coco" }] }
    ]
  };
  assert.equal(findNode(tree, "panel-body")?.active, "coco");
  assert.equal(findNode(tree, "missing"), null);
});

test("resolvePanelTabs filters to stack children, preserves order, and supports extra panels", () => {
  const stack = {
    id: "panel-body",
    active: "notes",
    children: [{ id: "files" }, { id: "coco" }, { id: "notes" }]
  };
  const configured = [
    ...DEFAULT_PANELS,
    { id: "notes", label: "Notes", icon: "mods/notes/icon.svg" },
    { id: "ghost", label: "Ghost", icon: "mods/ghost/icon.svg" }
  ];

  const { tabs, activeId } = resolvePanelTabs(configured, stack);
  assert.deepEqual(
    tabs.map((t) => t.id),
    ["files", "coco", "notes"]
  );
  assert.equal(activeId, "notes");
});

test("resolvePanelTabs falls back to default panels and first tab when active is unknown", () => {
  const stack = { id: "panel-body", active: "removed", children: [{ id: "files" }, { id: "changes" }, { id: "coco" }] };
  const { tabs, activeId } = resolvePanelTabs(null, stack);
  assert.deepEqual(
    tabs.map((t) => t.id),
    ["files", "changes", "coco"]
  );
  assert.equal(activeId, "files");
});
