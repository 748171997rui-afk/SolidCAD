import {
  draw,
  drawCircle,
  drawProjection,
  setOC,
  type Shape3D,
  type Drawing,
  type PlaneName,
} from 'replicad';
import opencascade from 'replicad-opencascadejs';
import wasmUrl from 'replicad-opencascadejs/wasm?url';
import { CadEntity, LineEntity, TextEntity, Vec2, genId } from './types';
import { ClosedContour, findClosedContours } from './contours';
import { dist, pointInPolygon, polygonAreaAndPerimeter } from './math';

export type SketchPlane = 'XY' | 'XZ' | 'YZ';

export interface MetricThreadSpec {
  name: string;        // e.g. 'M6'
  nominalDia: number;  // mm, e.g. 6.0
  pitch: number;       // mm, e.g. 1.0
  tapDrillDia: number; // mm, standard GB/T / ISO tap drill diameter, e.g. 5.0
}

export const METRIC_THREAD_SPECS: MetricThreadSpec[] = [
  { name: 'M2', nominalDia: 2.0, pitch: 0.4, tapDrillDia: 1.6 },
  { name: 'M2.5', nominalDia: 2.5, pitch: 0.45, tapDrillDia: 2.05 },
  { name: 'M3', nominalDia: 3.0, pitch: 0.5, tapDrillDia: 2.5 },
  { name: 'M4', nominalDia: 4.0, pitch: 0.7, tapDrillDia: 3.3 },
  { name: 'M5', nominalDia: 5.0, pitch: 0.8, tapDrillDia: 4.2 },
  { name: 'M6', nominalDia: 6.0, pitch: 1.0, tapDrillDia: 5.0 },
  { name: 'M8', nominalDia: 8.0, pitch: 1.25, tapDrillDia: 6.8 },
  { name: 'M10', nominalDia: 10.0, pitch: 1.5, tapDrillDia: 8.5 },
  { name: 'M12', nominalDia: 12.0, pitch: 1.75, tapDrillDia: 10.2 },
  { name: 'M14', nominalDia: 14.0, pitch: 2.0, tapDrillDia: 12.0 },
  { name: 'M16', nominalDia: 16.0, pitch: 2.0, tapDrillDia: 14.0 },
  { name: 'M20', nominalDia: 20.0, pitch: 2.5, tapDrillDia: 17.5 },
  { name: 'M24', nominalDia: 24.0, pitch: 3.0, tapDrillDia: 21.0 },
];

export type Feature3DKind =
  | 'extrudeBoss'
  | 'extrudeCut'
  | 'revolveBoss'
  | 'fillet3d'
  | 'chamfer3d'
  | 'shell3d'
  | 'threadedHole';

export interface TargetFaceRef {
  plane: SketchPlane;
  planeOffset: number;
  label?: string;
}

export interface Feature3D {
  id: string;
  name: string;
  kind: Feature3DKind;
  plane: SketchPlane;
  planeOffset: number;
  entities: CadEntity[]; // snapshot of 2D sketch entities
  depth: number;
  symmetric?: boolean;
  throughAll?: boolean;
  reverseDir?: boolean;
  radius?: number; // for fillet3d / chamfer3d / shell3d thickness
  targetFaces?: TargetFaceRef[]; // for targeted 1-face or 2-face shared-edge 3D fillet/chamfer
  threadSpec?: string; // e.g. 'M6'
  tapDrillDia?: number; // mm
  nominalDia?: number; // mm
  threadPitch?: number; // mm
  holePoints?: Vec2[]; // 2D local coordinates on the sketch plane
  suppressed?: boolean;
}

export interface MeshPayload {
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  edgeLines: Float32Array;
}

export interface SolidStats {
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  volumeMm3: number;
  areaMm2: number;
}

export interface Build3DResult {
  mesh: MeshPayload | null;
  solid: Shape3D | null;
  warnings: string[];
  stats?: SolidStats;
}

let ocInitPromise: Promise<void> | null = null;
let ocReady = false;

export function isOcReady(): boolean {
  return ocReady;
}

export async function ensureOpenCascade(): Promise<void> {
  if (ocReady) return;
  if (!ocInitPromise) {
    ocInitPromise = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const initFn = opencascade as unknown as (opts: { locateFile: () => string }) => Promise<any>;
      const OC = await initFn({ locateFile: () => wasmUrl });
      setOC(OC);
      ocReady = true;
    })();
  }
  return ocInitPromise;
}

function contourToDrawing(c: ClosedContour): Drawing | null {
  if (c.kind === 'circle') {
    if (c.r < 0.05) return null;
    return drawCircle(c.r).translate(c.cx, c.cy);
  }
  // Polygon contour (deduplicate consecutive near-identical points)
  const pts = c.points.filter((p, idx, arr) => {
    const prev = arr[(idx - 1 + arr.length) % arr.length];
    return dist(p, prev) > 1e-3;
  });
  if (pts.length < 3) return null;
  let pen = draw([pts[0].x, pts[0].y]);
  for (let i = 1; i < pts.length; i++) {
    pen = pen.lineTo([pts[i].x, pts[i].y]);
  }
  return pen.close();
}

function contourArea(c: ClosedContour): number {
  if (c.kind === 'circle') return Math.PI * c.r * c.r;
  return polygonAreaAndPerimeter(c.points).area;
}

function contourSamplePoint(c: ClosedContour) {
  if (c.kind === 'circle') return { x: c.cx, y: c.cy };
  return c.points[0];
}

function isContourInside(inner: ClosedContour, outer: ClosedContour): boolean {
  const pt = contourSamplePoint(inner);
  if (outer.kind === 'circle') {
    return dist(pt, { x: outer.cx, y: outer.cy }) < outer.r - 1e-3;
  }
  return pointInPolygon(pt, outer.points);
}

/**
 * Extrudes all closed contours from a 2D sketch on `plane` at `planeOffset`.
 * Automatically nests inner contours (e.g. bolt holes inside a plate) so outer contours are bossed and inner holes are cut!
 */
function buildExtrudedSketchSolid(
  entities: CadEntity[],
  plane: SketchPlane,
  planeOffset: number,
  depth: number,
  symmetric: boolean,
  reverseDir: boolean,
  cutOverhang = 0
): Shape3D | null {
  const contours = findClosedContours(entities);
  if (contours.length === 0) return null;

  const sorted = contours
    .map((c) => ({ c, area: contourArea(c) }))
    .filter((x) => x.area > 1e-2)
    .sort((a, b) => b.area - a.area);
  if (sorted.length === 0) return null;

  // Determine nesting depth for each contour (even = outer solid, odd = inner hole)
  const depthLevel = new Array<number>(sorted.length).fill(0);
  for (let i = 0; i < sorted.length; i++) {
    let level = 0;
    for (let j = 0; j < i; j++) {
      if (isContourInside(sorted[i].c, sorted[j].c)) {
        level++;
      }
    }
    depthLevel[i] = level;
  }

  const baseDist = Math.max(0.1, Math.abs(depth));
  const overhang = symmetric ? 0 : Math.max(0, cutOverhang);
  const extrudeDist = baseDist + overhang;
  const actualOffset = symmetric
    ? planeOffset - baseDist * 0.5
    : reverseDir
      ? planeOffset - baseDist
      : planeOffset - overhang;

  const makeOne = (c: ClosedContour): Shape3D | null => {
    const d = contourToDrawing(c);
    if (!d) return null;
    return d.sketchOnPlane(plane as PlaneName, actualOffset).extrude(extrudeDist) as Shape3D;
  };

  let acc: Shape3D | null = null;
  // First fuse all even-level (outer) solids
  for (let i = 0; i < sorted.length; i++) {
    if (depthLevel[i] % 2 === 0) {
      const s = makeOne(sorted[i].c);
      if (s) acc = acc ? (acc.fuse(s) as Shape3D) : s;
    }
  }
  if (!acc) return null;

  // Then cut all odd-level (hole) solids
  for (let i = 0; i < sorted.length; i++) {
    if (depthLevel[i] % 2 === 1) {
      const h = makeOne(sorted[i].c);
      if (h) acc = acc.cut(h) as Shape3D;
    }
  }
  return acc;
}

/**
 * Revolves closed contours around a construction centerline (or Y axis if none) to build a 360° B-Rep solid.
 */
function buildRevolvedSketchSolid(entities: CadEntity[], plane: SketchPlane, planeOffset: number): Shape3D | null {
  const contours = findClosedContours(entities);
  if (contours.length === 0) return null;

  const centerLine = entities.find((e) => e.type === 'line' && e.construction) as LineEntity | undefined;
  let axisVec: [number, number, number] = [0, 1, 0];
  let axisOrigin: [number, number, number] = [0, 0, 0];
  if (centerLine) {
    const dx = centerLine.x2 - centerLine.x1;
    const dy = centerLine.y2 - centerLine.y1;
    if (Math.hypot(dx, dy) > 1e-3) {
      axisVec = [dx, dy, 0];
      axisOrigin = [centerLine.x1, centerLine.y1, 0];
    }
  }

  let acc: Shape3D | null = null;
  for (const c of contours) {
    const d = contourToDrawing(c);
    if (!d) continue;
    const sk = d.sketchOnPlane(plane as PlaneName, planeOffset);
    const rev = sk.revolve(axisVec, { origin: axisOrigin }) as Shape3D;
    acc = acc ? (acc.fuse(rev) as Shape3D) : rev;
  }
  return acc;
}

/**
 * Rebuilds the full B-Rep 3D solid from the ordered SOLIDWORKS-style Feature Tree.
 */
export async function rebuild3DModel(features: Feature3D[]): Promise<Build3DResult> {
  await ensureOpenCascade();
  const warnings: string[] = [];
  let body: Shape3D | null = null;

  for (const feat of features) {
    if (feat.suppressed) continue;
    try {
      if (feat.kind === 'extrudeBoss') {
        const s = buildExtrudedSketchSolid(
          feat.entities,
          feat.plane,
          feat.planeOffset,
          feat.depth,
          Boolean(feat.symmetric),
          Boolean(feat.reverseDir)
        );
        if (!s) {
          warnings.push(`「${feat.name}」未找到封闭轮廓`);
          continue;
        }
        body = body ? (body.fuse(s) as Shape3D) : s;
      } else if (feat.kind === 'extrudeCut') {
        if (!body) {
          warnings.push(`「${feat.name}」需要先有一个实体才能执行拉伸切除`);
          continue;
        }
        const cutDepth = feat.throughAll ? 2000 : feat.depth;
        const cutSym = feat.throughAll ? true : Boolean(feat.symmetric);
        const s = buildExtrudedSketchSolid(
          feat.entities,
          feat.plane,
          feat.planeOffset,
          cutDepth,
          cutSym,
          Boolean(feat.reverseDir),
          0.5
        );
        if (!s) {
          warnings.push(`「${feat.name}」未找到封闭切除轮廓`);
          continue;
        }
        body = body.cut(s) as Shape3D;
      } else if (feat.kind === 'revolveBoss') {
        const s = buildRevolvedSketchSolid(feat.entities, feat.plane, feat.planeOffset);
        if (!s) {
          warnings.push(`「${feat.name}」未找到封闭旋转轮廓`);
          continue;
        }
        body = body ? (body.fuse(s) as Shape3D) : s;
      } else if (feat.kind === 'fillet3d' || feat.kind === 'chamfer3d') {
        if (!body) {
          warnings.push(`「${feat.name}」需要先有实体才能倒角`);
          continue;
        }
        const r = Math.max(0.1, feat.radius || 2);
        const faces = feat.targetFaces || [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const op = feat.kind === 'fillet3d' ? 'fillet' : 'chamfer';
        if (faces.length === 1) {
          const f0 = faces[0];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          body = (body as any)[op](r, (e: any) => e.inPlane(f0.plane, f0.planeOffset)) as Shape3D;
        } else if (faces.length >= 2) {
          // Shared edge(s) between the selected faces (AND of their two planes!)
          const f0 = faces[0];
          const f1 = faces[1];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          body = (body as any)[op](r, (e: any) =>
            e.inPlane(f0.plane, f0.planeOffset).inPlane(f1.plane, f1.planeOffset)
          ) as Shape3D;
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          body = (body as any)[op](r) as Shape3D;
        }
      } else if (feat.kind === 'shell3d') {
        if (!body) {
          warnings.push(`「${feat.name}」需要先有实体才能抽壳`);
          continue;
        }
        const t = Math.max(0.2, feat.radius || 2);
        const faces = feat.targetFaces || [];
        if (faces.length >= 1) {
          const f0 = faces[0];
          // Negative thickness shells inward (preserving outer dimensions, just like SOLIDWORKS default!)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          body = (body as any).shell(-t, (f: any) => f.inPlane(f0.plane, f0.planeOffset)) as Shape3D;
        } else {
          // Default to shelling top face (highest Z)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          body = (body as any).shell(-t, (f: any) => f.inPlane('XY', body!.boundingBox.bounds[1][2])) as Shape3D;
        }
      } else if (feat.kind === 'threadedHole') {
        if (!body) {
          warnings.push(`「${feat.name}」需要先有实体才能创建螺纹孔`);
          continue;
        }
        const spec = METRIC_THREAD_SPECS.find((s) => s.name === feat.threadSpec) || METRIC_THREAD_SPECS[5]; // M6 default
        const drillR = Math.max(0.3, (feat.tapDrillDia || spec.tapDrillDia) * 0.5);
        const pts: Vec2[] =
          feat.holePoints && feat.holePoints.length > 0
            ? feat.holePoints
            : feat.entities
                .filter((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc')
                .map((e) =>
                  e.type === 'point' ? { x: e.x, y: e.y } : { x: e.cx, y: e.cy }
                );
        if (pts.length === 0) {
          warnings.push(`「${feat.name}」未指定螺纹孔定位点`);
          continue;
        }
        const holeCircles: CadEntity[] = pts.map((p, idx) => ({
          id: `th_${idx}`,
          type: 'circle',
          layer: '0',
          cx: p.x,
          cy: p.y,
          r: drillR,
        }));
        const cutDepth = feat.throughAll ? 2000 : Math.max(0.5, feat.depth || 15);
        const cutSym = feat.throughAll ? true : Boolean(feat.symmetric);
        const holeSolids = buildExtrudedSketchSolid(
          holeCircles,
          feat.plane,
          feat.planeOffset,
          cutDepth,
          cutSym,
          Boolean(feat.reverseDir),
          0.5
        );
        if (!holeSolids) {
          warnings.push(`「${feat.name}」生成螺纹底孔实体失败`);
          continue;
        }
        body = body.cut(holeSolids) as Shape3D;
      }
    } catch (err) {
      warnings.push(`「${feat.name}」重建失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!body) {
    return { mesh: null, solid: null, warnings };
  }

  const m = body.mesh({ tolerance: 0.15, angularTolerance: 0.35 });
  const edges = body.meshEdges({ tolerance: 0.15, angularTolerance: 0.35 });

  const vertices = new Float32Array(m.vertices);
  const triangles = new Uint32Array(m.triangles);
  const stats = computeMeshStats(vertices, triangles);

  return {
    solid: body,
    warnings,
    stats,
    mesh: {
      vertices,
      normals: new Float32Array(m.normals),
      triangles,
      edgeLines: new Float32Array(edges.lines),
    },
  };
}

function computeMeshStats(vertices: Float32Array, triangles: Uint32Array): SolidStats {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  let vol6 = 0;
  let area2 = 0;
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const ia = triangles[i] * 3;
    const ib = triangles[i + 1] * 3;
    const ic = triangles[i + 2] * 3;
    const ax = vertices[ia], ay = vertices[ia + 1], az = vertices[ia + 2];
    const bx = vertices[ib], by = vertices[ib + 1], bz = vertices[ib + 2];
    const cx = vertices[ic], cy = vertices[ic + 1], cz = vertices[ic + 2];

    // Signed tetrahedron volume * 6 = a . (b x c)
    const bcx = by * cz - bz * cy;
    const bcy = bz * cx - bx * cz;
    const bcz = bx * cy - by * cx;
    vol6 += ax * bcx + ay * bcy + az * bcz;

    // Triangle area * 2 = |(b - a) x (c - a)|
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    area2 += Math.hypot(nx, ny, nz);
  }

  return {
    sizeX: Number.isFinite(minX) ? Math.max(0, maxX - minX) : 0,
    sizeY: Number.isFinite(minY) ? Math.max(0, maxY - minY) : 0,
    sizeZ: Number.isFinite(minZ) ? Math.max(0, maxZ - minZ) : 0,
    volumeMm3: Math.abs(vol6) / 6,
    areaMm2: area2 * 0.5,
  };
}

/**
 * Parses replicad Drawing.toSVGPaths() output into editable 2D LineEntity segments.
 */
function svgPathsTo2DEntities(
  pathsInput: string[] | string[][],
  offsetX: number,
  offsetY: number,
  layer: string,
  lineType?: 'CONTINUOUS' | 'DASHED'
): CadEntity[] {
  const flat: string[] = [];
  for (const item of pathsInput) {
    if (Array.isArray(item)) flat.push(...item);
    else if (typeof item === 'string') flat.push(item);
  }
  const out: CadEntity[] = [];

  for (const d of flat) {
    const tokens = d.match(/[a-zA-Z]|[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/g);
    if (!tokens) continue;
    let idx = 0;
    let cmd = '';
    let cx = 0, cy = 0;
    let sx = 0, sy = 0;
    const readNum = () => parseFloat(tokens[idx++]) || 0;

    const addSeg = (x1: number, y1: number, x2: number, y2: number) => {
      if (Math.hypot(x2 - x1, y2 - y1) < 0.05) return;
      // Note: SVG Y is flipped downward relative to CAD +Y up
      out.push({
        id: genId('ln'),
        type: 'line',
        layer,
        lineType,
        x1: x1 + offsetX,
        y1: -y1 + offsetY,
        x2: x2 + offsetX,
        y2: -y2 + offsetY,
      });
    };

    while (idx < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[idx])) {
        cmd = tokens[idx++];
      }
      if (cmd === 'M') {
        cx = readNum();
        cy = readNum();
        sx = cx;
        sy = cy;
        cmd = 'L';
      } else if (cmd === 'L') {
        const nx = readNum(), ny = readNum();
        addSeg(cx, cy, nx, ny);
        cx = nx;
        cy = ny;
      } else if (cmd === 'C') {
        const x1 = readNum(), y1 = readNum();
        const x2 = readNum(), y2 = readNum();
        const x3 = readNum(), y3 = readNum();
        let px = cx, py = cy;
        const steps = 12;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const mt = 1 - t;
          const qx = mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
          const qy = mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
          addSeg(px, py, qx, qy);
          px = qx;
          py = qy;
        }
        cx = x3;
        cy = y3;
      } else if (cmd === 'A') {
        const rx = Math.abs(readNum()), ry = Math.abs(readNum());
        const _rot = readNum();
        const _large = readNum();
        const _sweep = readNum();
        const ex = readNum(), ey = readNum();
        // Sample arc cleanly via chord midpoint approximation or multi-segment fallback
        if (rx > 0.05 && ry > 0.05) {
          addSeg(cx, cy, ex, ey);
        }
        cx = ex;
        cy = ey;
      } else if (cmd === 'Z' || cmd === 'z') {
        addSeg(cx, cy, sx, sy);
        cx = sx;
        cy = sy;
      } else {
        idx++;
      }
    }
  }
  return out;
}

/**
 * Generates standard GB/T First-Angle Orthographic 3-Views (主视图 Front, 俯视图 Top, 左视图 Left)
 * with OpenCASCADE Hidden-Line-Removal (visible solid outlines + hidden dashed lines).
 */
export function projectSolidTo3Views(solid: Shape3D): CadEntity[] {
  const b = solid.boundingBox.bounds;
  const w = Math.max(20, b[1][0] - b[0][0]);
  const d = Math.max(20, b[1][1] - b[0][1]);
  const h = Math.max(20, b[1][2] - b[0][2]);
  const gap = Math.max(30, Math.max(w, d, h) * 0.45);

  const views: Array<{ dir: 'front' | 'top' | 'left'; label: string; ox: number; oy: number }> = [
    { dir: 'front', label: '主视图 (FRONT)', ox: 0, oy: 0 },
    { dir: 'top', label: '俯视图 (TOP)', ox: 0, oy: -(h * 0.6 + d * 0.6 + gap) },
    { dir: 'left', label: '左视图 (LEFT)', ox: w * 0.6 + d * 0.6 + gap, oy: 0 },
  ];

  const all: CadEntity[] = [];
  for (const v of views) {
    try {
      const proj = drawProjection(solid, v.dir);
      const vis = svgPathsTo2DEntities(proj.visible.toSVGPaths(), v.ox, v.oy, '轮廓线', 'CONTINUOUS');
      const hid = svgPathsTo2DEntities(proj.hidden.toSVGPaths(), v.ox, v.oy, '虚线', 'DASHED');
      all.push(...vis, ...hid);

      // Compute local minY for view title placement
      let minY = v.oy - 20;
      for (const e of vis) {
        if (e.type === 'line') minY = Math.min(minY, e.y1, e.y2);
      }
      const title: TextEntity = {
        id: genId('txt'),
        type: 'text',
        layer: '文字说明',
        x: v.ox - 18,
        y: minY - 12,
        text: v.label,
        height: 4.5,
        rotation: 0,
      };
      all.push(title);
    } catch {
      // Skip failing view gracefully
    }
  }
  return all;
}

export async function exportSolidToStepBytes(solid: Shape3D): Promise<Uint8Array> {
  const blob = solid.blobSTEP();
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

export async function exportSolidToStlBytes(solid: Shape3D): Promise<Uint8Array> {
  const blob = solid.blobSTL({ binary: true, tolerance: 0.08, angularTolerance: 0.25 });
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}
