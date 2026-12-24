// Closes damaged meshes: drops collapsed and repeated faces and small loose pieces, cuts
// out faces around edges shared by three or more, turns faces to agree with their
// neighbors, and fills small holes. Never returns more bad edges than it was given. Filled faces reuse the vertices around the hole.
import { weldMeshes, EdgeIndex, finder } from './vertex-index.js';
import { checkMesh } from './mesh-check.js';

const ROUNDS = 12;
export const REPAIR_LIMIT = 1500000;

// parts: [{ positions, indices, materialIds }] in one shared space. small: the size, as a
// share of the model's diagonal, up to which loose pieces go and holes are filled.
// contacts: the same for places where solids touch, which cutting and filling would dent.
export function repairMeshes(parts, { small = 0.02, keepLoose = false, contacts = Math.min(small, 0.02) } = {}) {
  const total = parts.reduce((sum, part) => sum + part.materialIds.length, 0);
  if (total > REPAIR_LIMIT) throw new Error(`Repair takes up to ${REPAIR_LIMIT.toLocaleString('en-US')} triangles; reduce the model first`);
  const { ids, positions: joined } = weldMeshes(parts);
  // Per face: welded vertex ids, the part and its own vertices, and the material.
  let faces = []; const report = { collapsed: 0, loosePieces: 0, cut: 0, turned: 0, filledHoles: 0, largeHoles: 0, splitHoles: 0, touching: 0 };
  parts.forEach(({ indices, materialIds }, part) => {
    for (let t = 0; t < materialIds.length; t++) {
      const source = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
      faces.push({ v: source.map(i => ids[part][i]), source, part, material: materialIds[t], turned: false, alive: true, seen: 0 });
    }
  });
  const at = (v, k) => joined[v * 3 + k], count = joined.length / 3;
  const box = vertices => { const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]; for (const v of vertices) for (let k = 0; k < 3; k++) { const x = at(v, k); if (x < low[k]) low[k] = x; if (x > high[k]) high[k] = x; } return { low, high }; };
  const diagonal = ({ low, high }) => Math.sqrt(low.reduce((sum, v, k) => sum + (high[k] - v) ** 2, 0)), extent = vertices => diagonal(box(vertices));
  const size = extent({ *[Symbol.iterator]() { for (let v = 0; v < count; v++) yield v; } }), limit = small * size;
  // Which faces run along each edge; rebuilt after faces come or go.
  let uses = null, visit = 0;
  const sweep = () => { const alive = faces.filter(face => face.alive); if (alive.length < faces.length) uses = null; faces = alive; };

  const pieces = () => {
    const parent = Int32Array.from({ length: count }, (_, i) => i), find = finder(parent);
    for (const { v } of faces) { parent[find(v[0])] = find(v[1]); parent[find(v[1])] = find(v[2]); }
    const groups = new Map(); for (const face of faces) { const root = find(face.v[0]); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(face); }
    return [...groups.values()].sort((a, b) => b.length - a.length);
  };
  const dropLoose = () => {
    if (keepLoose) return;
    for (const piece of pieces().slice(1)) {
      if (extent(new Set(piece.flatMap(face => face.v))) > limit) continue;
      report.loosePieces++; for (const face of piece) face.alive = false;
    }
    sweep();
  };
  const edgeUses = () => {
    if (uses) return uses;
    const edges = new EdgeIndex(Math.ceil(faces.length * 1.5)), users = [];
    faces.forEach(face => { for (let e = 0; e < 3; e++) { const id = edges.id(face.v[e], face.v[(e + 1) % 3]); (users[id] ??= []).push(face); } });
    return uses = { edges, users };
  };
  // Repeated faces go. Two copies back to back are the sides of a thin sheet and stay, unless
  // the sheet covers part of another surface; then one copy is enough.
  const dropRepeats = () => {
    const known = new Set(), backs = [], wound = ([a, b, c]) => a < b === b < c ? a < c : a > c;
    for (const face of faces) {
      const [a, b, c] = face.v, name = [a, b, c].sort((x, y) => x - y).join(), side = wound(face.v);
      if (known.has(name + side)) { face.alive = false; report.collapsed++; continue; }
      known.add(name + side); if (known.has(name + !side)) backs.push(face);
    }
    sweep(); if (!backs.length) return;
    const { edges, users } = edgeUses();
    for (const face of backs) if (face.v.some((v, e) => users[edges.id(v, face.v[(e + 1) % 3])].length % 2)) { face.alive = false; report.collapsed++; }
    sweep();
  };

  const runs = (face, a, b) => face.v.some((v, e) => v === a && face.v[(e + 1) % 3] === b);
  const cut = face => { if (face.alive) { face.alive = false; report.cut++; } };

  // As many faces run one way along the edge as the other, so it bounds a solid. With four
  // or more, solids only touch there, like diagonal cubes.
  const balanced = (users, id) => users.length % 2 === 0 && users.filter(face => runs(face, edges(id), edges(id, 1))).length * 2 === users.length;
  const edges = (id, end = 0) => uses.edges.keys[id * 2 + end];
  // Cuts out the faces around shared edges. Larger contacts between solids are left as they
  // are, and only odd faces go.
  const cutShared = () => {
    const parent = Int32Array.from({ length: count }, (_, i) => i), find = finder(parent), shared = edgeUses().users.filter(users => users.length > 2), groups = new Map();
    for (const { v } of shared.flat()) { parent[find(v[0])] = find(v[1]); parent[find(v[1])] = find(v[2]); }
    for (const { v } of shared.flat()) { const root = find(v[0]); if (!groups.has(root)) groups.set(root, new Set()); v.forEach(id => groups.get(root).add(id)); }
    const large = new Set([...groups].filter(([, vertices]) => extent(vertices) > contacts * size).map(([root]) => root));
    for (const users of shared) if (users.length % 2 || !large.has(find(users[0].v[0]))) users.forEach(cut);
    sweep();
  };
  // Walks each surface from its first face and turns the faces that disagree.
  const agree = () => {
    const { edges, users } = edgeUses(); visit++;
    for (const start of faces) {
      if (start.seen === visit) continue;
      const stack = [start], walked = []; start.seen = visit; let turned = 0;
      while (stack.length) {
        const face = stack.pop(); walked.push(face);
        for (let e = 0; e < 3; e++) {
          const a = face.v[e], b = face.v[(e + 1) % 3], pair = users[edges.id(a, b)]; if (pair.length !== 2) continue;
          const other = pair[0] === face ? pair[1] : pair[0];
          if (other.seen !== visit) { other.seen = visit; if (runs(other, a, b)) { flip(other); turned++; } stack.push(other); }
        }
      }
      // The walk may have started on one of the few wrong faces: turn the minority instead.
      if (turned * 2 > walked.length) { walked.forEach(flip); turned = walked.length - turned; }
      report.turned += turned;
    }
    // One-sided surfaces cannot agree everywhere; open them where they clash. Each cut can
    // leave an odd face at another shared edge.
    for (let cuts = -1; cuts !== report.cut;) { cuts = report.cut; edgeUses().users.forEach((list, id) => { if (list.length > 1 && !balanced(list, id)) list.forEach(cut); }); sweep(); }
  };
  const flip = face => { face.v.reverse(); face.source.reverse(); face.turned = !face.turned; };

  // Rims as closed loops of corners, each vertex at most once per loop.
  const rims = ({ edges, users }) => {
    const open = new Map(), corner = (face, e) => ({ v: face.v[e], source: face.source[e], part: face.part, material: face.material, turned: face.turned, face, e });
    for (const pair of users) if (pair.length === 1) { const face = pair[0]; for (let e = 0; e < 3; e++) if (users[edges.id(face.v[e], face.v[(e + 1) % 3])].length === 1) open.set(face.v[e] + '>' + face.v[(e + 1) % 3], corner(face, e)); }
    // The face beyond the edge from v to far. Where solids touch, faces running opposite ways are paired in order.
    const across = (users, face, v, far) => users.filter(user => runs(user, far, v))[users.filter(user => runs(user, v, far)).indexOf(face)];
    const loops = [];
    for (const [name, first] of open) {
      open.delete(name); const path = [first], places = new Map([[first.v, 0]]); let here = first;
      for (;;) {
        // Turn around the end vertex, face by face, to the rim edge that leaves it.
        let { face, e } = here; const v = face.v[(e + 1) % 3]; e = (e + 1) % 3;
        for (;;) { const far = face.v[(e + 1) % 3], pair = users[edges.id(v, far)]; if (pair.length === 1) break; face = across(pair, face, v, far); e = face.v.indexOf(v); }
        const next = corner(face, e), id = v + '>' + face.v[(e + 1) % 3]; if (!open.delete(id)) break;
        if (places.has(v)) { const loop = path.splice(places.get(v)); for (const step of loop) places.delete(step.v); loops.push(loop); }
        places.set(v, path.length); path.push(next); here = next;
      }
      if (path.length) loops.push(path);
    }
    return loops;
  };
  // Finds what keeps a corner from being cut off inside the rim's outline, seen along its average
  // normal: the corner itself when it points inward, or a rim vertex in the way.
  const blockers = rim => {
    const from = rim[0].v, points = rim.map(({ v }) => [0, 1, 2].map(k => at(v, k) - at(from, k))), normal = [0, 0, 0];
    points.forEach((p, i) => { const q = points[(i + 1) % points.length]; for (let k = 0; k < 3; k++) normal[k] += p[(k + 1) % 3] * q[(k + 2) % 3] - p[(k + 2) % 3] * q[(k + 1) % 3]; });
    const axis = [0, 1, 2].reduce((best, k) => Math.abs(normal[k]) > Math.abs(normal[best]) ? k : best, 0), sign = Math.sign(normal[axis]);
    const flat = new Map(rim.map((step, i) => [step, [points[i][(axis + 1) % 3], points[i][(axis + 2) % 3]]]));
    const left = (a, b, c) => ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * sign;
    return (loop, one, two, three) => {
      const [a, b, c] = [one, two, three].map(step => flat.get(step)); if (!(left(a, b, c) > 0)) return two;
      return loop.find(step => { if (step === one || step === two || step === three) return false; const p = flat.get(step); return left(a, b, p) >= 0 && left(b, c, p) >= 0 && left(c, a, p) >= 0; });
    };
  };
  const fill = () => {
    const { edges, users } = edgeUses(), added = new Set(), name = (a, b) => a < b ? a + ',' + b : b + ',' + a; let stuck = false; report.largeHoles = report.splitHoles = 0;
    const length = (a, b) => Math.hypot(at(a, 0) - at(b, 0), at(a, 1) - at(b, 1), at(a, 2) - at(b, 2));
    for (const rim of rims({ edges, users })) {
      if (rim.length < 3) continue;
      if (extent(rim.map(step => step.v)) > limit) { report.largeHoles++; continue; }
      if (rim.some(step => step.part !== rim[0].part)) { report.splitHoles++; continue; }
      // Cut the shortest available corner until a triangle is left. A cut may not reuse an edge,
      // and leaves the outline only where a bent rim offers nothing better.
      const loop = rim.slice(), made = [], diagonals = [], blocker = blockers(rim), rate = i => {
        const before = loop[(i + loop.length - 1) % loop.length], here = loop[i], after = loop[(i + 1) % loop.length], a = before.v, b = after.v;
        here.size = edges.find(a, b) >= 0 || added.has(name(a, b)) ? Infinity : length(a, b); here.blocker = blocker(loop, before, here, after); here.rated = true;
      };
      while (loop.length > 3) {
        let best = -1, shortest = Infinity, tidy = false;
        for (let i = 0; i < loop.length; i++) {
          // The answer stands until a neighbor or the vertex in the way is gone.
          const here = loop[i]; if (!here.rated || here.blocker?.gone) rate(i);
          const ear = !here.blocker; if (here.size < Infinity && (ear > tidy || ear === tidy && here.size < shortest)) { shortest = here.size; best = i; tidy = ear; }
        }
        if (best < 0) break;
        const a = loop[(best + loop.length - 1) % loop.length], c = loop[(best + 1) % loop.length]; made.push([a, loop[best], c]); added.add(name(a.v, c.v)); diagonals.push(name(a.v, c.v)); loop[best].gone = true; a.rated = c.rated = false; loop.splice(best, 1);
      }
      if (loop.length > 3 || users[edges.find(loop[0].v, loop[1].v)]?.some(face => face.v.includes(loop[2].v))) { diagonals.forEach(diagonal => added.delete(diagonal)); rim.forEach(step => cut(step.face)); stuck = true; continue; }
      made.push(loop); report.filledHoles++;
      // The rim runs along its faces, so the filling runs the other way.
      for (const triangle of made) { const [c, b, a] = triangle; faces.push({ v: [a.v, b.v, c.v], source: [a.source, b.source, c.source], part: a.part, material: a.material, turned: a.turned, alive: true, seen: 0 }); }
      uses = null;
    }
    sweep(); return stuck;
  };

  // A piece facing inward is turned, unless it lies in another one and may be a hollow.
  // Hollows turn along with the piece around them.
  const faceOut = () => {
    const whole = new Set(faces), { users } = edgeUses(), outer = [];
    users.forEach((list, id) => { if (list.length !== 2 || !balanced(list, id)) list.forEach(face => whole.delete(face)); });
    const solids = pieces().filter(piece => piece.every(face => whole.has(face))).map(piece => ({ piece, box: box(new Set(piece.flatMap(face => face.v))) })).sort((a, b) => diagonal(b.box) - diagonal(a.box));
    for (const solid of solids) {
      const around = outer.find(({ piece, box: { low, high } }) => solid.box.low.every((v, k) => v >= low[k]) && solid.box.high.every((v, k) => v <= high[k]) && encloses(piece, solid.piece[0].v[0]));
      if (!around) outer.push(solid);
      solid.turn = around ? around.turn : volume(solid.piece) < 0; if (solid.turn) { solid.piece.forEach(flip); report.turned += solid.piece.length; }
    }
  };
  // Whether a closed piece surrounds a point: the solid angles of its faces then add up to a full sphere.
  const encloses = (piece, point) => {
    let sum = 0;
    for (const { v } of piece) {
      const [a, b, c] = v.map(id => [0, 1, 2].map(k => at(id, k) - at(point, k))), [la, lb, lc] = [a, b, c].map(p => Math.hypot(...p)), dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
      sum += 2 * Math.atan2(a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]), la * lb * lc + dot(a, b) * lc + dot(b, c) * la + dot(c, a) * lb);
    }
    return Math.abs(sum) > 2 * Math.PI;
  };
  const volume = piece => {
    const from = piece[0].v[0]; let sum = 0;
    for (const { v } of piece) { const [a, b, c] = v.map(id => [0, 1, 2].map(k => at(id, k) - at(from, k))); sum += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]); }
    return sum;
  };
  const badEdges = () => { let sum = 0; edgeUses().users.forEach((users, id) => { if (users.length !== 2 || !balanced(users, id)) sum++; }); return sum; };

  for (const face of faces) if (new Set(face.v).size < 3) { face.alive = false; report.collapsed++; }
  sweep(); const before = badEdges(); dropRepeats();
  dropLoose();
  for (let round = 0; round < ROUNDS; round++) { const cuts = report.cut; cutShared(); agree(); dropLoose(); if (!fill() && report.cut === cuts) break; }
  if (badEdges() > before) return { report: { worse: true }, parts };
  if (!keepLoose) faceOut();
  edgeUses().users.forEach(users => { if (users.length > 2) report.touching++; });

  const results = parts.map(() => ({ indices: [], materialIds: [], turned: [] }));
  for (const face of faces) { const out = results[face.part]; out.indices.push(...face.source); out.materialIds.push(face.material); out.turned.push(face.turned ? 1 : 0); }
  // Corners join within a share of the model's size. Once far-off pieces are gone that distance
  // is smaller, and seams that were joined can come apart. Which corners join depends on their
  // order, so faces go by material here, as they will in the edited model.
  if (extent((function* () { for (const { v } of faces) yield* v; })()) < size) {
    const { openEdges, sharedEdges, flippedEdges } = checkMesh(results.map(({ indices, materialIds }, i) => {
      const order = Uint32Array.from(materialIds.keys()).sort((a, b) => materialIds[a] - materialIds[b] || a - b), positions = new Float64Array(indices.length * 3);
      order.forEach((t, at) => { for (let c = 0; c < 9; c++) positions[at * 9 + c] = parts[i].positions[indices[t * 3 + (c - c % 3) / 3] * 3 + c % 3]; });
      return { positions, indices: Uint32Array.from(indices.keys()) };
    }), 0);
    if (openEdges + sharedEdges + flippedEdges > badEdges()) return { report: { worse: true }, parts };
  }
  return { report, parts: results.map(({ indices, materialIds, turned }) => ({ indices: Uint32Array.from(indices), materialIds: Uint16Array.from(materialIds), turned: Uint8Array.from(turned) })) };
}

export function describeRepair({ collapsed, loosePieces, cut, turned, filledHoles, largeHoles, splitHoles, touching, worse }) {
  if (worse) return 'left as it was, because repairing would open new gaps';
  const count = (n, one, many) => n && `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  const list = [count(loosePieces, 'loose piece removed', 'loose pieces removed'), count(collapsed + cut, 'bad face removed', 'bad faces removed'), count(turned, 'face turned', 'faces turned'), count(filledHoles, 'hole filled', 'holes filled')].filter(Boolean);
  const left = [count(largeHoles, 'hole is larger than the size you set', 'holes are larger than the size you set'), count(splitHoles, 'hole runs across two meshes', 'holes run across two meshes'), count(touching, 'edge is shared by touching surfaces', 'edges are shared by touching surfaces')].filter(Boolean);
  return `${list.join(', ') || (left.length ? 'nothing changed' : 'nothing needed fixing')}${left.length ? `. Left as is: ${left.join(', ')}` : ''}`;
}
