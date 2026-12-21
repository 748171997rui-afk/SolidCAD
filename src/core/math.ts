import { ArcEntity, CadEntity, CircleEntity, LineEntity, ORIGIN_ID, PointKind, PointRef, SplineEntity, Vec2 } from './types';

export const EPS = 1e-7;
export const TAU = Math.PI * 2;

export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

export function normalizeAngle(a: number): number {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
}

export function angleSweepCCW(start: number, end: number): number {
  let d = normalizeAngle(end - start);
  if (d < EPS) d = TAU;
  return d;
}

export function isAngleOnArc(angle: number, startAngle: number, endAngle: number, tol = 1e-5): boolean {
  const a = normalizeAngle(angle);
  const s = normalizeAngle(startAngle);
  const sweep = angleSweepCCW(startAngle, endAngle);
  const rel = normalizeAngle(a - s);
  return rel <= sweep + tol || rel >= TAU - tol;
}

export function arcPoint(arc: Pick<ArcEntity, 'cx' | 'cy' | 'r'>, angle: number): Vec2 {
  return {
    x: arc.cx + arc.r * Math.cos(angle),
    y: arc.cy + arc.r * Math.sin(angle),
  };
}

export function arcMidPoint(arc: ArcEntity): Vec2 {
  const sweep = angleSweepCCW(arc.startAngle, arc.endAngle);
  return arcPoint(arc, arc.startAngle + sweep * 0.5);
}

export function getEntityPoint(entity: CadEntity, kind: PointKind): Vec2 | null {
  if (entity.type === 'line') {
    if (kind === 'start') return { x: entity.x1, y: entity.y1 };
    if (kind === 'end') return { x: entity.x2, y: entity.y2 };
    if (kind === 'mid' || kind === 'center') {
      return { x: (entity.x1 + entity.x2) * 0.5, y: (entity.y1 + entity.y2) * 0.5 };
    }
  } else if (entity.type === 'circle') {
    if (kind === 'center') return { x: entity.cx, y: entity.cy };
    if (kind === 'quadN') return { x: entity.cx, y: entity.cy + entity.r };
    if (kind === 'quadS') return { x: entity.cx, y: entity.cy - entity.r };
    if (kind === 'quadE') return { x: entity.cx + entity.r, y: entity.cy };
    if (kind === 'quadW') return { x: entity.cx - entity.r, y: entity.cy };
  } else if (entity.type === 'arc') {
    if (kind === 'center') return { x: entity.cx, y: entity.cy };
    if (kind === 'quadN') return { x: entity.cx, y: entity.cy + entity.r };
    if (kind === 'quadS') return { x: entity.cx, y: entity.cy - entity.r };
    if (kind === 'quadE') return { x: entity.cx + entity.r, y: entity.cy };
    if (kind === 'quadW') return { x: entity.cx - entity.r, y: entity.cy };
    if (kind === 'start') return arcPoint(entity, entity.startAngle);
    if (kind === 'end') return arcPoint(entity, entity.endAngle);
    if (kind === 'mid') return arcMidPoint(entity);
  } else if (entity.type === 'spline' && entity.points.length > 0) {
    if (kind === 'start') return { ...entity.points[0] };
    if (kind === 'end') return { ...entity.points[entity.points.length - 1] };
    if (kind === 'mid') return { ...entity.points[Math.floor(entity.points.length / 2)] };
  } else if (entity.type === 'point') {
    return { x: entity.x, y: entity.y };
  }
  return null;
}

export function resolvePointRef(entities: CadEntity[], ref: PointRef): Vec2 | null {
  if (ref.entityId === ORIGIN_ID) return { x: 0, y: 0 };
  const ent = entities.find((e) => e.id === ref.entityId);
  if (!ent) return null;
  return getEntityPoint(ent, ref.kind);
}

export function projectPointOnLine(p: Vec2, l: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>): {
  point: Vec2;
  t: number;
  distance: number;
} {
  const dx = l.x2 - l.x1;
  const dy = l.y2 - l.y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < EPS) {
    return { point: { x: l.x1, y: l.y1 }, t: 0, distance: dist(p, { x: l.x1, y: l.y1 }) };
  }
  const t = ((p.x - l.x1) * dx + (p.y - l.y1) * dy) / lenSq;
  const point = { x: l.x1 + t * dx, y: l.y1 + t * dy };
  return { point, t, distance: dist(p, point) };
}

export function distToSegment(p: Vec2, l: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>): {
  point: Vec2;
  t: number;
  distance: number;
} {
  const proj = projectPointOnLine(p, l);
  const tc = Math.max(0, Math.min(1, proj.t));
  const pt = { x: l.x1 + tc * (l.x2 - l.x1), y: l.y1 + tc * (l.y2 - l.y1) };
  return { point: pt, t: tc, distance: dist(p, pt) };
}

export function distToEntity(p: Vec2, ent: CadEntity): { distance: number; closest: Vec2 } {
  if (ent.type === 'line') {
    const r = distToSegment(p, ent);
    return { distance: r.distance, closest: r.point };
  }
  if (ent.type === 'circle') {
    const d = Math.hypot(p.x - ent.cx, p.y - ent.cy);
    if (d < EPS) return { distance: ent.r, closest: { x: ent.cx + ent.r, y: ent.cy } };
    const closest = {
      x: ent.cx + ((p.x - ent.cx) / d) * ent.r,
      y: ent.cy + ((p.y - ent.cy) / d) * ent.r,
    };
    return { distance: Math.abs(d - ent.r), closest };
  }
  if (ent.type === 'arc') {
    const ang = Math.atan2(p.y - ent.cy, p.x - ent.cx);
    if (isAngleOnArc(ang, ent.startAngle, ent.endAngle)) {
      const closest = arcPoint(ent, ang);
      return { distance: dist(p, closest), closest };
    }
    const s = arcPoint(ent, ent.startAngle);
    const e = arcPoint(ent, ent.endAngle);
    const ds = dist(p, s);
    const de = dist(p, e);
    return ds <= de ? { distance: ds, closest: s } : { distance: de, closest: e };
  }
  if (ent.type === 'spline') {
    const sampled = sampleSplinePoints(ent, 12);
    let best = { distance: Infinity, closest: sampled[0] || { x: 0, y: 0 } };
    for (let i = 0; i + 1 < sampled.length; i++) {
      const seg = distToSegment(p, { x1: sampled[i].x, y1: sampled[i].y, x2: sampled[i + 1].x, y2: sampled[i + 1].y });
      if (seg.distance < best.distance) best = { distance: seg.distance, closest: seg.point };
    }
    return best;
  }
  if (ent.type === 'point') {
    const pt = { x: ent.x, y: ent.y };
    return { distance: dist(p, pt), closest: pt };
  }
  if (ent.type === 'text') {
    return { distance: dist(p, { x: ent.x, y: ent.y }), closest: { x: ent.x, y: ent.y } };
  }
  // dimension
  const pt = { x: ent.offsetX, y: ent.offsetY };
  return { distance: dist(p, pt), closest: pt };
}

export function intersectLineLine(
  a: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>,
  b: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>,
  segmentOnly = true
): Vec2 | null {
  const dx1 = a.x2 - a.x1;
  const dy1 = a.y2 - a.y1;
  const dx2 = b.x2 - b.x1;
  const dy2 = b.y2 - b.y1;
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((b.x1 - a.x1) * dy2 - (b.y1 - a.y1) * dx2) / denom;
  const u = ((b.x1 - a.x1) * dy1 - (b.y1 - a.y1) * dx1) / denom;
  if (segmentOnly && (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6)) {
    return null;
  }
  return { x: a.x1 + t * dx1, y: a.y1 + t * dy1 };
}

export function intersectLineCircle(
  l: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>,
  c: Pick<CircleEntity, 'cx' | 'cy' | 'r'>,
  segmentOnly = true
): Vec2[] {
  const dx = l.x2 - l.x1;
  const dy = l.y2 - l.y1;
  const fx = l.x1 - c.cx;
  const fy = l.y1 - c.cy;
  const A = dx * dx + dy * dy;
  if (A < EPS) return [];
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - c.r * c.r;
  let disc = B * B - 4 * A * C;
  if (disc < -1e-6) return [];
  if (disc < 0) disc = 0;
  const sqrtD = Math.sqrt(disc);
  const ts = sqrtD < 1e-7 ? [-B / (2 * A)] : [(-B - sqrtD) / (2 * A), (-B + sqrtD) / (2 * A)];
  const out: Vec2[] = [];
  for (const t of ts) {
    if (!segmentOnly || (t >= -1e-6 && t <= 1 + 1e-6)) {
      out.push({ x: l.x1 + t * dx, y: l.y1 + t * dy });
    }
  }
  return out;
}

export function intersectCircleCircle(
  a: Pick<CircleEntity, 'cx' | 'cy' | 'r'>,
  b: Pick<CircleEntity, 'cx' | 'cy' | 'r'>
): Vec2[] {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const d = Math.hypot(dx, dy);
  if (d < EPS || d > a.r + b.r + 1e-6 || d < Math.abs(a.r - b.r) - 1e-6) return [];
  const aa = (a.r * a.r - b.r * b.r + d * d) / (2 * d);
  const hSq = Math.max(0, a.r * a.r - aa * aa);
  const h = Math.sqrt(hSq);
  const xm = a.cx + (aa * dx) / d;
  const ym = a.cy + (aa * dy) / d;
  if (h < 1e-6) return [{ x: xm, y: ym }];
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;
  return [
    { x: xm + rx, y: ym + ry },
    { x: xm - rx, y: ym - ry },
  ];
}

export function intersectEntities(a: CadEntity, b: CadEntity, segmentOnly = true): Vec2[] {
  if (
    a.type === 'text' || b.type === 'text' ||
    a.type === 'dimension' || b.type === 'dimension' ||
    a.type === 'point' || b.type === 'point' ||
    a.type === 'spline' || b.type === 'spline'
  ) return [];
  let pts: Vec2[] = [];
  if (a.type === 'line' && b.type === 'line') {
    const p = intersectLineLine(a, b, segmentOnly);
    if (p) pts = [p];
  } else if (a.type === 'line' && (b.type === 'circle' || b.type === 'arc')) {
    pts = intersectLineCircle(a, b, segmentOnly);
  } else if ((a.type === 'circle' || a.type === 'arc') && b.type === 'line') {
    pts = intersectLineCircle(b, a, segmentOnly);
  } else if ((a.type === 'circle' || a.type === 'arc') && (b.type === 'circle' || b.type === 'arc')) {
    pts = intersectCircleCircle(a, b);
  }
  if (!segmentOnly) return pts;
  return pts.filter((p) => {
    if (a.type === 'arc' && !isAngleOnArc(Math.atan2(p.y - a.cy, p.x - a.cx), a.startAngle, a.endAngle, 1e-4)) {
      return false;
    }
    if (b.type === 'arc' && !isAngleOnArc(Math.atan2(p.y - b.cy, p.x - b.cx), b.startAngle, b.endAngle, 1e-4)) {
      return false;
    }
    return true;
  });
}

export function computeAngleDimSector(
  l1: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>,
  l2: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>,
  cursor: Vec2
): {
  vertex: Vec2;
  radius: number;
  startAngle: number;
  endAngle: number;
  sweepDeg: number;
  angleSign: 1 | -1;
} | null {
  const vertex = intersectLineLine(l1, l2, false);
  if (!vertex) return null;

  const a1 = normalizeAngle(Math.atan2(l1.y2 - l1.y1, l1.x2 - l1.x1));
  const a2 = normalizeAngle(Math.atan2(l2.y2 - l2.y1, l2.x2 - l2.x1));
  const rays = [
    { ang: a1, lineIdx: 1, sign: 1 as 1 | -1 },
    { ang: normalizeAngle(a1 + Math.PI), lineIdx: 1, sign: -1 as 1 | -1 },
    { ang: a2, lineIdx: 2, sign: 1 as 1 | -1 },
    { ang: normalizeAngle(a2 + Math.PI), lineIdx: 2, sign: -1 as 1 | -1 },
  ].sort((x, y) => x.ang - y.ang);

  const curAng = normalizeAngle(Math.atan2(cursor.y - vertex.y, cursor.x - vertex.x));
  let rStart = rays[3];
  let rEnd = rays[0];
  for (let i = 0; i < 4; i++) {
    const r0 = rays[i];
    const r1 = rays[(i + 1) % 4];
    const sweep = angleSweepCCW(r0.ang, r1.ang);
    const rel = normalizeAngle(curAng - r0.ang);
    if (rel <= sweep + 1e-6) {
      rStart = r0;
      rEnd = r1;
      break;
    }
  }

  const sweepRad = angleSweepCCW(rStart.ang, rEnd.ang);
  const radius = Math.max(1e-3, dist(vertex, cursor));
  const angleSign: 1 | -1 = (rStart.sign * rEnd.sign) >= 0 ? 1 : -1;
  return {
    vertex,
    radius,
    startAngle: rStart.ang,
    endAngle: rEnd.ang,
    sweepDeg: (sweepRad * 180) / Math.PI,
    angleSign,
  };
}

export function circleFrom3Points(p1: Vec2, p2: Vec2, p3: Vec2): { cx: number; cy: number; r: number } | null {
  const ax = p1.x, ay = p1.y;
  const bx = p2.x, by = p2.y;
  const cx = p3.x, cy = p3.y;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-7) return null;
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  return { cx: ux, cy: uy, r };
}

export function mirrorPoint(p: Vec2, axis: Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>): Vec2 {
  const proj = projectPointOnLine(p, axis).point;
  return { x: 2 * proj.x - p.x, y: 2 * proj.y - p.y };
}

export function rotatePoint(p: Vec2, center: Vec2, angleRad: number): Vec2 {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  return {
    x: center.x + dx * c - dy * s,
    y: center.y + dx * s + dy * c,
  };
}

export function computeBounds(entities: CadEntity[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const expand = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const e of entities) {
    if (e.type === 'line') {
      expand(e.x1, e.y1);
      expand(e.x2, e.y2);
    } else if (e.type === 'circle' || e.type === 'arc') {
      expand(e.cx - e.r, e.cy - e.r);
      expand(e.cx + e.r, e.cy + e.r);
    } else if (e.type === 'spline') {
      for (const pt of e.points) expand(pt.x, pt.y);
    } else if (e.type === 'point') {
      expand(e.x, e.y);
    } else if (e.type === 'text') {
      expand(e.x, e.y);
      expand(e.x + e.text.length * e.height * 0.6, e.y + e.height);
    } else if (e.type === 'dimension') {
      expand(e.offsetX, e.offsetY);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

export function entityInBox(
  ent: CadEntity,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  crossing: boolean
): boolean {
  const inRect = (x: number, y: number) => x >= minX && x <= maxX && y >= minY && y <= maxY;
  if (ent.type === 'line') {
    const p1In = inRect(ent.x1, ent.y1);
    const p2In = inRect(ent.x2, ent.y2);
    if (!crossing) return p1In && p2In;
    if (p1In || p2In) return true;
    // Check intersection with box edges
    const edges: Array<Pick<LineEntity, 'x1' | 'y1' | 'x2' | 'y2'>> = [
      { x1: minX, y1: minY, x2: maxX, y2: minY },
      { x1: maxX, y1: minY, x2: maxX, y2: maxY },
      { x1: maxX, y1: maxY, x2: minX, y2: maxY },
      { x1: minX, y1: maxY, x2: minX, y2: minY },
    ];
    return edges.some((ed) => intersectLineLine(ent, ed, true) !== null);
  }
  if (ent.type === 'circle') {
    if (!crossing) {
      return ent.cx - ent.r >= minX && ent.cx + ent.r <= maxX && ent.cy - ent.r >= minY && ent.cy + ent.r <= maxY;
    }
    const clampedX = Math.max(minX, Math.min(ent.cx, maxX));
    const clampedY = Math.max(minY, Math.min(ent.cy, maxY));
    return Math.hypot(ent.cx - clampedX, ent.cy - clampedY) <= ent.r;
  }
  if (ent.type === 'arc') {
    const s = arcPoint(ent, ent.startAngle);
    const e = arcPoint(ent, ent.endAngle);
    const m = arcMidPoint(ent);
    if (!crossing) return inRect(s.x, s.y) && inRect(e.x, e.y) && inRect(m.x, m.y);
    return inRect(s.x, s.y) || inRect(e.x, e.y) || inRect(m.x, m.y);
  }
  if (ent.type === 'spline') {
    if (ent.points.length === 0) return false;
    return crossing ? ent.points.some((p) => inRect(p.x, p.y)) : ent.points.every((p) => inRect(p.x, p.y));
  }
  if (ent.type === 'point') {
    return inRect(ent.x, ent.y);
  }
  if (ent.type === 'text') {
    return inRect(ent.x, ent.y);
  }
  return inRect(ent.offsetX, ent.offsetY);
}

/**
 * Sample a smooth Catmull-Rom spline through control points.
 */
export function sampleSplinePoints(spline: Pick<SplineEntity, 'points' | 'closed'>, stepsPerSeg = 14): Vec2[] {
  const pts = spline.points;
  if (pts.length <= 2) return pts.slice();
  const out: Vec2[] = [];
  const n = pts.length;
  const segCount = spline.closed ? n : n - 1;
  const getP = (i: number) => {
    if (spline.closed) return pts[((i % n) + n) % n];
    return pts[Math.max(0, Math.min(n - 1, i))];
  };
  for (let i = 0; i < segCount; i++) {
    const p0 = getP(i - 1);
    const p1 = getP(i);
    const p2 = getP(i + 1);
    const p3 = getP(i + 2);
    for (let s = 0; s < stepsPerSeg; s++) {
      const t = s / stepsPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1.x +
          (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const y =
        0.5 *
        (2 * p1.y +
          (-p0.y + p2.y) * t +
          (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
          (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
      out.push({ x, y });
    }
  }
  out.push(spline.closed ? { ...pts[0] } : { ...pts[n - 1] });
  return out;
}

export function polygonAreaAndPerimeter(pts: Vec2[]): { area: number; perimeter: number } {
  if (pts.length < 3) return { area: 0, perimeter: 0 };
  let area2 = 0;
  let perimeter = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
    perimeter += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return { area: Math.abs(area2) * 0.5, perimeter };
}

export function pointInPolygon(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
