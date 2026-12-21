import { ArcEntity, CadEntity, Constraint, LineEntity, Vec2, genId } from './types';
import { TAU, normalizeAngle } from './math';

export interface SketchCreateBundle {
  entities: CadEntity[];
  constraints: Constraint[];
}

/**
 * SOLIDWORKS Corner Rectangle or Center Rectangle:
 * Creates 4 lines + 4 coincident corners + 2 horizontal + 2 vertical constraints.
 */
export function createRectangleBundle(
  p1: Vec2,
  p2: Vec2,
  layer: string,
  fromCenter = false
): SketchCreateBundle {
  const minX = fromCenter ? p1.x - Math.abs(p2.x - p1.x) : Math.min(p1.x, p2.x);
  const maxX = fromCenter ? p1.x + Math.abs(p2.x - p1.x) : Math.max(p1.x, p2.x);
  const minY = fromCenter ? p1.y - Math.abs(p2.y - p1.y) : Math.min(p1.y, p2.y);
  const maxY = fromCenter ? p1.y + Math.abs(p2.y - p1.y) : Math.max(p1.y, p2.y);

  const lBottom: LineEntity = { id: genId('ln'), type: 'line', layer, x1: minX, y1: minY, x2: maxX, y2: minY };
  const lRight: LineEntity = { id: genId('ln'), type: 'line', layer, x1: maxX, y1: minY, x2: maxX, y2: maxY };
  const lTop: LineEntity = { id: genId('ln'), type: 'line', layer, x1: maxX, y1: maxY, x2: minX, y2: maxY };
  const lLeft: LineEntity = { id: genId('ln'), type: 'line', layer, x1: minX, y1: maxY, x2: minX, y2: minY };

  const constraints: Constraint[] = [
    { id: genId('c'), type: 'horizontal', entityIds: [lBottom.id] },
    { id: genId('c'), type: 'horizontal', entityIds: [lTop.id] },
    { id: genId('c'), type: 'vertical', entityIds: [lRight.id] },
    { id: genId('c'), type: 'vertical', entityIds: [lLeft.id] },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lBottom.id, lRight.id],
      pointRefs: [
        { entityId: lBottom.id, kind: 'end' },
        { entityId: lRight.id, kind: 'start' },
      ],
    },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lRight.id, lTop.id],
      pointRefs: [
        { entityId: lRight.id, kind: 'end' },
        { entityId: lTop.id, kind: 'start' },
      ],
    },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lTop.id, lLeft.id],
      pointRefs: [
        { entityId: lTop.id, kind: 'end' },
        { entityId: lLeft.id, kind: 'start' },
      ],
    },
    {
      id: genId('c'),
      type: 'coincident',
      entityIds: [lLeft.id, lBottom.id],
      pointRefs: [
        { entityId: lLeft.id, kind: 'end' },
        { entityId: lBottom.id, kind: 'start' },
      ],
    },
  ];

  return {
    entities: [lBottom, lRight, lTop, lLeft],
    constraints,
  };
}

/**
 * SOLIDWORKS Straight Slot (直槽口): 2 parallel lines + 2 tangent semicircles + centerline.
 */
export function createSlotBundle(
  c1: Vec2,
  c2: Vec2,
  radius: number,
  layer: string
): SketchCreateBundle {
  const dx = c2.x - c1.x;
  const dy = c2.y - c1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4 || radius < 0.1) return { entities: [], constraints: [] };

  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const baseAng = Math.atan2(dy, dx);

  const l1: LineEntity = {
    id: genId('ln'),
    type: 'line',
    layer,
    x1: c1.x + nx * radius,
    y1: c1.y + ny * radius,
    x2: c2.x + nx * radius,
    y2: c2.y + ny * radius,
  };
  const l2: LineEntity = {
    id: genId('ln'),
    type: 'line',
    layer,
    x1: c2.x - nx * radius,
    y1: c2.y - ny * radius,
    x2: c1.x - nx * radius,
    y2: c1.y - ny * radius,
  };
  const a1: ArcEntity = {
    id: genId('arc'),
    type: 'arc',
    layer,
    cx: c1.x,
    cy: c1.y,
    r: radius,
    startAngle: normalizeAngle(baseAng + Math.PI * 0.5),
    endAngle: normalizeAngle(baseAng + Math.PI * 1.5),
  };
  const a2: ArcEntity = {
    id: genId('arc'),
    type: 'arc',
    layer,
    cx: c2.x,
    cy: c2.y,
    r: radius,
    startAngle: normalizeAngle(baseAng - Math.PI * 0.5),
    endAngle: normalizeAngle(baseAng + Math.PI * 0.5),
  };
  const cl: LineEntity = {
    id: genId('ln'),
    type: 'line',
    layer: '中心线',
    construction: true,
    x1: c1.x,
    y1: c1.y,
    x2: c2.x,
    y2: c2.y,
  };

  const constraints: Constraint[] = [
    { id: genId('c'), type: 'parallel', entityIds: [l1.id, l2.id] },
    { id: genId('c'), type: 'equal', entityIds: [a1.id, a2.id] },
    { id: genId('c'), type: 'tangent', entityIds: [l1.id, a1.id] },
    { id: genId('c'), type: 'tangent', entityIds: [l1.id, a2.id] },
    { id: genId('c'), type: 'tangent', entityIds: [l2.id, a1.id] },
    { id: genId('c'), type: 'tangent', entityIds: [l2.id, a2.id] },
  ];

  return { entities: [l1, l2, a1, a2, cl], constraints };
}

/**
 * SOLIDWORKS Regular Polygon (正多边形): N equal sides with coincident corners.
 */
export function createPolygonBundle(
  center: Vec2,
  vertex: Vec2,
  sides: number,
  layer: string
): SketchCreateBundle {
  const n = Math.max(3, Math.min(24, Math.round(sides)));
  const r = Math.hypot(vertex.x - center.x, vertex.y - center.y);
  if (r < 0.1) return { entities: [], constraints: [] };
  const startAng = Math.atan2(vertex.y - center.y, vertex.x - center.x);

  const pts: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const a = startAng + (TAU * i) / n;
    pts.push({ x: center.x + r * Math.cos(a), y: center.y + r * Math.sin(a) });
  }

  const lines: LineEntity[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    lines.push({ id: genId('ln'), type: 'line', layer, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }

  const constraints: Constraint[] = [];
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    constraints.push({
      id: genId('c'),
      type: 'coincident',
      entityIds: [lines[i].id, lines[next].id],
      pointRefs: [
        { entityId: lines[i].id, kind: 'end' },
        { entityId: lines[next].id, kind: 'start' },
      ],
    });
    if (i > 0) {
      constraints.push({ id: genId('c'), type: 'equal', entityIds: [lines[0].id, lines[i].id] });
    }
  }

  return { entities: lines, constraints };
}

/**
 * Create a sample parametric mechanical flange/plate sketch so new users can immediately test Smart Dimension & Power Trim!
 */
export function createDemoPartBundle(): SketchCreateBundle {
  const rect = createRectangleBundle({ x: 0, y: 0 }, { x: 120, y: 80 }, '轮廓线', false);
  const c1: CadEntity = { id: genId('cir'), type: 'circle', layer: '轮廓线', cx: 60, cy: 40, r: 18 };
  const hole1: CadEntity = { id: genId('cir'), type: 'circle', layer: '轮廓线', cx: 20, cy: 20, r: 6 };
  const hole2: CadEntity = { id: genId('cir'), type: 'circle', layer: '轮廓线', cx: 100, cy: 20, r: 6 };
  const hole3: CadEntity = { id: genId('cir'), type: 'circle', layer: '轮廓线', cx: 100, cy: 60, r: 6 };
  const hole4: CadEntity = { id: genId('cir'), type: 'circle', layer: '轮廓线', cx: 20, cy: 60, r: 6 };
  const clH: LineEntity = { id: genId('ln'), type: 'line', layer: '中心线', construction: true, x1: -15, y1: 40, x2: 135, y2: 40 };
  const clV: LineEntity = { id: genId('ln'), type: 'line', layer: '中心线', construction: true, x1: 60, y1: -15, x2: 60, y2: 95 };

  const bottomLine = rect.entities[0];
  const rightLine = rect.entities[1];

  const dimWId = genId('dim');
  const dimHId = genId('dim');
  const dimRId = genId('dim');

  const dimW: CadEntity = {
    id: dimWId,
    type: 'dimension',
    layer: '尺寸标注',
    dimKind: 'aligned',
    entityIds: [bottomLine.id],
    value: 120,
    driving: true,
    offsetX: 60,
    offsetY: -18,
  };
  const dimH: CadEntity = {
    id: dimHId,
    type: 'dimension',
    layer: '尺寸标注',
    dimKind: 'aligned',
    entityIds: [rightLine.id],
    value: 80,
    driving: true,
    offsetX: 142,
    offsetY: 40,
  };
  const dimR: CadEntity = {
    id: dimRId,
    type: 'dimension',
    layer: '尺寸标注',
    dimKind: 'diameter',
    entityIds: [c1.id],
    value: 36,
    driving: true,
    offsetX: 90,
    offsetY: 64,
  };

  const constraints: Constraint[] = [
    ...rect.constraints,
    {
      id: genId('c'),
      type: 'fixed',
      entityIds: [bottomLine.id],
      pointRefs: [{ entityId: bottomLine.id, kind: 'start' }],
      anchor: { x: 0, y: 0 },
    },
    { id: genId('c'), type: 'length', entityIds: [bottomLine.id], value: 120, dimensionId: dimWId },
    { id: genId('c'), type: 'length', entityIds: [rightLine.id], value: 80, dimensionId: dimHId },
    { id: genId('c'), type: 'diameter', entityIds: [c1.id], value: 36, dimensionId: dimRId },
    { id: genId('c'), type: 'equal', entityIds: [hole1.id, hole2.id] },
    { id: genId('c'), type: 'equal', entityIds: [hole1.id, hole3.id] },
    { id: genId('c'), type: 'equal', entityIds: [hole1.id, hole4.id] },
  ];

  return {
    entities: [...rect.entities, c1, hole1, hole2, hole3, hole4, clH, clV, dimW, dimH, dimR],
    constraints,
  };
}
