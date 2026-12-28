# herdr-coco
A Herdr mod that shapes a real co-worker/co-learner/co-friend

## Repository Layout

```text
mods/
  coco/
    mod.json     Herdr mod manifest
    main.js      GPUI view entrypoint
package.json     Validation script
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
```
