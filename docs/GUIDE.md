# User guide

How each part of [meshy2glb](https://amal-david.github.io/meshy2glb/) works, with its limits. The [README](../README.md) has the short version.

- [Open a model](#open-a-model)
- [Inspect](#inspect)
- [Export](#export)
- [Convert several models](#convert-several-models)
- [Check and fix](#check-and-fix)
- [Texture to paint (experimental)](#texture-to-paint-experimental)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)

## Open a model

The app opens GLB, glTF, OBJ, STL, PLY, DAE, 3MF, FBX and `.meshy` (container version 1) files up to 256 MiB each. GLB and glTF files may use meshopt, Draco or KTX2 compression. Choose several models to [convert them together](#convert-several-models).

- **Files.** Drag files onto the page or click **Choose files**. For glTF and OBJ, include the companion `.bin`, `.mtl` and image files in the same selection.
- **Folders.** **Choose folder** keeps relative paths, so textures referenced as `textures/wood.png` resolve. If two files in the folder share a name and the reference is ambiguous, the app reports an error rather than guessing.
- **URLs.** Paste a direct HTTPS link to a model file, or a public Meshy model page (`https://www.meshy.ai/3d-models/...`). The source server must allow cross-origin (CORS) requests from the browser. The app does not use a proxy and does not send cookies, so private, expired or login-protected links will not open; download those files and open them locally. For a Meshy page, the app first asks Meshy's public task endpoint for the model, then downloads it from the host that endpoint returns, which can be a different server such as a CDN.

Another page can prefill the URL field by linking to `https://amal-david.github.io/meshy2glb/#url=<encoded HTTPS URL>`. Nothing is fetched until you click **Open URL**. `#format=stl` preselects an export format; the values are `glb`, `glb-small`, `gltf`, `obj`, `obj-zip`, `stl`, `3mf-plain`, `ply` and `usdz`.

To find a model's URL on a web page, use the companion [Asset Lens](https://github.com/Amal-David/asset-capture) extension.

## Inspect

The **Inspect** panel controls the preview only: wireframe, auto-rotate, reset view, exposure, environment, direct and ambient light, and background (dark, light or black). None of these settings change what gets exported.

## Export

Pick what to export under **Content**, then a **Format**.

| Content | What you get |
| --- | --- |
| Original asset (**Edited model** after an edit) | The model as loaded, or with your edits. A plain GLB without edits exports byte for byte; an edited one is written anew. A `.meshy` file, or a GLB using meshopt, Draco, KTX2 or quantization, exports as a decoded GLB with standard float geometry. |
| Painted static snapshot | The limited-color result from [Texture to paint](#texture-to-paint-experimental), as a vertex-colored GLB or a painted 3MF. |
| Displayed geometry only (static) | The current pose baked into a static GLB, without textures, normals, rigs or animation. GLB only, up to 5,000,000 triangles. |

| Format | What it keeps |
| --- | --- |
| GLB | Original bytes when available; otherwise regenerated scene data and animation clips. |
| Smaller GLB | The same model with textures reduced to **Largest texture** and geometry packed with meshopt. Rigs and clips are kept. Opaque PNG and JPEG textures are saved as JPEG when that is smaller; textures with fully transparent parts stay as they are. three.js and Babylon.js can open packed geometry; Blender and most slicers cannot, so turn **Pack geometry** off for those. |
| glTF | Self-contained file with embedded resources and supported clips. |
| OBJ | Geometry and UVs. No `.mtl`, textures or animation. |
| OBJ with textures (ZIP) | OBJ, `.mtl` and the base color, normal and emissive textures as PNG. OBJ has one set of texture coordinates, so a normal or emissive texture placed differently from the color texture is left out, and the app says which. No animation, and no roughness or metalness maps. |
| STL | Geometry only. Binary STL. **Print-ready** (on by default) writes millimeters at the chosen size, Z up and resting on the bed; turn it off for the model's own units and axes. |
| 3MF | Geometry only, in millimeters at the chosen size, Z up and resting on the bed. Unlike STL, the file records its unit. |
| PLY | Geometry, normals and vertex colors. No image textures. |
| USDZ | Static model for AR Quick Look. Rejects rigged, instanced, multi-material and vertex-colored meshes instead of exporting them incorrectly. |
| Painted 3MF | Only for a painted snapshot. Up to 16 filament regions, sized in millimeters and placed on the bed. |
| 3MF, one body per color | Only for a painted snapshot. One object with a separate body per color, each assigned its own filament. |
| STL per color (ZIP) | Only for a painted snapshot. One aligned STL per color, in millimeters. |

**Slicers (Bambu Studio, PrusaSlicer, OrcaSlicer).** Meshy stores positions as quantized integers, which strict importers report as a file with no geometry. GLB and glTF exports are written with standard float geometry to avoid that. For printing, **3MF** or **STL** (geometry only) or a **Painted 3MF** are still the formats slicers handle best.

## Convert several models

Choose or drop several models at once, or a folder of them. The first one opens as usual. Pick a format next to **Convert all to**, then click **Convert all to a ZIP**.

- For STL and 3MF, **Height each (mm)** gives every model the same height. Without one, a model unit becomes 1000 mm.
- Smaller GLB uses 2048 px textures and packed geometry.
- Models are converted one after another. One that fails is listed with the reason, and the others still convert.
- A new ZIP starts when one would grow past 1 GiB, or when the browser has no memory for a larger one. Your browser may ask whether the page may download several files.
- Every model is converted as it is in its file; repairs and other edits to the open model are not part of the ZIP.

## Check and fix

![The capybara with a punctured swim ring and Show problems on: holes outlined in red and a loose ball in cyan](images/check.png)

Every model is checked when it opens. The **Check and fix** panel shows the result and can repair the mesh, reduce its triangles and look for printing trouble. **Undo all edits** returns to the model as opened.

For a damaged or very large model, work in this order: repair, reduce, turn, cut a flat base, then check for printing. If the model has more than 1,500,000 triangles, reduce it first.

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

The mesh check runs again afterwards, and the status line names what was left as it is. Filled holes stretch the surrounding texture over the gap. A hole that runs across two meshes stays open; loaders often make one mesh per material. Solids that only touch along an edge, such as diagonal cubes, stay whole and still count as a shared edge, unless the contact is smaller than 2% of the model. If a repair would open new gaps, the model stays unchanged. Repair takes up to 1,500,000 triangles.

### Reduce triangles

Set a target and click **Reduce triangles**, for example to bring a model under the 500,000-triangle paint limit. Textures, normals, vertex colors, rigs and animation clips stay attached. If going lower would tear a texture or a border between materials, the app stops above the target and says so.

A strong reduction can make parts of the surface touch. The app closes these spots again where it can, and the mesh check shows any that remain.

Models that repeat a mesh by instancing cannot be repaired or reduced.

### Turn for printing

**Auto-orient** tries up to 66 directions and turns the model to the one with the least overhang that still stands on a stable base. It never picks one with more overhang than the current pose, and says so when the model is already the best way up.

**Lay a face on the bed** lets you decide: click it, then click the face of the model that should point down. Click the button again to stop.

### Flat base

Set a height in millimeters and click **Cut flat base** to give a rounded underside something to stand on. Everything below that height is flattened up to it, so the model gets shorter by that amount and stays closed. The status line shows the area that rests on the bed afterwards. This needs a closed mesh, and does not work on rigged models.

### Check for printing

**Check for printing** needs a closed mesh. At the current print size it reports:

- **Overhangs:** surfaces tilted more than 45° past vertical that do not rest on the bed.
- **Thin walls:** places where the opposite side is closer than the thickness you set (0.8 mm by default, two lines of a 0.4 mm nozzle).

Overhangs are drawn in yellow and thin walls in pink. The check assumes the model prints upright as exported. It does not look for thin gaps, parts that start in mid-air, or bridges that print without support, so check the sliced preview too.

## Texture to paint (experimental)

![The Texture to paint panel with the capybara reduced to a 4-color palette](images/paint.png)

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

The result is a static, painted surface. It does not keep animation or handle transparent textures. Details smaller than the chosen resolution may disappear. The color fitting uses Oklab, and cleanup keeps edges where the source texture has strong contrast; [docs/ALGORITHM.md](ALGORITHM.md) has the method, budgets and a benchmark against Texture2Paint.

The 3MF writer is reused from [EllsworOpan's Texture2Paint](https://github.com/EllsworOpan/Texture2Paint) under its MIT license.

## Limitations

- Only `.meshy` version 1 is supported.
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
| "This needs a closed mesh" | Click **Repair mesh** first. If holes remain, raise **Small means under** and repair again. |
| A repair leaves holes open | They are larger than the size you set, or they run across two meshes. The status line says which. |
| The model is too large to paint | Lower it to 500,000 triangles or fewer with **Reduce triangles**. Above 5,000,000, reduce it in another program first. |
| The colors are missing in Luban or Cura | Those slicers do not read paint data. Export **3MF, one body per color** or **STL per color (ZIP)**. |
