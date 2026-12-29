# herdr-coco
A Herdr mod that shapes a real co-worker/co-learner/co-friend

## Features

- **Chat-like talking threads side panel** (`mods/coco/`) showing the active session's conversation turns for the currently focused pane, with Markdown rendering and compact tool-call badges.
- **Top-right panel toggle**: integrates beside **Files** and **Changes** via a cloned `coco-tabs` tab bar and `main-coco` layout, showing icon + label when space allows and collapsing to icon-only on narrow windows just like the built-in panels.
- **OMP & GitHub Copilot TUI support**: detects whether the focused pane is running OMP or Copilot, matches its active session from `~/.omp/agent/sessions/` or `~/.copilot/session-state/`, and updates live via folder watching.

## Repository Layout

```text
mods/
  coco/
    mod.json             Herdr mod manifest
    icon.svg             Monochrome chat-threads icon for top-right toggle button
    main.js              GPUI chat panel view and live Herdr runtime wiring
    sessions.js          Active-pane provider detection and session matching
    loader.js            Provider-scoped session discovery and thread loading
    parsers/
      omp.js             OMP JSONL session parser
      copilot.js         Copilot workspace.yaml + events.jsonl parser
scripts/
  install.mjs            Cross-platform installer for mods/coco, coco-tabs, and main-coco layout
tests/
  install.test.mjs       Unit tests for layout and tab-bar patching
  parsers.test.mjs       Unit tests for OMP/Copilot parsers and provider-scoped loader
  sessions.test.mjs      Unit tests for active-pane detection and no-match policy
package.json             Validation, test, and deploy scripts
```

## Install & Deploy

Run the cross-platform installer (uses `HERDR_APP_HOME` if set, otherwise `~/.config/herdr-app`):

```sh
npm run deploy
```

This copies `mods/coco`, builds `mods/coco-tabs` from Herdr's shipped `sheet-tabs` with a **Coco** toggle button beside **Files** and **Changes** (matching built-in panel button behavior), writes `layouts/main-coco.json` with `coco` in `panel-body`, validates both mods with `herdr-app check`, and switches the running Herdr window to `main-coco`.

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

1. The **Coco** toggle button appears at the top right beside **Files** and **Changes**, showing icon + label when wide and collapsing to icon-only with a **Coco** tooltip when narrow.
2. Clicking **Coco** opens the right-side panel; clicking it again hides the panel.
3. Switching among **Files**, **Changes**, and **Coco** selects the corresponding panel, and switching spaces restores the expected panel selection.
4. **Open Coco** does not appear in the command palette.
5. Focus an OMP pane and a Copilot TUI pane (including two panes in the same workspace) and confirm the panel shows only the focused pane's active session with live updates, Markdown rendering, selectable text, and tool badges.
6. Focus a plain shell pane (e.g., PowerShell) and confirm the previous conversation clears and shows the empty state.
7. Scroll through a long conversation and verify behavior when no matching session exists.
