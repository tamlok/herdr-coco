# herdr-coco
A Herdr mod that shapes a real co-worker/co-learner/co-friend

## Features

- **Chat-like talking threads side panel** (`mods/coco/`) showing the current session's conversation turns with Markdown rendering and compact tool-call badges.
- **OMP & GitHub Copilot TUI support**: automatically discovers sessions matching the focused workspace `cwd` from `~/.omp/agent/sessions/` and `~/.copilot/session-state/`.
- **Live updates & session switching**: watches the active session folder for updates, detects focus/workspace changes, and lets you switch between multiple sessions in the same workspace.

## Repository Layout

```text
mods/
  coco/
    mod.json             Herdr mod manifest (right side panel + palette entry)
    main.js              GPUI chat panel view and live Herdr runtime wiring
    sessions.js          Workspace/provider detection and session ranking
    loader.js            Session discovery and thread loading (fs-adapter based)
    parsers/
      omp.js             OMP JSONL session parser
      copilot.js         Copilot workspace.yaml + events.jsonl parser
tests/
  parsers.test.mjs       Unit tests for OMP/Copilot parsers and loader
  sessions.test.mjs      Unit tests for path matching and session selection
package.json             Validation and test scripts
```

## Install

Copy `mods/coco` into your Herdr app mods directory:

**macOS / Linux**

```sh
mkdir -p ~/.config/herdr-app/mods/coco
cp -r mods/coco/. ~/.config/herdr-app/mods/coco/
herdr-app check ~/.config/herdr-app/mods/coco
```

**Windows (PowerShell 7)**

```powershell
$dest = "$env:USERPROFILE\.config\herdr-app\mods\coco"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Recurse -Force mods/coco/* $dest
herdr-app check $dest
```

Open the mod from the Herdr command palette (**Open Coco**), or dock it via a layout block `{ "mod": "coco" }`.

## Development

```sh
npm run check   # validate the mod with herdr-app check mods/coco
npm test        # run unit tests with node --test
```

### Manual Herdr QA Checklist

When testing in a running Herdr window, verify:

1. Focus a terminal in a workspace with an OMP session and confirm the thread loads and updates live as new turns arrive.
2. Focus a terminal in a workspace with a Copilot TUI session and confirm messages render cleanly with tool badges.
3. Switch between multiple sessions in the same workspace via the header session pills, then focus a different workspace to confirm selection resets to the new workspace.
4. Scroll through a long conversation and verify Markdown rendering, selection, and empty states when no sessions exist.
