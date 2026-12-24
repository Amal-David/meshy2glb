// Closes damaged meshes: drops collapsed and repeated faces and small loose pieces, cuts
// out faces around edges shared by three or more, turns faces to agree with their
// neighbors, and fills small holes. Filled faces reuse the vertices around the hole.
import { weldMeshes, EdgeIndex } from './vertex-index.js';

const ROUNDS = 12;
export const REPAIR_LIMIT = 1500000;

// parts: [{ positions, indices, materialIds }] in one shared space. small: the size, as a
// share of the model's diagonal, up to which loose pieces go and holes are filled.
export function repairMeshes(parts, { small = 0.02, keepLoose = false } = {}) {
  const total = parts.reduce((sum, part) => sum + part.materialIds.length, 0);
  if (total > REPAIR_LIMIT) throw new Error(`Repair takes up to ${REPAIR_LIMIT.toLocaleString('en-US')} triangles; reduce the model first`);
  const { ids, positions: joined } = weldMeshes(parts);
  // Per face: welded vertex ids, the part and its own vertices, and the material.
  let faces = []; const key = new Map(), report = { collapsed: 0, loosePieces: 0, looseFaces: 0, cut: 0, turned: 0, filledHoles: 0, addedFaces: 0 };
  parts.forEach(({ indices, materialIds }, part) => {
    for (let t = 0; t < materialIds.length; t++) {
      const source = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
      faces.push({ v: source.map(i => ids[part][i]), source, part, material: materialIds[t], alive: true });
    }
  });
  const at = (v, k) => joined[v * 3 + k], count = joined.length / 3;
  const extent = ids => { let sum = 0; for (let k = 0; k < 3; k++) { let low = Infinity, high = -Infinity; for (const v of ids) { const x = at(v, k); if (x < low) low = x; if (x > high) high = x; } sum += (high - low) ** 2; } return Math.sqrt(sum); };
  const limit = small * extent({ *[Symbol.iterator]() { for (let v = 0; v < count; v++) yield v; } });
  const sweep = () => { faces = faces.filter(face => face.alive); };

  // Two copies of a face with opposite winding enclose nothing, so both go.
  const wound = ([a, b, c]) => a < b === b < c ? a < c : a > c;
  for (const face of faces) {
    const [a, b, c] = face.v; if (a === b || b === c || c === a) { face.alive = false; report.collapsed++; continue; }
    const name = [a, b, c].sort((x, y) => x - y).join(), twin = key.get(name);
    if (!twin?.alive) { key.set(name, face); continue; }
    face.alive = false; report.collapsed++; if (wound(face.v) !== wound(twin.v)) { twin.alive = false; report.collapsed++; }
  }
  key.clear(); sweep();

  const pieces = () => {
    const parent = Int32Array.from({ length: count }, (_, i) => i), find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    for (const { v } of faces) { parent[find(v[0])] = find(v[1]); parent[find(v[1])] = find(v[2]); }
    const groups = new Map(); for (const face of faces) { const root = find(face.v[0]); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(face); }
    return [...groups.values()].sort((a, b) => b.length - a.length);
  };
  const dropLoose = () => {
    if (keepLoose) return;
    for (const piece of pieces().slice(1)) {
      const ids = new Set(piece.flatMap(face => face.v)); if (extent(ids) > limit) continue;
      report.loosePieces++; report.looseFaces += piece.length; for (const face of piece) face.alive = false;
    }
    sweep();
  };
  const edgeUses = () => {
    const edges = new EdgeIndex(Math.ceil(faces.length * 1.5)), users = [];
    faces.forEach(face => { for (let e = 0; e < 3; e++) { const id = edges.id(face.v[e], face.v[(e + 1) % 3]); (users[id] ??= []).push(face); } });
    return { edges, users };
  };
  const runs = (face, a, b) => face.v.some((v, e) => v === a && face.v[(e + 1) % 3] === b);
  const cut = face => { if (face.alive) { face.alive = false; report.cut++; } };

  const cutShared = () => { for (const users of edgeUses().users) if (users.length > 2) users.forEach(cut); sweep(); };
  // Walks each surface from its first face and turns the faces that disagree.
  const agree = () => {
    const { edges, users } = edgeUses(), seen = new Set();
    for (const start of faces) {
      if (seen.has(start)) continue;
      const stack = [start], walked = []; seen.add(start); let turned = 0;
      while (stack.length) {
        const face = stack.pop(); walked.push(face);
        for (let e = 0; e < 3; e++) {
          const a = face.v[e], b = face.v[(e + 1) % 3], other = users[edges.id(a, b)].find(user => user !== face); if (!other) continue;
          if (!seen.has(other)) { seen.add(other); if (runs(other, a, b)) { flip(other); turned++; } stack.push(other); }
        }
      }
      // The walk may have started on one of the few wrong faces: turn the minority instead.
      if (turned * 2 > walked.length) { walked.forEach(flip); turned = walked.length - turned; }
      report.turned += turned;
    }
    // One-sided surfaces cannot agree everywhere; open them where they clash.
    users.forEach((pair, id) => { if (pair.length === 2 && runs(pair[0], edges.keys[id * 2], edges.keys[id * 2 + 1]) === runs(pair[1], edges.keys[id * 2], edges.keys[id * 2 + 1])) pair.forEach(cut); });
    sweep();
  };
  const flip = face => { face.v.reverse(); face.source.reverse(); };

  // Rims as closed loops of { v, source, part, material }, each vertex at most once per loop.
  const rims = ({ edges, users }) => {
    const open = new Map(), corner = (face, e) => ({ v: face.v[e], source: face.source[e], part: face.part, material: face.material, face, e });
    for (const pair of users) if (pair.length === 1) { const face = pair[0]; for (let e = 0; e < 3; e++) if (users[edges.id(face.v[e], face.v[(e + 1) % 3])].length === 1) open.set(face.v[e] + '>' + face.v[(e + 1) % 3], corner(face, e)); }
    const loops = [];
    while (open.size) {
      const [name, first] = open.entries().next().value; open.delete(name); const path = [first]; let here = first;
      for (;;) {
        // Turn around the end vertex, face by face, to the rim edge that leaves it.
        let { face, e } = here; const v = face.v[(e + 1) % 3]; e = (e + 1) % 3;
        for (;;) { const pair = users[edges.id(v, face.v[(e + 1) % 3])]; if (pair.length === 1) break; face = pair[0] === face ? pair[1] : pair[0]; e = face.v.indexOf(v); }
        const next = corner(face, e), id = v + '>' + face.v[(e + 1) % 3]; if (!open.delete(id)) break;
        const again = path.findIndex(step => step.v === v); if (again >= 0) loops.push(path.splice(again));
        path.push(next); here = next;
      }
      if (path.length) loops.push(path);
    }
    return loops;
  };
  const fill = () => {
    const uses = edgeUses(), added = new Map(), name = (a, b) => a < b ? a + ',' + b : b + ',' + a; let stuck = false;
    const length = (a, b) => Math.hypot(at(a, 0) - at(b, 0), at(a, 1) - at(b, 1), at(a, 2) - at(b, 2)), present = new Set();
    for (const { v } of faces) for (let e = 0; e < 3; e++) present.add(name(v[e], v[(e + 1) % 3]));
    for (const rim of rims(uses)) {
      if (rim.length < 3 || extent(rim.map(step => step.v)) > limit || rim.some(step => step.part !== rim[0].part)) continue;
      // Cut the shortest available corner until a triangle is left. A cut may not reuse an edge.
      const loop = rim.slice(), made = [], cuts = [];
      while (loop.length > 3) {
        let best = -1, shortest = Infinity;
        for (let i = 0; i < loop.length; i++) { const a = loop[(i + loop.length - 1) % loop.length].v, b = loop[(i + 1) % loop.length].v, size = length(a, b); if (size < shortest && !present.has(name(a, b)) && !added.has(name(a, b))) { shortest = size; best = i; } }
        if (best < 0) break;
        const a = loop[(best + loop.length - 1) % loop.length], c = loop[(best + 1) % loop.length]; made.push([a, loop[best], c]); added.set(name(a.v, c.v), true); cuts.push(name(a.v, c.v)); loop.splice(best, 1);
      }
      if (loop.length > 3 || uses.users[uses.edges.id(loop[0].v, loop[1].v)]?.some(face => face.v.includes(loop[2].v))) { cuts.forEach(cutName => added.delete(cutName)); rim.forEach(step => cut(step.face)); stuck = true; continue; }
      made.push(loop); report.filledHoles++; report.addedFaces += made.length;
      // The rim runs along its faces, so the filling runs the other way.
      for (const triangle of made) { const [c, b, a] = triangle; faces.push({ v: [a.v, b.v, c.v], source: [a.source, b.source, c.source], part: a.part, material: a.material, alive: true }); }
    }
    sweep(); return stuck;
  };

  dropLoose();
  for (let round = 0; round < ROUNDS; round++) { const before = report.cut; cutShared(); agree(); dropLoose(); if (!fill() && report.cut === before) break; }

  // A solid whose faces all point inward is turned as a whole.
  let volume = 0; const [main = []] = pieces();
  for (const { v: [a, b, c] } of main) volume += (at(a, 0) - at(main[0].v[0], 0)) * ((at(b, 1) - at(a, 1)) * (at(c, 2) - at(a, 2)) - (at(b, 2) - at(a, 2)) * (at(c, 1) - at(a, 1))) + (at(a, 1) - at(main[0].v[0], 1)) * ((at(b, 2) - at(a, 2)) * (at(c, 0) - at(a, 0)) - (at(b, 0) - at(a, 0)) * (at(c, 2) - at(a, 2))) + (at(a, 2) - at(main[0].v[0], 2)) * ((at(b, 0) - at(a, 0)) * (at(c, 1) - at(a, 1)) - (at(b, 1) - at(a, 1)) * (at(c, 0) - at(a, 0)));
  if (volume < 0) { main.forEach(flip); report.turned += main.length; }

  const results = parts.map(() => ({ indices: [], materialIds: [] }));
  for (const face of faces) { const out = results[face.part]; out.indices.push(...face.source); out.materialIds.push(face.material); }
  return { report, parts: results.map(({ indices, materialIds }) => ({ indices: Uint32Array.from(indices), materialIds: Uint16Array.from(materialIds) })) };
}

export function describeRepair({ collapsed, loosePieces, cut, turned, filledHoles }) {
  const count = (n, one, many) => n && `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  const done = [count(loosePieces, 'loose piece removed', 'loose pieces removed'), count(collapsed + cut, 'bad face cut out', 'bad faces cut out'), count(turned, 'face turned', 'faces turned'), count(filledHoles, 'hole filled', 'holes filled')].filter(Boolean);
  return done.length ? done.join(', ') : 'nothing needed fixing';
}
