import { ArcEntity, CadEntity, CircleEntity, LineEntity, Vec2 } from './types';
import { angleSweepCCW, arcPoint } from './math';

export type ClosedContour =
  | { kind: 'circle'; cx: number; cy: number; r: number }
  | { kind: 'polygon'; points: Vec2[] };

interface Edge {
  id: string;
  u: number;
  v: number;
  pts: Vec2[]; // sampled points from u to v (excluding u, including v)
  revPts: Vec2[]; // sampled points from v to u (excluding v, including u)
}

function sampleArc(arc: ArcEntity, reverse: boolean, segments = 18): Vec2[] {
  const sweep = angleSweepCCW(arc.startAngle, arc.endAngle);
  const out: Vec2[] = [];
  for (let i = 1; i <= segments; i++) {
    const frac = i / segments;
    const ang = reverse
      ? arc.endAngle - sweep * frac
      : arc.startAngle + sweep * frac;
    out.push(arcPoint(arc, ang));
  }
  return out;
}

/**
 * Detects closed 2D sketch contours (circles + closed cycles of non-construction lines/arcs)
 * for SOLIDWORKS-style Shaded Sketch Contours.
 */
export function findClosedContours(entities: CadEntity[], visibleLayers?: Set<string>): ClosedContour[] {
  const contours: ClosedContour[] = [];
  const active = entities.filter(
    (e) =>
      !e.construction &&
      (!visibleLayers || visibleLayers.has(e.layer)) &&
      (e.type === 'line' || e.type === 'arc' || e.type === 'circle')
  );

  // 1. Every non-construction circle is a closed contour
  for (const e of active) {
    if (e.type === 'circle') {
      const c = e as CircleEntity;
      if (c.r > 0.05) contours.push({ kind: 'circle', cx: c.cx, cy: c.cy, r: c.r });
    }
  }

  // 2. Build vertex-edge graph of lines & arcs with endpoint welding (0.15 mm tol)
  const verts: Vec2[] = [];
  const tolSq = 0.15 * 0.15;
  const getVert = (p: Vec2): number => {
    for (let i = 0; i < verts.length; i++) {
      const dx = verts[i].x - p.x;
      const dy = verts[i].y - p.y;
      if (dx * dx + dy * dy <= tolSq) return i;
    }
    verts.push({ x: p.x, y: p.y });
    return verts.length - 1;
  };

  const edges: Edge[] = [];
  for (const e of active) {
    if (e.type === 'line') {
      const l = e as LineEntity;
      const u = getVert({ x: l.x1, y: l.y1 });
      const v = getVert({ x: l.x2, y: l.y2 });
      if (u === v) continue;
      edges.push({
        id: l.id,
        u,
        v,
        pts: [{ x: l.x2, y: l.y2 }],
        revPts: [{ x: l.x1, y: l.y1 }],
      });
    } else if (e.type === 'arc') {
      const a = e as ArcEntity;
      const s = arcPoint(a, a.startAngle);
      const en = arcPoint(a, a.endAngle);
      const u = getVert(s);
      const v = getVert(en);
      if (u === v) continue;
      edges.push({
        id: a.id,
        u,
        v,
        pts: sampleArc(a, false),
        revPts: sampleArc(a, true),
      });
    }
  }

  if (edges.length < 2) return contours;

  // Build adjacency list
  const adj = new Map<number, number[]>();
  for (let i = 0; i < edges.length; i++) {
    const ed = edges[i];
    if (!adj.has(ed.u)) adj.set(ed.u, []);
    if (!adj.has(ed.v)) adj.set(ed.v, []);
    adj.get(ed.u)!.push(i);
    adj.get(ed.v)!.push(i);
  }

  // Extract simple closed cycles (DFS / chain walk on degree >= 2 vertices)
  const usedEdge = new Set<number>();

  for (let startEdgeIdx = 0; startEdgeIdx < edges.length; startEdgeIdx++) {
    if (usedEdge.has(startEdgeIdx)) continue;
    const startEdge = edges[startEdgeIdx];
    if ((adj.get(startEdge.u)?.length || 0) < 2 || (adj.get(startEdge.v)?.length || 0) < 2) continue;

    // BFS/DFS shortest simple path from startEdge.v back to startEdge.u without reusing startEdge
    const visitedVert = new Set<number>([startEdge.v]);
    const parent = new Map<number, { prevVert: number; edgeIdx: number }>();
    const queue: number[] = [startEdge.v];
    let found = false;

    while (queue.length > 0 && !found) {
      const cur = queue.shift()!;
      const inc = adj.get(cur) || [];
      for (const eIdx of inc) {
        if (eIdx === startEdgeIdx || usedEdge.has(eIdx)) continue;
        const ed = edges[eIdx];
        const next = ed.u === cur ? ed.v : ed.u;
        if (next === startEdge.u) {
          parent.set(next, { prevVert: cur, edgeIdx: eIdx });
          found = true;
          break;
        }
        if (!visitedVert.has(next)) {
          visitedVert.add(next);
          parent.set(next, { prevVert: cur, edgeIdx: eIdx });
          queue.push(next);
        }
      }
    }

    if (found) {
      // Reconstruct edge sequence from startEdge.u -> startEdge.v -> ... -> startEdge.u
      const cycleEdges: Array<{ edgeIdx: number; from: number; to: number }> = [];
      let cur = startEdge.u;
      while (cur !== startEdge.v) {
        const p = parent.get(cur);
        if (!p) break;
        cycleEdges.push({ edgeIdx: p.edgeIdx, from: p.prevVert, to: cur });
        cur = p.prevVert;
      }
      cycleEdges.reverse();
      cycleEdges.unshift({ edgeIdx: startEdgeIdx, from: startEdge.u, to: startEdge.v });

      const polyPts: Vec2[] = [verts[startEdge.u]];
      for (const step of cycleEdges) {
        usedEdge.add(step.edgeIdx);
        const ed = edges[step.edgeIdx];
        const segPts = ed.u === step.from ? ed.pts : ed.revPts;
        polyPts.push(...segPts);
      }
      if (polyPts.length >= 3) {
        contours.push({ kind: 'polygon', points: polyPts });
      }
    }
  }

  return contours;
}
