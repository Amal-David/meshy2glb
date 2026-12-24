# Changelog

## Unreleased

### Added

- **Mesh check.** Each model is checked when it opens for open edges, edges shared by three or more faces, flipped faces and separate pieces. **Show problems** highlights them on the model, and a closed model shows its solid volume at the chosen print size.
- **Repair mesh.** Removes small loose pieces, cuts out faces that meet badly, turns wrong faces and fills small holes.
- **Reduce triangles.** Brings a model down to a target count, for example under the paint limit, with textures, colors and rigs intact.
- **Check for printing.** Finds overhangs past 45° and walls thinner than a chosen thickness at the current print size, and highlights them.
- **Undo all edits** returns to the model as opened.

## 0.3.0

### Added

- **Printer presets** for Bambu Lab (X1 / P1 / P2S / A1, A1 mini, H2S), Snapmaker (U1, J1 / J1s, Artisan) and Prusa (MK4 / MK3 with MMU3, XL). A preset caps the paint colors at what the printer can load, selects the matching slicer encoding and supplies the build volume.
- **Print size in millimeters.** Set the height you want; the export panel shows the resulting size, says whether it fits the chosen printer, and can scale the model to the largest size that fits.
- **Bed placement.** Painted 3MF, the per-color exports and print-ready STL are written Z up, resting on the bed and centered on it.
- **One body per color**, as a single 3MF with a filament assigned to each body or as a ZIP of aligned STLs, for Snapmaker Luban, Cura and other slicers that do not read paint data.
- **Print-ready STL** (on by default): millimeters at the chosen size instead of raw model units.

### Changed

- **Larger models.** Painting accepts 500,000 visible triangles (was 150,000) and runs about seven times faster. The displayed-geometry snapshot accepts 5,000,000 triangles.
- **Painted 3MF export is much faster.** A one-million-triangle export takes about 4 seconds instead of about a minute, and no longer needs several gigabytes of memory.
- **Slicer-readable GLB and glTF.** `.meshy` files and compressed or quantized GLBs are decoded to standard float geometry, which fixes "file contains no geometry" in strict importers ([#3](https://github.com/Amal-David/meshy2glb/issues/3)).

### Notes

- The per-color exports are verified for closed, correctly oriented bodies and against the 3MF reader. They have not been opened in every slicer; preview the sliced result before printing.
