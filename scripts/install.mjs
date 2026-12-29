import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_PANELS } from "../mods/coco-panel/panels.js";

export const TOGGLE_PANEL_ACTION = "coco-tabs.toggle_panel";

export function resolveHerdrHome(env = process.env, homeDir = os.homedir()) {
  return env.HERDR_APP_HOME || path.join(homeDir, ".config", "herdr-app");
}

function replaceRequired(source, pattern, replacement, label) {
  if (!pattern.test(source)) {
    throw new Error(`Could not locate ${label} in sheet-tabs/main.js`);
  }
  return source.replace(pattern, replacement);
}

export function detectHerdrPrefix(keysObj) {
  const terminalKeys = keysObj && typeof keysObj.terminal === "object" && keysObj.terminal !== null
    ? keysObj.terminal
    : {};
  for (const [chord, action] of Object.entries(terminalKeys)) {
    if (typeof action !== "string" || !action.startsWith("terminal.send_key:")) continue;
    const sent = action.slice("terminal.send_key:".length).trim();
    const parts = chord.trim().split(/\s+/);
    if (parts.length === 2 && parts[0] === sent && parts[1] === sent) {
      return sent;
    }
  }

  const globalKeys = keysObj && typeof keysObj.global === "object" && keysObj.global !== null
    ? keysObj.global
    : {};

  for (const [chord, action] of Object.entries(globalKeys)) {
    if (action === "layout.toggle:sidebar" || action === "app.help") {
      const m = chord.trim().match(/^(\S+)\s+\S+$/);
      if (m) return m[1];
    }
  }

  const counts = new Map();
  for (const chord of Object.keys(globalKeys)) {
    const m = chord.trim().match(/^(\S+)\s+\S+$/);
    if (!m) continue;
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [prefix, count] of counts.entries()) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best || "ctrl-g";
}

export function patchKeysJson(keysObj, { toggleKey = null } = {}) {
  if (!keysObj || typeof keysObj !== "object" || Array.isArray(keysObj)) {
    throw new Error("keys.json must be a JSON object");
  }
  const cloned = structuredClone(keysObj);
  const prefix = detectHerdrPrefix(cloned);
  const key = typeof toggleKey === "string" && toggleKey.trim()
    ? toggleKey.trim()
    : `${prefix} r`;
  const rawSection = cloned["layout:main-coco"];
  if (rawSection !== undefined && (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection))) {
    throw new Error('keys.json section "layout:main-coco" must be a JSON object');
  }
  const section = rawSection || {};

  if (Object.prototype.hasOwnProperty.call(section, key)) {
    return {
      keys: cloned,
      toggleKey: key,
      added: false,
      conflict: section[key] === TOGGLE_PANEL_ACTION ? null : "layout:main-coco"
    };
  }

  const hasExplicitKey = typeof toggleKey === "string" && toggleKey.trim().length > 0;
  const globalSection =
    cloned.global && typeof cloned.global === "object" && !Array.isArray(cloned.global)
      ? cloned.global
      : {};
  if (!hasExplicitKey && Object.prototype.hasOwnProperty.call(globalSection, key)) {
    return {
      keys: cloned,
      toggleKey: key,
      added: false,
      conflict: "global"
    };
  }

  cloned["layout:main-coco"] = { ...section, [key]: TOGGLE_PANEL_ACTION };
  return { keys: cloned, toggleKey: key, added: true, conflict: null };
}

export function patchSheetTabsSource(source) {
  let out = source
    .replaceAll("mods/sheet-tabs/", "mods/coco-tabs/")
    .replaceAll('mod: "sheet-tabs"', 'mod: "coco-tabs"');

  out = replaceRequired(
    out,
    /import \{ ([^}]+) \} from "herdr";/,
    (_m, names) =>
      names.includes("nextCommand")
        ? `import { ${names} } from "herdr";`
        : `import { ${names}, nextCommand } from "herdr";`,
    "herdr import"
  );

  out = replaceRequired(
    out,
    /function savedPanels\(\) \{/,
    `function savedLastPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panel-last") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

function savedPanels() {`,
    "savedPanels helper"
  );

  out = replaceRequired(
    out,
    /this\.edges = \{ left: \[\], right: \[\] \};/,
    `this.edges = { left: [], right: [] };
    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "toggle_panel") {
            this.toggleCurrentPanel(cx);
          }
        }
      });
    }`,
    "Tabs init edges setup"
  );

  out = replaceRequired(
    out,
    /if \(checking\(\) \|\| panels\[space\] === value\) return;\s*\r?\n\s*localStorage\.setItem\("panels", JSON\.stringify\(\{ \.\.\.panels, \[space\]: value \}\)\);/,
    `if (checking()) return;
    if (typeof value === "string" && value) {
      const last = savedLastPanels();
      if (last[space] !== value) localStorage.setItem("panel-last", JSON.stringify({ ...last, [space]: value }));
    }
    if (panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));`,
    "savePanel persistence"
  );

  out = replaceRequired(
    out,
    /choosePanel\(space, value, cx\) \{\s*\r?\n\s*if \(space\) this\.savePanel\(space\.id, value\);\s*\r?\n\s*this\.showPanel\(value, cx\);\s*\r?\n\s*\}/,
    `choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  toggleCurrentPanel(cx) {
    const space = spaces().find(p => p.active);
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    const stackPanelIds = (body?.children ?? []).map(c => c.id).filter(Boolean);
    const enabled = stackPanelIds.length > 0 ? stackPanelIds : ["files", "changes", "coco"];
    if (!panel || enabled.length === 0) return;
    const panelOpen = Boolean(!panel.hidden);
    const lastForSpace = space ? savedLastPanels()[space.id] : null;
    const nextPanel =
      (lastForSpace && enabled.includes(lastForSpace) ? lastForSpace : null) ??
      (body?.active && enabled.includes(body.active) ? body.active : null) ??
      enabled[0];
    this.choosePanel(space, panelOpen ? null : nextPanel, cx);
  }`,
    "choosePanel method"
  );

  out = replaceRequired(
    out,
    /const enabled = shared\("workspace\.panels"\) \?\? \["files", "changes"\];/,
    'const stackPanelIds = (findNode(root, "panel-body")?.children ?? []).map(c => c.id).filter(Boolean);\n    const enabled = stackPanelIds.length > 0 ? stackPanelIds : ["files", "changes", "coco"];',
    "workspace.panels declaration"
  );

  out = replaceRequired(
    out,
    /const panelWidths = \(enabled\.includes\("files"\) \? 64 : 0\) \+ \(enabled\.includes\("changes"\) \? 86 : 0\);/,
    "const panelWidths = 32;",
    "panelWidths calculation"
  );

  out = replaceRequired(
    out,
    /const iconWidths = enabled\.filter\(panel => panel === "files" \|\| panel === "changes"\)\.length \* 32;/,
    "const iconWidths = 32;",
    "iconWidths calculation"
  );

  out = replaceRequired(
    out,
    /const panelIcons = panelLabels \|\| tabRoom >= 110 \+ iconWidths;/,
    "const panelIcons = enabled.length > 0;",
    "panelIcons visibility threshold"
  );

  const toggleButtonCode = [
    ".when(enabled.length > 0, el => {",
    "          const panelOpen = Boolean(panel && !panel.hidden);",
    '          return el.child(div().id("panel-toggle").size(28).flex_none().flex().items_center().justify_center().rounded(7)',
    '            .accessibility_label("Toggle side panel").tooltip("Toggle side panel")',
    "            .when(panelOpen, b => b.bg(t.selected)).text_color(panelOpen ? t.foreground : t.muted)",
    '            .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)',
    "            .on_click((_e, cx) => this.toggleCurrentPanel(cx))",
    '            .child(svg("mods/coco-panel/panel.svg").size(15)));',
    "        })"
  ].join("\n");

  out = replaceRequired(
    out,
    /\.when\(panelIcons && enabled\.includes\("files"\), el => el\.child\(panelButton\("files", "Files", "mods\/files\/file\.svg"\)\)\)\s*\r?\n\s*\.when\(panelIcons && enabled\.includes\("changes"\), el => el\.child\(panelButton\("changes", "Changes", "mods\/changes\/changes\.svg"\)\)\)/,
    toggleButtonCode,
    "Files and Changes top-right panel buttons"
  );

  return out;
}

export function patchMainLayout(layoutObj) {
  const cloned = structuredClone(layoutObj);
  let tabsUpdated = false;
  let panelNode = null;
  let panelBodyNode = null;

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.id === "tabs" && node.content && typeof node.content === "object") {
      node.content.mod = "coco-tabs";
      tabsUpdated = true;
    }
    if (node.id === "panel" && Array.isArray(node.children)) {
      panelNode = node;
    }
    if (node.id === "panel-body" && Array.isArray(node.children)) {
      panelBodyNode = node;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };

  visit(cloned);
  if (!tabsUpdated) throw new Error('Could not find "tabs" node in main layout');
  if (!panelNode || panelNode.type !== "column") {
    throw new Error('Could not find "panel" column node in main layout');
  }
  if (!panelBodyNode || panelBodyNode.type !== "stack" || !panelNode.children.includes(panelBodyNode)) {
    throw new Error('Could not find "panel-body" stack inside "panel" column');
  }

  if (!panelBodyNode.children.some((child) => child?.id === "coco")) {
    panelBodyNode.children.push({
      id: "coco",
      type: "block",
      content: {
        mod: "coco",
        props: {
          bare: true
        }
      }
    });
  }

  const panelTabsBlock = {
    id: "panel-tabs",
    type: "block",
    size: { px: 36 },
    content: {
      mod: "coco-panel",
      props: {
        stack: "panel-body",
        bare: true,
        panels: DEFAULT_PANELS.map((p) => ({ ...p }))
      }
    }
  };

  const existingTabsIdx = panelNode.children.findIndex((child) => child?.id === "panel-tabs");
  if (existingTabsIdx === -1) {
    panelNode.children.unshift(panelTabsBlock);
  } else {
    panelNode.children[existingTabsIdx] = panelTabsBlock;
  }

  return cloned;
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function readKeysFile(keysPath) {
  try {
    return JSON.parse(await fs.readFile(keysPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

export async function deploy({ repoRoot, herdrHome, activate = true, toggleKey = process.env.COCO_TOGGLE_KEY } = {}) {
  const root = repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const targetHome = herdrHome || resolveHerdrHome();

  const cocoSrc = path.join(root, "mods", "coco");
  const cocoDest = path.join(targetHome, "mods", "coco");
  const panelSrc = path.join(root, "mods", "coco-panel");
  const panelDest = path.join(targetHome, "mods", "coco-panel");
  const sheetTabsSrc = path.join(targetHome, "mods", "sheet-tabs");
  const cocoTabsDest = path.join(targetHome, "mods", "coco-tabs");
  const mainLayoutPath = path.join(targetHome, "layouts", "main.json");
  const cocoLayoutPath = path.join(targetHome, "layouts", "main-coco.json");
  const keysPath = path.join(targetHome, "keys.json");

  // Read and patch all upstream inputs first so a schema/JSON mismatch never clobbers a working install.
  const patchedTabsMain = patchSheetTabsSource(
    await fs.readFile(path.join(sheetTabsSrc, "main.js"), "utf8")
  );
  const patchedLayout = patchMainLayout(
    JSON.parse(await fs.readFile(mainLayoutPath, "utf8"))
  );
  const keysPatch = patchKeysJson(await readKeysFile(keysPath), { toggleKey });

  await copyDir(cocoSrc, cocoDest);
  await copyDir(panelSrc, panelDest);
  await copyDir(sheetTabsSrc, cocoTabsDest);
  await fs.writeFile(path.join(cocoTabsDest, "main.js"), patchedTabsMain, "utf8");
  await fs.writeFile(cocoLayoutPath, `${JSON.stringify(patchedLayout, null, 2)}\n`, "utf8");
  if (keysPatch.added) {
    await fs.writeFile(keysPath, `${JSON.stringify(keysPatch.keys, null, 2)}\n`, "utf8");
  }

  execFileSync("herdr-app", ["check", cocoDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", panelDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", cocoTabsDest], { stdio: "inherit" });

  if (activate) {
    execFileSync("herdr-app", ["do", "layout.switch", JSON.stringify({ name: "main-coco" })], {
      stdio: "inherit"
    });
  }

  return {
    cocoDest,
    panelDest,
    cocoTabsDest,
    cocoLayoutPath,
    keysPath,
    toggleKey: keysPatch.toggleKey,
    keyAdded: keysPatch.added,
    keyConflict: keysPatch.conflict
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const result = await deploy();
  console.log(`Deployed Coco mod: ${result.cocoDest}`);
  console.log(`Deployed Side Panel tabs: ${result.panelDest}`);
  console.log(`Deployed Coco tab bar: ${result.cocoTabsDest}`);
  console.log(`Deployed layout: ${result.cocoLayoutPath}`);
  if (result.keyAdded) {
    console.log(`Added shortcut "${result.toggleKey}" -> ${TOGGLE_PANEL_ACTION} in ${result.keysPath}`);
  } else if (result.keyConflict) {
    console.log(`Skipped shortcut "${result.toggleKey}" (already bound in ${result.keyConflict})`);
  } else {
    console.log(`Shortcut "${result.toggleKey}" already configured in ${result.keysPath}`);
  }
}
