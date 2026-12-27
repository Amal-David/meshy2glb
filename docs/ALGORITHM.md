# Paint processing: implementation, evidence, and limits

## What is new, and what is reused?

The quantizer, graph solver, surface sampling, contour clipping, coplanar simplification, anti-inversion multi-body offset, streaming 3MF byte writer and scene adapters are independently implemented here. The native `three-mf` dialect serializer is reused, attributed and licensed; inventing new slicer encodings would not improve the product.

Reference reviewed: [EllsworOpan/Texture2Paint at 1adffeba84982dc14bb9ca0a9e194669cd976714](https://github.com/EllsworOpan/Texture2Paint/tree/1adffeba84982dc14bb9ca0a9e194669cd976714).

That upstream version **already has advanced contour tracing, shared-edge conformity, color quantization, decal processing and slicer-specific behavior**. We do not claim its geometry algorithm is naive or that this implementation replaces the entire project. The measured comparison below concerns its specific texture-label cleanup worker, not the whole product.

## 1. Sample authored color, not viewport lighting

Base-color texture values are decoded to linear RGB, multiplied by material, enabled vertex-color and instance-color factors, then converted to sRGB/Oklab for quantization. Texture transforms, UV channels, flip and wrapping are considered. Exposure, direct light, environment reflections and wireframe never enter the paint colors.

Where a triangle has a nondegenerate UV footprint within a texture tile, covered texel centers are sampled with a world-surface-area / UV-Jacobian weight. This reduces the bias from UV islands occupying different texture areas. A 5-bit RGB histogram bounds palette-fitting memory while retaining small sampled regions. Sample counts and any budget fallback are reported. The fallback uses seven points per face; it cannot guarantee recovery of features missed by those points.

Palette fitting uses a **deterministic baseline-dominated 6-start ensemble in Oklab** (weighted farthest-first, PCA-bisect optimal 1D variance split, Oklab Wu 3D summed-area variance split, accelerated global k-means, deterministic van der Corput / golden-ratio quantile k-means++, and Ward agglomerative clustering), refined by Hamerly-bounded Lloyd iterations, exact **Hartigan-Wong** single-bin transfers, utility-guided deterministic **Swap-Teleport** moves, projected Gauss-Newton sRGB gamut projection, and a Pareto-gated RGB8 boundary polish. Candidate 0 (weighted farthest-first + Lloyd) is retained as a gamut-feasible baseline for both the unprojected search and final gamut-clamped comparison, guaranteeing that the returned palette never exceeds the gamut-projected single-start farthest-first SSE while remaining 100% deterministic. When fitting an automatic palette in `paintSurface`, an additional Pareto-gated post-labeling refit checks whether area-weighted continuous surface Oklab centroids strictly reduce reconstruction distortion without colliding palette entries. Custom swatches bypass palette fitting.

Oklab and its matrices are due to [Björn Ottosson](https://bottosson.github.io/posts/oklab/). Actual filament reflectance, lighting and printer mixing are not modeled.

## 2. Reconstruct a bounded painted surface

For eligible opaque, untiled, constant-vertex-factor texture groups, the contour tracer operates in two modes matched to texture filtering:

- **Nearest-filtered (`nearest: true`) textures**: exact axis-aligned pixel rectangles (selecting the lowest-count decomposition among horizontal, vertical and maximal-2D rectangle merges), preserving exact sub-face texel area (e.g., exact 1/256 for a single 16×16 texel).
- **Bilinear-filtered (`nearest: false`) continuous textures**: **sub-pixel bilinear Oklab Marching Squares** on mixed cells (with Nielson–Hamann saddle disambiguation and Newton triple/quad-junction splitting with strict convexity certification) combined with maximal rectangles on uniform interiors, eliminating staircased diagonal boundaries and cutting continuous Oklab error and color-boundary perimeter.

Each clipped polygon is triangulated without unnecessary interior Steiner vertices using a 3-tier quality-maximizing triangulator (O(1) quad/pentagon optimal split, Klincsek minimum-weight DP / cached-ear clipping with in-polygon Lawson Delaunay flips, and area-verified fallback). A shared-edge registry and canonical vertex-mark clustering propagate all boundary splits before triangulation, guaranteeing zero hanging interior edges and zero degenerate triangles. After label optimization, **lossless coplanar same-label simplification** merges redundant same-label triangles inside each original source face while locking shared-edge and non-manifold boundary vertices under a symmetric consensus auditor.

Vertex-color gradients, tiled UVs, degenerate UVs and unsupported groups take a conservative shared-edge red/green refinement path with 4-step canonical sub-pixel edge bisection so adjacent faces compute bit-exact identical split points. Split edges are propagated to adjacent faces before triangulation; if the triangle budget cannot accommodate a complete pass, the pass is not partially applied. This sampled path does not have the raster-enumeration guarantee.

For one-body-per-color exports (`splitByColor`), vertex offsets use angle-weighted pseudonormals with clamped miter scaling and a 4-layer anti-inversion / thin-wall clearance guard (directional curvature bound, adaptive flat AABB BVH 4-ray cone opposite-wall clearance with bounded per-ray candidate work, Lipschitz smoothing + local per-triangle inversion damping, and closed-volume certification) so thin plates and high-curvature features remain closed, outward-facing positive-volume solids.

Budgets: at most 500,000 paint input triangles and 1,000,000 output triangles, up to 512 pixels of horizontal tracing resolution, a one-megapixel aggregate contour-label budget, and a forty-million intersection-check budget. Welded vertices and shared edges are identified through Structure-of-Arrays open-addressing integer hash tables rather than text keys, and the page hands the worker flat typed arrays; both are what make the larger budgets practical. Texture readback uses a separate four-megapixel aggregate cap. These limits make failures explicit rather than silently promising arbitrarily high detail.

## 3. Optimize labels with source contrast

For face or pixel node i, let c_i be its source Oklab color, p_k a fixed palette color, and a_i its area normalized by mean node area. For adjacent nodes i,j, let l_ij be normalized shared-edge length (1 on the benchmark grid). We minimize:

```text
E(z) = sum_i a_i ||c_i - p_(z_i)||² / sigma²
     + lambda sum_(i,j) l_ij exp(-||c_i-c_j||² / (2 sigma²)) [z_i != z_j]
```

The first term preserves color fidelity. The second discourages label boundaries where the source colors are similar; it weakens sharply at a strong source-color edge. Default lambda is 0.35 and sigma is 0.075 in the current Oklab implementation. Surface adjacency crosses matching edges within a source mesh group, never arbitrary image neighbors across separate objects. Non-manifold adjacency is reported and not used for smoothing.

For **two labels, up to 100,000 nodes and a bounded operation count**, a flat Structure-of-Arrays **Boykov–Kolmogorov** minimum-cut solver with Neumaier terminal pre-cancellation, exact **Kovtun persistency peeling**, 1-hop S–T pre-augmentation, and stack-verified orphan cycle guards solves the fixed energy to floating-point tolerance. The solver is tested against exhaustive enumeration on 30 seeded five-node graphs and differential Dinic checks across randomized graphs. An operation-limited min-cut falls back explicitly; a partial flow is never advertised as optimal.

For **3–16 colors**, the solver combines exact multi-label Kovtun persistency peeling, O(n + m) connected-component collective flips, and auxiliary-node-free **exact Alpha-Expansion** (Boykov–Veksler–Zabih, provable 2-approximation for metric Potts energies) with conditional **Alpha-Beta Swap** and active-frontier ICM polish. Graphs above the direct expansion node cap use contrast-preserving supernode contraction with 2-hop boundary-band refinement. Every accepted move is gated by the exact global Potts energy, guaranteeing strict monotonicity (`E(z_{t+1}) <= E(z_t)`) across every step. The report identifies the chosen solver (`binary-min-cut`, `alpha-expansion`, `multiscale-alpha-expansion`, or `icm`).

## Reproducible comparative experiment

Run `npm run benchmark`. It writes every trial and the full summary to `docs/benchmark.json`. CI retains that file as an artifact.

Baseline is the **actual** upstream `src/texture-processing-worker.js`, Git blob `1cfbb248c33ece62c06a717a9d03e745868099bd`, executed unmodified in a Node VM. The script verifies its blob hash first. The original MIT notice is alongside the reference. It is not shipped in the runtime application.

There are 20 deterministic seeds per family, 64×64 grids, identical fixed palettes and initial nearest-color labels. Compare upstream cleanup off, one smoothing pass, and min-island-size 8 plus one smoothing pass. Our implementation additionally consumes source colors; this is the architectural change being evaluated, not hidden equal-input parity. No palette-fitting, contour-processing, slicer or human print-quality result is inferred from these tests.

| Seeded family / metric | Upstream off | Smooth 1 | Despeckle 8 + smooth 1 | Contrast-aware |
| --- | ---: | ---: | ---: | ---: |
| Small authored detail: recall, higher is better | 100% | 5.381% | 5.381% | 100% |
| Near-threshold color noise: wrong labels, lower is better | 16.675% | 2.207% | 0.614% | 0.077% |
| High-contrast impulse noise: wrong labels, lower is better | 2.981% | 0.0195% | 0% | 2.981% |

Numbers above are deterministic label metrics across the 20 seeds; timings in `docs/benchmark.json` are host-dependent and include distinct amounts of work (local Bun timings for `contrast-aware` dropped from ~17.9 / 45.2 / 6.9 ms to ~1.9 / 2.8 / 0.7 ms with the flat Boykov–Kolmogorov + Kovtun peeling solver).

**Supported conclusion:** for these synthetic cases and fixed settings, using source contrast preserves small high-contrast details while reducing low-contrast label noise more effectively than the enabled majority/despeckle baseline.

**Important counterexample:** strong black speckles on a white background are preserved by our method. Without extra semantic information they are indistinguishable from authored eyes, dots or thin markings. Upstream despeckling is better in that case. Upstream cleanup off also preserves the authored details perfectly. There is no universal winner, and no honest claim that this whole product is better than Texture2Paint.

## Still unverified or outside this release

Real user-model distributions, parameter sweeps, physical slicer/toolpath/print results, filament waste, full upstream pipeline comparisons, and broad browser/GPU portability require separate experiments. Native 3MF write/read roundtrips establish serialization behavior, not a successful slice or physical print. Transparent decals, mesh repair, virtual extruders, GPU-only deformation and advanced printer profiles are deliberately not reimplemented here.
