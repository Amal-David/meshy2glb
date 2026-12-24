import * as THREE from 'three';
import { Viewer, disposeObject } from './viewer.js';
import { FORMATS, extension, importUrl } from './input.js';
import { loadModel } from './model-loader.js';
import { baseName, convertBatch } from './batch.js';
import { workerJob } from './jobs.js';
import { makePaintInput, paintTransfer, paintedScene } from './paint-adapter.js';
import { exportModel, printExtent, download, formatNotes, PAINT_ONLY, SIZED, fileExtension } from './export.js';
import { editModel, liveClips, meshParts, turnModel } from './mesh-edit.js';
import { describeRepair } from './mesh-repair.js';
import { describePrint, squareCm as area } from './print-check.js';
import { describeMesh } from './mesh-check.js';
import { PRINTERS, MAX_COLORS, printerById, colorLimit, colorAdvice, printSize, fitsBed, fitScale, bounds } from './print.js';

const $ = id => document.getElementById(id);
let viewer, asset = null, painted = null, paintRoot = null, generation = 0, controller = null, exportBusy = false, working = false;
function status(message, kind = '') { $('status-text').textContent = message; $('status').dataset.kind = kind; }
try { viewer = new Viewer({ container: $('viewport') }); }
catch { status('WebGL could not start. Try a browser with hardware acceleration enabled.', 'error'); }
function busy(value) {
  working = value; $('cancel-btn').hidden = !value;
  for (const id of ['download-btn', 'paint-btn', 'repaint-btn', 'repair-btn', 'reduce-btn', 'print-check-btn', 'orient-btn', 'lay-btn', 'base-btn', 'undo-btn', 'batch-btn']) $(id).disabled = value || exportBusy;
}
async function job(action) {
  if (!viewer) return;
  if (exportBusy) { status('Finish the current export before opening or processing another model.', 'error'); return; }
  stopLaying(); controller?.abort(); const token = ++generation, current = new AbortController(); controller = current; busy(true);
  try { await action(current.signal, () => token === generation); }
  catch (error) { if (token === generation) status(error.message || 'The operation failed', 'error'); }
  finally { if (token === generation) { busy(false); controller = null; } }
}
function cleanPaint() { if (paintRoot) disposeObject(paintRoot); painted = null; paintRoot = null; $('palette').replaceChildren(); $('paint-report').textContent = ''; $('repaint-btn').hidden = true; $('original-btn').disabled = true; $('export-content').options[1].disabled = true; }
function commit(next) {
  const previous = [asset, original].filter(Boolean); original = null; show(next);
  for (const item of previous) { item.resources.dispose(); disposeObject(item.object); }
  status('Model ready. Original source and preview are kept separate.', 'success');
}
function show(next) {
  stopLaying(); viewer.loadObject(next.object); cleanPaint(); asset = next;
  $('empty').hidden = true;
  for (const id of ['view-tools', 'mesh-tools', 'paint-tools', 'export-tools']) $(id).hidden = false;
  $('undo-btn').hidden = !next.edited; $('export-content').options[0].text = next.edited ? 'Edited model' : 'Original asset';
  $('model-info').textContent = `${next.name} · ${next.type.toUpperCase()} · ${next.triangles.toLocaleString()} triangles${next.edited ? ' · edited' : ''}`;
  $('animation').replaceChildren(new Option('Stopped', ''));
  (next.animations ?? []).forEach((c, i) => $('animation').add(new Option(`${c.name || `Clip ${i + 1}`} · ${c.duration.toFixed(1)} s`, String(i))));
  $('animation-row').hidden = !next.animations?.length;
  extents.clear(); $('export-content').value = 'original'; if (!next.edited) $('format-select').value = firstFormat; updateExport();
  runMeshCheck(next);
}
// Runs beside the other jobs, so exporting and painting never wait for it.
let meshCheck = null, printResult = null, checkController = null;
const inMeshWorker = (action, parts, options, signal) => workerJob('./mesh-worker.js', { action, parts, options }, { signal, transfer: parts.flatMap(part => Object.values(part).filter(ArrayBuffer.isView).map(view => view.buffer)) });
async function runMeshCheck(source) {
  checkController?.abort(); const { signal } = checkController = new AbortController();
  meshCheck = null; clearPrintCheck(); highlight(null); $('problems-btn').hidden = true; $('mesh-check').dataset.kind = ''; $('mesh-check').textContent = 'Mesh check: running…';
  // Let the new model appear before its triangles are read.
  await new Promise(resolve => setTimeout(resolve, 50));
  if (signal.aborted) return;
  try {
    const result = await inMeshWorker('check', meshParts(source.object), undefined, signal);
    if (signal.aborted) return;
    meshCheck = result; $('mesh-check').textContent = describeMesh(result); $('mesh-check').dataset.kind = result.volume > 0 ? 'success' : 'error';
    $('problems-btn').hidden = !(result.badEdges.length || result.looseFaces.length); $('problems-partial').hidden = !result.partial; updateSize();
  } catch (error) { if (!signal.aborted) $('mesh-check').textContent = `Mesh check not available: ${error.message}`; }
}
// One set of highlights at a time: 'mesh', 'print' or null.
function highlight(which) {
  viewer.highlight(which === 'mesh' ? [{ faces: meshCheck.looseFaces, color: 0x3ee6ff, through: true, dots: true }, { edges: meshCheck.badEdges, color: 0xff3b5c, through: true }]
    : which === 'print' ? [{ faces: printResult.overhangFaces, color: 0xffd23e }, { faces: printResult.thinFaces, color: 0xff6fe0, dots: true }] : null, (which === 'mesh' ? meshCheck : printResult)?.origin);
  // Both are located in the original pose.
  if (which && $('animation').value) { $('animation').value = ''; viewer.loadObject(asset.object); }
  for (const [name, button, key] of [['mesh', 'problems-btn', 'problems-key'], ['print', 'print-show-btn', 'print-key']]) { $(button).setAttribute('aria-pressed', String(which === name)); $(key).hidden = which !== name; }
}
for (const [name, button] of [['mesh', 'problems-btn'], ['print', 'print-show-btn']]) $(button).onclick = () => highlight($(button).getAttribute('aria-pressed') === 'true' ? null : name);
function clearPrintCheck() {
  if ($('print-show-btn').getAttribute('aria-pressed') === 'true') highlight(null);
  printResult = null; $('print-check').textContent = ''; $('print-show-btn').hidden = true;
}
$('print-check-btn').onclick = () => job(async (signal, current) => {
  needClosedMesh(); const scale = printScale(), minWall = Number($('min-wall').value); status('Looking for overhangs and thin walls…'); clearPrintCheck();
  const result = await inMeshWorker('print', meshParts(asset.object), { scale, minWall }, signal);
  if (!current()) return;
  if (printScale() !== scale || Number($('min-wall').value) !== minWall) { status('The size changed during the check. Check again.', 'error'); return; }
  printResult = result; $('print-check').textContent = `${describePrint(result)} Change the size under Export, with STL or 3MF chosen.`;
  const found = result.overhangFaces.length || result.thinFaces.length; $('print-show-btn').hidden = !found; if (found) highlight('print');
  status('Print check finished. The sliced preview has the final word.', 'success');
});
$('min-wall').oninput = clearPrintCheck;
// Edited copies share materials and textures with the original, which Undo needs, so only
// geometry is freed. Three.js uploads the original's again if it is shown.
const releaseGeometry = root => root.traverse(node => node.geometry?.dispose());
// The model as opened, kept while edits are in place.
let original = null;
function replaceModel(source, object, triangles = source.triangles) {
  original ??= source;
  // Without its source bytes, the GLB export is written from the edited model.
  show({ ...source, object, animations: liveClips(object, source.animations), triangles, sourceBuffer: null, sourceJson: null, edited: true });
  releaseGeometry(source.object);
}
// verify: checks the edited object before it is shown, and throws if it cannot be used.
async function edit(action, options, describe, { precondition, verify } = {}) {
  await job(async (signal, current) => {
    precondition?.();
    const source = asset, { parts, apply } = editModel(source.object, action === 'flatten'), result = await inMeshWorker(action, parts, options, signal);
    if (!current() || asset !== source) return;
    // Without a change, keep the source bytes for export.
    if (result.report && !['collapsed', 'loosePieces', 'cut', 'turned', 'filledHoles'].some(name => result.report[name])) { status(describe(result), 'success'); return; }
    const triangles = result.parts.reduce((sum, part) => sum + part.materialIds.length, 0); if (!triangles) throw new Error('That would remove the whole model');
    const object = apply(result.parts, result.plane); await verify?.(object, signal); if (!current()) return;
    replaceModel(source, object, triangles);
    status(`${describe(result, triangles)} ${source.triangles.toLocaleString()} → ${triangles.toLocaleString()} triangles.`, 'success');
  });
}
$('repair-btn').onclick = () => { status('Repairing the mesh…'); edit('repair', { small: Math.max(0, Number($('repair-size').value) || 0) / 100 }, result => `Repair: ${describeRepair(result.report)}.`); };
$('reduce-btn').onclick = () => { const target = Number($('reduce-target').value); status('Reducing triangles…'); edit('reduce', { target }, (_, triangles) => triangles > target * 1.01 ? 'Stopped above the target, because going lower would tear texture or material borders.' : 'Reduced.'); };
const printScale = () => Number($('print-scale').value);
const sameScale = scale => { if (printScale() !== scale) throw new Error('The print size changed meanwhile. Try again.'); };
function needClosedMesh() {
  if (!meshCheck) throw new Error('Wait for the mesh check to finish');
  if (!meshCheck.closed || meshCheck.inward === meshCheck.pieces) throw new Error('This needs a closed mesh, to know which side is inside. Repair the mesh first.');
}
$('orient-btn').onclick = () => job(async (signal, current) => {
  needClosedMesh(); status('Trying different ways up…');
  const source = asset, scale = printScale(), { down, turned, before, after, contact } = await inMeshWorker('orient', meshParts(source.object), { scale }, signal);
  if (!current() || asset !== source) return;
  sameScale(scale);
  if (!turned) { status(`Already the best way up: ${before ? `${area(before)} overhangs` : 'no overhangs'}.`, 'success'); return; }
  replaceModel(source, turnModel(source.object, down));
  status(`Turned. Overhang: ${area(before)} → ${after ? area(after) : 'none'}. ${contact < 0.1 ? 'Little of it touches the bed; a flat base would help.' : `${area(contact)} rests on the bed.`}`, 'success');
});
// Waits for a click on the model, in the pose it was opened in.
function stopLaying() { viewer?.pick(null); $('lay-btn').setAttribute('aria-pressed', 'false'); }
$('lay-btn').onclick = () => {
  if (!asset || working || exportBusy) return;
  if ($('lay-btn').getAttribute('aria-pressed') === 'true') { stopLaying(); status('Cancelled'); return; }
  $('animation').value = ''; viewer.loadObject(asset.object); $('lay-btn').setAttribute('aria-pressed', 'true'); status('Click the face the model should stand on.');
  viewer.pick(picked => { stopLaying(); job(async (signal, current) => {
    const source = asset, { down } = await inMeshWorker('lay', meshParts(source.object), picked, signal);
    if (!current() || asset !== source) return;
    if (down[1] < -1 + 1e-9) { status('That face is on the bed already.', 'success'); return; }
    replaceModel(source, turnModel(source.object, down)); status('Turned. The picked face is on the bed.', 'success');
  }); });
};
$('base-btn').onclick = () => { const scale = printScale(), height = Number($('base-height').value); status('Cutting a flat base…'); edit('flatten', { height: height / scale }, ({ contact }) => `Flat base cut: ${area(contact * scale * scale / 100)} rests on the bed.`, { precondition: needClosedMesh, verify: async (object, signal) => {
  // Parts with different transforms can round a point they share differently.
  if (!(await inMeshWorker('check', meshParts(object), undefined, signal)).closed) throw new Error('The base would leave gaps where parts of this model meet. Try another height.');
  sameScale(scale);
} }); };
$('undo-btn').onclick = () => { if (!original || working || exportBusy) return; const edited = asset.object; const format = $('format-select').value; show(original); $('format-select').value = format; updateExport(); original = null; releaseGeometry(edited); status('Back to the model as opened.', 'success'); };
async function openFiles(fileList) {
  const files = Array.from(fileList), models = files.filter(f => FORMATS.has(extension(f.name)));
  if (!models.length) { status('No supported model found. Include the model as well as its companion files.', 'error'); return; }
  const primary = models[0];
  await job(async (signal, current) => {
    offerBatch(models, files);     status(`Opening ${primary.name}…`);
    const next = await loadModel({ buffer: await primary.arrayBuffer(), name: primary.name, primaryFile: primary, files, signal });
    if (!current()) { next.resources.dispose(); disposeObject(next.object); return; }
    commit(next);
    if (models.length > 1) status(`Opened ${primary.name}. To convert all ${models.length} models, use Convert all.`, 'success');
  });
}
// Several models: one is shown, and all can be converted together.
let batch = null;
for (const option of $('format-select').options) if (!PAINT_ONLY.has(option.value)) $('batch-format').add(new Option(option.text, option.value));
function offerBatch(models, files) {
  batch = models.length > 1 ? { models, files } : null; $('batch').hidden = !batch; $('batch-failed').replaceChildren();
  if (batch) $('batch-summary').textContent = `${models.length} models chosen. The ZIP is made from the files as they are, without edits to the model shown.`;
}
$('batch-format').onchange = () => { $('batch-height-row').hidden = !SIZED.has($('batch-format').value); };
$('batch-btn').onclick = () => batch && job(async (signal, current) => {
  const { models, files } = batch, format = $('batch-format').value; $('batch-failed').replaceChildren();
  const { converted, failed, warnings, archives } = await convertBatch(models, files, {
    format, height: Number($('batch-height').value), bed: printer()?.bed, ...compactOptions(), signal,
    onProgress: (index, name) => status(`Converting ${index + 1} of ${models.length}: ${name}…`),
    onArchive: (bytes, number) => { if (current()) download(bytes, `meshy2glb-${format}${number > 1 ? `-${number}` : ''}.zip`); }
  });
  if (!current()) return;
  for (const { name, reason } of [...failed, ...warnings]) { const item = document.createElement('li'); item.textContent = `${name}: ${reason}`; $('batch-failed').append(item); }
  status(`${converted} of ${models.length} models converted${archives > 1 ? ` into ${archives} ZIP files. If fewer were saved, allow this page to download several files and convert again` : ''}.${failed.length || warnings.length ? ' See the notes under Convert all.' : ''}`, failed.length ? 'error' : 'success');
});
$('open-btn').onclick = () => $('picker').click(); $('folder-btn').onclick = () => $('folder-picker').click();
for (const id of ['picker', 'folder-picker']) $(id).onchange = () => { openFiles($(id).files); $(id).value = ''; };
$('url-form').onsubmit = event => { event.preventDefault(); openUrl($('model-url').value); };
async function openUrl(text) {
  await job(async (signal, current) => {
    status('Resolving model URL…');
    const input = await importUrl(text, { signal, progress: bytes => { if (current()) status(`Downloading model: ${(bytes / 1048576).toFixed(1)} MiB…`); } });
    const next = await loadModel({ ...input, signal });
    if (!current()) { next.resources.dispose(); disposeObject(next.object); return; }
    offerBatch([]); commit(next);
  });
}
$('cancel-btn').onclick = () => { controller?.abort(); ++generation; controller = null; busy(false); status('Cancelled'); };
let dragDepth = 0;
addEventListener('dragenter', event => { event.preventDefault(); dragDepth++; $('drop-overlay').hidden = false; });
addEventListener('dragover', event => event.preventDefault());
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').hidden = true; } });
addEventListener('drop', event => {
  event.preventDefault(); dragDepth = 0; $('drop-overlay').hidden = true;
  if (event.dataTransfer.files.length) openFiles(event.dataTransfer.files);
  else { const text = (event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain')).split('\n').find(s => s.trim() && !s.startsWith('#'))?.trim(); if (text) { $('model-url').value = text; openUrl(text); } }
});
// The format a search page asked for with #format=, chosen whenever a model opens.
let firstFormat = 'glb';
// A handoff URL may prefill the form, but never initiates network access itself.
function receiveLink() {
  try {
    const link = new URLSearchParams(location.hash.slice(1)), format = link.get('format'), text = link.get('url');
    if ([...$('batch-format').options].some(option => option.value === format)) { firstFormat = $('batch-format').value = format; $('batch-format').onchange(); if (asset && !asset.edited) { $('format-select').value = format; updateExport(); } }
    if (text) { $('model-url').value = text; history.replaceState(null, '', location.pathname + location.search); status('Link received. Review the URL, then click Open URL.'); }
  } catch { /* An invalid fragment is not an import. */ }
}
receiveLink(); addEventListener('hashchange', receiveLink);
for (const [id, method] of [['exposure','setExposure'], ['environment','setEnvIntensity'], ['direct','setDirectLight'], ['ambient','setAmbientLight']]) $(id).oninput = e => viewer?.[method](Number(e.target.value));
$('background').onchange = e => viewer?.setBackground(e.target.value);
for (const [id, method] of [['wireframe','setWireframe'], ['rotate','setAutoRotate']]) $(id).onclick = () => { const on = $(id).getAttribute('aria-pressed') !== 'true'; $(id).setAttribute('aria-pressed', String(on)); viewer?.[method](on); };
$('reset').onclick = () => viewer?.resetCamera();
$('animation').onchange = e => { if (asset) { stopLaying(); if (e.target.value) highlight(null); viewer.loadObject(asset.object); viewer.play(e.target.value === '' ? null : asset.animations[Number(e.target.value)]); } };
function paletteInputs() { return [...$('palette').querySelectorAll('input')].map(i => [1,3,5].map(at => parseInt(i.value.slice(at, at + 2), 16) / 255)); }
async function generatePaint(usePalette = false) {
  if (!asset) return;
  const source = asset;
  await job(async (signal, current) => {
    status('Reading authored textures from the original pose…');
    await new Promise(resolve => requestAnimationFrame(resolve));
    const input = makePaintInput(source.object), customPalette = usePalette ? paletteInputs() : undefined;
    status('Tracing color boundaries and optimizing paint labels…');
    const result = await workerJob('./paint-worker.js', { ...input, options: { count: Number($('color-count').value), levels: Number($('paint-detail').value), strength: Number($('cleanup').value), palette: customPalette } }, { signal, transfer: paintTransfer(input) });
    if (!current() || asset !== source) return;
    const next = paintedScene(result); viewer.loadObject(next); cleanPaint(); painted = result; paintRoot = next; extents.delete('painted');
    result.palette.forEach((color, i) => { const swatch = document.createElement('input'); swatch.type = 'color'; swatch.value = '#' + color.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join(''); swatch.setAttribute('aria-label', `Palette color ${i + 1}`); $('palette').append(swatch); });
    $('repaint-btn').hidden = false; $('original-btn').disabled = false; $('export-content').options[1].disabled = false; $('export-content').value = 'painted'; $('animation').value = ''; updateExport();
    const r = result.report;
    $('paint-report').textContent = `${result.palette.length} colors · ${r.inputTriangles.toLocaleString()} → ${r.outputTriangles.toLocaleString()} triangles. Cleanup applied ${r.changed} label updates (${r.solver}). ${r.trace?.tracedFaces ?? 0} source faces traced; ${r.trace?.fallbackFaces ?? 0} use sampled refinement. ${r.budgetReached || r.sampleBudgetReached ? 'A processing budget was reached; inspect detail carefully.' : ''}`;
    status('Paint snapshot ready. Preview it before exporting; original data is unchanged.', 'success');
  });
}
$('paint-btn').onclick = () => generatePaint(); $('repaint-btn').onclick = () => generatePaint(true);
$('original-btn').onclick = () => { if (asset) viewer.loadObject(asset.object); };
// Printer choice: caps the colors a fixed-slot printer can load and sizes the bed check.
const printer = () => printerById($('printer').value);
for (const item of PRINTERS) $('printer').add(new Option(item.name, item.id));
function updatePrinter() {
  const item = printer(), limit = colorLimit(item), count = $('color-count');
  count.max = String(limit); if (Number(count.value) > limit) count.value = String(limit);
  $('printer-note').textContent = colorAdvice(item, Number(count.value) || 0); $('printer-note').hidden = !item;
}
$('printer').onchange = () => {
  const item = printer(); if (item) $('slicer-target').value = item.slicer;
  try { localStorage.setItem('printer', $('printer').value); } catch { /* Storage may be unavailable; the choice then lasts for this visit. */ }
  updatePrinter(); updateSize();
};
$('color-count').addEventListener('input', updatePrinter);
try { const saved = localStorage.getItem('printer'); if (printerById(saved)) { $('printer').value = saved; $('slicer-target').value = printer().slicer; } } catch { /* No saved choice. */ }
// Extent in model units ([x, y, z], Y up) of what the current export would write.
const extents = new Map();
function modelExtent() {
  const mode = $('export-content').value === 'painted' && painted ? 'painted' : 'original';
  if (!extents.has(mode)) {
    if (mode === 'painted') extents.set(mode, bounds(painted.positions).extent);
    else { let extent = [0, 0, 0]; try { extent = printExtent(asset.object); } catch { /* Nothing to print; the export says why. */ } extents.set(mode, extent); }
  }
  return extents.get(mode);
}
const millimeters = value => value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
const tidyVolume = value => value.toLocaleString('en-US', { maximumSignificantDigits: 3 });
const tidy = value => String(Number(value.toPrecision(6)));
function updateSize(from) {
  if (!asset || $('scale-row').hidden || $('size-rows').hidden) return;
  const extent = modelExtent(), item = printer();
  if (from === 'height' && extent[1] > 0 && Number($('print-height').value) > 0) $('print-scale').value = tidy(Number($('print-height').value) / extent[1]);
  const scale = printScale(), valid = Number.isFinite(scale) && scale > 0;
  if (from) clearPrintCheck();
  if (from !== 'height' && valid && extent[1] > 0) $('print-height').value = tidy(extent[1] * scale);
  $('fit-btn').hidden = !item || !(extent[1] > 0);
  if (!valid) { $('print-size').textContent = 'Enter a height or a scale above zero.'; return; }
  const size = printSize(extent, scale), volume = meshCheck?.volume > 0 ? ` Solid volume: ${tidyVolume(meshCheck.volume * scale ** 3 / 1000)} cm³.` : '', text = `Print size: ${size.map(millimeters).join(' × ')} mm (X × Y × Z).${volume}`;
  if (!item) $('print-size').textContent = `${text} Choose a printer under Texture to paint to check the fit.`;
  else if (fitsBed(size, item.bed)) $('print-size').textContent = `${text} Fits ${item.name} (${item.bed.join(' × ')} mm).`;
  else $('print-size').textContent = `${text} Too large for ${item.name} (${item.bed.join(' × ')} mm): the tallest that fits is ${millimeters(extent[1] * fitScale(extent, item.bed))} mm.`;
  $('print-size').dataset.kind = item && !fitsBed(size, item.bed) ? 'error' : '';
}
$('print-height').oninput = () => updateSize('height'); $('print-scale').oninput = () => updateSize('scale'); $('print-ready').onchange = () => updateExport();
$('fit-btn').onclick = () => { const item = printer(); if (!item || !asset) return; $('print-scale').value = tidy(fitScale(modelExtent(), item.bed) * 0.999); updateSize('scale'); };
const compactOptions = () => ({ maxTexture: Number($('max-texture').value), packGeometry: $('pack-geometry').checked });
function updateExport() {
  const mode = $('export-content').value, format = $('format-select').value;
  $('scale-row').hidden = !SIZED.has(format); $('compact-row').hidden = format !== 'glb-small';
  $('slicer-row').hidden = format !== '3mf' && format !== '3mf-parts'; $('print-ready-row').hidden = format !== 'stl'; $('depth-row').hidden = format !== '3mf-parts' && format !== 'stl-parts';
  $('size-rows').hidden = format === 'stl' && !$('print-ready').checked;
  $('export-note').textContent = mode === 'geometry' ? 'Visible displayed geometry at the current pose, baked into world space as plain float positions. GLB only, up to 5,000,000 triangles; textures, normals, rigs and animation are not retained.' : (asset?.edited && mode === 'original' ? 'Includes your edits. ' : '') + (asset?.edited && format === 'glb' && mode === 'original' ? 'Written from the edited model, with supported scene data and clips.' : formatNotes[format]);
  for (const option of $('format-select').options) option.disabled = (mode === 'geometry' && option.value !== 'glb') || (PAINT_ONLY.has(option.value) && mode !== 'painted');
  if ($('format-select').selectedOptions[0]?.disabled) { $('format-select').value = 'glb'; updateExport(); return; }
  updateSize();
}
$('export-content').onchange = () => { if ($('export-content').value === 'painted' && paintRoot) viewer.loadObject(paintRoot); if ($('export-content').value === 'original' && asset) viewer.loadObject(asset.object); updateExport(); };
$('format-select').onchange = updateExport;
$('download-btn').onclick = async () => {
  if (!asset || working || exportBusy) return;
  exportBusy = true; busy(false);
  const source = asset, format = $('format-select').value, mode = $('export-content').value;
  const name = baseName(source.name), warnings = [];
  try {
    status(`Exporting ${mode} as ${format.toUpperCase()}…`);
    const payload = await exportModel(source, { format, mode, painted, paintedRoot: paintRoot, geometryRoot: viewer.currentModel, scale: printScale(), slicer: $('slicer-target').value, bed: printer()?.bed, depthMm: Number($('color-depth').value), printReady: $('print-ready').checked, name, onWarning: text => warnings.push(text), ...compactOptions() });
    const file = `${name}${mode !== 'original' ? '-' + mode : source.edited ? '-edited' : ''}${{ '3mf-parts': '-parts', 'stl-parts': '-parts', 'glb-small': '-small' }[format] ?? ''}.${fileExtension(format)}`;
    download(payload, file);
    status(warnings.length ? `Export generated: ${file}. It ${warnings.join('; ')}.` : `Export generated: ${file}. Review the stated format limitations.`, warnings.length ? '' : 'success');
  } catch (e) { status(e.message, 'error'); }
  finally { exportBusy = false; busy(false); }
};
$('sample-btn').onclick = () => job(async () => {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128; const c = canvas.getContext('2d');
  c.fillStyle = '#eee8d7'; c.fillRect(0,0,128,128); c.fillStyle = '#22457b'; c.fillRect(8,8,112,20); c.fillStyle = '#ca653a'; c.fillRect(18,42,92,62); c.fillStyle = '#142436'; c.fillRect(38,56,12,12); c.fillRect(78,56,12,12); c.fillRect(48,86,32,6);
  const map = new THREE.CanvasTexture(canvas); map.colorSpace = THREE.SRGBColorSpace; map.magFilter = THREE.NearestFilter;
  const object = new THREE.Group(); object.add(new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial({ map, roughness: 0.8 })));
  commit({ object, type:'sample', name:'paint-sample.glb', triangles:12, animations:[], resources:{dispose() {}} });
});
updatePrinter(); updateExport();
