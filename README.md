# herdr-coco
A Herdr mod that shapes a real co-worker/co-learner/co-friend

## Features

- **Unified side panel infrastructure** (`mods/coco-panel/` + `main-coco` layout): a single top-right toggle button opens/closes the right-side panel, which contains a horizontal **icon-only tab bar** at the top to switch between **Files**, **Changes**, **Coco**, and any additional panels added to `panel-body`.
- **Chat-like talking threads panel** (`mods/coco/`): shows the active session's conversation turns for the currently focused pane, with Markdown rendering and compact tool-call badges.
- **OMP & GitHub Copilot TUI support**: detects whether the focused pane is running OMP or Copilot, matches its active session from `~/.omp/agent/sessions/` or `~/.copilot/session-state/`, and updates live via folder watching.
- **Pinned agent session recovery** (`mods/coco/pinned-sessions.js` + `coco-side`): pinned OMP and Copilot agents stay in the Agents panel's **Pinned** section as **Session** items after `/exit`. Clicking a Session item opens a new terminal tab in the current workspace and resumes that session (preferring the session's recorded workspace CWD when it exists, otherwise falling back to the current workspace).

## Repository Layout

```text
mods/
  coco/
    mod.json             Coco talking-threads mod manifest
    icon.svg             Monochrome chat-threads icon
    main.js              GPUI chat panel view and live Herdr runtime wiring
    sessions.js          Active-pane provider detection and session matching
    loader.js            Provider-scoped session discovery and thread loading
    pinned-sessions.js   Pinned agent session persistence and recovery helpers
    parsers/
      omp.js             OMP JSONL session parser
      copilot.js         Copilot workspace.yaml + events.jsonl parser
  coco-panel/
    mod.json             Side panel tab-bar mod manifest
    panel.svg            Top-right side panel toggle icon
    panels.js            Pure stack lookup and panel tab resolution helpers
    main.js              Horizontal icon-only panel switcher tab bar
scripts/
  install.mjs            Cross-platform installer for coco, coco-panel, coco-tabs, coco-side, and main-coco layout
tests/
  install.test.mjs       Unit tests for layout, tab-bar, and sidebar agents patching
  panel.test.mjs         Unit tests for side panel tab resolution
  parsers.test.mjs       Unit tests for OMP/Copilot parsers and provider-scoped loader
  pinned-sessions.test.mjs Unit tests for pinned session persistence, CWD resolution, and recovery
  sessions.test.mjs      Unit tests for active-pane detection and no-match policy
package.json             Validation, test, and deploy scripts
```

## Install & Deploy

Run the cross-platform installer (uses `HERDR_APP_HOME` if set, otherwise `~/.config/herdr-app`):

```sh
npm run deploy
```

This installs `mods/coco` and `mods/coco-panel`, builds `mods/coco-tabs` from Herdr's shipped `sheet-tabs` with a single top-right side-panel toggle button, builds `mods/coco-side` from Herdr's shipped `sheet-side` with pinned session recovery for the Agents panel, writes `layouts/main-coco.json` with `panel-tabs` above `panel-body` (`files`, `changes`, `coco`), adds `prefix+r` (auto-detected from Herdr's prefix in `keys.json`, defaulting to `ctrl-g r`) -> `coco-tabs.toggle_panel` and `ctrl-f` -> `coco.search` under `layout:main-coco` unless already bound in `global` or `layout:main-coco` (note: binding `ctrl-f` layout-wide intercepts `Ctrl+F` in terminals too; set `COCO_SEARCH_KEY` to bind an alternative shortcut, or `COCO_TOGGLE_KEY` for the panel toggle—if changing after an earlier deploy, remove the old entry from `layout:main-coco` in `keys.json`), validates all four mods with `herdr-app check`, and switches the running Herdr window to `main-coco`.

### Manual Mod-Only Copy

**macOS / Linux**

```sh
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mkdir -p "$HERDR_HOME/mods/coco" "$HERDR_HOME/mods/coco-panel"
cp -r mods/coco/. "$HERDR_HOME/mods/coco/"
cp -r mods/coco-panel/. "$HERDR_HOME/mods/coco-panel/"
herdr-app check "$HERDR_HOME/mods/coco" && herdr-app check "$HERDR_HOME/mods/coco-panel"
```

**Windows (PowerShell 7)**

```powershell
$herdrHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE ".config\herdr-app" }
foreach ($m in @("coco", "coco-panel")) {
  $dest = Join-Path $herdrHome "mods\$m"
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Recurse -Force "mods/$m/*" $dest
  herdr-app check $dest
}
```

### Adding More Panels

Add a new panel entry to `DEFAULT_PANELS` in `mods/coco-panel/panels.js` and add its block to `panel-body.children` in `scripts/install.mjs` (or directly in `layouts/main-coco.json` — note that `npm run deploy` regenerates `main-coco.json` from `main.json`, so direct layout edits must be reapplied after redeployment).

## Development

```sh
npm run check   # validate mods/coco and mods/coco-panel with herdr-app check
npm test        # run unit tests with node --test
npm run deploy  # install mods/coco, coco-panel, coco-tabs, coco-side, and main-coco into Herdr
```

### Manual Herdr QA Checklist

When testing in a running Herdr window, verify:

1. Exactly **one** toggle button appears at the top right (including on narrow windows) with a **Toggle side panel** tooltip.
2. Clicking the top-right toggle or pressing Herdr's **`prefix+r`** (default `ctrl-g r` in `main-coco`) opens and closes the right-side panel interoperably, preserving the space's previously selected tab when reopened (even after switching spaces and selecting a different tab in another space).
3. Inside the side panel, the top horizontal icon-only tab bar switches cleanly among **Files**, **Changes**, and **Coco** with active highlighting and matching content below.
4. **Open Coco** does not appear in the command palette.
5. Focus an OMP pane and a Copilot TUI pane (including two panes in the same workspace) and confirm the Coco tab shows only the focused pane's active session with live updates, Markdown rendering, selectable text, and tool badges.
6. Focus a plain shell pane (e.g., PowerShell) and confirm the previous conversation clears and shows the empty state.
7. Scroll through a long conversation and verify behavior when no matching session exists.
8. Pin an OMP or Copilot agent in the Agents panel, run `/exit`, verify it stays under **Pinned** with a **Session** badge, click it to open a new terminal tab in the current workspace resuming that session (using its recorded workspace CWD when available), and verify hovering reveals **Unpin session**.
