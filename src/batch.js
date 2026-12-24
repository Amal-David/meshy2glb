// Converts several models, one after another, into ZIP archives. One that fails is reported and skipped.
import { loadModel } from './model-loader.js';
import { disposeObject } from './viewer.js';
import { exportModel, fileExtension, printExtent, SIZED } from './export.js';
import { zip } from './print.js';

// Browsers refuse much larger arrays; past this the results go into a further archive.
const ARCHIVE_LIMIT = 1024 ** 3;
export const baseName = name => name.replace(/\.[^.]*$/, '').split(/[\\/]/).pop().replace(/[\x00-\x1f<>:"|?*]/g, '_') || 'model';

// height: print height in millimeters for the formats that have one; without it, 1000 mm per unit.
export async function convertBatch(models, files, { format, height, onArchive, onProgress = () => {}, signal, limit = ARCHIVE_LIMIT, ...options }) {
  const taken = new Set(), failed = [], warnings = []; let entries = [], size = 0, archives = 0, converted = 0;
  // An archive the browser has no memory for is tried again as two halves.
  const pack = list => {
    let archive; try { archive = zip(list); } catch (error) { if (list.length > 1) { const half = list.length >> 1; pack(list.slice(0, half)); pack(list.slice(half)); } else failed.push({ name: list[0].name, reason: error.message }); return; }
    converted += list.length; onArchive(archive, ++archives);
  };
  const flush = () => { const list = entries; entries = []; size = 0; if (list.length) pack(list); };
  for (const [index, file] of models.entries()) {
    if (signal?.aborted) throw new Error('Operation cancelled');
    onProgress(index, file.name);
    let asset = null;
    try {
      asset = await loadModel({ buffer: await file.arrayBuffer(), name: file.name, primaryFile: file, files, signal });
      const base = baseName(file.name), y = SIZED.has(format) && height > 0 ? printExtent(asset.object)[1] : 0;
      const data = await exportModel(asset, { ...options, signal, onWarning: reason => warnings.push({ name: file.name, reason }), format, name: base, scale: y > 0 ? height / y : 1000, printReady: true });
      const bytes = new Uint8Array(await new Blob([data]).arrayBuffer());
      signal?.throwIfAborted();
      if (size + bytes.length > limit) flush();
      let name = `${base}.${fileExtension(format)}`; for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i}).${fileExtension(format)}`;
      taken.add(name.toLowerCase()); entries.push({ name, bytes }); size += bytes.length;
    } catch (error) { if (signal?.aborted) throw new Error('Operation cancelled'); failed.push({ name: file.name, reason: error.message }); }
    finally { if (asset) { asset.resources.dispose(); disposeObject(asset.object); } }
  }
  flush(); return { converted, failed, warnings, archives };
}
