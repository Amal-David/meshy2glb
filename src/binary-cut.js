// Exact s-t cut for a binary Potts energy, up to floating-point tolerance.
// Direct Pre-Folded Free-Subgraph Kovtun/Persistency Peeling Cascade (M0104 non-negative folding)
// + 1-Hop Direct S-T Edge Pre-Augmentation
// + Flat Typed-Array Boykov-Kolmogorov (BK) Max-Flow (M0105 cycle-guarded)
// + Zero-Alloc Grow-only Reusable TypedArray Workspace + Single-Pass Unpack/Validate + Neumaier Flow Summation (H018).
const MAX_CUT_NODES = 100000;

let wsNodeCap = 0;
let wsEdgeCap = 0;
let wsInEdgeCap = 0;
let wsQCap = 0;
let wsDeg, wsHead, wsCurPos, wsState, wsRemap, wsPeelQ;
let wsU0, wsU1, wsDegW, wsInitDegW, wsTrCap;
let wsTree, wsParent, wsTs, wsDist, wsInActive, wsOrphanQ, wsTrace;
let wsActiveQ;
let wsTo, wsNext, wsCap, wsAdjTo, wsAdjW;
let wsInA, wsInB, wsInW;

function ensureNodeWs(n) {
  if (n > wsNodeCap) {
    let cap = wsNodeCap ? wsNodeCap : 1024;
    while (cap < n) cap <<= 1;
    wsNodeCap = cap;
    wsDeg = new Int32Array(cap + 1);
    wsHead = new Int32Array(cap);
    wsCurPos = new Int32Array(cap);
    wsState = new Uint8Array(cap);
    wsRemap = new Int32Array(cap);
    wsPeelQ = new Int32Array(cap);
    wsU0 = new Float64Array(cap);
    wsU1 = new Float64Array(cap);
    wsDegW = new Float64Array(cap);
    wsInitDegW = new Float64Array(cap);
    wsTrCap = new Float64Array(cap);
    wsTree = new Uint8Array(cap);
    wsParent = new Int32Array(cap);
    wsTs = new Int32Array(cap);
    wsDist = new Int32Array(cap);
    wsInActive = new Uint8Array(cap);
    wsOrphanQ = new Int32Array(cap);
    wsTrace = new Int32Array(cap);
  }
  let qCap = 4;
  while (qCap <= n) qCap <<= 1;
  if (qCap > wsQCap) {
    wsQCap = qCap;
    wsActiveQ = new Int32Array(qCap);
  }
}

function ensureEdgeWs(halfEdges) {
  if (halfEdges > wsEdgeCap) {
    let cap = wsEdgeCap ? wsEdgeCap : 4096;
    while (cap < halfEdges) cap <<= 1;
    wsEdgeCap = cap;
    wsTo = new Int32Array(cap);
    wsNext = new Int32Array(cap);
    wsCap = new Float64Array(cap);
    wsAdjTo = new Int32Array(cap);
    wsAdjW = new Float64Array(cap);
  }
}

function ensureInEdgeWs(m) {
  if (m > wsInEdgeCap) {
    let cap = wsInEdgeCap ? wsInEdgeCap : Math.max(m, 256);
    while (cap < m) cap <<= 1;
    wsInEdgeCap = cap;
    wsInA = new Int32Array(cap);
    wsInB = new Int32Array(cap);
    wsInW = new Float64Array(cap);
  }
}
let wsFreeCap = 0;
let wsFreeE;
function ensureFreeEdgeWs(m) {
  if (m > wsFreeCap) {
    let cap = wsFreeCap ? wsFreeCap : Math.max(m, 256);
    while (cap < m) cap <<= 1;
    wsFreeCap = cap;
    wsFreeE = new Int32Array(cap);
  }
}

function runPeelCascade(n, m, edgeA, edgeB, edgeW, freeEdges, freeList, peelTail, eps, maxSteps, stateObj) {
  ensureEdgeWs(freeEdges * 2);
  const deg = wsDeg, curPos = wsCurPos, adjTo = wsAdjTo, adjW = wsAdjW;
  const state = wsState, peelQ = wsPeelQ, pu0 = wsU0, pu1 = wsU1, degW = wsDegW, initDegW = wsInitDegW;

  let sum = 0;
  for (let i = 0; i < n; i++) {
    const c = deg[i];
    deg[i] = sum;
    curPos[i] = sum;
    sum += c;
  }
  deg[n] = sum;

  if (freeList) {
    for (let k = 0; k < freeEdges; k++) {
      const e = freeList[k], a = edgeA[e], b = edgeB[e], w = edgeW[e];
      const pa = curPos[a]++, pb = curPos[b]++;
      adjTo[pa] = b; adjW[pa] = w;
      adjTo[pb] = a; adjW[pb] = w;
    }
  } else {
    for (let e = 0; e < m; e++) {
      const w = edgeW[e];
      if (w > 0) {
        const a = edgeA[e], b = edgeB[e];
        if (state[a] < 4 && state[b] < 4) {
          const pa = curPos[a]++, pb = curPos[b]++;
          adjTo[pa] = b; adjW[pa] = w;
          adjTo[pb] = a; adjW[pb] = w;
        }
      }
    }
  }

  let steps = stateObj.steps, flowSum = stateObj.flowSum, flowComp = stateObj.flowComp;
  let peelHead = 0;
  while (peelHead < peelTail) {
    if (++steps > maxSteps) throw new Error('Binary cut operation budget reached');
    const u = peelQ[peelHead++];
    const st = state[u];
    state[u] = st | 4;
    const uv = st === 1 ? pu0[u] : pu1[u];
    const tf = flowSum + uv;
    flowComp += flowSum >= uv ? (flowSum - tf) + uv : (uv - tf) + flowSum;
    flowSum = tf;

    const start = deg[u], end = deg[u + 1];
    for (let k = start; k < end; k++) {
      const v = adjTo[k];
      const sv = state[v];
      if (sv >= 4) continue;
      const w = adjW[k];
      if (st === 1) pu1[v] += w;
      else pu0[v] += w;
      if (sv !== 0) continue;
      let rem = degW[v] - w;
      if (rem < 0) rem = 0;
      degW[v] = rem;
      const zv = pu0[v], ov = pu1[v];
      const diff = ov - zv;
      const tol = 1e-11 * (initDegW[v] + zv + ov);
      if (rem === 0) {
        state[v] = ov > zv + eps ? 1 : 2;
        peelQ[peelTail++] = v;
      } else if (diff > rem + tol) {
        state[v] = 1;
        peelQ[peelTail++] = v;
      } else if (-diff > rem + tol) {
        state[v] = 2;
        peelQ[peelTail++] = v;
      }
    }
  }
  stateObj.steps = steps;
  stateObj.flowSum = flowSum;
  stateObj.flowComp = flowComp;
}

function runBKCore(fn, eps, maxSteps, stateObj) {
  const head = wsHead, to = wsTo, next = wsNext, cap = wsCap, trCap = wsTrCap;
  const tree = wsTree, parentArc = wsParent, timestamp = wsTs, dist = wsDist;
  const inActive = wsInActive, activeQ = wsActiveQ, orphanQ = wsOrphanQ, trace = wsTrace;

  let qCap = 4;
  while (qCap <= fn) qCap <<= 1;
  const qMask = qCap - 1;
  let qHead = 0, qTail = 0;

  for (let i = 0; i < fn; i++) {
    timestamp[i] = 0;
    dist[i] = 0;
    inActive[i] = 0;
    const d = trCap[i];
    if (d > eps) {
      tree[i] = 1; parentArc[i] = -1;
    } else if (d < -eps) {
      tree[i] = 2; parentArc[i] = -1;
    } else {
      tree[i] = 0; parentArc[i] = -2;
    }
  }
  for (let i = 0; i < fn; i++) {
    const ti = tree[i];
    if (ti === 0) continue;
    for (let e = head[i]; e !== -1; e = next[e]) {
      const q = to[e];
      if (tree[q] !== ti && (ti === 1 ? cap[e] : cap[e ^ 1]) > eps) {
        inActive[i] = 1;
        activeQ[qTail] = i;
        qTail = (qTail + 1) & qMask;
        break;
      }
    }
  }

  let steps = stateObj.steps, flowSum = stateObj.flowSum, flowComp = stateObj.flowComp;
  let globalTime = 1;

  while (qHead !== qTail) {
    let bridgeArc = -1;
    while (qHead !== qTail) {
      const p = activeQ[qHead];
      qHead = (qHead + 1) & qMask;
      inActive[p] = 0;
      const tp = tree[p];
      if (tp === 0) continue;

      const tsp = timestamp[p], dp1 = dist[p] + 1;
      if (tp === 1) {
        for (let e = head[p]; e !== -1; e = next[e]) {
          if (++steps > maxSteps) throw new Error('Binary cut operation budget reached');
          if (cap[e] > eps) {
            const q = to[e], tq = tree[q];
            if (tq === 0) {
              tree[q] = 1; parentArc[q] = e ^ 1; timestamp[q] = tsp; dist[q] = dp1;
              if (!inActive[q]) { inActive[q] = 1; activeQ[qTail] = q; qTail = (qTail + 1) & qMask; }
            } else if (tq === 2) {
              bridgeArc = e;
              inActive[p] = 1; qHead = (qHead - 1) & qMask; activeQ[qHead] = p;
              break;
            } else if (timestamp[q] === tsp && dist[q] > dp1) {
              parentArc[q] = e ^ 1; dist[q] = dp1;
            }
          }
        }
      } else {
        for (let e = head[p]; e !== -1; e = next[e]) {
          if (++steps > maxSteps) throw new Error('Binary cut operation budget reached');
          const rev = e ^ 1;
          if (cap[rev] > eps) {
            const q = to[e], tq = tree[q];
            if (tq === 0) {
              tree[q] = 2; parentArc[q] = rev; timestamp[q] = tsp; dist[q] = dp1;
              if (!inActive[q]) { inActive[q] = 1; activeQ[qTail] = q; qTail = (qTail + 1) & qMask; }
            } else if (tq === 1) {
              bridgeArc = rev;
              inActive[p] = 1; qHead = (qHead - 1) & qMask; activeQ[qHead] = p;
              break;
            } else if (timestamp[q] === tsp && dist[q] > dp1) {
              parentArc[q] = rev; dist[q] = dp1;
            }
          }
        }
      }
      if (bridgeArc !== -1) break;
    }

    if (bridgeArc === -1) break;

    const tNode = to[bridgeArc], sNode = to[bridgeArc ^ 1];
    let delta = cap[bridgeArc];

    let v = sNode;
    while (true) {
      const pe = parentArc[v];
      if (pe === -1) { if (trCap[v] < delta) delta = trCap[v]; break; }
      const c = cap[pe ^ 1];
      if (c < delta) delta = c;
      v = to[pe];
    }
    v = tNode;
    while (true) {
      const pe = parentArc[v];
      if (pe === -1) { const tc = -trCap[v]; if (tc < delta) delta = tc; break; }
      const c = cap[pe];
      if (c < delta) delta = c;
      v = to[pe];
    }

    let orphanTop = 0;
    cap[bridgeArc] -= delta;
    cap[bridgeArc ^ 1] += delta;
    const tf = flowSum + delta;
    flowComp += flowSum >= delta ? (flowSum - tf) + delta : (delta - tf) + flowSum;
    flowSum = tf;

    v = sNode;
    while (true) {
      const pe = parentArc[v];
      if (pe === -1) {
        trCap[v] -= delta;
        if (trCap[v] <= eps) { trCap[v] = 0; parentArc[v] = -2; orphanQ[orphanTop++] = v; }
        break;
      }
      const fwd = pe ^ 1;
      cap[fwd] -= delta; cap[pe] += delta;
      if (cap[fwd] <= eps) { parentArc[v] = -2; orphanQ[orphanTop++] = v; }
      v = to[pe];
    }

    v = tNode;
    while (true) {
      const pe = parentArc[v];
      if (pe === -1) {
        trCap[v] += delta;
        if (-trCap[v] <= eps) { trCap[v] = 0; parentArc[v] = -2; orphanQ[orphanTop++] = v; }
        break;
      }
      cap[pe] -= delta; cap[pe ^ 1] += delta;
      if (cap[pe] <= eps) { parentArc[v] = -2; orphanQ[orphanTop++] = v; }
      v = to[pe];
    }

    while (orphanTop > 0) {
      const p = orphanQ[--orphanTop];
      const tp = tree[p];
      if (++globalTime >= 2147483600) {
        for (let i = 0; i < fn; i++) timestamp[i] = 0;
        globalTime = 1;
      }

      let bestArc = -1, bestDist = 0x7fffffff;
      for (let e = head[p]; e !== -1; e = next[e]) {
        if (++steps > maxSteps) throw new Error('Binary cut operation budget reached');
        const q = to[e];
        if (tree[q] !== tp) continue;
        if ((tp === 1 ? cap[e ^ 1] : cap[e]) <= eps) continue;

        let cur = q, tLen = 0, baseDist = -1;
        while (true) {
          if (timestamp[cur] === globalTime) { baseDist = dist[cur]; break; }
          const pe = parentArc[cur];
          if (pe === -1) { baseDist = 0; timestamp[cur] = globalTime; dist[cur] = 0; break; }
          if (pe === -2) { baseDist = -1; break; }
          trace[tLen++] = cur;
          cur = to[pe];
        }

        if (baseDist >= 0) {
          let d = baseDist;
          for (let k = tLen - 1; k >= 0; k--) { const u = trace[k]; timestamp[u] = globalTime; dist[u] = ++d; }
          if (d + 1 < bestDist) { bestDist = d + 1; bestArc = e; }
        }
      }

      if (bestArc !== -1) {
        parentArc[p] = bestArc; timestamp[p] = globalTime; dist[p] = bestDist;
      } else {
        for (let e = head[p]; e !== -1; e = next[e]) {
          if (++steps > maxSteps) throw new Error('Binary cut operation budget reached');
          const q = to[e];
          if (tree[q] !== tp) continue;
          const rev = e ^ 1;
          if ((tp === 1 ? cap[rev] : cap[e]) > eps && !inActive[q]) {
            inActive[q] = 1; activeQ[qTail] = q; qTail = (qTail + 1) & qMask;
          }
          if (parentArc[q] === rev) { parentArc[q] = -2; orphanQ[orphanTop++] = q; }
        }
        tree[p] = 0; parentArc[p] = -2;
      }
    }
  }

  stateObj.steps = steps;
  stateObj.flowSum = flowSum;
  stateObj.flowComp = flowComp;
}

const sharedState = { steps: 0, flowSum: 0, flowComp: 0 };

function binaryCutCore(n, m, edgeA, edgeB, edgeW, capScale, activeEdges, maxSteps, outLabels, initFlowSum = 0, initFlowComp = 0) {
  const pu0 = wsU0, pu1 = wsU1, degW = wsDegW, initDegW = wsInitDegW, deg = wsDeg;
  const eps = Math.max(1e-15, capScale * 1e-14);
  let steps = n, flowSum = initFlowSum, flowComp = initFlowComp;
  const state = wsState, peelQ = wsPeelQ;
  let fixedCount = 0;

  // Stage 1: Identify all immediately persistent/isolated nodes -> mark directly as DONE (5 = label 0, 6 = label 1)
  for (let i = 0; i < n; i++) {
    const dw = degW[i];
    initDegW[i] = dw;
    deg[i] = 0;
    const z = pu0[i], o = pu1[i], diff = o - z;
    const tol = 1e-11 * (dw + z + o);
    if (dw === 0) {
      let v;
      if (o > z + eps) { state[i] = 5; v = z; }
      else { state[i] = 6; v = o; }
      const t = flowSum + v;
      flowComp += flowSum >= v ? (flowSum - t) + v : (v - t) + flowSum;
      flowSum = t;
      fixedCount++;
    } else if (diff > dw + tol) {
      state[i] = 5;
      const t = flowSum + z;
      flowComp += flowSum >= z ? (flowSum - t) + z : (z - t) + flowSum;
      flowSum = t;
      fixedCount++;
    } else if (-diff > dw + tol) {
      state[i] = 6;
      const t = flowSum + o;
      flowComp += flowSum >= o ? (flowSum - t) + o : (o - t) + flowSum;
      flowSum = t;
      fixedCount++;
    } else {
      state[i] = 0;
    }
  }

  // Stage 2: Direct single-pass pre-folding of ALL initially-fixed edges (skips CSR for 80-95% of edges!)
  let freeEdges = 0, freeList = null;
  if (fixedCount > 0 && activeEdges > 0) {
    ensureFreeEdgeWs(activeEdges);
    freeList = wsFreeE;
    for (let e = 0; e < m; e++) {
      const w = edgeW[e];
      if (w <= 0) continue;
      const a = edgeA[e], b = edgeB[e];
      const sa = state[a], sb = state[b];
      if (sa !== 0) {
        if (sb !== 0) {
          if (sa !== sb) {
            const t = flowSum + w;
            flowComp += flowSum >= w ? (flowSum - t) + w : (w - t) + flowSum;
            flowSum = t;
          }
        } else {
          if (sa === 5) pu1[b] += w; else pu0[b] += w;
          let rem = degW[b] - w; if (rem < 0) rem = 0; degW[b] = rem;
        }
      } else if (sb !== 0) {
        if (sb === 5) pu1[a] += w; else pu0[a] += w;
        let rem = degW[a] - w; if (rem < 0) rem = 0; degW[a] = rem;
      } else {
        deg[a]++; deg[b]++; freeList[freeEdges++] = e;
      }
    }
  } else {
    freeEdges = activeEdges;
  }

  if (fixedCount === n) {
    const labels = outLabels || new Uint8Array(n);
    for (let i = 0; i < n; i++) labels[i] = state[i] === 5 ? 0 : 1;
    return { labels, flow: flowSum + flowComp, steps };
  }

  // Stage 3: Seed secondary peel cascade ONLY from free nodes that became persistent after Stage 2 folding!
  let peelTail = 0;
  if (fixedCount > 0) {
    for (let i = 0; i < n; i++) {
      if (state[i] !== 0) continue;
      const rem = degW[i], zv = pu0[i], ov = pu1[i], diff = ov - zv;
      const tol = 1e-11 * (initDegW[i] + zv + ov);
      if (rem === 0) {
        state[i] = ov > zv + eps ? 1 : 2;
        peelQ[peelTail++] = i;
      } else if (diff > rem + tol) {
        state[i] = 1;
        peelQ[peelTail++] = i;
      } else if (-diff > rem + tol) {
        state[i] = 2;
        peelQ[peelTail++] = i;
      }
    }
  }

  sharedState.steps = steps; sharedState.flowSum = flowSum; sharedState.flowComp = flowComp;
  if (peelTail > 0) {
    if (freeEdges > 0) {
      runPeelCascade(n, m, edgeA, edgeB, edgeW, freeEdges, freeList, peelTail, eps, maxSteps, sharedState);
    } else {
      let s = sharedState.steps, fs = sharedState.flowSum, fc = sharedState.flowComp;
      for (let k = 0; k < peelTail; k++) {
        const u = peelQ[k], st = state[u];
        state[u] = st | 4;
        const uv = st === 1 ? pu0[u] : pu1[u];
        const tf = fs + uv;
        fc += fs >= uv ? (fs - tf) + uv : (uv - tf) + fs;
        fs = tf;
      }
      sharedState.steps = s; sharedState.flowSum = fs; sharedState.flowComp = fc;
    }
  }
  steps = sharedState.steps; flowSum = sharedState.flowSum; flowComp = sharedState.flowComp;

  const remap = wsRemap, trCap = wsTrCap;
  let fn = 0;
  for (let i = 0; i < n; i++) {
    if (state[i] === 0) {
      const z = pu0[i], o = pu1[i], mn = z < o ? z : o;
      const tf = flowSum + mn;
      flowComp += flowSum >= mn ? (flowSum - tf) + mn : (mn - tf) + flowSum;
      flowSum = tf;
      trCap[fn] = o - z;
      remap[i] = fn++;
    } else {
      remap[i] = -1;
    }
  }

  if (fn === 0) {
    const labels = outLabels || new Uint8Array(n);
    for (let i = 0; i < n; i++) labels[i] = (state[i] & 3) === 1 ? 0 : 1;
    return { labels, flow: flowSum + flowComp, steps };
  }

  ensureEdgeWs(freeEdges * 2);
  const head = wsHead, to = wsTo, next = wsNext, cap = wsCap;
  head.fill(-1, 0, fn);
  let arcCount = 0;

  const loopLim = freeList ? freeEdges : m;
  for (let idx = 0; idx < loopLim; idx++) {
    const e = freeList ? freeList[idx] : idx;
    const w = edgeW[e];
    if (w <= eps) continue;
    const ra = remap[edgeA[e]];
    if (ra < 0) continue;
    const rb = remap[edgeB[e]];
    if (rb < 0) continue;

    let cFwd = w, cRev = w;
    const ta = trCap[ra], tb = trCap[rb];
    if (ta > eps && tb < -eps) {
      const nt = -tb;
      const d = ta < nt ? (ta < w ? ta : w) : (nt < w ? nt : w);
      trCap[ra] = ta - d; trCap[rb] = tb + d;
      cFwd = w - d; cRev = w + d;
      const tf = flowSum + d;
      flowComp += flowSum >= d ? (flowSum - tf) + d : (d - tf) + flowSum;
      flowSum = tf;
    } else if (tb > eps && ta < -eps) {
      const nt = -ta;
      const d = tb < nt ? (tb < w ? tb : w) : (nt < w ? nt : w);
      trCap[rb] = tb - d; trCap[ra] = ta + d;
      cFwd = w + d; cRev = w - d;
      const tf = flowSum + d;
      flowComp += flowSum >= d ? (flowSum - tf) + d : (d - tf) + flowSum;
      flowSum = tf;
    }

    const id = arcCount;
    to[id] = rb; cap[id] = cFwd; next[id] = head[ra]; head[ra] = id;
    to[id + 1] = ra; cap[id + 1] = cRev; next[id + 1] = head[rb]; head[rb] = id + 1;
    arcCount = id + 2;
  }

  sharedState.steps = steps; sharedState.flowSum = flowSum; sharedState.flowComp = flowComp;
  runBKCore(fn, eps, maxSteps, sharedState);

  const labels = outLabels || new Uint8Array(n);
  const tree = wsTree;
  for (let i = 0; i < n; i++) {
    const st = state[i];
    if (st !== 0) labels[i] = (st & 3) === 1 ? 0 : 1;
    else labels[i] = tree[remap[i]] === 1 ? 0 : 1;
  }
  return { labels, flow: sharedState.flowSum + sharedState.flowComp, steps: sharedState.steps };
}

export function binaryCutFlat(n, u0, u1, edgeA, edgeB, edgeW, { maxSteps = 8000000, m = edgeW.length, skipValidate = false, outLabels = null } = {}) {
  if (!n || n > MAX_CUT_NODES || m > n * 8) throw new Error('Binary cut budget exceeded');
  if (n > maxSteps) throw new Error('Binary cut operation budget reached');
  ensureNodeWs(n);

  const pu0 = wsU0, pu1 = wsU1, degW = wsDegW;
  degW.fill(0, 0, n);
  let capScale = 0, activeEdges = 0, initFlowSum = 0, initFlowComp = 0;

  if (skipValidate) {
    for (let i = 0; i < n; i++) {
      const z = u0[i], o = u1[i];
      const mn = z < o ? z : o;
      if (mn > 0) {
        const tf = initFlowSum + mn;
        initFlowComp += initFlowSum >= mn ? (initFlowSum - tf) + mn : (mn - tf) + initFlowSum;
        initFlowSum = tf;
      }
      const nz = z - mn, no = o - mn;
      pu0[i] = nz; pu1[i] = no;
      const d = no > nz ? no : nz;
      if (d > capScale) capScale = d;
    }
    for (let e = 0; e < m; e++) {
      const w = edgeW[e];
      if (w > 0) {
        if (w > capScale) capScale = w;
        const a = edgeA[e], b = edgeB[e];
        degW[a] += w; degW[b] += w; activeEdges++;
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      const z = u0[i], o = u1[i];
      if (!(z >= 0 && z < Infinity && o >= 0 && o < Infinity)) throw new Error('Invalid cut cost');
      const mn = z < o ? z : o;
      if (mn > 0) {
        const tf = initFlowSum + mn;
        initFlowComp += initFlowSum >= mn ? (initFlowSum - tf) + mn : (mn - tf) + initFlowSum;
        initFlowSum = tf;
      }
      const nz = z - mn, no = o - mn;
      pu0[i] = nz; pu1[i] = no;
      const d = no > nz ? no : nz;
      if (d > capScale) capScale = d;
    }
    for (let e = 0; e < m; e++) {
      const a = edgeA[e], b = edgeB[e], w = edgeW[e];
      if ((a | 0) !== a || a < 0 || a >= n || (b | 0) !== b || b < 0 || b >= n || a === b || !(w >= 0 && w < Infinity)) {
        throw new Error('Invalid cut edge');
      }
      if (w > 0) {
        if (w > capScale) capScale = w;
        degW[a] += w; degW[b] += w; activeEdges++;
      }
    }
  }
  return binaryCutCore(n, m, edgeA, edgeB, edgeW, capScale, activeEdges, maxSteps, outLabels, initFlowSum, initFlowComp);
}

export function binaryCut(unary, pairs, { maxSteps = 8000000 } = {}) {
  const n = unary.length, m = pairs.length;
  if (!n || n > MAX_CUT_NODES || m > n * 8) throw new Error('Binary cut budget exceeded');
  if (n > maxSteps) throw new Error('Binary cut operation budget reached');
  ensureNodeWs(n);
  ensureInEdgeWs(m);

  const pu0 = wsU0, pu1 = wsU1, degW = wsDegW;
  degW.fill(0, 0, n);
  let capScale = 0, initFlowSum = 0, initFlowComp = 0;
  for (let i = 0; i < n; i++) {
    const row = unary[i], z = row[0], o = row[1];
    if (typeof z !== 'number' || typeof o !== 'number' || !(z >= 0 && z < Infinity && o >= 0 && o < Infinity)) throw new Error('Invalid cut cost');
    const mn = z < o ? z : o;
    if (mn > 0) {
      const tf = initFlowSum + mn;
      initFlowComp += initFlowSum >= mn ? (initFlowSum - tf) + mn : (mn - tf) + initFlowSum;
      initFlowSum = tf;
    }
    const nz = z - mn, no = o - mn;
    pu0[i] = nz; pu1[i] = no;
    const d = no > nz ? no : nz;
    if (d > capScale) capScale = d;
  }

  const edgeA = wsInA, edgeB = wsInB, edgeW = wsInW;
  let activeEdges = 0;
  for (let e = 0; e < m; e++) {
    const p = pairs[e], a = p[0], b = p[1], w = p[2];
    if ((a | 0) !== a || a < 0 || a >= n || (b | 0) !== b || b < 0 || b >= n || a === b || typeof w !== 'number' || !(w >= 0 && w < Infinity)) {
      throw new Error('Invalid cut edge');
    }
    if (w > 0) {
      if (w > capScale) capScale = w;
      degW[a] += w; degW[b] += w;
      edgeA[activeEdges] = a; edgeB[activeEdges] = b; edgeW[activeEdges] = w;
      activeEdges++;
    }
  }
  return binaryCutCore(n, activeEdges, edgeA, edgeB, edgeW, capScale, activeEdges, maxSteps, null, initFlowSum, initFlowComp);
}
