export function parseScrollNavAction(keyEvent) {
  if (!keyEvent || typeof keyEvent !== "object") return null;
  const mods = keyEvent.modifiers || {};
  if (mods.control || mods.alt || mods.platform || mods.shift) {
    return null;
  }
  const raw = typeof keyEvent.key === "string" && keyEvent.key
    ? keyEvent.key
    : typeof keyEvent.keystroke === "string"
      ? keyEvent.keystroke
      : "";
  const normalized = raw.toLowerCase();
  if (normalized === "pageup" || normalized === "page_up") return "pageup";
  if (normalized === "pagedown" || normalized === "page_down") return "pagedown";
  if (normalized === "home") return "home";
  if (normalized === "end") return "end";
  return null;
}

export function computeScrollNavPlan(
  action,
  { offsetY, viewportHeight, contentHeight, pendingTargetTop = null, pageRatio = 0.85 } = {}
) {
  if (
    !Number.isFinite(offsetY) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(contentHeight) ||
    viewportHeight <= 0 ||
    contentHeight <= 0
  ) {
    return null;
  }
  const maxScroll = Math.max(0, contentHeight - viewportHeight);
  if (maxScroll <= 0) return null;

  const baseTop = Number.isFinite(pendingTargetTop)
    ? Math.max(0, Math.min(maxScroll, pendingTargetTop))
    : Math.max(0, Math.min(maxScroll, offsetY));
  const pageStep = Math.max(1, Math.round(viewportHeight * pageRatio));

  const maxAnchorY = Math.max(0, Math.floor(contentHeight) - 1);
  let targetTop;

  if (action === "home") {
    targetTop = 0;
  } else if (action === "end") {
    targetTop = maxScroll;
  } else if (action === "pageup") {
    targetTop = Math.max(0, Math.round(baseTop - pageStep));
  } else if (action === "pagedown") {
    targetTop = Math.min(maxScroll, Math.round(baseTop + pageStep));
  } else {
    return null;
  }

  const anchorY = targetTop > offsetY
    ? Math.min(maxAnchorY, Math.round(targetTop + viewportHeight - 1))
    : Math.max(0, Math.min(maxAnchorY, Math.round(targetTop)));

  return { targetTop, anchorY };
}
