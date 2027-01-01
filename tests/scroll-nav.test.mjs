import test from "node:test";
import assert from "node:assert/strict";
import { computeScrollNavPlan, parseScrollNavAction } from "../mods/coco/scroll-nav.js";

test("parseScrollNavAction accepts unmodified PgUp/PgDn/Home/End including Fn modifier", () => {
  assert.equal(parseScrollNavAction({ key: "pageup", keystroke: "pageup", modifiers: {} }), "pageup");
  assert.equal(parseScrollNavAction({ key: "pagedown", keystroke: "pagedown", modifiers: {} }), "pagedown");
  assert.equal(parseScrollNavAction({ key: "home", keystroke: "home", modifiers: {} }), "home");
  assert.equal(parseScrollNavAction({ key: "end", keystroke: "end", modifiers: {} }), "end");
  assert.equal(
    parseScrollNavAction({ key: "pageup", keystroke: "fn-pageup", modifiers: { function: true } }),
    "pageup"
  );
  assert.equal(
    parseScrollNavAction({ key: "home", keystroke: "fn-home", modifiers: { function: true } }),
    "home"
  );
});

test("parseScrollNavAction rejects modified chords and unrelated keys", () => {
  assert.equal(parseScrollNavAction({ key: "pageup", modifiers: { control: true } }), null);
  assert.equal(parseScrollNavAction({ key: "pagedown", modifiers: { shift: true } }), null);
  assert.equal(parseScrollNavAction({ key: "home", modifiers: { alt: true } }), null);
  assert.equal(parseScrollNavAction({ key: "end", modifiers: { platform: true } }), null);
  assert.equal(parseScrollNavAction({ key: "up", modifiers: {} }), null);
  assert.equal(parseScrollNavAction(null), null);
});

test("computeScrollNavPlan returns null when content fits viewport or measurements are invalid", () => {
  assert.equal(computeScrollNavPlan("pagedown", { offsetY: 0, viewportHeight: 400, contentHeight: 400 }), null);
  assert.equal(computeScrollNavPlan("home", { offsetY: 0, viewportHeight: 400, contentHeight: 200 }), null);
  assert.equal(computeScrollNavPlan("end", { offsetY: 0, viewportHeight: 0, contentHeight: 1000 }), null);
  assert.equal(computeScrollNavPlan("pageup", { offsetY: NaN, viewportHeight: 400, contentHeight: 1000 }), null);
});

test("computeScrollNavPlan pages through a single oversized message and reaches exact Home/End bounds", () => {
  const viewportHeight = 400;
  const contentHeight = 2000;

  // First PgDn from top (pageStep = 340) -> targetTop 340, anchorY at new viewport bottom 739
  const step1 = computeScrollNavPlan("pagedown", { offsetY: 0, viewportHeight, contentHeight });
  assert.deepEqual(step1, { targetTop: 340, anchorY: 739 });

  // Rapid second PgDn before layout updates offsetY (accumulates from pendingTargetTop = 340)
  const step2 = computeScrollNavPlan("pagedown", {
    offsetY: 0,
    viewportHeight,
    contentHeight,
    pendingTargetTop: step1.targetTop
  });
  assert.deepEqual(step2, { targetTop: 680, anchorY: 1079 });

  // Immediate direction reversal (PgUp before layout): targetTop is 340, still below offsetY=0,
  // so anchor must be at the target viewport bottom (739) to actually scroll down from 0 to 340.
  const back = computeScrollNavPlan("pageup", {
    offsetY: 0,
    viewportHeight,
    contentHeight,
    pendingTargetTop: step2.targetTop
  });
  assert.deepEqual(back, { targetTop: 340, anchorY: 739 });

  // Symmetric reversal from bottom: two rapid PgUps (1600 -> 1260 -> 920) then PgDn -> targetTop 1260,
  // still above offsetY=1600, so anchor must be at target viewport top (1260) to scroll up from 1600 to 1260.
  const up1 = computeScrollNavPlan("pageup", { offsetY: 1600, viewportHeight, contentHeight });
  assert.deepEqual(up1, { targetTop: 1260, anchorY: 1260 });
  const up2 = computeScrollNavPlan("pageup", {
    offsetY: 1600,
    viewportHeight,
    contentHeight,
    pendingTargetTop: up1.targetTop
  });
  assert.deepEqual(up2, { targetTop: 920, anchorY: 920 });
  const forward = computeScrollNavPlan("pagedown", {
    offsetY: 1600,
    viewportHeight,
    contentHeight,
    pendingTargetTop: up2.targetTop
  });
  assert.deepEqual(forward, { targetTop: 1260, anchorY: 1260 });

  // End jumps to maxScroll (1600) with anchorY inside natural bounds (1999)
  const end = computeScrollNavPlan("end", { offsetY: 0, viewportHeight, contentHeight });
  assert.deepEqual(end, { targetTop: 1600, anchorY: 1999 });

  // Home jumps to top (0)
  const home = computeScrollNavPlan("home", { offsetY: 1600, viewportHeight, contentHeight });
  assert.deepEqual(home, { targetTop: 0, anchorY: 0 });
});

test("computeScrollNavPlan clamps PgUp at 0 and PgDn at maxScroll", () => {
  const up = computeScrollNavPlan("pageup", { offsetY: 100, viewportHeight: 400, contentHeight: 1200 });
  assert.deepEqual(up, { targetTop: 0, anchorY: 0 });

  const down = computeScrollNavPlan("pagedown", { offsetY: 700, viewportHeight: 400, contentHeight: 1200 });
  assert.deepEqual(down, { targetTop: 800, anchorY: 1199 });
});
