import test from "node:test";
import assert from "node:assert/strict";
import {
  findTextMatchRanges,
  findThreadMatches,
  formatSearchCount,
  reconcileSearchIndex,
  stepSearchIndex,
  withAlphaHex
} from "../mods/coco/search.js";

test("findTextMatchRanges performs case-insensitive literal non-overlapping search", () => {
  assert.deepEqual(findTextMatchRanges("Hello world", ""), []);
  assert.deepEqual(findTextMatchRanges("Hello world", "   "), []);
  assert.deepEqual(findTextMatchRanges(null, "hello"), []);
  assert.deepEqual(findTextMatchRanges("aaa", "aa"), [{ start: 0, end: 2 }]);
  assert.deepEqual(findTextMatchRanges("Foo [bar] foo [BAR]", "[bar]"), [
    { start: 4, end: 9 },
    { start: 14, end: 19 }
  ]);
});

test("findTextMatchRanges preserves original UTF-16 offsets when case folding changes string length", () => {
  // U+0130 (İ) lowercases to "i\u0307" (2 UTF-16 code units vs 1 in source)
  const text = "\u0130stanbul search target";
  const ranges = findTextMatchRanges(text, "search");
  assert.equal(ranges.length, 1);
  assert.equal(text.slice(ranges[0].start, ranges[0].end), "search");
});

test("findTextMatchRanges matches context-sensitive Unicode casing (Greek final sigma)", () => {
  const text = "Prefix ΟΣ suffix";
  const ranges = findTextMatchRanges(text, "ΟΣ");
  assert.equal(ranges.length, 1);
  assert.equal(text.slice(ranges[0].start, ranges[0].end), "ΟΣ");

  // Substring queries where final sigma context differs between haystack and needle
  const sigmaInFinal = findTextMatchRanges("ΟΣ", "Σ");
  assert.equal(sigmaInFinal.length, 1);
  assert.equal("ΟΣ".slice(sigmaInFinal[0].start, sigmaInFinal[0].end), "Σ");

  const finalInMedial = findTextMatchRanges("ΟΣΑ", "ΟΣ");
  assert.equal(finalInMedial.length, 1);
  assert.equal("ΟΣΑ".slice(finalInMedial[0].start, finalInMedial[0].end), "ΟΣ");

  // Combined with length-changing dotted I before Greek sigma
  const mixed = "\u0130stanbul ΟΣΑ";
  const mixedRanges = findTextMatchRanges(mixed, "ΟΣ");
  assert.equal(mixedRanges.length, 1);
  assert.equal(mixed.slice(mixedRanges[0].start, mixedRanges[0].end), "ΟΣ");

  const mixedFinal = "\u0130stanbul ΟΣ";
  const mixedSigma = findTextMatchRanges(mixedFinal, "Σ");
  assert.equal(mixedSigma.length, 1);
  assert.equal(mixedFinal.slice(mixedSigma[0].start, mixedSigma[0].end), "Σ");
});

test("findThreadMatches indexes text and summarized tool chips in order", () => {
  const thread = {
    id: "t1",
    messages: [
      { id: "m1", role: "user", text: "Check search button and Search overlay" },
      { id: "m2", role: "assistant", text: "Updated header", tools: ["web_search", "read", "web_search"] },
      { id: "m3", role: "assistant", text: "No hits here", tools: ["edit"] }
    ]
  };

  const res = findThreadMatches(thread, "search");
  assert.equal(res.trimmedQuery, "search");
  assert.equal(res.matches.length, 3);

  assert.deepEqual(res.matches[0], {
    globalIndex: 0,
    messageIndex: 0,
    messageId: "m1",
    localIndex: 0,
    source: "text",
    start: 6,
    end: 12,
    toolIndex: -1
  });
  assert.deepEqual(res.matches[1], {
    globalIndex: 1,
    messageIndex: 0,
    messageId: "m1",
    localIndex: 1,
    source: "text",
    start: 24,
    end: 30,
    toolIndex: -1
  });
  assert.deepEqual(res.matches[2], {
    globalIndex: 2,
    messageIndex: 1,
    messageId: "m2",
    localIndex: 0,
    source: "tool",
    start: -1,
    end: -1,
    toolIndex: 0
  });

  assert.equal(res.matchesByMessageIndex.has(0), true);
  assert.equal(res.matchesByMessageIndex.get(0).textRanges.length, 2);
  assert.equal(res.matchesByMessageIndex.get(1).matchedToolIndices.has(0), true);
  assert.equal(res.matchesByMessageIndex.has(2), false);
});

test("reconcileSearchIndex and stepSearchIndex clamp and wrap correctly", () => {
  assert.equal(reconcileSearchIndex(0, 0), -1);
  assert.equal(reconcileSearchIndex(-1, 3), 0);
  assert.equal(reconcileSearchIndex(5, 3), 2);
  assert.equal(reconcileSearchIndex(1, 3), 1);

  assert.equal(stepSearchIndex(0, 0, 1), -1);
  assert.equal(stepSearchIndex(-1, 3, 1), 0);
  assert.equal(stepSearchIndex(-1, 3, -1), 2);
  assert.equal(stepSearchIndex(2, 3, 1), 0);
  assert.equal(stepSearchIndex(0, 3, -1), 2);
});

test("formatSearchCount formats empty, zero, and 1-based match counts", () => {
  assert.equal(formatSearchCount(-1, 0, false), "");
  assert.equal(formatSearchCount(-1, 0, true), "0/0");
  assert.equal(formatSearchCount(0, 4, true), "1/4");
  assert.equal(formatSearchCount(3, 4, true), "4/4");
});

test("withAlphaHex expands shorthand and applies alpha to hex colors", () => {
  assert.equal(withAlphaHex("#abc", "33"), "#aabbcc33");
  assert.equal(withAlphaHex("#112233", "77"), "#11223377");
  assert.equal(withAlphaHex("#112233ff", "44"), "#11223344");
  assert.equal(withAlphaHex("invalid", "33"), "invalid");
});
