export const DEFAULT_PANELS = Object.freeze([
  Object.freeze({ id: "files", label: "Files", icon: "mods/files/file.svg" }),
  Object.freeze({ id: "changes", label: "Changes", icon: "mods/changes/changes.svg" }),
  Object.freeze({ id: "coco", label: "Coco", icon: "mods/coco/icon.svg" })
]);

export function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findNode(child, id);
      if (found) return found;
    }
  }
  return null;
}

export function resolvePanelTabs(configuredPanels, stackNode) {
  const source =
    Array.isArray(configuredPanels) && configuredPanels.length > 0
      ? configuredPanels
      : DEFAULT_PANELS;

  const stackIds = Array.isArray(stackNode?.children)
    ? new Set(stackNode.children.map((child) => child?.id).filter(Boolean))
    : null;

  const tabs = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
    if (stackIds && stackIds.size > 0 && !stackIds.has(item.id)) continue;
    seen.add(item.id);
    tabs.push({
      id: item.id,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : item.id,
      icon: typeof item.icon === "string" && item.icon.trim() ? item.icon.trim() : null
    });
  }

  const activeId =
    typeof stackNode?.active === "string" && tabs.some((tab) => tab.id === stackNode.active)
      ? stackNode.active
      : tabs[0]?.id || null;

  return { tabs, activeId };
}
