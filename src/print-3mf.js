// Streaming 3MF writer for large painted models.
//
// The vendored Texture2Paint writer knows each slicer's dialect but builds an XML
// node per vertex and triangle, which costs about a minute and several gigabytes
// at a million triangles. Here it writes a tiny stand-in document with the same
// parts, objects and paint regions; the stand-in meshes are then replaced by the
// real ones, written straight to bytes. Every slicer-specific detail still comes
// from the vendored writer. If its output ever stops matching the expected
// shape, the document is written the slow way instead.
import { createDocument, writeDocument, identity, getTarget } from './vendor/three-mf/index.js';
// The archive helpers are not re-exported by the vendored index.
import { unzipSync, zipSync } from './vendor/three-mf/chunk-5WIV2BUJ.js';

const encoder = new TextEncoder(), decoder = new TextDecoder();
const short = value => String(Math.round(value * 1e5) / 1e5 + 0);
function join(chunks) {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0)); let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}
// Encodes `count` items in batches so no single string grows past a few megabytes.
function batches(count, chunks, item) {
  for (let start = 0; start < count; start += 8192) {
    let text = ''; const end = Math.min(count, start + 8192);
    for (let i = start; i < end; i++) text += item(i);
    chunks.push(encoder.encode(text));
  }
}
const regionsOf = part => part.regions ? [...new Set(part.regions)].sort((a, b) => a - b) : [0];
const vendorPart = (part, i, mesh, paint) => ({ id: 'model/' + i, name: part.name, kind: 'ModelPart', mesh, paint, transform: identity(), overrides: {}, ...(part.defaultRegion === undefined ? {} : { defaultRegion: part.defaultRegion }) });
const vendorDocument = (parts, palette, name) => createDocument([{ id: 'model', name, printable: true, transform: identity(), overrides: {}, parts }], palette);

// parts: [{ name, vertices (mm, flat), triangles (flat indices), regions? (per-triangle
// filament number, 0 = unpainted), defaultRegion? }]
export function write3mf(parts, palette, slicer, name = 'Painted model') {
  const target = getTarget(slicer).id, used = parts.map(regionsOf);
  const standIn = vendorDocument(parts.map((part, i) => vendorPart(part, i, { vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: used[i].flatMap(() => [0, 1, 2]) }, used[i].map(region => ({ region })))), palette, name);
  const files = unzipSync(writeDocument(standIn, { mode: 'create', target }).bytes);
  const fast = splice(files, parts, used);
  if (fast) return zipSync(fast, { level: 3 });
  const unpainted = { region: 0 }, shared = new Map();
  const region = value => { if (!shared.has(value)) shared.set(value, { region: value }); return shared.get(value); };
  return writeDocument(vendorDocument(parts.map((part, i) => vendorPart(part, i, { vertices: Array.from(part.vertices), triangles: Array.from(part.triangles) }, part.regions ? Array.from(part.regions, region) : new Array(part.triangles.length / 3).fill(unpainted))), palette, name), { mode: 'create', target }).bytes;
}

function splice(files, parts, used) {
  const path = Object.keys(files).find(key => /3dmodel\.model$/i.test(key)); if (!path) return null;
  const text = decoder.decode(files[path]), meshes = [...text.matchAll(/<mesh>[\s\S]*?<\/mesh>/g)];
  const merged = meshes.length === 1 && parts.length > 1;
  if (!merged && meshes.length !== parts.length) return null;
  // What the writer appends to a triangle of each paint region, per part.
  const suffixes = [], found = meshes.flatMap(mesh => [...mesh[0].matchAll(/<triangle v1="\d+" v2="\d+" v3="\d+"([^>]*?)\/>/g)].map(m => m[1]));
  if (found.length !== used.reduce((sum, list) => sum + list.length, 0)) return null;
  let next = 0;
  for (const list of used) { const table = new Map(); for (const region of list) table.set(region, found[next++]); suffixes.push(table); }
  if (!merged && meshes.some((mesh, i) => (mesh[0].match(/<triangle /g) ?? []).length !== used[i].length)) return null;
  const meshBytes = group => {
    const chunks = [encoder.encode('<mesh><vertices>')]; let offset = 0; const offsets = [];
    for (const i of group) { const v = parts[i].vertices; offsets.push(offset); offset += v.length / 3; batches(v.length / 3, chunks, k => `<vertex x="${short(v[k * 3])}" y="${short(v[k * 3 + 1])}" z="${short(v[k * 3 + 2])}"/>`); }
    chunks.push(encoder.encode('</vertices><triangles>'));
    group.forEach((i, n) => {
      const t = parts[i].triangles, regions = parts[i].regions, table = suffixes[i], base = offsets[n], plain = table.get(0);
      batches(t.length / 3, chunks, k => `<triangle v1="${t[k * 3] + base}" v2="${t[k * 3 + 1] + base}" v3="${t[k * 3 + 2] + base}"${regions ? table.get(regions[k]) : plain}/>`);
    });
    chunks.push(encoder.encode('</triangles></mesh>'));
    return chunks;
  };
  const groups = merged ? [parts.map((_, i) => i)] : parts.map((_, i) => [i]), chunks = []; let at = 0;
  meshes.forEach((mesh, i) => { chunks.push(encoder.encode(text.slice(at, mesh.index)), ...meshBytes(groups[i])); at = mesh.index + mesh[0].length; });
  chunks.push(encoder.encode(text.slice(at)));
  const out = { ...files, [path]: join(chunks) };
  // Where a slicer config addresses parts by triangle range, give it the real ranges.
  const config = Object.keys(files).find(key => key !== path && /<volume firstid="\d+" lastid="\d+"/.test(decoder.decode(files[key])));
  if (merged && !config) return null;
  if (config) {
    let first = 0, part = 0;
    const rewritten = decoder.decode(files[config]).replace(/<volume firstid="\d+" lastid="\d+"/g, () => { const count = part < parts.length ? parts[part].triangles.length / 3 : 0; part++; const tag = `<volume firstid="${first}" lastid="${first + count - 1}"`; first += count; return tag; });
    if (part !== parts.length) return null;
    out[config] = encoder.encode(rewritten);
  }
  return out;
}
