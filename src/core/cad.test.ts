import { describe, expect, it } from 'vitest';
import { createRectangleBundle } from './sketchHelpers';
import { computeAngleDimSector, polygonAreaAndPerimeter, sampleSplinePoints } from './math';
import { solveConstraints } from './solver';
import {
  chamferTwoLines,
  circularPatternEntities,
  filletTwoLines,
  linearPatternEntities,
  mirrorEntities,
  offsetEntity,
  powerTrimAtSegment,
  pruneOrphans,
  recenterEntitiesToOrigin,
  rotateSelectedEntities,
  scaleSelectedEntities,
  translateEntities,
} from './modify';
import { findClosedContours } from './contours';
import { exportDxf, parseDxf } from './dxf';
import { buildPrintSvg } from './print';
import { CadEntity, CircleEntity, LineEntity, ORIGIN_ID, ORIGIN_POINT_REF, PointEntity, createEmptyDocument, genId } from './types';

describe('SolidCAD Parametric Constraint Solver', () => {
  it('drives rectangle width and height while maintaining closed orthogonal corners', () => {
    const rect = createRectangleBundle({ x: 0, y: 0 }, { x: 100, y: 50 }, '轮廓线');
    const bottom = rect.entities[0];
    const right = rect.entities[1];
    const constraints = [
      ...rect.constraints,
      {
        id: genId('c'),
        type: 'fixed' as const,
        entityIds: [bottom.id],
        pointRefs: [{ entityId: bottom.id, kind: 'start' as const }],
        anchor: { x: 0, y: 0 },
      },
      { id: genId('c'), type: 'length' as const, entityIds: [bottom.id], value: 160 },
      { id: genId('c'), type: 'length' as const, entityIds: [right.id], value: 90 },
    ];

    const res = solveConstraints(rect.entities, constraints);
    expect(res.status).not.toBe('over');

    const bSolved = res.entities.find((e) => e.id === bottom.id) as LineEntity;
    const rSolved = res.entities.find((e) => e.id === right.id) as LineEntity;
    expect(Math.hypot(bSolved.x2 - bSolved.x1, bSolved.y2 - bSolved.y1)).toBeCloseTo(160, 2);
    expect(Math.hypot(rSolved.x2 - rSolved.x1, rSolved.y2 - rSolved.y1)).toBeCloseTo(90, 2);
    expect(bSolved.y1).toBeCloseTo(bSolved.y2, 2);
    expect(rSolved.x1).toBeCloseTo(rSolved.x2, 2);
  });

  it('drives equal circles simultaneously via diameter constraint', () => {
    const c1: CircleEntity = { id: 'c1', type: 'circle', layer: '0', cx: 10, cy: 10, r: 5 };
    const c2: CircleEntity = { id: 'c2', type: 'circle', layer: '0', cx: 50, cy: 10, r: 8 };
    const res = solveConstraints([c1, c2], [
      { id: 'k1', type: 'diameter', entityIds: ['c1'], value: 24 },
      { id: 'k2', type: 'equal', entityIds: ['c1', 'c2'] },
    ]);
    const s1 = res.entities[0] as CircleEntity;
    const s2 = res.entities[1] as CircleEntity;
    expect(s1.r).toBeCloseTo(12, 2);
    expect(s2.r).toBeCloseTo(12, 2);
  });

  it('angle constraint with angleSign does not move lines on placement and drives obtuse quadrant accurately', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', fixed: true, x1: 0, y1: 0, x2: 100, y2: 0 };
    const l2: LineEntity = { id: 'l2', type: 'line', layer: '0', x1: 50, y1: 50, x2: 0, y2: 0 }; // reversed vector!
    const cursorObtuse = { x: -30, y: 20 }; // 135 deg quadrant
    const sec = computeAngleDimSector(l1, l2, cursorObtuse)!;
    expect(sec.sweepDeg).toBeCloseTo(135, 2);

    // 1. Placement at current measured angle -> zero movement!
    const resPlace = solveConstraints([l1, l2], [
      { id: 'a1', type: 'angle', entityIds: ['l1', 'l2'], value: sec.sweepDeg, angleSign: sec.angleSign },
    ]);
    const l2Place = resPlace.entities[1] as LineEntity;
    expect(l2Place.x1).toBeCloseTo(50, 3);
    expect(l2Place.y1).toBeCloseTo(50, 3);

    // 2. Drive obtuse angle from 135° to 120°
    const resDrive = solveConstraints([l1, l2], [
      { id: 'a1', type: 'angle', entityIds: ['l1', 'l2'], value: 120, angleSign: sec.angleSign },
    ]);
    const l2Driven = resDrive.entities[1] as LineEntity;
    const secAfter = computeAngleDimSector(l1, l2Driven, cursorObtuse)!;
    expect(secAfter.sweepDeg).toBeCloseTo(120, 1);
  });
});

describe('SolidCAD SW Modify Tools', () => {
  it('Power Trim removes middle segment between two crossing lines', () => {
    const base: LineEntity = { id: 'h', type: 'line', layer: '0', x1: 0, y1: 0, x2: 100, y2: 0 };
    const cut1: LineEntity = { id: 'v1', type: 'line', layer: '0', x1: 30, y1: -20, x2: 30, y2: 20 };
    const cut2: LineEntity = { id: 'v2', type: 'line', layer: '0', x1: 70, y1: -20, x2: 70, y2: 20 };

    const res = powerTrimAtSegment([base, cut1, cut2], [], { x: 50, y: -5 }, { x: 50, y: 5 }, 3);
    expect(res.changed).toBe(true);
    const remainingH = res.entities.filter((e) => e.type === 'line' && Math.abs(e.y1) < 1e-3 && Math.abs(e.y2) < 1e-3);
    expect(remainingH.length).toBe(2);
  });

  it('Fillet and Chamfer trim lines and create tangent arc / bevel', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 0, y1: 0, x2: 100, y2: 0 };
    const l2: LineEntity = { id: 'l2', type: 'line', layer: '0', x1: 100, y1: 0, x2: 100, y2: 80 };

    const fRes = filletTwoLines([l1, l2], [], 'l1', 'l2', 15);
    expect(fRes.changed).toBe(true);
    const arc = fRes.entities.find((e) => e.type === 'arc');
    expect(arc).toBeDefined();
    expect(arc && arc.type === 'arc' ? arc.r : 0).toBeCloseTo(15, 2);

    const cRes = chamferTwoLines([l1, l2], [], 'l1', 'l2', 10, 10);
    expect(cRes.changed).toBe(true);
    expect(cRes.entities.length).toBe(3);
  });

  it('Offset, Mirror, Linear and Circular Patterns work accurately', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 0, y1: 0, x2: 40, y2: 0 };
    const axis: LineEntity = { id: 'ax', type: 'line', layer: '中心线', x1: 0, y1: 20, x2: 40, y2: 20 };

    const off = offsetEntity([l1], [], 'l1', 10, { x: 20, y: 15 }, true);
    expect(off.entities.length).toBe(3);

    const mir = mirrorEntities([l1, axis], [], ['l1'], 'ax', true);
    expect(mir.entities.length).toBe(3);
    const mirrored = mir.entities[2] as LineEntity;
    expect(mirrored.y1).toBeCloseTo(40, 2);

    const lin = linearPatternEntities([l1], [], ['l1'], 3, 50, 2, 30);
    expect(lin.entities.length).toBe(6);

    const cir: CircleEntity = { id: 'c1', type: 'circle', layer: '0', cx: 20, cy: 0, r: 3 };
    const pat = circularPatternEntities([cir], [], ['c1'], { x: 0, y: 0 }, 4, 360);
    expect(pat.entities.length).toBe(4);
  });

  it('pruneOrphans removes dimensions and constraints when their target line is deleted', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 0, y1: 0, x2: 50, y2: 0 };
    const dim: CadEntity = {
      id: 'd1',
      type: 'dimension',
      layer: '尺寸标注',
      dimKind: 'aligned',
      entityIds: ['l1'],
      value: 50,
      driving: true,
      offsetX: 25,
      offsetY: 10,
    };
    const con = { id: 'c1', type: 'length' as const, entityIds: ['l1'], value: 50, dimensionId: 'd1' };
    // Delete l1
    const pruned = pruneOrphans([dim], [con]);
    expect(pruned.entities.length).toBe(0);
    expect(pruned.constraints.length).toBe(0);
  });
});

describe('SolidCAD Native DXF Read/Write', () => {
  it('round-trips geometry, layers, and parametric constraints via DXF', () => {
    const doc = createEmptyDocument();
    const rect = createRectangleBundle({ x: 0, y: 0 }, { x: 80, y: 40 }, '轮廓线');
    const c1: CadEntity = { id: 'c1', type: 'circle', layer: '轮廓线', cx: 40, cy: 20, r: 10 };
    doc.entities = [...rect.entities, c1];
    doc.constraints = rect.constraints;

    const dxfText = exportDxf(doc);
    expect(dxfText).toContain('AC1009');
    expect(dxfText).toContain('LINE');
    expect(dxfText).toContain('CIRCLE');

    const reparsed = parseDxf(dxfText);
    expect(reparsed.entities.length).toBe(5);
    expect(reparsed.constraints.length).toBe(rect.constraints.length);
  });

  it('parses external DXF LWPOLYLINE, SPLINE, ELLIPSE, BLOCK+INSERT and preserves HATCH losslessly', () => {
    const externalDxf = [
      '0', 'SECTION', '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'BOLT',
      '0', 'CIRCLE', '8', '0', '10', '0', '20', '0', '40', '5',
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'LWPOLYLINE', '8', 'OUTLINE', '70', '1',
      '10', '0', '20', '0',
      '10', '50', '20', '0',
      '10', '50', '20', '30',
      '10', '0', '20', '30',
      '0', 'SPLINE', '8', 'OUTLINE', '10', '0', '20', '0', '10', '20', '20', '25', '10', '40', '20', '5',
      '0', 'ELLIPSE', '8', 'OUTLINE', '10', '25', '20', '15', '11', '10', '21', '0', '40', '0.5', '41', '0', '42', '6.283185',
      '0', 'INSERT', '8', 'OUTLINE', '2', 'BOLT', '10', '100', '20', '50', '41', '2', '42', '2', '50', '0',
      '0', 'HATCH', '8', 'OUTLINE', '2', 'ANSI31',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\r\n');

    const doc = parseDxf(externalDxf);
    // 4 lines from LWPOLYLINE + 1 SPLINE + 1 ELLIPSE(spline) + 1 expanded INSERT circle = 7
    expect(doc.entities.length).toBe(7);
    const insertedCircle = doc.entities.find((e) => e.type === 'circle');
    expect(insertedCircle && insertedCircle.type === 'circle' ? insertedCircle.cx : 0).toBeCloseTo(100, 2);
    expect(insertedCircle && insertedCircle.type === 'circle' ? insertedCircle.r : 0).toBeCloseTo(10, 2);
    expect(doc.rawDxfEntities.length).toBe(1); // HATCH preserved
    const reexported = exportDxf(doc);
    expect(reexported).toContain('HATCH');
  });

  it('supports PointEntity coincident constraint and DXF POINT round-trip', () => {
    const p1: PointEntity = { id: 'p1', type: 'point', layer: '0', fixed: true, x: 25, y: 40 };
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 0, y1: 0, x2: 50, y2: 0 };
    const solved = solveConstraints([p1, l1], [
      {
        id: 'co1',
        type: 'coincident',
        entityIds: ['p1', 'l1'],
        pointRefs: [
          { entityId: 'p1', kind: 'point' },
          { entityId: 'l1', kind: 'start' },
        ],
      },
    ]);
    const l1Solved = solved.entities[1] as LineEntity;
    expect(l1Solved.x1).toBeCloseTo(25, 2);
    expect(l1Solved.y1).toBeCloseTo(40, 2);

    const doc = createEmptyDocument();
    doc.entities = [p1];
    const dxf = exportDxf(doc);
    expect(dxf).toContain('POINT');
    const parsed = parseDxf(dxf);
    expect(parsed.entities[0].type).toBe('point');
  });

  it('buildPrintSvg generates clipped vector SVG for a custom print window', () => {
    const doc = createEmptyDocument();
    doc.entities = [
      { id: 'l1', type: 'line', layer: '轮廓线', x1: 0, y1: 0, x2: 100, y2: 50 },
      { id: 'c1', type: 'circle', layer: '轮廓线', cx: 50, cy: 25, r: 12 },
    ];
    const res = buildPrintSvg(
      doc,
      {
        scope: 'window',
        paper: 'A4',
        orientation: 'landscape',
        scaleMode: 'fit',
        customScale: 1,
        colorMode: 'mono',
        showBorder: true,
      },
      { minX: 10, minY: 0, maxX: 90, maxY: 50 }
    );
    expect(res.paperW).toBe(297);
    expect(res.paperH).toBe(210);
    expect(res.svg).toContain('<clipPath id="print-clip">');
    expect(res.svg).toContain('<line');
    expect(res.svg).toContain('<circle');
  });

  it('detects closed contours and translates/rotates entities accurately', () => {
    const rect = createRectangleBundle({ x: 0, y: 0 }, { x: 40, y: 20 }, '轮廓线');
    const contours = findClosedContours(rect.entities);
    expect(contours.length).toBe(1);
    expect(contours[0].kind).toBe('polygon');

    const moved = translateEntities(rect.entities, rect.constraints, [rect.entities[0].id], 10, 5, false);
    const l0 = moved.entities[0] as LineEntity;
    expect(l0.x1).toBeCloseTo(10, 3);
    expect(l0.y1).toBeCloseTo(5, 3);

    const copied = translateEntities(rect.entities, rect.constraints, [rect.entities[0].id], 10, 0, true);
    expect(copied.entities.length).toBe(5);

    const rot = rotateSelectedEntities([rect.entities[0]], [], [rect.entities[0].id], { x: 0, y: 0 }, 90, false);
    const r0 = rot.entities[0] as LineEntity;
    expect(r0.x2).toBeCloseTo(0, 2);
    expect(r0.y2).toBeCloseTo(40, 2);
  });

  it('supports Coincident constraint with Origin (0,0) and preserves it in pruneOrphans', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 30, y1: 40, x2: 80, y2: 40 };
    const con = {
      id: 'co_origin',
      type: 'coincident' as const,
      entityIds: [ORIGIN_ID, 'l1'],
      pointRefs: [ORIGIN_POINT_REF, { entityId: 'l1', kind: 'start' as const }],
    };
    const pruned = pruneOrphans([l1], [con]);
    expect(pruned.constraints.length).toBe(1);

    const solved = solveConstraints(pruned.entities, pruned.constraints);
    const l1s = solved.entities[0] as LineEntity;
    expect(l1s.x1).toBeCloseTo(0, 3);
    expect(l1s.y1).toBeCloseTo(0, 3);
  });

  it('supports Spline sampling, Scale transform, and closed contour area/perimeter measurement', () => {
    const sp: CadEntity = {
      id: 'sp1',
      type: 'spline',
      layer: '轮廓线',
      points: [{ x: 0, y: 0 }, { x: 20, y: 30 }, { x: 50, y: 10 }],
    };
    const sampled = sampleSplinePoints(sp, 8);
    expect(sampled.length).toBeGreaterThan(10);

    const scaled = scaleSelectedEntities([sp], [], ['sp1'], { x: 0, y: 0 }, 2, false);
    expect(scaled.changed).toBe(true);
    const sp2 = scaled.entities[0];
    expect(sp2.type === 'spline' ? sp2.points[2].x : 0).toBeCloseTo(100, 2);

    const m = polygonAreaAndPerimeter([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 25 },
      { x: 0, y: 25 },
    ]);
    expect(m.area).toBeCloseTo(1000, 2);
    expect(m.perimeter).toBeCloseTo(130, 2);
  });

  it('constrains circle rim (quadN/quadE) clearance distance to fixed edges without resizing diameter', () => {
    const topEdge: LineEntity = { id: 'top', type: 'line', layer: '中心线', x1: 0, y1: 60, x2: 100, y2: 60, fixed: true, construction: true };
    const rightEdge: LineEntity = { id: 'right', type: 'line', layer: '中心线', x1: 100, y1: 0, x2: 100, y2: 60, fixed: true, construction: true };
    const cir: CircleEntity = { id: 'c1', type: 'circle', layer: '轮廓线', cx: 70, cy: 40, r: 7.5 };
    const cons = [
      { id: 'cd', type: 'diameter' as const, entityIds: ['c1'], value: 15 },
      {
        id: 'dy',
        type: 'distanceY' as const,
        entityIds: ['top', 'c1'],
        pointRefs: [{ entityId: 'top', kind: 'start' as const }, { entityId: 'c1', kind: 'quadN' as const }],
        value: 5,
      },
      {
        id: 'dx',
        type: 'distanceX' as const,
        entityIds: ['right', 'c1'],
        pointRefs: [{ entityId: 'right', kind: 'start' as const }, { entityId: 'c1', kind: 'quadE' as const }],
        value: 4,
      },
    ];
    const solved = solveConstraints([topEdge, rightEdge, cir], cons);
    const cSolved = solved.entities.find((e) => e.id === 'c1') as CircleEntity;
    expect(cSolved.r).toBeCloseTo(7.5, 3);
    // Top rim (cy + r) should be 5mm below topEdge (y = 60) => cy = 60 - 5 - 7.5 = 47.5
    expect(60 - (cSolved.cy + cSolved.r)).toBeCloseTo(5, 2);
    // Right rim (cx + r) should be 4mm left of rightEdge (x = 100) => cx = 100 - 4 - 7.5 = 88.5
    expect(100 - (cSolved.cx + cSolved.r)).toBeCloseTo(4, 2);
  });

  it('recenters far-away imported DXF entities cleanly to Origin (0,0)', () => {
    const l1: LineEntity = { id: 'l1', type: 'line', layer: '0', x1: 50000, y1: 30000, x2: 50100, y2: 30000 };
    const l2: LineEntity = { id: 'l2', type: 'line', layer: '0', x1: 50100, y1: 30000, x2: 50100, y2: 30060 };
    const res = recenterEntitiesToOrigin([l1, l2], []);
    expect(res.shifted).toBe(true);
    const b1 = res.entities[0] as LineEntity;
    expect(b1.x1).toBeCloseTo(-50, 3);
    expect(b1.x2).toBeCloseTo(50, 3);
    expect(b1.y1).toBeCloseTo(-30, 3);
  });
});
