import { checkMesh } from './mesh-check.js';
import { repairMeshes, REPAIR_LIMIT } from './mesh-repair.js';
import { checkPrint } from './print-check.js';
import { bestDown, faceDown } from './orient.js';
import { flattenBase } from './flat-base.js';
const actions = {
  check: ({ parts }) => checkMesh(parts),
  repair: ({ parts, options }) => repairMeshes(parts, options),
  print: ({ parts, options }) => checkPrint(parts, options),
  orient: ({ parts, options }) => bestDown(parts, options),
  lay: ({ parts, options }) => faceDown(parts, options),
  flatten: ({ parts, options }) => flattenBase(parts, options),
  async reduce({ parts, options }) {
    const { reduceMeshes } = await import('./mesh-reduce.js'), reduced = await reduceMeshes(parts, options.target), whole = parts.map((part, i) => ({ ...part, ...reduced[i] }));
    // Reduction can pinch a closed surface in a few places; close it again. Every hole that
    // leaves is of our own making, so any size may be filled.
    const pinched = !checkMesh(whole).closed && checkMesh(parts).closed && reduced.reduce((sum, part) => sum + part.materialIds.length, 0) <= REPAIR_LIMIT;
    return { parts: pinched ? repairMeshes(whole, { keepLoose: true, small: 1, contacts: 1 }).parts : reduced };
  }
};
const buffers = value => ArrayBuffer.isView(value) ? [value.buffer] : value && typeof value === 'object' ? Object.values(value).flatMap(buffers) : [];
self.onmessage = async ({ data }) => {
  try { const result = await actions[data.action](data); self.postMessage({ result }, buffers(result)); }
  catch (error) { self.postMessage({ error: error.message }); }
};
