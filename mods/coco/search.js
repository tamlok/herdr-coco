import { summarizeTools } from "./sessions.js";

const EMPTY_SEARCH_RESULT = Object.freeze({
  query: "",
  trimmedQuery: "",
  matches: Object.freeze([]),
  matchesByMessageIndex: new Map()
});

function normalizeCaseFold(str) {
  return str.toLowerCase().replaceAll("\u03c2", "\u03c3");
}

function buildCaseFoldIndex(text) {
  const fullFolded = normalizeCaseFold(text);
  if (fullFolded.length === text.length) {
    return { folded: fullFolded, startMap: null, endMap: null };
  }
  let folded = "";
  const startMap = [];
  const endMap = [];
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i);
    const charLen = code > 0xffff ? 2 : 1;
    const chunk = normalizeCaseFold(text.slice(i, i + charLen));
    for (let j = 0; j < chunk.length; j += 1) {
      startMap.push(i);
      endMap.push(i + charLen);
    }
    folded += chunk;
    i += charLen;
  }
  return { folded, startMap, endMap };
}

export function findTextMatchRanges(text, query) {
  if (typeof text !== "string" || typeof query !== "string") return [];
  const trimmed = query.trim();
  if (!trimmed) return [];
  const needle = normalizeCaseFold(trimmed);
  const { folded, startMap, endMap } = buildCaseFoldIndex(text);
  const ranges = [];
  let pos = 0;
  while (pos <= folded.length - needle.length) {
    const hit = folded.indexOf(needle, pos);
    if (hit === -1) break;
    const hitEnd = hit + needle.length;
    ranges.push({
      start: startMap ? startMap[hit] : hit,
      end: endMap ? endMap[hitEnd - 1] : hitEnd
    });
    pos = hitEnd;
  }
  return ranges;
}

function textContainsQuery(text, needle) {
  if (typeof text !== "string" || !needle) return false;
  return normalizeCaseFold(text).includes(needle);
}

export function findThreadMatches(thread, query) {
  if (typeof query !== "string") return EMPTY_SEARCH_RESULT;
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return EMPTY_SEARCH_RESULT;
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  if (messages.length === 0) {
    return {
      query,
      trimmedQuery,
      matches: [],
      matchesByMessageIndex: new Map()
    };
  }

  const needle = normalizeCaseFold(trimmedQuery);
  const matches = [];
  const matchesByMessageIndex = new Map();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const msg = messages[messageIndex];
    const textRanges = typeof msg?.text === "string" && msg.text.length > 0
      ? findTextMatchRanges(msg.text, trimmedQuery)
      : [];
    const toolChips = summarizeTools(msg?.tools);
    const matchedToolIndices = new Set();
    const msgMatches = [];

    for (let i = 0; i < textRanges.length; i += 1) {
      const range = textRanges[i];
      const entry = {
        globalIndex: matches.length,
        messageIndex,
        messageId: msg?.id ?? "",
        localIndex: msgMatches.length,
        source: "text",
        start: range.start,
        end: range.end,
        toolIndex: -1
      };
      matches.push(entry);
      msgMatches.push(entry);
    }

    for (let toolIndex = 0; toolIndex < toolChips.length; toolIndex += 1) {
      if (!textContainsQuery(toolChips[toolIndex], needle)) continue;
      matchedToolIndices.add(toolIndex);
      const entry = {
        globalIndex: matches.length,
        messageIndex,
        messageId: msg?.id ?? "",
        localIndex: msgMatches.length,
        source: "tool",
        start: -1,
        end: -1,
        toolIndex
      };
      matches.push(entry);
      msgMatches.push(entry);
    }

    if (msgMatches.length > 0) {
      matchesByMessageIndex.set(messageIndex, {
        textRanges: msgMatches.filter((m) => m.source === "text"),
        matchedToolIndices,
        entries: msgMatches
      });
    }
  }

  return {
    query,
    trimmedQuery,
    matches,
    matchesByMessageIndex
  };
}

export function reconcileSearchIndex(currentIndex, totalMatches) {
  if (!Number.isInteger(totalMatches) || totalMatches <= 0) return -1;
  if (!Number.isInteger(currentIndex) || currentIndex < 0) return 0;
  if (currentIndex >= totalMatches) return totalMatches - 1;
  return currentIndex;
}

export function stepSearchIndex(currentIndex, totalMatches, delta) {
  if (!Number.isInteger(totalMatches) || totalMatches <= 0) return -1;
  const step = Number.isInteger(delta) ? delta : 1;
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= totalMatches) {
    return step < 0 ? totalMatches - 1 : 0;
  }
  return ((currentIndex + step) % totalMatches + totalMatches) % totalMatches;
}

export function formatSearchCount(activeIndex, totalMatches, hasQuery) {
  if (!hasQuery) return "";
  if (!Number.isInteger(totalMatches) || totalMatches <= 0) return "0/0";
  const safeIndex = reconcileSearchIndex(activeIndex, totalMatches);
  return `${safeIndex + 1}/${totalMatches}`;
}

export function withAlphaHex(color, alphaHex) {
  if (typeof color !== "string" || typeof alphaHex !== "string") return color;
  const alpha = alphaHex.trim();
  if (!/^[0-9a-fA-F]{2}$/.test(alpha)) return color;
  const raw = color.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    const r = raw[1];
    const g = raw[2];
    const b = raw[3];
    return `#${r}${r}${g}${g}${b}${b}${alpha}`;
  }
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return `${raw}${alpha}`;
  }
  if (/^#[0-9a-fA-F]{8}$/.test(raw)) {
    return `${raw.slice(0, 7)}${alpha}`;
  }
  return color;
}
