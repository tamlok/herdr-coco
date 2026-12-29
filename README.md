# herdr-coco
A Herdr mod that shapes a real co-worker/co-learner/co-friend

## Features

- **Chat-like talking threads side panel** (`mods/coco/`) showing the current session's conversation turns with Markdown rendering and compact tool-call badges.
- **Top-right icon-only toggle**: integrates beside **Files** and **Changes** via a cloned `coco-tabs` tab bar and `main-coco` layout.
- **OMP & GitHub Copilot TUI support**: automatically discovers sessions matching the focused workspace `cwd` from `~/.omp/agent/sessions/` and `~/.copilot/session-state/`.
- **Live updates & session switching**: watches the active session folder for updates, detects focus/workspace changes, and lets you switch between multiple sessions in the same workspace.

## Repository Layout

```text
mods/
  coco/
    mod.json             Herdr mod manifest
    icon.svg             Monochrome chat-threads icon for top-right toggle button
    main.js              GPUI chat panel view and live Herdr runtime wiring
    sessions.js          Workspace/provider detection and session ranking
    loader.js            Session discovery and thread loading (fs-adapter based)
    parsers/
      omp.js             OMP JSONL session parser
      copilot.js         Copilot workspace.yaml + events.jsonl parser
scripts/
  install.mjs            Cross-platform installer for mods/coco, coco-tabs, and main-coco layout
tests/
  install.test.mjs       Unit tests for layout and tab-bar patching
  parsers.test.mjs       Unit tests for OMP/Copilot parsers and loader
  sessions.test.mjs      Unit tests for path matching and session selection
package.json             Validation, test, and deploy scripts
```

## Install & Deploy

Run the cross-platform installer (uses `HERDR_APP_HOME` if set, otherwise `~/.config/herdr-app`):

```sh
npm run deploy
```

This copies `mods/coco`, builds `mods/coco-tabs` from Herdr's shipped `sheet-tabs` with an icon-only **Coco** toggle button beside **Files** and **Changes**, writes `layouts/main-coco.json` with `coco` in `panel-body`, validates both mods with `herdr-app check`, and switches the running Herdr window to `main-coco`.

### Manual Mod-Only Copy

**macOS / Linux**

```sh
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mkdir -p "$HERDR_HOME/mods/coco"
cp -r mods/coco/. "$HERDR_HOME/mods/coco/"
herdr-app check "$HERDR_HOME/mods/coco"
```

**Windows (PowerShell 7)**

```powershell
$herdrHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE ".config\herdr-app" }
$dest = Join-Path $herdrHome "mods\coco"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Recurse -Force mods/coco/* $dest
herdr-app check $dest
```

## Development

```sh
npm run check   # validate the mod with herdr-app check mods/coco
npm test        # run unit tests with node --test
npm run deploy  # install mods/coco, coco-tabs, and main-coco into Herdr
```

### Manual Herdr QA Checklist

When testing in a running Herdr window, verify:

1. The icon-only **Coco** button appears at the top right beside **Files** and **Changes** with a **Coco** tooltip.
2. Clicking **Coco** opens the right-side panel; clicking it again hides the panel.
3. Switching among **Files**, **Changes**, and **Coco** selects the corresponding panel, and switching spaces restores the expected panel selection.
4. **Open Coco** no longer appears in the command palette.
5. Focus terminals in OMP and Copilot workspaces and confirm talking threads load and update live with Markdown rendering, selectable text, and tool badges.
6. Switch between multiple sessions in the same workspace via the header pills (including `+N more` / `Show fewer`), then focus a different workspace to confirm selection resets cleanly.
7. Scroll through a long conversation and verify empty states when no sessions exist.
