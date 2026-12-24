import { checkMesh } from './mesh-check.js';
import { repairMeshes } from './mesh-repair.js';
import { checkPrint } from './print-check.js';
const actions = {
  check: ({ parts }) => checkMesh(parts),
  repair: ({ parts, options }) => repairMeshes(parts, options),
  print: ({ parts, options }) => checkPrint(parts, options),
  async reduce({ parts, options }) {
    const { reduceMeshes } = await import('./mesh-reduce.js'), reduced = await reduceMeshes(parts, options.target);
    // Reduction can pinch a closed surface in a few places; close it again.
    return { parts: checkMesh(parts).closed ? repairMeshes(parts.map((part, i) => ({ ...part, ...reduced[i] })), { keepLoose: true }).parts : reduced };
  }
};
self.onmessage = async ({ data }) => {
  try { self.postMessage({ result: await actions[data.action](data) }); }
  catch (error) { self.postMessage({ error: error.message }); }
};
