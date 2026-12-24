# meshy2glb

[![Tests](https://github.com/Amal-David/meshy2glb/actions/workflows/test.yml/badge.svg)](https://github.com/Amal-David/meshy2glb/actions/workflows/test.yml)
[![Live site](https://github.com/Amal-David/meshy2glb/actions/workflows/pages-smoke.yml/badge.svg)](https://github.com/Amal-David/meshy2glb/actions/workflows/pages-smoke.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A browser app that opens `.meshy` files and other 3D models, lets you inspect, repair and simplify them, and exports them as GLB, glTF, OBJ, STL, PLY, USDZ or a painted 3MF for 3D printing.

**[Open the app → amal-david.github.io/meshy2glb](https://amal-david.github.io/meshy2glb/)**

Conversion runs in your browser. Models are not uploaded anywhere, and there is no account, analytics or install step.

![meshy2glb showing the built-in textured sample with the open, inspect and lighting controls](docs/images/viewer.png)

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Supported formats](#supported-formats)
- [Usage](#usage)
- [Check and fix](#check-and-fix)
- [Texture to paint (experimental)](#texture-to-paint-experimental)
- [Chrome extension (optional)](#chrome-extension-optional)
- [How `.meshy` decoding works](#how-meshy-decoding-works)
- [Privacy](#privacy)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Credits](#credits)
- [License](#license)

## Features

- **Open `.meshy` files.** Decrypts and decompresses Meshy's container into a standard GLB that Blender, Unity, Unreal and other glTF tools can read.
- **Open common 3D formats.** GLB, glTF, OBJ, STL, PLY, DAE, 3MF and FBX, from files, a whole folder, or an HTTPS link.
- **Inspect the model.** Orbit camera, wireframe, auto-rotate, exposure and lighting sliders, background presets and animation-clip preview.
- **Export.** GLB, glTF, OBJ, STL, PLY and USDZ. The app shows what each format keeps and drops before you export.
- **Texture to paint (experimental).** Reduce a textured model to 2–16 colors and export a painted 3MF for PrusaSlicer 2, Bambu Studio or OrcaSlicer.
- **Print preparation.** Pick your printer (Bambu Lab, Snapmaker or Prusa presets) to cap the colors at what it can load, set the print height in millimeters, check the model against the build volume, and export one body per color for slicers that do not read paint data.
- **Check and fix.** See whether a model is closed, highlight holes, bad edges and loose pieces, repair them, reduce the triangle count with textures intact, and find overhangs and thin walls at your print size.
- **Chrome extension (optional).** Save the visible geometry from a Three.js viewer on a page you are allowed to export from.

## Quick start

1. Open **[amal-david.github.io/meshy2glb](https://amal-david.github.io/meshy2glb/)**.
2. Drop a model onto the page, click **Choose files**, or paste a URL and click **Open URL**. To try the app without a file, click **Try a textured sample**.
3. Inspect the model in the viewer. **Check and fix** says whether the mesh is closed and offers repairs.
4. In **Export**, pick the content and format, then click **Export**.

To run it on your own machine instead, see [Development](#development).

## Supported formats

### Import

| Format | Notes |
| --- | --- |
| `.meshy` | Meshy container, version 1. Converted to a standard GLB. |
| GLB | Original bytes are kept for GLB export when possible. |
| glTF | Select the `.bin` and texture files too, or use **Choose folder**. |
| OBJ | Select the `.mtl` and texture files too, or use **Choose folder**. |
| STL, PLY, DAE, 3MF, FBX | Loaded through the Three.js loaders. |

Files up to 256 MiB are accepted. The app opens one model at a time; it is not a batch converter.

### Export

| Format | What it keeps |
| --- | --- |
| GLB | Original bytes when available; otherwise regenerated scene data and animation clips. |
| glTF | Self-contained file with embedded resources and supported clips. |
| OBJ | Geometry and UVs. No `.mtl`, textures or animation. |
| STL | Geometry only. Binary STL. **Print-ready** (on by default) writes millimeters at the chosen size, Z up and resting on the bed; turn it off for the model's own units and axes. |
| PLY | Geometry, normals and vertex colors. No image textures. |
| USDZ | Static model for AR Quick Look. Rejects rigged, instanced, multi-material and vertex-colored meshes instead of exporting them incorrectly. |
| Painted 3MF | Only for a painted snapshot. Up to 16 filament regions, sized in millimeters and placed on the bed. |
| 3MF, one body per color | Only for a painted snapshot. One object with a separate body per color, each assigned its own filament. |
| STL per color (ZIP) | Only for a painted snapshot. One aligned STL per color, in millimeters. |

## Usage

### Open a model

- **Files.** Drag files onto the page or click **Choose files**. For glTF and OBJ, include the companion `.bin`, `.mtl` and image files in the same selection.
- **Folders.** **Choose folder** keeps relative paths, so textures referenced as `textures/wood.png` resolve. If two files in the folder share a name and the reference is ambiguous, the app reports an error rather than guessing.
- **URLs.** Paste a direct HTTPS link to a model file, or a public Meshy model page (`https://www.meshy.ai/3d-models/...`). The source server must allow cross-origin (CORS) requests from the browser. The app does not use a proxy and does not send cookies, so private, expired or login-protected links will not open; download those files and open them locally.

Another page can prefill the URL field by linking to `https://amal-david.github.io/meshy2glb/#url=<encoded HTTPS URL>`. Nothing is fetched until you click **Open URL**.

To find a model's URL on a web page, use the companion [Asset Lens](https://github.com/Amal-David/asset-capture) extension.

### Inspect

The **Inspect** panel controls the preview only: wireframe, auto-rotate, reset view, exposure, environment, direct and ambient light, and background (dark, light or black). None of these settings change what gets exported.

### Export

Pick what to export under **Content**, then a **Format**:

| Content | What you get |
| --- | --- |
| Original asset (**Edited model** after a repair or reduction) | The model as loaded, or with your edits. A plain GLB without edits exports byte for byte; an edited one is written anew. A `.meshy` file, or a GLB using meshopt compression or quantization, exports as a decoded GLB with standard float geometry. |
| Painted static snapshot | The limited-color result from [Texture to paint](#texture-to-paint-experimental), as a vertex-colored GLB or a painted 3MF. |
| Displayed geometry only (static) | The current pose baked into a static GLB, without textures, normals, rigs or animation. GLB only, up to 5,000,000 triangles. |

**Slicers (Bambu Studio, PrusaSlicer, OrcaSlicer).** Meshy stores positions as quantized integers, which strict importers report as a file with no geometry. GLB and glTF exports are now written with standard float geometry to avoid that. For printing, **STL** (geometry only) or a **Painted 3MF** are still the formats slicers handle best.

## Check and fix

![A damaged lamp with Show problems on: holes outlined in red and a loose ball in cyan](docs/images/check.png)

Every model is checked when it opens. The **Check and fix** panel shows the result and can repair the mesh, reduce its triangles and look for printing trouble. **Undo all edits** returns to the model as opened.

For a damaged or very large model, work in this order: repair, reduce, then check for printing. If the model has more than 1,500,000 triangles, reduce it first.

### Mesh check

| Finding | Meaning |
| --- | --- |
| Closed | Every edge joins exactly two faces, so the model has a definite inside. |
| Open edges | Edges with only one face: the rim of a hole. |
| Edges shared by three or more faces | Surfaces that meet without forming one solid. |
| Flipped edges | Two neighboring faces that disagree about which side is out. |
| Separate pieces | Parts that share no corner with each other. Normal for a multi-part model; many tiny ones are usually debris. |
| Pieces facing inward | Either a hollow inside the model or a part turned inside out. |

**Show problems** marks the bad edges in red and everything except the largest piece in cyan, including what is hidden behind other surfaces. It draws up to 500,000 of each and says so when there are more; the counts are always complete. For a closed model, the export panel also shows the solid volume in cm³ at the chosen print size; where closed pieces overlap, the overlap is counted twice, and no volume is shown when a piece faces inward.

The check covers the model as opened or edited, not a painted snapshot, up to 5,000,000 triangles.

### Repair

**Repair mesh** removes loose pieces, cuts out faces around edges shared by three or more, turns faces to agree with their neighbors, and fills holes. It only removes pieces and fills holes smaller than the size you set, as a percentage of the model's diagonal (2% by default). Raise it to close larger holes; larger loose parts go too, but the largest piece always stays.

The mesh check runs again afterwards, and the status line names what was left as it is. Filled holes stretch the surrounding texture over the gap. A hole that runs across two meshes stays open; loaders often make one mesh per material. Solids that only touch along an edge, such as diagonal cubes, stay whole and still count as a shared edge, unless the contact is smaller than 2% of the model. If a repair would leave more bad edges than it started with, the model stays unchanged. Repair takes up to 1,500,000 triangles.

### Reduce triangles

Set a target and click **Reduce triangles**, for example to bring a model under the 500,000-triangle paint limit. Textures, normals, vertex colors, rigs and animation clips stay attached. If going lower would tear a texture or a border between materials, the app stops above the target and says so.

A strong reduction can make parts of the surface touch. The app closes these spots again where it can, and the mesh check shows any that remain.

Models that repeat a mesh by instancing cannot be repaired or reduced.

### Check for printing

**Check for printing** needs a closed mesh. At the current print size it reports:

- **Overhangs:** surfaces tilted more than 45° past vertical that do not rest on the bed.
- **Thin walls:** places where the opposite side is closer than the thickness you set (0.8 mm by default, two lines of a 0.4 mm nozzle).

Overhangs are drawn in yellow and thin walls in pink. The check assumes the model prints upright as exported. It does not look for thin gaps, parts that start in mid-air, or bridges that print without support, so check the sliced preview too.

## Texture to paint (experimental)

![The Texture to paint panel after generating a 4-color palette for the sample model](docs/images/paint.png)

This turns a textured model into a small set of flat color regions that a multi-material 3D printer can print.

1. Load a textured model, or click **Try a textured sample**.
2. In **Texture to paint**, set **Colors** (2–16), **Detail** (existing faces, or 64–512 px) and **Edge-aware cleanup**.
3. Click **Generate paint**. Use **View original** to compare.
4. Optionally click a swatch to change a color, then **Apply edited palette**.
5. In **Export**, choose **Painted static snapshot** and **Painted 3MF**. Pick the **Slicer encoding** (PrusaSlicer 2, Bambu Studio or OrcaSlicer / Snapmaker Orca) and set the **Height (mm)** you want to print.
6. Open the 3MF in your slicer and assign filaments to each color.

### Printer presets and print size

Choose a **Printer** at the top of the paint panel. The choice is remembered for your next visit.

| Preset | Build volume (mm) | Colors |
| --- | --- | --- |
| Bambu Lab X1 / P1 / P2S / A1 | 256 × 256 × 256 | 4 per AMS; more colors need more AMS units |
| Bambu Lab A1 mini | 180 × 180 × 180 | 4 (AMS lite) |
| Bambu Lab H2S | 340 × 320 × 340 | 4 per AMS |
| Snapmaker U1 | 270 × 270 × 270 | 4 toolheads |
| Snapmaker J1 / J1s | 300 × 200 × 200 | 2 extruders |
| Snapmaker Artisan (dual extrusion) | 400 × 400 × 400 | 2 extruders |
| Prusa MK4 / MK3 with MMU3 | 250 × 210 × 220 | 5 |
| Prusa XL (five toolheads) | 360 × 360 × 360 | 5 |

A preset does three things. It caps **Colors** where the printer has a fixed number of toolheads or extruders, and for AMS printers tells you how many AMS units your color count needs. It selects the matching slicer encoding. And it checks the print size against the build volume: the export panel shows the size in millimeters, says whether it fits, and **Fit to printer** scales the model to the largest size that does.

**Height (mm)** and **Millimeters per model unit** are two views of the same setting; change either. The default scale is 1000 mm per unit because glTF uses meters. Painted 3MF, the per-color exports and print-ready STL are written Z up and resting on the bed, centered on the bed when a printer is chosen.

### One body per color

Snapmaker Luban, Cura and other slicers do not read the paint data in a painted 3MF. For those, export **3MF, one body per color** or **STL per color (ZIP)** instead.

The first body is the whole model in the color that covers the most area. Every other color becomes a closed skin, **Color depth (mm)** thick, that sits inside the first body and overrides it where the color was painted. In the 3MF each body is already assigned its own filament. For the STL ZIP, load all the files together as one multi-part object, keep the numbered order, and give each file its extruder.

On thin features, where the model is thinner than twice the color depth, skins from opposite sides can overlap; reduce the depth if that happens. These exports have been checked for closed, correctly oriented bodies and against the 3MF reader, but not yet in every slicer, so preview the sliced result before printing.

Painting accepts models of up to 500,000 visible triangles and produces at most 1,000,000. Bring a larger model under the limit with [Reduce triangles](#reduce-triangles), or above 5,000,000 triangles with another program such as Blender; the other exports do not have this limit.

The result is a static, painted surface. It does not keep animation or handle transparent textures. Details smaller than the chosen resolution may disappear. The color fitting uses Oklab, and cleanup keeps edges where the source texture has strong contrast; [docs/ALGORITHM.md](docs/ALGORITHM.md) has the method, budgets and a benchmark against Texture2Paint.

The 3MF writer is reused from [EllsworOpan's Texture2Paint](https://github.com/EllsworOpan/Texture2Paint) under its MIT license.

## Chrome extension (optional)

The extension saves the geometry that a Three.js viewer is currently showing, for pages where you have permission to export the model.

```bash
npm ci
npm run build:extension
```

Then in Chrome:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `dist-extension` folder.
3. On the model's page, click the extension icon, then **Scan this tab**.
4. Select the meshes you want and save the GLB.
5. Open that GLB in meshy2glb to convert it to another format.

The extension asks only for `activeTab` and `scripting`, and runs on a page only after you click **Scan this tab**. It saves geometry only: no materials, textures, rigs or animation, and up to 250,000 triangles. It cannot capture closed or non-Three.js renderers, and it may not work on Meshy's own viewer. See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) for details and for exposing a scene from your own app.

## How `.meshy` decoding works

A `.meshy` file is a GLB wrapped in a thin encryption layer:

```text
Offset        Contents
0..7          magic "MESHY.AI"
8..9          version (uint16 LE, 1)
10..21        12-byte AES nonce
22..31        reserved
32..8223      AES-256-CTR ciphertext (always 8192 bytes)
8224..8239    16-byte AES-GCM tag (skipped)
8240..EOF     plaintext: textures and meshopt-compressed streams
```

1. **Decrypt** the first 8 KB with AES-256-CTR using WebCrypto (`src/decrypt.js`).
2. **Decompress** every `EXT_meshopt_compression` buffer view with [meshoptimizer](https://github.com/zeux/meshoptimizer)'s decoder (`src/decompress.js`).
3. **Validate** the result as a standard GLB (`src/glb.js`), then load it into the viewer.

The decoder was written from reverse engineering; it does not ship Meshy's WASM. [NOTES.md](NOTES.md) records how the format was worked out, including the dead ends. Meshy can change the format at any time, which would break this decoder.

## Privacy

- Model files are processed in the browser and never uploaded.
- **Open URL** sends requests with cookies and referrer turned off. It contacts the host in the URL, any host that host redirects to, and the host serving the model's companion files. For a Meshy page it first asks Meshy's public task endpoint for the model, then downloads the model from the host that endpoint returns, which can be a different server such as a CDN.
- The page loads Three.js `0.169.0` from a CDN, so the first visit needs a network connection.
- No analytics or session recording. The only thing stored in your browser is the printer you picked, in local storage.

Only convert or export models you own or have permission to use.

## Limitations

- Draco- and KTX2-compressed glTF files are not decoded.
- Only `.meshy` version 1 is supported.
- OBJ export does not include an `.mtl` file or textures.
- Custom glTF extensions may be lost when a GLB is regenerated rather than passed through, which includes every edited model.
- The Meshy URL resolver uses an undocumented public endpoint and can stop working without notice.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| A URL fails to open | The host probably blocks cross-origin requests, or the link is private or expired. Download the file and open it locally. |
| A glTF or OBJ loads without textures | Select the `.bin`, `.mtl` and image files together with the model, or use **Choose folder**. |
| "Unsupported .meshy version" | The file uses a newer container than this decoder knows. Please open an issue. |
| Nothing works when running locally | WebCrypto needs a secure origin. Serve over `http://localhost` (as `./start.sh` does) or HTTPS, not `file://` or a LAN IP. |
| USDZ export is refused | The model has rigs, instancing, multiple materials or vertex colors. Export GLB instead. |
| A 3MF or STL prints at the wrong size | Set **Height (mm)** in the export panel before exporting; the panel shows the resulting print size. |
| "This check needs a closed mesh" | Click **Repair mesh** first. If holes remain, raise **Small means under** and repair again. |
| A repair leaves holes open | They are larger than the size you set, or they run across two meshes. The status line says which. |
| The model is too large to paint | Lower it to 500,000 triangles or fewer with **Reduce triangles**. Above 5,000,000, reduce it in another program first. |
| The colors are missing in Luban or Cura | Those slicers do not read paint data. Export **3MF, one body per color** or **STL per color (ZIP)**. |

## Development

The site is static files with no build step. To serve it locally:

```bash
git clone https://github.com/Amal-David/meshy2glb.git
cd meshy2glb
./start.sh
```

This serves the repository at `http://localhost:8765/` using Python's built-in server. Set `PORT` to change the port.

Tests need Node 22:

```bash
npm ci
npm test                         # unit tests; also builds the extension
npm run test:legacy              # decoder tests against .meshy files in tests/fixtures/
npx playwright install chromium
npm run test:browser             # end-to-end export tests in Chromium
npm run benchmark                # paint cleanup benchmark, writes docs/benchmark.json
```

`tests/fixtures/` is git-ignored, so the `.meshy` fixture tests skip unless you add your own files there or point `MESHY_FIXTURES` at a folder of them.

CI runs all of the above on every push and pull request ([test.yml](.github/workflows/test.yml)). Pushing to `main` publishes the site through GitHub Pages; a second workflow ([pages-smoke.yml](.github/workflows/pages-smoke.yml)) then checks that the live files match the commit. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Project structure

```text
index.html                 App page
src/
  app.js                   UI wiring
  input.js                 File, folder and URL input
  model-loader.js          Picks a loader and resolves companion files
  decrypt.js               .meshy → GLB (AES-256-CTR)
  decompress.js            meshopt decompression
  glb.js                   GLB parsing and validation
  viewer.js                Three.js preview scene
  export.js                Export routes for each format
  snapshot.js              Bakes visible geometry into a static mesh
  discovery.js             Finds Three.js scenes on a page (extension)
  paint-core.js            Palette fitting and label cleanup
  binary-cut.js            Min-cut solver for two-color cleanup
  contours.js, surface.js  Splits the mesh along color boundaries
  paint-adapter.js         Three.js and 3MF output for painted models
  print.js                 Printer presets, millimeter sizing, bed placement, per-color bodies
  mesh-worker.js           Runs the mesh tools below off the main thread
  mesh-check.js            Finds holes, bad edges and loose pieces
  mesh-repair.js           Closes damaged meshes
  mesh-reduce.js           Lowers the triangle count
  print-check.js           Finds overhangs and thin walls
  mesh-edit.js             Applies repairs and reductions to the loaded model
  print-3mf.js             Fast 3MF writer for large models
  vendor/three-mf/         3MF writer from Texture2Paint (MIT)
  vendor/meshoptimizer/    Mesh simplifier (MIT)
extension/                 Chrome extension source
scripts/                   Extension build, benchmark, Pages check
tests/                     Unit, legacy decoder and Playwright tests
docs/                      Longer documentation
```

## Documentation

| Document | Contents |
| --- | --- |
| [docs/ALGORITHM.md](docs/ALGORITHM.md) | Texture-to-paint method, limits and benchmark |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | URL import, Asset Lens and the Chrome extension |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | GitHub Pages setup and live-site check |
| [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) | Reused code, licenses and attributions |
| [NOTES.md](NOTES.md) | How the `.meshy` format was reverse engineered |

## Credits

- [three.js](https://threejs.org/): rendering, loaders and exporters (MIT)
- [meshoptimizer](https://github.com/zeux/meshoptimizer): mesh decompression and triangle reduction (MIT)
- [Texture2Paint](https://github.com/EllsworOpan/Texture2Paint): 3MF writer and cleanup reference (MIT)
- [Bob](https://github.com/Bndrwe/bob): mesh check (MIT)
- [Sculta](https://github.com/wrong-nebula/sculta): the idea of checking overhangs and wall thickness (no code used)
- [Oklab](https://bottosson.github.io/posts/oklab/) by Björn Ottosson: color space for palette fitting
- [youssef02/meshy2glb](https://github.com/youssef02/meshy2glb), [Pouare514/meshy-downloader](https://github.com/Pouare514/meshy-downloader), [MeshySec](https://github.com/imluri/MeshySec) and [meshy-glb-downloader](https://github.com/Shuvam-Banerji-Seal/meshy-glb-downloader): earlier tools and ideas

Full details are in [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md).

Not affiliated with Meshy AI.

## License

[MIT](LICENSE)
