import {
  ArcEntity,
  CadEntity,
  CircleEntity,
  Constraint,
  LineEntity,
  ORIGIN_ID,
  Vec2,
  genId,
} from './types';
import {
  EPS,
  TAU,
  angleSweepCCW,
  arcPoint,
  computeBounds,
  dist,
  distToEntity,
  intersectEntities,
  intersectLineLine,
  mirrorPoint,
  normalizeAngle,
  projectPointOnLine,
  rotatePoint,
} from './math';

export interface ModifyResult {
  entities: CadEntity[];
  constraints: Constraint[];
  changed: boolean;
  message?: string;
}

export function pruneOrphans(
  entities: CadEntity[],
  constraints: Constraint[]
): { entities: CadEntity[]; constraints: Constraint[] } {
  let curEntities = entities;
  let changed = true;
  while (changed) {
    changed = false;
    const validIds = new Set(curEntities.map((e) => e.id));
    validIds.add(ORIGIN_ID);
    const filtered = curEntities.filter((e) => {
      if (e.type !== 'dimension') return true;
      const refsOk =
        e.entityIds.every((id) => validIds.has(id)) &&
        (!e.pointRefs || e.pointRefs.every((p) => validIds.has(p.entityId)));
      if (!refsOk) changed = true;
      return refsOk;
    });
    curEntities = filtered;
  }

  const finalIds = new Set(curEntities.map((e) => e.id));
  finalIds.add(ORIGIN_ID);
  const curConstraints = constraints.filter((c) => {
    if (c.dimensionId && !finalIds.has(c.dimensionId)) return false;
    if (c.entityIds.some((id) => !finalIds.has(id))) return false;
    if (c.pointRefs && c.pointRefs.some((p) => !finalIds.has(p.entityId))) return false;
    return true;
  });

  return { entities: curEntities, constraints: curConstraints };
}

function cleanupConstraints(entities: CadEntity[], constraints: Constraint[]): Constraint[] {
  return pruneOrphans(entities, constraints).constraints;
}

/**
 * SOLIDWORKS Power Trim: swipe across an entity segment to remove the portion between nearest intersections.
 */
export function powerTrimAtSegment(
  entities: CadEntity[],
  constraints: Constraint[],
  swipeA: Vec2,
  swipeB: Vec2,
  toleranceWorld: number
): ModifyResult {
  const swipeLine: LineEntity = {
    id: '__swipe__',
    type: 'line',
    layer: '0',
    x1: swipeA.x,
    y1: swipeA.y,
    x2: swipeB.x,
    y2: swipeB.y,
  };

  let hitEntity: CadEntity | null = null;
  let hitPoint: Vec2 | null = null;
  let bestDist = Infinity;

  for (const e of entities) {
    if (e.type === 'text' || e.type === 'dimension') continue;
    const pts = intersectEntities(e, swipeLine, true);
    if (pts.length > 0) {
      hitEntity = e;
      hitPoint = pts[0];
      bestDist = 0;
      break;
    }
    const d = distToEntity(swipeB, e);
    if (d.distance <= toleranceWorld && d.distance < bestDist) {
      bestDist = d.distance;
      hitEntity = e;
      hitPoint = d.closest;
    }
  }

  if (!hitEntity || !hitPoint) {
    return { entities, constraints, changed: false };
  }

  const others = entities.filter((e) => e.id !== hitEntity!.id && e.type !== 'text' && e.type !== 'dimension');
  const intersections: Vec2[] = [];
  for (const o of others) {
    intersections.push(...intersectEntities(hitEntity, o, true));
  }

  const nextEntities = entities.filter((e) => e.id !== hitEntity!.id);

  if (hitEntity.type === 'line') {
    const line = hitEntity;
    const ts: number[] = [0, 1];
    for (const ip of intersections) {
      const t = projectPointOnLine(ip, line).t;
      if (t > 1e-4 && t < 1 - 1e-4) ts.push(t);
    }
    ts.sort((a, b) => a - b);
    // Deduplicate close t values
    const uniq: number[] = [];
    for (const t of ts) {
      if (uniq.length === 0 || t - uniq[uniq.length - 1] > 1e-4) uniq.push(t);
    }
    const hitT = Math.max(0, Math.min(1, projectPointOnLine(hitPoint, line).t));

    // Find segment containing hitT and keep all OTHER segments
    const dx = line.x2 - line.x1;
    const dy = line.y2 - line.y1;
    for (let i = 0; i < uniq.length - 1; i++) {
      const t0 = uniq[i];
      const t1 = uniq[i + 1];
      if (hitT >= t0 - 1e-5 && hitT <= t1 + 1e-5) {
        continue; // trimmed away!
      }
      if (Math.hypot(dx * (t1 - t0), dy * (t1 - t0)) < 1e-3) continue;
      nextEntities.push({
        ...line,
        id: genId('ln'),
        x1: line.x1 + dx * t0,
        y1: line.y1 + dy * t0,
        x2: line.x1 + dx * t1,
        y2: line.y1 + dy * t1,
      });
    }
  } else if (hitEntity.type === 'circle') {
    const c = hitEntity;
    if (intersections.length >= 2) {
      const angs = intersections
        .map((p) => normalizeAngle(Math.atan2(p.y - c.cy, p.x - c.cx)))
        .sort((a, b) => a - b);
      const uniq: number[] = [];
      for (const a of angs) {
        if (uniq.length === 0 || a - uniq[uniq.length - 1] > 1e-4) uniq.push(a);
      }
      if (uniq.length >= 2) {
        const hitAng = normalizeAngle(Math.atan2(hitPoint.y - c.cy, hitPoint.x - c.cx));
        let removeIdx = uniq.length - 1;
        for (let i = 0; i < uniq.length - 1; i++) {
          if (hitAng >= uniq[i] && hitAng <= uniq[i + 1]) {
            removeIdx = i;
            break;
          }
        }
        const startA = uniq[(removeIdx + 1) % uniq.length];
        const endA = uniq[removeIdx];
        const arc: ArcEntity = {
          id: genId('arc'),
          type: 'arc',
          layer: c.layer,
          color: c.color,
          lineType: c.lineType,
          construction: c.construction,
          cx: c.cx,
          cy: c.cy,
          r: c.r,
          startAngle: startA,
          endAngle: endA,
        };
        nextEntities.push(arc);
      }
    }
    // If < 2 intersections, circle is completely deleted (just like SW Power Trim)
  } else if (hitEntity.type === 'arc') {
    const a = hitEntity;
    const sweep = angleSweepCCW(a.startAngle, a.endAngle);
    const relAngles: number[] = [0, sweep];
    for (const ip of intersections) {
      const ang = normalizeAngle(Math.atan2(ip.y - a.cy, ip.x - a.cx));
      const rel = normalizeAngle(ang - a.startAngle);
      if (rel > 1e-4 && rel < sweep - 1e-4) relAngles.push(rel);
    }
    relAngles.sort((x, y) => x - y);
    const uniq: number[] = [];
    for (const r of relAngles) {
      if (uniq.length === 0 || r - uniq[uniq.length - 1] > 1e-4) uniq.push(r);
    }
    const hitRel = normalizeAngle(Math.atan2(hitPoint.y - a.cy, hitPoint.x - a.cx) - a.startAngle);
    for (let i = 0; i < uniq.length - 1; i++) {
      const r0 = uniq[i];
      const r1 = uniq[i + 1];
      if (hitRel >= r0 - 1e-4 && hitRel <= r1 + 1e-4) continue;
      if (r1 - r0 < 1e-4) continue;
      nextEntities.push({
        ...a,
        id: genId('arc'),
        startAngle: normalizeAngle(a.startAngle + r0),
        endAngle: normalizeAngle(a.startAngle + r1),
      });
    }
  }

  const pruned = pruneOrphans(nextEntities, constraints);
  return {
    entities: pruned.entities,
    constraints: pruned.constraints,
    changed: true,
    message: '已裁剪图元',
  };
}

/**
 * Extend the nearer endpoint of a line to the closest intersection with any other entity.
 */
export function extendLineEntity(
  entities: CadEntity[],
  constraints: Constraint[],
  targetId: string,
  clickPoint: Vec2
): ModifyResult {
  const target = entities.find((e) => e.id === targetId);
  if (!target || target.type !== 'line') {
    return { entities, constraints, changed: false, message: '请选择一条直线进行延伸' };
  }

  const dStart = dist(clickPoint, { x: target.x1, y: target.y1 });
  const dEnd = dist(clickPoint, { x: target.x2, y: target.y2 });
  const extendEnd = dEnd <= dStart;

  const dx = target.x2 - target.x1;
  const dy = target.y2 - target.y1;
  const len = Math.hypot(dx, dy);
  if (len < EPS) return { entities, constraints, changed: false };

  let bestT = extendEnd ? Infinity : -Infinity;
  let bestPt: Vec2 | null = null;

  for (const other of entities) {
    if (other.id === target.id || other.type === 'text' || other.type === 'dimension') continue;
    const pts = intersectEntities(target, other, false);
    for (const p of pts) {
      // Ensure p actually lies on `other` (segment/arc bounds)
      if (distToEntity(p, other).distance > 1e-3) continue;
      const t = projectPointOnLine(p, target).t;
      if (extendEnd && t > 1 + 1e-4 && t < bestT) {
        bestT = t;
        bestPt = p;
      } else if (!extendEnd && t < -1e-4 && t > bestT) {
        bestT = t;
        bestPt = p;
      }
    }
  }

  if (!bestPt) {
    return { entities, constraints, changed: false, message: '未找到可延伸到的边界图元' };
  }

  const nextEntities = entities.map((e) => {
    if (e.id !== target.id || e.type !== 'line') return e;
    return extendEnd
      ? { ...e, x2: bestPt!.x, y2: bestPt!.y }
      : { ...e, x1: bestPt!.x, y1: bestPt!.y };
  });

  return { entities: nextEntities, constraints, changed: true, message: '已延伸直线' };
}

/**
 * SOLIDWORKS Sketch Fillet between two lines with radius R.
 */
export function filletTwoLines(
  entities: CadEntity[],
  constraints: Constraint[],
  lineAId: string,
  lineBId: string,
  radius: number
): ModifyResult {
  const la = entities.find((e) => e.id === lineAId);
  const lb = entities.find((e) => e.id === lineBId);
  if (!la || !lb || la.type !== 'line' || lb.type !== 'line' || radius <= 0) {
    return { entities, constraints, changed: false, message: '请选择两条不平行的直线并输入正半径' };
  }

  const corner = intersectLineLine(la, lb, false);
  if (!corner) {
    return { entities, constraints, changed: false, message: '两条直线平行，无法倒圆角' };
  }

  // Determine which end of each line is farther from the corner (kept end)
  const a1 = { x: la.x1, y: la.y1 }, a2 = { x: la.x2, y: la.y2 };
  const b1 = { x: lb.x1, y: lb.y1 }, b2 = { x: lb.x2, y: lb.y2 };
  const aFar = dist(a1, corner) >= dist(a2, corner) ? a1 : a2;
  const bFar = dist(b1, corner) >= dist(b2, corner) ? b1 : b2;
  const aTrimStart = dist(a1, corner) < dist(a2, corner);
  const bTrimStart = dist(b1, corner) < dist(b2, corner);

  const lenA = dist(corner, aFar);
  const lenB = dist(corner, bFar);
  if (lenA < EPS || lenB < EPS) return { entities, constraints, changed: false };

  const uA = { x: (aFar.x - corner.x) / lenA, y: (aFar.y - corner.y) / lenA };
  const uB = { x: (bFar.x - corner.x) / lenB, y: (bFar.y - corner.y) / lenB };

  const dot = Math.max(-1, Math.min(1, uA.x * uB.x + uA.y * uB.y));
  const theta = Math.acos(dot);
  if (theta < 1e-3 || Math.PI - theta < 1e-3) {
    return { entities, constraints, changed: false, message: '夹角接近 0° 或 180°，无法倒圆角' };
  }

  const tanDist = radius / Math.tan(theta * 0.5);
  if (tanDist > lenA - 1e-3 || tanDist > lenB - 1e-3) {
    return { entities, constraints, changed: false, message: '圆角半径过大，超出线段长度' };
  }

  const tA = { x: corner.x + uA.x * tanDist, y: corner.y + uA.y * tanDist };
  const tB = { x: corner.x + uB.x * tanDist, y: corner.y + uB.y * tanDist };

  const bx = uA.x + uB.x;
  const by = uA.y + uB.y;
  const bLen = Math.hypot(bx, by);
  const centerDist = radius / Math.sin(theta * 0.5);
  const center = {
    x: corner.x + (bx / bLen) * centerDist,
    y: corner.y + (by / bLen) * centerDist,
  };

  const angA = normalizeAngle(Math.atan2(tA.y - center.y, tA.x - center.x));
  const angB = normalizeAngle(Math.atan2(tB.y - center.y, tB.x - center.x));
  const sweepAB = angleSweepCCW(angA, angB);
  const startAngle = sweepAB <= Math.PI ? angA : angB;
  const endAngle = sweepAB <= Math.PI ? angB : angA;

  const arc: ArcEntity = {
    id: genId('arc'),
    type: 'arc',
    layer: la.layer,
    color: la.color,
    lineType: la.lineType,
    cx: center.x,
    cy: center.y,
    r: radius,
    startAngle,
    endAngle,
  };

  const nextEntities: CadEntity[] = entities.map((e) => {
    if (e.id === la.id && e.type === 'line') {
      return aTrimStart ? { ...e, x1: tA.x, y1: tA.y } : { ...e, x2: tA.x, y2: tA.y };
    }
    if (e.id === lb.id && e.type === 'line') {
      return bTrimStart ? { ...e, x1: tB.x, y1: tB.y } : { ...e, x2: tB.x, y2: tB.y };
    }
    return e;
  });
  nextEntities.push(arc);

  const aStartOnArc = sweepAB <= Math.PI;
  const nextConstraints: Constraint[] = [
    ...constraints,
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [la.id, arc.id],
      pointRefs: [
        { entityId: la.id, kind: aTrimStart ? 'start' : 'end' },
        { entityId: arc.id, kind: aStartOnArc ? 'start' : 'end' },
      ],
    },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lb.id, arc.id],
      pointRefs: [
        { entityId: lb.id, kind: bTrimStart ? 'start' : 'end' },
        { entityId: arc.id, kind: aStartOnArc ? 'end' : 'start' },
      ],
    },
    { id: genId('c'), type: 'tangent', entityIds: [la.id, arc.id] },
    { id: genId('c'), type: 'tangent', entityIds: [lb.id, arc.id] },
  ];

  return {
    entities: nextEntities,
    constraints: nextConstraints,
    changed: true,
    message: `已创建 R${radius} 圆角`,
  };
}

/**
 * SOLIDWORKS Sketch Chamfer between two lines with distances d1, d2.
 */
export function chamferTwoLines(
  entities: CadEntity[],
  constraints: Constraint[],
  lineAId: string,
  lineBId: string,
  d1: number,
  d2: number
): ModifyResult {
  const la = entities.find((e) => e.id === lineAId);
  const lb = entities.find((e) => e.id === lineBId);
  if (!la || !lb || la.type !== 'line' || lb.type !== 'line' || d1 <= 0 || d2 <= 0) {
    return { entities, constraints, changed: false, message: '请选择两条直线并输入正倒角距离' };
  }

  const corner = intersectLineLine(la, lb, false);
  if (!corner) return { entities, constraints, changed: false, message: '两条直线平行，无法倒角' };

  const a1 = { x: la.x1, y: la.y1 }, a2 = { x: la.x2, y: la.y2 };
  const b1 = { x: lb.x1, y: lb.y1 }, b2 = { x: lb.x2, y: lb.y2 };
  const aFar = dist(a1, corner) >= dist(a2, corner) ? a1 : a2;
  const bFar = dist(b1, corner) >= dist(b2, corner) ? b1 : b2;
  const aTrimStart = dist(a1, corner) < dist(a2, corner);
  const bTrimStart = dist(b1, corner) < dist(b2, corner);

  const lenA = dist(corner, aFar);
  const lenB = dist(corner, bFar);
  if (d1 >= lenA - 1e-3 || d2 >= lenB - 1e-3) {
    return { entities, constraints, changed: false, message: '倒角距离超出线段长度' };
  }

  const pA = {
    x: corner.x + ((aFar.x - corner.x) / lenA) * d1,
    y: corner.y + ((aFar.y - corner.y) / lenA) * d1,
  };
  const pB = {
    x: corner.x + ((bFar.x - corner.x) / lenB) * d2,
    y: corner.y + ((bFar.y - corner.y) / lenB) * d2,
  };

  const bevel: LineEntity = {
    id: genId('ln'),
    type: 'line',
    layer: la.layer,
    color: la.color,
    lineType: la.lineType,
    x1: pA.x,
    y1: pA.y,
    x2: pB.x,
    y2: pB.y,
  };

  const nextEntities: CadEntity[] = entities.map((e) => {
    if (e.id === la.id && e.type === 'line') {
      return aTrimStart ? { ...e, x1: pA.x, y1: pA.y } : { ...e, x2: pA.x, y2: pA.y };
    }
    if (e.id === lb.id && e.type === 'line') {
      return bTrimStart ? { ...e, x1: pB.x, y1: pB.y } : { ...e, x2: pB.x, y2: pB.y };
    }
    return e;
  });
  nextEntities.push(bevel);

  const nextConstraints: Constraint[] = [
    ...constraints,
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [la.id, bevel.id],
      pointRefs: [
        { entityId: la.id, kind: aTrimStart ? 'start' : 'end' },
        { entityId: bevel.id, kind: 'start' },
      ],
    },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lb.id, bevel.id],
      pointRefs: [
        { entityId: lb.id, kind: bTrimStart ? 'start' : 'end' },
        { entityId: bevel.id, kind: 'end' },
      ],
    },
  ];

  return {
    entities: nextEntities,
    constraints: nextConstraints,
    changed: true,
    message: `已创建 ${d1}×${d2} 倒角`,
  };
}

/**
 * SOLIDWORKS Offset Entities (等距实体).
 */
export function offsetEntity(
  entities: CadEntity[],
  constraints: Constraint[],
  targetId: string,
  distance: number,
  sidePoint: Vec2,
  bidirectional = false
): ModifyResult {
  const target = entities.find((e) => e.id === targetId);
  if (!target || distance <= 0) return { entities, constraints, changed: false };

  const created: CadEntity[] = [];
  const signs = bidirectional ? [1, -1] : [1];

  if (target.type === 'line') {
    const dx = target.x2 - target.x1;
    const dy = target.y2 - target.y1;
    const len = Math.hypot(dx, dy);
    if (len < EPS) return { entities, constraints, changed: false };
    let nx = -dy / len;
    let ny = dx / len;
    const sideDot = (sidePoint.x - target.x1) * nx + (sidePoint.y - target.y1) * ny;
    if (sideDot < 0) {
      nx = -nx;
      ny = -ny;
    }
    for (const s of signs) {
      created.push({
        ...target,
        id: genId('ln'),
        fixed: false,
        x1: target.x1 + nx * distance * s,
        y1: target.y1 + ny * distance * s,
        x2: target.x2 + nx * distance * s,
        y2: target.y2 + ny * distance * s,
      });
    }
  } else if (target.type === 'circle' || target.type === 'arc') {
    const dSide = dist(sidePoint, { x: target.cx, y: target.cy });
    const outward = dSide >= target.r ? 1 : -1;
    for (const s of signs) {
      const newR = target.r + distance * outward * s;
      if (newR > 0.05) {
        created.push({ ...target, id: genId(target.type === 'circle' ? 'cir' : 'arc'), fixed: false, r: newR });
      }
    }
  }

  if (created.length === 0) return { entities, constraints, changed: false, message: '等距半径无效' };
  return {
    entities: [...entities, ...created],
    constraints,
    changed: true,
    message: `已等距偏移 ${distance} mm`,
  };
}

/**
 * SOLIDWORKS Mirror Entities (镜像实体) across a line/centerline.
 */
export function mirrorEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  axisLineId: string,
  copy = true
): ModifyResult {
  const axis = entities.find((e) => e.id === axisLineId);
  if (!axis || axis.type !== 'line') {
    return { entities, constraints, changed: false, message: '请选择一条直线或中心线作为镜像轴' };
  }

  const selSet = new Set(selectedIds.filter((id) => id !== axisLineId));
  if (selSet.size === 0) {
    return { entities, constraints, changed: false, message: '请先选择需要镜像的图元' };
  }

  const mirrored: CadEntity[] = [];
  for (const e of entities) {
    if (!selSet.has(e.id)) continue;
    if (e.type === 'line') {
      const p1 = mirrorPoint({ x: e.x1, y: e.y1 }, axis);
      const p2 = mirrorPoint({ x: e.x2, y: e.y2 }, axis);
      mirrored.push({ ...e, id: genId('ln'), fixed: false, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
    } else if (e.type === 'circle') {
      const c = mirrorPoint({ x: e.cx, y: e.cy }, axis);
      mirrored.push({ ...e, id: genId('cir'), fixed: false, cx: c.x, cy: c.y });
    } else if (e.type === 'arc') {
      const c = mirrorPoint({ x: e.cx, y: e.cy }, axis);
      const s = mirrorPoint(arcPoint(e, e.startAngle), axis);
      const en = mirrorPoint(arcPoint(e, e.endAngle), axis);
      // Mirroring reverses orientation, so swap start & end angles to stay CCW
      const newStart = normalizeAngle(Math.atan2(en.y - c.y, en.x - c.x));
      const newEnd = normalizeAngle(Math.atan2(s.y - c.y, s.x - c.x));
      mirrored.push({
        ...e,
        id: genId('arc'),
        fixed: false,
        cx: c.x,
        cy: c.y,
        startAngle: newStart,
        endAngle: newEnd,
      });
    } else if (e.type === 'point') {
      const p = mirrorPoint({ x: e.x, y: e.y }, axis);
      mirrored.push({ ...e, id: genId('pt'), fixed: false, x: p.x, y: p.y });
    } else if (e.type === 'spline') {
      mirrored.push({ ...e, id: genId('sp'), fixed: false, points: e.points.map((pt) => mirrorPoint(pt, axis)) });
    }
  }

  const base = copy ? entities : entities.filter((e) => !selSet.has(e.id));
  const nextEntities = [...base, ...mirrored];
  const pruned = copy ? { entities: nextEntities, constraints } : pruneOrphans(nextEntities, constraints);
  return {
    entities: pruned.entities,
    constraints: pruned.constraints,
    changed: mirrored.length > 0,
    message: `已镜像 ${mirrored.length} 个图元`,
  };
}

/**
 * SOLIDWORKS Linear Sketch Pattern (线性草图阵列).
 */
export function linearPatternEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  countX: number,
  spacingX: number,
  countY: number,
  spacingY: number
): ModifyResult {
  const sel = entities.filter((e) => selectedIds.includes(e.id) && e.type !== 'dimension');
  if (sel.length === 0) return { entities, constraints, changed: false, message: '请先选择要阵列的图元' };

  const created: CadEntity[] = [];
  for (let ix = 0; ix < Math.max(1, countX); ix++) {
    for (let iy = 0; iy < Math.max(1, countY); iy++) {
      if (ix === 0 && iy === 0) continue;
      const dx = ix * spacingX;
      const dy = iy * spacingY;
      for (const e of sel) {
        if (e.type === 'line') {
          created.push({ ...e, id: genId('ln'), fixed: false, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy });
        } else if (e.type === 'circle') {
          created.push({ ...e, id: genId('cir'), fixed: false, cx: e.cx + dx, cy: e.cy + dy });
        } else if (e.type === 'arc') {
          created.push({ ...e, id: genId('arc'), fixed: false, cx: e.cx + dx, cy: e.cy + dy });
        } else if (e.type === 'point') {
          created.push({ ...e, id: genId('pt'), fixed: false, x: e.x + dx, y: e.y + dy });
        } else if (e.type === 'spline') {
          created.push({ ...e, id: genId('sp'), fixed: false, points: e.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })) });
        } else if (e.type === 'text') {
          created.push({ ...e, id: genId('txt'), x: e.x + dx, y: e.y + dy });
        }
      }
    }
  }

  return {
    entities: [...entities, ...created],
    constraints,
    changed: created.length > 0,
    message: `已线性阵列生成 ${created.length} 个图元`,
  };
}

/**
 * SOLIDWORKS Circular Sketch Pattern (圆周草图阵列).
 */
export function circularPatternEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  center: Vec2,
  count: number,
  totalAngleDeg = 360
): ModifyResult {
  const sel = entities.filter((e) => selectedIds.includes(e.id) && e.type !== 'dimension');
  if (sel.length === 0 || count < 2) return { entities, constraints, changed: false, message: '请选择图元且数量 >= 2' };

  const stepRad =
    Math.abs(totalAngleDeg - 360) < 1e-3
      ? TAU / count
      : ((totalAngleDeg * Math.PI) / 180) / Math.max(1, count - 1);

  const created: CadEntity[] = [];
  for (let k = 1; k < count; k++) {
    const ang = stepRad * k;
    for (const e of sel) {
      if (e.type === 'line') {
        const p1 = rotatePoint({ x: e.x1, y: e.y1 }, center, ang);
        const p2 = rotatePoint({ x: e.x2, y: e.y2 }, center, ang);
        created.push({ ...e, id: genId('ln'), fixed: false, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
      } else if (e.type === 'circle') {
        const c = rotatePoint({ x: e.cx, y: e.cy }, center, ang);
        created.push({ ...e, id: genId('cir'), fixed: false, cx: c.x, cy: c.y });
      } else if (e.type === 'arc') {
        const c = rotatePoint({ x: e.cx, y: e.cy }, center, ang);
        created.push({
          ...e,
          id: genId('arc'),
          fixed: false,
          cx: c.x,
          cy: c.y,
          startAngle: normalizeAngle(e.startAngle + ang),
          endAngle: normalizeAngle(e.endAngle + ang),
        });
      } else if (e.type === 'point') {
        const p = rotatePoint({ x: e.x, y: e.y }, center, ang);
        created.push({ ...e, id: genId('pt'), fixed: false, x: p.x, y: p.y });
      } else if (e.type === 'spline') {
        created.push({ ...e, id: genId('sp'), fixed: false, points: e.points.map((pt) => rotatePoint(pt, center, ang)) });
      }
    }
  }

  return {
    entities: [...entities, ...created],
    constraints,
    changed: created.length > 0,
    message: `已圆周阵列生成 ${created.length} 个图元`,
  };
}

/**
 * Translate (Move or Copy) selected entities by (dx, dy).
 */
export function translateEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  dx: number,
  dy: number,
  copy = false
): ModifyResult {
  const selSet = new Set(selectedIds);
  if (selSet.size === 0 || (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6)) {
    return { entities, constraints, changed: false };
  }

  const transform = (e: CadEntity, makeNewId: boolean): CadEntity => {
    const id = makeNewId ? genId(e.type.slice(0, 2)) : e.id;
    if (e.type === 'line') {
      return { ...e, id, fixed: makeNewId ? false : e.fixed, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
    }
    if (e.type === 'circle') {
      return { ...e, id, fixed: makeNewId ? false : e.fixed, cx: e.cx + dx, cy: e.cy + dy };
    }
    if (e.type === 'arc') {
      return { ...e, id, fixed: makeNewId ? false : e.fixed, cx: e.cx + dx, cy: e.cy + dy };
    }
    if (e.type === 'point') {
      return { ...e, id, fixed: makeNewId ? false : e.fixed, x: e.x + dx, y: e.y + dy };
    }
    if (e.type === 'spline') {
      return { ...e, id, fixed: makeNewId ? false : e.fixed, points: e.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })) };
    }
    if (e.type === 'text') {
      return { ...e, id, x: e.x + dx, y: e.y + dy };
    }
    return { ...e, id, offsetX: e.offsetX + dx, offsetY: e.offsetY + dy };
  };

  if (copy) {
    const copies = entities
      .filter((e) => selSet.has(e.id) && e.type !== 'dimension')
      .map((e) => transform(e, true));
    return {
      entities: [...entities, ...copies],
      constraints,
      changed: copies.length > 0,
      message: `已复制 ${copies.length} 个图元`,
    };
  }

  const nextEntities = entities.map((e) => (selSet.has(e.id) ? transform(e, false) : e));
  const nextConstraints = constraints.map((c) => {
    if (c.type === 'fixed' && c.anchor && c.entityIds.some((id) => selSet.has(id))) {
      return { ...c, anchor: { x: c.anchor.x + dx, y: c.anchor.y + dy } };
    }
    return c;
  });
  return {
    entities: nextEntities,
    constraints: nextConstraints,
    changed: true,
    message: `已移动 ${selSet.size} 个图元`,
  };
}

/**
 * Rotate selected entities around `center` by `angleDeg` (CCW).
 */
export function rotateSelectedEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  center: Vec2,
  angleDeg: number,
  copy = false
): ModifyResult {
  const selSet = new Set(selectedIds);
  if (selSet.size === 0 || Math.abs(angleDeg) < 1e-6) {
    return { entities, constraints, changed: false };
  }
  const rad = (angleDeg * Math.PI) / 180;

  const transform = (e: CadEntity, makeNewId: boolean): CadEntity => {
    const id = makeNewId ? genId(e.type.slice(0, 2)) : e.id;
    if (e.type === 'line') {
      const p1 = rotatePoint({ x: e.x1, y: e.y1 }, center, rad);
      const p2 = rotatePoint({ x: e.x2, y: e.y2 }, center, rad);
      return { ...e, id, fixed: false, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
    }
    if (e.type === 'circle') {
      const c = rotatePoint({ x: e.cx, y: e.cy }, center, rad);
      return { ...e, id, fixed: false, cx: c.x, cy: c.y };
    }
    if (e.type === 'arc') {
      const c = rotatePoint({ x: e.cx, y: e.cy }, center, rad);
      return {
        ...e,
        id,
        fixed: false,
        cx: c.x,
        cy: c.y,
        startAngle: normalizeAngle(e.startAngle + rad),
        endAngle: normalizeAngle(e.endAngle + rad),
      };
    }
    if (e.type === 'point') {
      const p = rotatePoint({ x: e.x, y: e.y }, center, rad);
      return { ...e, id, fixed: false, x: p.x, y: p.y };
    }
    if (e.type === 'spline') {
      return { ...e, id, fixed: false, points: e.points.map((pt) => rotatePoint(pt, center, rad)) };
    }
    if (e.type === 'text') {
      const p = rotatePoint({ x: e.x, y: e.y }, center, rad);
      return { ...e, id, x: p.x, y: p.y, rotation: (e.rotation || 0) + angleDeg };
    }
    const p = rotatePoint({ x: e.offsetX, y: e.offsetY }, center, rad);
    return { ...e, id, offsetX: p.x, offsetY: p.y };
  };

  if (copy) {
    const copies = entities
      .filter((e) => selSet.has(e.id) && e.type !== 'dimension')
      .map((e) => transform(e, true));
    return {
      entities: [...entities, ...copies],
      constraints,
      changed: copies.length > 0,
      message: `已旋转复制 ${copies.length} 个图元 (${angleDeg.toFixed(1)}°)`,
    };
  }

  // Drop horizontal/vertical constraints on rotated lines so solver doesn't snap them back
  const nextEntities = entities.map((e) => (selSet.has(e.id) ? transform(e, false) : e));
  const nextConstraints = constraints.filter((c) => {
    if ((c.type === 'horizontal' || c.type === 'vertical') && c.entityIds.some((id) => selSet.has(id))) {
      return false;
    }
    return true;
  });
  return {
    entities: nextEntities,
    constraints: nextConstraints,
    changed: true,
    message: `已旋转 ${selSet.size} 个图元 (${angleDeg.toFixed(1)}°)`,
  };
}

/**
 * Scale selected entities around `center` by positive `factor`.
 */
export function scaleSelectedEntities(
  entities: CadEntity[],
  constraints: Constraint[],
  selectedIds: string[],
  center: Vec2,
  factor: number,
  copy = false
): ModifyResult {
  const selSet = new Set(selectedIds);
  if (selSet.size === 0 || !Number.isFinite(factor) || factor <= 0.001 || Math.abs(factor - 1) < 1e-6) {
    return { entities, constraints, changed: false };
  }
  const sc = (p: Vec2): Vec2 => ({
    x: center.x + (p.x - center.x) * factor,
    y: center.y + (p.y - center.y) * factor,
  });

  const transform = (e: CadEntity, makeNewId: boolean): CadEntity => {
    const id = makeNewId ? genId(e.type.slice(0, 2)) : e.id;
    if (e.type === 'line') {
      const p1 = sc({ x: e.x1, y: e.y1 });
      const p2 = sc({ x: e.x2, y: e.y2 });
      return { ...e, id, fixed: false, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
    }
    if (e.type === 'circle') {
      const c = sc({ x: e.cx, y: e.cy });
      return { ...e, id, fixed: false, cx: c.x, cy: c.y, r: Math.max(0.05, e.r * factor) };
    }
    if (e.type === 'arc') {
      const c = sc({ x: e.cx, y: e.cy });
      return { ...e, id, fixed: false, cx: c.x, cy: c.y, r: Math.max(0.05, e.r * factor) };
    }
    if (e.type === 'spline') {
      return { ...e, id, fixed: false, points: e.points.map(sc) };
    }
    if (e.type === 'point') {
      const p = sc({ x: e.x, y: e.y });
      return { ...e, id, fixed: false, x: p.x, y: p.y };
    }
    if (e.type === 'text') {
      const p = sc({ x: e.x, y: e.y });
      return { ...e, id, x: p.x, y: p.y, height: Math.max(1, e.height * factor) };
    }
    const p = sc({ x: e.offsetX, y: e.offsetY });
    return { ...e, id, offsetX: p.x, offsetY: p.y, value: e.dimKind === 'angle' ? e.value : e.value * factor };
  };

  if (copy) {
    const copies = entities
      .filter((e) => selSet.has(e.id) && e.type !== 'dimension')
      .map((e) => transform(e, true));
    return {
      entities: [...entities, ...copies],
      constraints,
      changed: copies.length > 0,
      message: `已缩放复制 ${copies.length} 个图元 (×${factor.toFixed(3)})`,
    };
  }

  const nextEntities = entities.map((e) => (selSet.has(e.id) ? transform(e, false) : e));
  const nextConstraints = constraints.map((c) => {
    if (
      c.value !== undefined &&
      c.type !== 'angle' &&
      c.entityIds.some((id) => selSet.has(id))
    ) {
      return { ...c, value: c.value * factor };
    }
    return c;
  });

  return {
    entities: nextEntities,
    constraints: nextConstraints,
    changed: true,
    message: `已缩放 ${selSet.size} 个图元 (×${factor.toFixed(3)})`,
  };
}

/**
 * Recenter all entities so their bounding box center sits precisely at Origin (0, 0).
 * Ensures imported DXF/DWG drawings from arbitrary world coordinates align cleanly with 3D origin planes.
 */
export function recenterEntitiesToOrigin(
  entities: CadEntity[],
  constraints: Constraint[]
): { entities: CadEntity[]; constraints: Constraint[]; shifted: boolean; offset: Vec2 } {
  const b = computeBounds(entities);
  if (!b) return { entities, constraints, shifted: false, offset: { x: 0, y: 0 } };
  const cx = (b.minX + b.maxX) * 0.5;
  const cy = (b.minY + b.maxY) * 0.5;
  if (Math.hypot(cx, cy) < 0.5) {
    return { entities, constraints, shifted: false, offset: { x: 0, y: 0 } };
  }
  const dx = -cx;
  const dy = -cy;
  const nextEntities = entities.map((e): CadEntity => {
    if (e.type === 'line') {
      return { ...e, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
    }
    if (e.type === 'circle' || e.type === 'arc') {
      return { ...e, cx: e.cx + dx, cy: e.cy + dy };
    }
    if (e.type === 'point' || e.type === 'text') {
      return { ...e, x: e.x + dx, y: e.y + dy };
    }
    if (e.type === 'spline') {
      return { ...e, points: e.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
    }
    return { ...e, offsetX: e.offsetX + dx, offsetY: e.offsetY + dy };
  });
  const nextConstraints = constraints.map((c) =>
    c.anchor ? { ...c, anchor: { x: c.anchor.x + dx, y: c.anchor.y + dy } } : c
  );
  return { entities: nextEntities, constraints: nextConstraints, shifted: true, offset: { x: dx, y: dy } };
}
