import test from "node:test";
import assert from "node:assert/strict";
import {
  buildHeaderMenuItems,
  buildMessageViewId,
  buildThreadContextMenuItems,
  extractMarkdownSelection,
  formatBubbleMarkdown,
  formatPlainTextHtml,
  getContextMenuDimensions,
  reconcileSelectionWithThread,
  updateSelectionState
} from "../mods/coco/selection.js";

test("formatPlainTextHtml escapes HTML entities and preserves newlines", () => {
  assert.equal(
    formatPlainTextHtml('Check <script> & "quotes" \'here\'\nline 2\r\nline 3'),
    "<span>Check &lt;script&gt; &amp; &quot;quotes&quot; &#39;here&#39;<br>line 2<br>line 3</span>"
  );
  assert.equal(formatPlainTextHtml(""), "<span></span>");
});

test("extractMarkdownSelection slices valid UTF-16 range and rejects invalid or unmappable ranges", () => {
  const md = "Hello **world** and `code`";
  assert.equal(extractMarkdownSelection(md, { start: 6, end: 15 }), "**world**");
  assert.equal(extractMarkdownSelection(md, null), null);
  assert.equal(extractMarkdownSelection(md, { start: 10, end: 10 }), null);
  assert.equal(extractMarkdownSelection(md, { start: -1, end: 5 }), null);
  assert.equal(extractMarkdownSelection(md, { start: 0, end: md.length + 1 }), null);
  assert.equal(extractMarkdownSelection("   \n\t ", { start: 0, end: 5 }), null);
});

test("updateSelectionState sets selection and only clears matching viewId", () => {
  let state = null;
  state = updateSelectionState(state, {
    viewId: "coco-md-1-m1",
    selection: { text: "world", range: { start: 6, end: 15 } },
    isMarkdown: true,
    sourceText: "Hello **world**"
  });
  assert.deepEqual(state, {
    viewId: "coco-md-1-m1",
    text: "world",
    markdownText: "**world**",
    sourceText: "Hello **world**"
  });

  // Clearing an unrelated view does not wipe the active selection.
  const preserved = updateSelectionState(state, {
    viewId: "coco-md-0-m0",
    selection: null,
    isMarkdown: true,
    sourceText: "Old"
  });
  assert.deepEqual(preserved, state);

  // Clearing the active view wipes it.
  const cleared = updateSelectionState(preserved, {
    viewId: "coco-md-1-m1",
    selection: null,
    isMarkdown: true,
    sourceText: "Hello **world**"
  });
  assert.equal(cleared, null);
});

test("buildThreadContextMenuItems returns empty for no selection, Copy for plain/unmappable, and adds Copy as Markdown for md source", () => {
  assert.deepEqual(buildThreadContextMenuItems(null), []);
  assert.deepEqual(buildThreadContextMenuItems({ viewId: "v1", text: "   ", markdownText: null }), []);

  // Plain/HTML user message selection: Copy only.
  const userSel = updateSelectionState(null, {
    viewId: "coco-user-0-u1",
    selection: { text: "**not markdown**" },
    isMarkdown: false,
    sourceText: "**not markdown**"
  });
  assert.deepEqual(buildThreadContextMenuItems(userSel), [
    { id: "copy", label: "Copy", text: "**not markdown**" }
  ]);

  // Markdown assistant message with valid range: Copy + Copy as Markdown.
  const mdSel = updateSelectionState(null, {
    viewId: "coco-md-1-a1",
    selection: { text: "bold text", range: { start: 0, end: 13 } },
    isMarkdown: true,
    sourceText: "**bold text** rest"
  });
  assert.deepEqual(buildThreadContextMenuItems(mdSel), [
    { id: "copy", label: "Copy", text: "bold text" },
    { id: "copy-markdown", label: "Copy as Markdown", text: "**bold text**" }
  ]);

  // Markdown assistant message where range is absent: Copy only.
  const mdNoRange = updateSelectionState(null, {
    viewId: "coco-md-1-a1",
    selection: { text: "bold text" },
    isMarkdown: true,
    sourceText: "**bold text** rest"
  });
  assert.deepEqual(buildThreadContextMenuItems(mdNoRange), [
    { id: "copy", label: "Copy", text: "bold text" }
  ]);
});

test("reconcileSelectionWithThread preserves selection across unrelated appends and invalidates when message disappears or changes", () => {
  const msg0 = { id: "m0", role: "user", text: "hi" };
  const msg1 = { id: "m1", role: "assistant", text: "Hello **world**" };
  const viewId = buildMessageViewId(msg1, 1);
  const sel = updateSelectionState(null, {
    viewId,
    selection: { text: "world", range: { start: 6, end: 15 } },
    isMarkdown: true,
    sourceText: msg1.text
  });

  // Unrelated message appended to same thread: selection stays valid.
  assert.deepEqual(
    reconcileSelectionWithThread(sel, { id: "t1", messages: [msg0, msg1, { id: "m2", role: "user", text: "next" }] }),
    sel
  );

  // Originating message text changed (e.g. streaming update or edit): selection invalidated.
  assert.equal(
    reconcileSelectionWithThread(sel, { id: "t1", messages: [msg0, { ...msg1, text: "Hello **world**!" }] }),
    null
  );

  // Branch switch replaced message at index 1 with a different message id: selection invalidated.
  assert.equal(
    reconcileSelectionWithThread(sel, { id: "t1", messages: [msg0, { id: "m1-alt", role: "assistant", text: "Other branch" }] }),
    null
  );

  // Thread cleared: selection invalidated.
  assert.equal(reconcileSelectionWithThread(sel, null), null);
});


test("formatBubbleMarkdown returns raw markdown for text bubbles and markdown fallback for tool-only bubbles", () => {
  const md = "Here is **bold** and:\n```js\nconsole.log(1);\n```";
  assert.equal(formatBubbleMarkdown({ role: "assistant", text: md }, ["read x2"]), md);
  assert.equal(formatBubbleMarkdown({ role: "user", text: "plain **text**" }, []), "plain **text**");
  assert.equal(
    formatBubbleMarkdown({ role: "assistant", text: "" }, ["read x2", "edit"]),
    "Working with tools…\n\n- `read x2`\n- `edit`"
  );
  assert.equal(formatBubbleMarkdown({ role: "assistant", text: "" }, []), "");
});
test("getContextMenuDimensions scales height with item count", () => {
  assert.deepEqual(getContextMenuDimensions(0), { width: 196, height: 0 });
  assert.deepEqual(getContextMenuDimensions(1), { width: 196, height: 42 });
  assert.deepEqual(getContextMenuDimensions(2), { width: 196, height: 70 });
});

test("buildHeaderMenuItems includes Refresh and Copy log actions", () => {
  assert.deepEqual(buildHeaderMenuItems({ loading: false }), [
    { id: "refresh", label: "Refresh", action: "refresh" },
    { id: "copy-log", label: "Copy log", action: "copy-log" }
  ]);
  assert.deepEqual(buildHeaderMenuItems({ loading: true }), [
    { id: "refresh", label: "Refresh…", action: "refresh" },
    { id: "copy-log", label: "Copy log", action: "copy-log" }
  ]);
});
