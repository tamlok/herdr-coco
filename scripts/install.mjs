import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function resolveHerdrHome(env = process.env, homeDir = os.homedir()) {
  return env.HERDR_APP_HOME || path.join(homeDir, ".config", "herdr-app");
}

export function patchSheetTabsSource(source) {
  let out = source
    .replaceAll("mods/sheet-tabs/", "mods/coco-tabs/")
    .replaceAll('mod: "sheet-tabs"', 'mod: "coco-tabs"');

  const enabledPattern = /const enabled = shared\("workspace\.panels"\) \?\? \["files", "changes"\];/;
  if (!enabledPattern.test(out)) {
    throw new Error("Could not locate workspace.panels line in sheet-tabs/main.js");
  }
  out = out.replace(
    enabledPattern,
    'const basePanels = shared("workspace.panels") ?? ["files", "changes"];\n    const enabled = basePanels.includes("coco") ? basePanels : [...basePanels, "coco"];'
  );

  const panelWidthsPattern =
    /const panelWidths = \(enabled\.includes\("files"\) \? 64 : 0\) \+ \(enabled\.includes\("changes"\) \? 86 : 0\);/;
  if (panelWidthsPattern.test(out)) {
    out = out.replace(
      panelWidthsPattern,
      'const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0) + 32;'
    );
  }

  const iconWidthsPattern =
    /const iconWidths = enabled\.filter\(panel => panel === "files" \|\| panel === "changes"\)\.length \* 32;/;
  if (iconWidthsPattern.test(out)) {
    out = out.replace(
      iconWidthsPattern,
      'const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes" || panel === "coco").length * 32;'
    );
  }

  const changesBtnPattern =
    /\.when\(panelIcons && enabled\.includes\("changes"\), el => el\.child\(panelButton\("changes", "Changes", "mods\/changes\/changes\.svg"\)\)\)/;
  if (!changesBtnPattern.test(out)) {
    throw new Error("Could not locate changes panel button in sheet-tabs/main.js");
  }

  const cocoBtnCode = [
    '.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))',
    '        .when(panelIcons, el => {',
    '          const cocoOn = panel && !panel.hidden && body?.active === "coco";',
    '          return el.child(div().id("panel-coco").size(28).flex_none().flex().items_center().justify_center().rounded(7)',
    '            .accessibility_label("Coco").tooltip("Coco")',
    '            .when(cocoOn, b => b.bg(t.selected)).text_color(cocoOn ? t.foreground : t.muted)',
    '            .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)',
    '            .on_click((_e, cx) => this.choosePanel(space, cocoOn ? null : "coco", cx))',
    '            .child(svg("mods/coco/icon.svg").size(14)));',
    '        })'
  ].join("\n");

  out = out.replace(changesBtnPattern, cocoBtnCode);
  return out;
}

export function patchMainLayout(layoutObj) {
  const cloned = structuredClone(layoutObj);
  let tabsUpdated = false;
  let panelUpdated = false;

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.id === "tabs" && node.content && typeof node.content === "object") {
      node.content.mod = "coco-tabs";
      tabsUpdated = true;
    }
    if (node.id === "panel-body" && Array.isArray(node.children)) {
      const hasCoco = node.children.some((child) => child?.id === "coco");
      if (!hasCoco) {
        node.children.push({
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
      panelUpdated = true;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };

  visit(cloned);
  if (!tabsUpdated) throw new Error('Could not find "tabs" node in main layout');
  if (!panelUpdated) throw new Error('Could not find "panel-body" node in main layout');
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

export async function deploy({ repoRoot, herdrHome, activate = true } = {}) {
  const root = repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const targetHome = herdrHome || resolveHerdrHome();

  const cocoSrc = path.join(root, "mods", "coco");
  const cocoDest = path.join(targetHome, "mods", "coco");
  const sheetTabsSrc = path.join(targetHome, "mods", "sheet-tabs");
  const cocoTabsDest = path.join(targetHome, "mods", "coco-tabs");
  const mainLayoutPath = path.join(targetHome, "layouts", "main.json");
  const cocoLayoutPath = path.join(targetHome, "layouts", "main-coco.json");

  // Read and patch upstream inputs first so a schema mismatch never clobbers a working install.
  const patchedTabsMain = patchSheetTabsSource(
    await fs.readFile(path.join(sheetTabsSrc, "main.js"), "utf8")
  );
  const patchedLayout = patchMainLayout(
    JSON.parse(await fs.readFile(mainLayoutPath, "utf8"))
  );

  await copyDir(cocoSrc, cocoDest);
  await copyDir(sheetTabsSrc, cocoTabsDest);
  await fs.writeFile(path.join(cocoTabsDest, "main.js"), patchedTabsMain, "utf8");
  await fs.writeFile(cocoLayoutPath, `${JSON.stringify(patchedLayout, null, 2)}\n`, "utf8");
  execFileSync("herdr-app", ["check", cocoDest], { stdio: "inherit" });
  execFileSync("herdr-app", ["check", cocoTabsDest], { stdio: "inherit" });

  if (activate) {
    execFileSync("herdr-app", ["do", "layout.switch", JSON.stringify({ name: "main-coco" })], {
      stdio: "inherit"
    });
  }

  return { cocoDest, cocoTabsDest, cocoLayoutPath };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const result = await deploy();
  console.log(`Deployed Coco mod: ${result.cocoDest}`);
  console.log(`Deployed Coco tab bar: ${result.cocoTabsDest}`);
  console.log(`Deployed layout: ${result.cocoLayoutPath}`);
}
