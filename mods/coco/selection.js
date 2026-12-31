const MENU_ROW_HEIGHT = 28;
const MENU_PADDING = 6;
const MENU_WIDTH = 196;

export function buildMessageViewId(msg, idx) {
  const prefix = msg?.role === "user" ? "coco-user" : "coco-md";
  return `${prefix}-${idx}-${msg?.id ?? ""}`;
}

export function formatPlainTextHtml(text) {
  const escaped = String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replace(/\r?\n/g, "<br>");
  return `<span>${escaped}</span>`;
}

export function extractMarkdownSelection(sourceText, range) {
  if (typeof sourceText !== "string" || !range || typeof range !== "object") {
    return null;
  }
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    return null;
  }
  if (start < 0 || end <= start || end > sourceText.length) {
    return null;
  }
  const slice = sourceText.slice(start, end);
  return slice.trim().length > 0 ? slice : null;
}

export function buildSelectionState({ viewId, selection, isMarkdown = false, sourceText = null } = {}) {
  if (!viewId || !selection || typeof selection.text !== "string") {
    return null;
  }
  if (selection.text.trim().length === 0) {
    return null;
  }
  const markdownText = isMarkdown ? extractMarkdownSelection(sourceText, selection.range) : null;
  return {
    viewId,
    text: selection.text,
    markdownText,
    sourceText: typeof sourceText === "string" ? sourceText : null
  };
}

export function updateSelectionState(current, { viewId, selection, isMarkdown = false, sourceText = null } = {}) {
  const next = buildSelectionState({ viewId, selection, isMarkdown, sourceText });
  if (next) return next;
  if (current && current.viewId === viewId) {
    return null;
  }
  return current || null;
}

export function reconcileSelectionWithThread(selectionState, thread) {
  if (!selectionState) return null;
  const messages = thread?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx];
    if (buildMessageViewId(msg, idx) !== selectionState.viewId) continue;
    if (typeof msg?.text !== "string") return null;
    if (selectionState.sourceText !== null && msg.text !== selectionState.sourceText) {
      return null;
    }
    return selectionState;
  }
  return null;
}

export function buildThreadContextMenuItems(selectionState) {
  if (!selectionState || typeof selectionState.text !== "string" || selectionState.text.trim().length === 0) {
    return [];
  }
  const items = [
    { id: "copy", label: "Copy", text: selectionState.text }
  ];
  if (typeof selectionState.markdownText === "string" && selectionState.markdownText.trim().length > 0) {
    items.push({ id: "copy-markdown", label: "Copy as Markdown", text: selectionState.markdownText });
  }
  return items;
}

export function getContextMenuDimensions(itemCount) {
  const count = Number.isInteger(itemCount) && itemCount > 0 ? itemCount : 0;
  return {
    width: MENU_WIDTH,
    height: count > 0 ? MENU_PADDING * 2 + count * MENU_ROW_HEIGHT + 2 : 0
  };
}

export function formatBubbleMarkdown(msg, toolChips = []) {
  if (typeof msg?.text === "string" && msg.text.length > 0) {
    return msg.text;
  }
  if (Array.isArray(toolChips) && toolChips.length > 0) {
    const list = toolChips.map((chip) => `- \`${chip}\``).join("\n");
    return `Working with tools…\n\n${list}`;
  }
  return "";
}

export function buildHeaderMenuItems({ loading = false } = {}) {
  return [
    { id: "refresh", label: loading ? "Refresh…" : "Refresh", action: "refresh" },
    { id: "copy-log", label: "Copy log", action: "copy-log" }
  ];
}
