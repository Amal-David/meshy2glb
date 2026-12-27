# meshy2glb

[![Tests](https://github.com/Amal-David/meshy2glb/actions/workflows/test.yml/badge.svg)](https://github.com/Amal-David/meshy2glb/actions/workflows/test.yml)
[![Live site](https://github.com/Amal-David/meshy2glb/actions/workflows/pages-smoke.yml/badge.svg)](https://github.com/Amal-David/meshy2glb/actions/workflows/pages-smoke.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A browser app that opens `.meshy` files and other 3D models, lets you inspect, repair and simplify them, and exports them as GLB, glTF, OBJ, STL, PLY, USDZ or 3MF, one at a time or many at once.

**[Open the app → amal-david.github.io/meshy2glb](https://amal-david.github.io/meshy2glb/)**

Conversion runs in your browser. Models are not uploaded anywhere, and there is no account, analytics or install step.

![The built-in sample, a deadpan capybara in a duck swim ring with a tangerine on its head, next to the open, inspect and lighting controls](docs/images/viewer.png)

## What it does

- **Opens** `.meshy`, GLB, glTF, OBJ, STL, PLY, DAE, 3MF and FBX, from files, a folder or an HTTPS link, up to 256 MiB. GLBs compressed with meshopt, Draco or KTX2 open too.
- **Exports** GLB, a smaller GLB for the web, glTF, OBJ with or without textures, STL, 3MF, PLY and USDZ. The app shows what each format keeps before you export.
- **Converts many models at once** into one ZIP.
- **Checks and fixes** the mesh: finds holes, bad edges and loose pieces, repairs them, and reduces the triangle count with textures intact.
- **Prepares prints:** turns the model to reduce overhangs, lays a face you pick on the bed, cuts a flat base, finds overhangs and thin walls, sets the size in millimeters, and checks it against your printer's build volume.
- **Turns textures into paint (experimental):** reduces a textured model to 2–16 filament colors as a painted 3MF, or one body per color.

## Quick start

1. Open **[the app](https://amal-david.github.io/meshy2glb/)**.
2. Drop a model onto the page, click **Choose files**, or paste a link and click **Open URL**. Without a file, click **Try a textured sample** to open the capybara above.
3. **Check and fix** says whether the mesh is closed and offers repairs.
4. In **Export**, pick the content and format, then click **Export**.

For glTF and OBJ, select the `.bin`, `.mtl` and texture files too, or use **Choose folder**.

The **[user guide](docs/GUIDE.md)** covers every format, setting and limit, printer presets and [troubleshooting](docs/GUIDE.md#troubleshooting).

Short guides: [open a .meshy file](https://amal-david.github.io/meshy2glb/convert/open-meshy-file.html) · [.meshy to GLB](https://amal-david.github.io/meshy2glb/convert/meshy-to-glb.html) · [.meshy to STL](https://amal-david.github.io/meshy2glb/convert/meshy-to-stl.html) · [GLB to color 3MF](https://amal-david.github.io/meshy2glb/convert/glb-to-color-3mf.html) · [repair an AI model for printing](https://amal-david.github.io/meshy2glb/convert/repair-ai-model-for-3d-printing.html)

## Check and fix

![The capybara with a punctured swim ring and Show problems on: holes outlined in red and a loose ball in cyan](docs/images/check.png)

For a damaged or very large model, work in this order: repair, reduce, turn, cut a flat base, then check for printing. Above 1,500,000 triangles, reduce first. **Undo all edits** returns to the model as opened. [More](docs/GUIDE.md#check-and-fix)

## Texture to paint

![The Texture to paint panel with the capybara reduced to a 4-color palette](docs/images/paint.png)

Pick your printer and the number of colors, click **Generate paint**, then export a **Painted 3MF** for PrusaSlicer 2, Bambu Studio or OrcaSlicer. Slicers that do not read paint data, such as Luban and Cura, can use the one-body-per-color exports. [More](docs/GUIDE.md#texture-to-paint-experimental)

### State-of-the-art paint & 3D-print engine

The texture-to-paint and multi-color export pipeline runs a pure-JS, zero-dependency, browser-native engine engineered for SOTA quality, watertight geometry, and speed:

- **SOTA exact binary min-cut (`binaryCut`)**: Structure-of-Arrays **Boykov–Kolmogorov** max-flow with Neumaier terminal pre-cancellation and exact **Kovtun persistency peeling** — up to **46× fewer operations** and **14–16× faster** than iterative Dinic, scaling exact cuts to 100,000 nodes.
- **SOTA global multi-color optimization (`optimizeLabels`)**: Upgrades 3–16 filament cleanup from local ICM to exact **Alpha-Expansion** (provable 2-approximation for metric Potts energies) + conditional **Alpha-Beta Swap** + multiscale supernode coarsening — eliminating local-minimum traps (**−38% energy**, **6.83% → 0.00% error** on 4-color traps, **−37% error** on 8-color scenes) with guaranteed energy monotonicity and 100% 1-pixel high-contrast detail recall.
- **SOTA deterministic Oklab palette quantization (`fitPalette`)**: Baseline-dominated 6-start ensemble (Farthest-First, PCA-Bisect, Oklab Wu 3D variance split, Global K-Means, Quantile K-Means++, Ward) refined by Hamerly-Lloyd, exact **Hartigan–Wong** transfers, deterministic **Swap-Teleport**, and gamut-feasible RGB8 polish — up to **−13.7% weighted Oklab MSE** and **−15.1% p99 ΔE** (beating best-of-50 random k-means++ restarts deterministically).
- **SOTA dual-mode sub-pixel contour reconstruction (`contours.js`, `surface.js`)**: Exact optimal rectangle decomposition for pixel-art (`nearest`) textures and **sub-pixel bilinear Oklab Marching Squares** + Zero-Steiner Klincsek/Lawson triangulation + lossless coplanar post-cleanup simplification for continuous textures — **72%–90% fewer output triangles**, **−34% to −36% lower continuous Oklab ΔE**, and **−18% to −26% shorter color boundaries** with zero hanging or non-manifold edges.
- **SOTA anti-inversion multi-body print shells & streaming 3MF (`print.js`, `print-3mf.js`)**: Angle-weighted clamped-miter normals + 4-layer adaptive BVH anti-inversion offset keeping thin walls and sharp features closed with **0 inverted inner triangles** and positive volume, paired with a direct ASCII byte-buffer 3MF writer (**2.1×–3.6× faster** on 43k-triangle exports with 100% slicer XML parity).

| Benchmark (v0.3.0 → SOTA engine) | Before | After | Gain |
| --- | ---: | ---: | ---: |
| Cleanup: near-threshold noise (64×64, 20 seeds) | 45.2 ms | **2.85 ms** | **15.9× faster** |
| Binary min-cut: 100×100 grid (10k nodes) | 84.7 ms (886k ops) | **5.93 ms** (19.2k ops) | **14.3× faster, 46× fewer ops** |
| Multi-color trap (4 colors) | 6.83% err (E 496.9) | **0.00% err** (E 308.0) | **−38.0% energy, 0% err** |
| Palette fitting (12 clusters / skewed 4c p99 ΔE) | 16.16 / 0.0903 | **13.94 / 0.0767** | **−13.7% MSE / −15.1% p99 ΔE** |
| 3D contours: bilinear stripes & circles | 4,849 / 3,112 tris | **504 / 536 tris** | **−83% to −90% tris, −35% ΔE** |
| Thin-plate multi-body shell (`depth > thickness`) | 64 inverted tris (neg vol) | **0 inverted tris (watertight)** | **100% valid positive-volume shells** |
| 43k-triangle export (`weld` / `split` / `write3mf`) | 28.5 / 97.6 / 308.7 ms | **10.6 / 47.4 / 85.2 ms** | **2.1×–3.6× faster** |

See [docs/ALGORITHM.md](docs/ALGORITHM.md) for the exact objective, limits, and reproducible upstream comparison.

## Chrome extension (optional)

Saves the visible geometry from a Three.js viewer on a page you are allowed to export from. It does not keep textures, rigs or animation. Build and install steps are in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Privacy

- Model files are processed in the browser and never uploaded.
- **Open URL** contacts the host in the link and any host it leads to, without cookies or referrer.
- The page loads Three.js `0.169.0` from a CDN, so the first visit needs a network connection. Opening a Draco or KTX2 file loads its decoder from there too.
- No analytics or session recording. The only thing stored in your browser is the printer you picked, in local storage.

Only convert or export models you own or have permission to use.

## How `.meshy` decoding works

A `.meshy` file is a GLB whose first 8 KB are encrypted with AES-256-CTR and whose geometry is meshopt-compressed. The app decrypts it with WebCrypto, decompresses it with [meshoptimizer](https://github.com/zeux/meshoptimizer) and validates the result. It does not ship Meshy's WASM. Only container version 1 is supported, and Meshy can change the format at any time. [NOTES.md](NOTES.md) has the file layout and how it was worked out.

## Development

The site is static files with no build step. `./start.sh` serves it at `http://localhost:8765/` using Python's built-in server. Tests need Node 22:

```bash
npm ci
npm test                         # unit tests; also builds the extension
npm run test:legacy              # decoder tests against .meshy files in tests/fixtures/
npx playwright install chromium
npm run test:browser             # end-to-end export tests in Chromium
npm run build:pages              # rewrites convert/ and sitemap.xml from scripts/build-pages.mjs
npm run benchmark                # paint cleanup benchmark, writes docs/benchmark.json
```

`tests/fixtures/` is git-ignored, so the decoder tests skip unless you add your own `.meshy` files there or set `MESHY_FIXTURES`. Pushing to `main` publishes the site; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). The paint method and benchmark are in [docs/ALGORITHM.md](docs/ALGORITHM.md).

## Credits

Built with [three.js](https://threejs.org/), [meshoptimizer](https://github.com/zeux/meshoptimizer), the 3MF writer from [Texture2Paint](https://github.com/EllsworOpan/Texture2Paint), and the mesh check from [Bob](https://github.com/Bndrwe/bob), all MIT. [Sculta](https://github.com/wrong-nebula/sculta) gave the idea of checking overhangs and wall thickness (no code used), and [Oklab](https://bottosson.github.io/posts/oklab/) is the color space for palette fitting. Earlier tools and ideas: [youssef02/meshy2glb](https://github.com/youssef02/meshy2glb), [Pouare514/meshy-downloader](https://github.com/Pouare514/meshy-downloader), [MeshySec](https://github.com/imluri/MeshySec) and [meshy-glb-downloader](https://github.com/Shuvam-Banerji-Seal/meshy-glb-downloader). Licenses are in [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md).

Not affiliated with Meshy AI.

## License

[MIT](LICENSE)
