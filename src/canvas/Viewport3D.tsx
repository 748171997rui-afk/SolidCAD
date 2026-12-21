import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Crosshair, PenTool } from 'lucide-react';
import { Feature3D, METRIC_THREAD_SPECS, MeshPayload, SketchPlane } from '../core/cad3d';
import { CadEntity, CircleEntity, Constraint, DimensionEntity, LineEntity, PointRef, ToolId, Vec2, genId } from '../core/types';
import { createRectangleBundle } from '../core/sketchHelpers';
import { findClosedContours } from '../core/contours';
import { arcPoint, computeAngleDimSector, dist, distToEntity, distToSegment, resolvePointRef, sampleSplinePoints } from '../core/math';

export interface PreviewExtrude3D {
  face: SelectedFace3D;
  entities: CadEntity[];
  depth: number;
  symmetric: boolean;
  reverseDir: boolean;
  isCut: boolean;
}

export interface SelectedFace3D {
  plane: SketchPlane;
  planeOffset: number;
  outwardMatchesPositiveDir: boolean;
  label: string;
}

interface Viewport3DProps {
  mesh: MeshPayload | null;
  features3d?: Feature3D[];
  loading: boolean;
  warnings: string[];
  activeTool: ToolId;
  sketchEntities: CadEntity[];
  selectedIds: Set<string>;
  selectedFace: SelectedFace3D;
  selectedFaces: SelectedFace3D[];
  previewExtrude?: PreviewExtrude3D | null;
  onSelectFace: (face: SelectedFace3D) => void;
  onSelectFacesChange: (faces: SelectedFace3D[]) => void;
  onSelectChange: (ids: Set<string>) => void;
  onAddSketchBundle: (entities: CadEntity[], constraints: Constraint[], toast?: string) => void;
  onEditDimension: (dim: DimensionEntity, screenPos: Vec2) => void;
  onMoveThreadedHole?: (featureId: string, holeIndex: number, newPos: Vec2) => void;
  onCancelTool: () => void;
}

/**
 * Exact 1-to-1 coordinate mapping matching replicad's sketchOnPlane(plane, planeOffset):
 * - XY: dir=(0,0,1),  xAxis=(1,0,0), yAxis=(0,1,0), origin=(0, 0, offset)
 * - XZ: dir=(0,-1,0), xAxis=(1,0,0), yAxis=(0,0,1), origin=(0, -offset, 0)
 * - YZ: dir=(1,0,0),  xAxis=(0,1,0), yAxis=(0,0,1), origin=(offset, 0, 0)
 */
function localTo3D(u: number, v: number, face: SelectedFace3D, lift = 0.12): THREE.Vector3 {
  const s = face.outwardMatchesPositiveDir ? lift : -lift;
  if (face.plane === 'XY') return new THREE.Vector3(u, v, face.planeOffset + s);
  if (face.plane === 'XZ') return new THREE.Vector3(u, -face.planeOffset - s, v);
  return new THREE.Vector3(face.planeOffset + s, u, v);
}

function world3DToLocal(p: THREE.Vector3, face: SelectedFace3D): Vec2 {
  if (face.plane === 'XY') return { x: p.x, y: p.y };
  if (face.plane === 'XZ') return { x: p.x, y: p.z };
  return { x: p.y, y: p.z };
}

function makeThreePlane(face: SelectedFace3D): THREE.Plane {
  if (face.plane === 'XY') return new THREE.Plane(new THREE.Vector3(0, 0, 1), -face.planeOffset);
  if (face.plane === 'XZ') return new THREE.Plane(new THREE.Vector3(0, -1, 0), -face.planeOffset);
  return new THREE.Plane(new THREE.Vector3(1, 0, 0), -face.planeOffset);
}

function classifyPlanarFace(
  worldNormal: THREE.Vector3,
  worldPoint: THREE.Vector3
): SelectedFace3D | null {
  const nx = worldNormal.x;
  const ny = worldNormal.y;
  const nz = worldNormal.z;

  if (Math.abs(nz) > 0.92) {
    const off = Number(worldPoint.z.toFixed(3));
    return {
      plane: 'XY',
      planeOffset: off,
      outwardMatchesPositiveDir: nz > 0,
      label: `前视平行面 (XY, Z=${off >= 0 ? '+' : ''}${off})`,
    };
  }
  if (Math.abs(ny) > 0.92) {
    const off = Number((-worldPoint.y).toFixed(3));
    return {
      plane: 'XZ',
      planeOffset: off,
      outwardMatchesPositiveDir: ny < 0,
      label: `上视平行面 (XZ, Y=${worldPoint.y >= 0 ? '+' : ''}${Number(worldPoint.y.toFixed(3))})`,
    };
  }
  if (Math.abs(nx) > 0.92) {
    const off = Number(worldPoint.x.toFixed(3));
    return {
      plane: 'YZ',
      planeOffset: off,
      outwardMatchesPositiveDir: nx > 0,
      label: `右视平行面 (YZ, X=${off >= 0 ? '+' : ''}${off})`,
    };
  }
  return null;
}

function buildCoplanarHighlightGeometry(
  sourceGeo: THREE.BufferGeometry,
  hitNormal: THREE.Vector3,
  hitPoint: THREE.Vector3
): THREE.BufferGeometry {
  const pos = sourceGeo.getAttribute('position');
  const index = sourceGeo.getIndex();
  const planeD = hitNormal.dot(hitPoint);
  const outPositions: number[] = [];

  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const fn = new THREE.Vector3();

  const triCount = index ? index.count / 3 : pos.count / 3;
  for (let t = 0; t < triCount; t++) {
    const ia = index ? index.getX(t * 3) : t * 3;
    const ib = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const ic = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    va.fromBufferAttribute(pos, ia);
    vb.fromBufferAttribute(pos, ib);
    vc.fromBufferAttribute(pos, ic);

    ab.subVectors(vb, va);
    ac.subVectors(vc, va);
    fn.crossVectors(ab, ac).normalize();

    if (fn.dot(hitNormal) > 0.985) {
      const da = Math.abs(hitNormal.dot(va) - planeD);
      const db = Math.abs(hitNormal.dot(vb) - planeD);
      const dc = Math.abs(hitNormal.dot(vc) - planeD);
      if (da < 0.08 && db < 0.08 && dc < 0.08) {
        const eps = 0.08;
        outPositions.push(
          va.x + hitNormal.x * eps, va.y + hitNormal.y * eps, va.z + hitNormal.z * eps,
          vb.x + hitNormal.x * eps, vb.y + hitNormal.y * eps, vb.z + hitNormal.z * eps,
          vc.x + hitNormal.x * eps, vc.y + hitNormal.y * eps, vc.z + hitNormal.z * eps
        );
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(outPositions, 3));
  return geo;
}

function buildEntity3DLinePoints(e: CadEntity, face: SelectedFace3D, zOffset = 0.08): THREE.Vector3[] {
  if (e.type === 'line') {
    return [localTo3D(e.x1, e.y1, face, zOffset), localTo3D(e.x2, e.y2, face, zOffset)];
  }
  if (e.type === 'circle') {
    const pts: THREE.Vector3[] = [];
    const segs = 48;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push(localTo3D(e.cx + e.r * Math.cos(a), e.cy + e.r * Math.sin(a), face, zOffset));
    }
    return pts;
  }
  if (e.type === 'arc') {
    const pts: THREE.Vector3[] = [];
    const segs = 32;
    let sweep = (e.endAngle - e.startAngle) % (Math.PI * 2);
    if (sweep <= 0) sweep += Math.PI * 2;
    for (let i = 0; i <= segs; i++) {
      const p = arcPoint(e, e.startAngle + (sweep * i) / segs);
      pts.push(localTo3D(p.x, p.y, face, zOffset));
    }
    return pts;
  }
  if (e.type === 'spline') {
    return sampleSplinePoints(e, 10).map((p) => localTo3D(p.x, p.y, face, zOffset));
  }
  if (e.type === 'point') {
    const s = 2.2;
    return [
      localTo3D(e.x - s, e.y, face, zOffset),
      localTo3D(e.x + s, e.y, face, zOffset),
      localTo3D(e.x, e.y, face, zOffset),
      localTo3D(e.x, e.y - s, face, zOffset),
      localTo3D(e.x, e.y + s, face, zOffset),
    ];
  }
  return [];
}

function buildMarker3D(pt: Vec2, face: SelectedFace3D, radius: number, color: number, zOffset = 0.28): THREE.Line {
  const pts: THREE.Vector3[] = [];
  const segs = 16;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    pts.push(localTo3D(pt.x + radius * Math.cos(a), pt.y + radius * Math.sin(a), face, zOffset));
  }
  return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color }));
}

function extractCoplanarSolidEdges(mesh: MeshPayload | null, face: SelectedFace3D): LineEntity[] {
  if (!mesh || mesh.edgeLines.length < 6) return [];
  const plane3 = makeThreePlane(face);
  const rawSegs: Array<{ a: Vec2; b: Vec2 }> = [];
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const lines = mesh.edgeLines;

  for (let i = 0; i + 5 < lines.length; i += 6) {
    pA.set(lines[i], lines[i + 1], lines[i + 2]);
    pB.set(lines[i + 3], lines[i + 4], lines[i + 5]);
    if (Math.abs(plane3.distanceToPoint(pA)) < 0.2 && Math.abs(plane3.distanceToPoint(pB)) < 0.2) {
      const a = world3DToLocal(pA, face);
      const b = world3DToLocal(pB, face);
      if (dist(a, b) > 0.2) rawSegs.push({ a, b });
    }
  }

  // Merge collinear contiguous horizontal/vertical segments for cleaner picking
  const out: LineEntity[] = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const s = rawSegs[i];
    out.push({
      id: `__solid_ref_${i}`,
      type: 'line',
      layer: '中心线',
      construction: true,
      fixed: true,
      x1: s.a.x,
      y1: s.a.y,
      x2: s.b.x,
      y2: s.b.y,
    });
  }
  return out;
}

function snapLocalPoint(raw: Vec2, entities: CadEntity[], refEdges: LineEntity[], fromPt?: Vec2): Vec2 {
  const tol = 3.0;
  let best = raw;
  let bestD = tol;
  const check = (p: Vec2) => {
    const d = dist(raw, p);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  };
  check({ x: 0, y: 0 });
  for (const e of [...entities, ...refEdges]) {
    if (e.type === 'line') {
      check({ x: e.x1, y: e.y1 });
      check({ x: e.x2, y: e.y2 });
      check({ x: (e.x1 + e.x2) * 0.5, y: (e.y1 + e.y2) * 0.5 });
    } else if (e.type === 'circle') {
      check({ x: e.cx, y: e.cy });
    } else if (e.type === 'point') {
      check({ x: e.x, y: e.y });
    }
  }
  if (best !== raw) return best;
  // Soft H/V inference from start point
  if (fromPt) {
    const dx = raw.x - fromPt.x;
    const dy = raw.y - fromPt.y;
    if (Math.hypot(dx, dy) > 2) {
      const deg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
      if (deg < 4 || deg > 176) return { x: raw.x, y: fromPt.y };
      if (Math.abs(deg - 90) < 4) return { x: fromPt.x, y: raw.y };
    }
  }
  return { x: Number(raw.x.toFixed(2)), y: Number(raw.y.toFixed(2)) };
}

const SKETCH_TOOLS_3D = new Set<ToolId>(['line', 'centerline', 'rect', 'centerRect', 'circle', 'point', 'dimension']);

function collectConnectedLoopIds(seedId: string, entities: CadEntity[]): string[] {
  const seed = entities.find((e) => e.id === seedId);
  if (!seed || seed.type !== 'line') return [seedId];
  const visited = new Set<string>([seedId]);
  const queue: LineEntity[] = [seed];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const ends = [{ x: cur.x1, y: cur.y1 }, { x: cur.x2, y: cur.y2 }];
    for (const other of entities) {
      if (other.type !== 'line' || visited.has(other.id) || other.construction) continue;
      const oEnds = [{ x: other.x1, y: other.y1 }, { x: other.x2, y: other.y2 }];
      if (ends.some((a) => oEnds.some((b) => dist(a, b) < 0.25))) {
        visited.add(other.id);
        queue.push(other);
      }
    }
  }
  return Array.from(visited);
}

export const Viewport3D: React.FC<Viewport3DProps> = ({
  mesh,
  features3d = [],
  loading,
  warnings,
  activeTool,
  sketchEntities,
  selectedIds,
  selectedFace,
  selectedFaces,
  previewExtrude,
  onSelectFace,
  onSelectFacesChange,
  onSelectChange,
  onAddSketchBundle,
  onEditDimension,
  onMoveThreadedHole,
  onCancelTool,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const solidGroupRef = useRef<THREE.Group | null>(null);
  const solidMeshRef = useRef<THREE.Mesh | null>(null);
  const sketchGroupRef = useRef<THREE.Group | null>(null);
  const highlightGroupRef = useRef<THREE.Group | null>(null);
  const cosmeticThreadGroupRef = useRef<THREE.Group | null>(null);
  const previewGroupRef = useRef<THREE.Group | null>(null);
  const extrudePreviewGroupRef = useRef<THREE.Group | null>(null);
  const faceGridGroupRef = useRef<THREE.Group | null>(null);
  const planesGroupRef = useRef<THREE.Group | null>(null);
  const hoverHighlightRef = useRef<THREE.Mesh | null>(null);
  const selectHighlightRef = useRef<THREE.Mesh | null>(null);
  const hadSolidRef = useRef<boolean>(false);

  const [wireframe, setWireframe] = useState(false);
  const [showPlanes, setShowPlanes] = useState(true);
  const [drawStart, setDrawStart] = useState<Vec2 | null>(null);
  const [cursorLocal, setCursorLocal] = useState<Vec2 | null>(null);
  const [liveReadout, setLiveReadout] = useState<string>('');
  const [dimBadges, setDimBadges] = useState<Array<{ dim: DimensionEntity; sx: number; sy: number; text: string }>>([]);
  const [threadBadges, setThreadBadges] = useState<Array<{ key: string; sx: number; sy: number; text: string }>>([]);
  const [dimFirstPick, setDimFirstPick] = useState<{
    kind: 'sketch' | 'solidEdge' | 'threadedHole';
    entity: CadEntity;
    pickPt: Vec2;
    featureId?: string;
    holeIndex?: number;
  } | null>(null);
  const [hoverTarget, setHoverTarget] = useState<{
    kind: 'sketch' | 'solidEdge' | 'threadedHole';
    entity: CadEntity;
    featureId?: string;
    holeIndex?: number;
  } | null>(null);
  const [holeDimEdit, setHoleDimEdit] = useState<{
    featureId: string;
    holeIndex: number;
    axis: 'x' | 'y';
    refCoord: number;
    sideSign: 1 | -1;
    rimOffset: number;
    curPos: Vec2;
    screenPos: Vec2;
    inputVal: string;
    title: string;
  } | null>(null);

  const solidRefEdges = React.useMemo(
    () => extractCoplanarSolidEdges(mesh, selectedFace),
    [mesh, selectedFace]
  );

  // Refs to avoid re-initializing Three.js on every state update
  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;
  const selectedFaceRef = useRef(selectedFace);
  selectedFaceRef.current = selectedFace;
  const selectedFacesRef = useRef(selectedFaces);
  selectedFacesRef.current = selectedFaces;
  const sketchEntitiesRef = useRef(sketchEntities);
  sketchEntitiesRef.current = sketchEntities;
  const features3dRef = useRef(features3d);
  features3dRef.current = features3d;
  const solidRefEdgesRef = useRef(solidRefEdges);
  solidRefEdgesRef.current = solidRefEdges;
  const dimFirstPickRef = useRef(dimFirstPick);
  dimFirstPickRef.current = dimFirstPick;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const drawStartRef = useRef(drawStart);
  drawStartRef.current = drawStart;
  const callbacksRef = useRef({ onSelectFace, onSelectFacesChange, onSelectChange, onAddSketchBundle, onEditDimension, onMoveThreadedHole, onCancelTool });
  callbacksRef.current = { onSelectFace, onSelectFacesChange, onSelectChange, onAddSketchBundle, onEditDimension, onMoveThreadedHole, onCancelTool };
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const isSketching3D = SKETCH_TOOLS_3D.has(activeTool);

  useEffect(() => {
    setDrawStart(null);
    setDimFirstPick(null);
    setLiveReadout('');
  }, [activeTool, selectedFace]);

  // Configure OrbitControls mouse buttons: when sketching in 3D, Left-Click sketches & Middle/Right drags orbit/pan!
  useEffect(() => {
    const ctrl = controlsRef.current;
    if (!ctrl) return;
    if (isSketching3D) {
      ctrl.mouseButtons = {
        LEFT: null as unknown as THREE.MOUSE,
        MIDDLE: THREE.MOUSE.ROTATE,
        RIGHT: THREE.MOUSE.PAN,
      };
    } else {
      ctrl.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN,
      };
    }
  }, [isSketching3D]);

  // Initialize Three.js scene once
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#1a1f29');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      40,
      Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight),
      0.5,
      20000
    );
    camera.position.set(160, -160, 140);
    camera.up.set(0, 0, 1);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controlsRef.current = controls;

    const hemi = new THREE.HemisphereLight(0xeef6ff, 0x2a3240, 0.95);
    scene.add(hemi);
    const dir1 = new THREE.DirectionalLight(0xffffff, 1.15);
    dir1.position.set(220, -180, 260);
    scene.add(dir1);
    const dir2 = new THREE.DirectionalLight(0x9ec5fe, 0.65);
    dir2.position.set(-200, 200, -120);
    scene.add(dir2);

    const axes = new THREE.AxesHelper(60);
    scene.add(axes);

    // Reference Datum Planes
    const planesGroup = new THREE.Group();
    const makePlane = (color: number, rx: number, ry: number) => {
      const geo = new THREE.PlaneGeometry(140, 140);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.06,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const m = new THREE.Mesh(geo, mat);
      m.rotation.set(rx, ry, 0);
      m.add(
        new THREE.LineSegments(
          new THREE.EdgesGeometry(geo),
          new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.35 })
        )
      );
      return m;
    };
    planesGroup.add(makePlane(0x3b82f6, 0, 0));
    planesGroup.add(makePlane(0x22c55e, Math.PI / 2, 0));
    planesGroup.add(makePlane(0xf59e0b, 0, Math.PI / 2));
    scene.add(planesGroup);
    planesGroupRef.current = planesGroup;

    const faceGridGroup = new THREE.Group();
    scene.add(faceGridGroup);
    faceGridGroupRef.current = faceGridGroup;

    const solidGroup = new THREE.Group();
    scene.add(solidGroup);
    solidGroupRef.current = solidGroup;

    const sketchGroup = new THREE.Group();
    scene.add(sketchGroup);
    sketchGroupRef.current = sketchGroup;

    const highlightGroup = new THREE.Group();
    scene.add(highlightGroup);
    highlightGroupRef.current = highlightGroup;

    const cosmeticThreadGroup = new THREE.Group();
    scene.add(cosmeticThreadGroup);
    cosmeticThreadGroupRef.current = cosmeticThreadGroup;

    const previewGroup = new THREE.Group();
    scene.add(previewGroup);
    previewGroupRef.current = previewGroup;

    const extrudePreviewGroup = new THREE.Group();
    scene.add(extrudePreviewGroup);
    extrudePreviewGroupRef.current = extrudePreviewGroup;

    const hoverMesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.28,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    scene.add(hoverMesh);
    hoverHighlightRef.current = hoverMesh;

    const selectMesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: 0x2563eb,
        transparent: true,
        opacity: 0.32,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    scene.add(selectMesh);
    selectHighlightRef.current = selectMesh;

    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    const setRay = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, camera);
    };

    const rayToActiveFace = (clientX: number, clientY: number): Vec2 | null => {
      setRay(clientX, clientY);
      const plane3 = makeThreePlane(selectedFaceRef.current);
      const hitPt = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(plane3, hitPt)) return null;
      return snapLocalPoint(
        world3DToLocal(hitPt, selectedFaceRef.current),
        sketchEntitiesRef.current,
        solidRefEdgesRef.current,
        drawStartRef.current || undefined
      );
    };

    const castSolidFace = (clientX: number, clientY: number) => {
      const sm = solidMeshRef.current;
      if (!sm) return null;
      setRay(clientX, clientY);
      const hits = raycaster.intersectObject(sm, false);
      if (hits.length === 0) return null;
      const hit = hits[0];
      if (!hit.face) return null;
      const normal = hit.face.normal.clone().normalize();
      const classified = classifyPlanarFace(normal, hit.point);
      if (!classified) return null;
      return { classified, normal, point: hit.point };
    };

    const findHoveredTarget = (
      pt: Vec2
    ): {
      kind: 'sketch' | 'solidEdge' | 'threadedHole';
      entity: CadEntity;
      featureId?: string;
      holeIndex?: number;
    } | null => {
      const camDist = camera.position.distanceTo(controls.target);
      const pickTol = Math.max(5.0, camDist * 0.03);
      let bestSketch: { ent: CadEntity; d: number } | null = null;
      for (const ent of sketchEntitiesRef.current) {
        if (ent.type === 'dimension' || ent.type === 'text') continue;
        const r = distToEntity(pt, ent);
        const effTol = ent.type === 'point' ? Math.max(pickTol, 8.5) : pickTol;
        if (r.distance < effTol && (!bestSketch || r.distance < bestSketch.d)) {
          bestSketch = { ent, d: r.distance };
        }
      }
      let bestSolidEdge: { ent: LineEntity; d: number } | null = null;
      for (const edge of solidRefEdgesRef.current) {
        const r = distToSegment(pt, edge);
        if (r.distance < pickTol && (!bestSolidEdge || r.distance < bestSolidEdge.d)) {
          bestSolidEdge = { ent: edge, d: r.distance };
        }
      }
      // Also detect existing threaded holes on the active face so Smart Dimension can pick & drive them!
      let bestHole: { ent: CircleEntity; d: number; featureId: string; holeIndex: number } | null = null;
      const face = selectedFaceRef.current;
      for (const feat of features3dRef.current) {
        if (feat.suppressed || feat.kind !== 'threadedHole') continue;
        if (feat.plane !== face.plane || Math.abs(feat.planeOffset - face.planeOffset) > 0.25) continue;
        const spec = METRIC_THREAD_SPECS.find((s) => s.name === feat.threadSpec) || METRIC_THREAD_SPECS[5];
        const rHole = (feat.nominalDia ?? spec.nominalDia) * 0.5;
        (feat.holePoints || []).forEach((hp, idx) => {
          const dCenter = Math.hypot(pt.x - hp.x, pt.y - hp.y);
          const dRim = Math.abs(dCenter - rHole);
          const dBest = Math.min(dCenter, dRim);
          if (dBest < Math.max(pickTol, rHole + 2) && (!bestHole || dBest < bestHole.d)) {
            bestHole = {
              ent: { id: `th_${feat.id}_${idx}`, type: 'circle', layer: '轮廓线', cx: hp.x, cy: hp.y, r: rHole },
              d: dBest,
              featureId: feat.id,
              holeIndex: idx,
            };
          }
        });
      }

      const cands: Array<{
        kind: 'sketch' | 'solidEdge' | 'threadedHole';
        entity: CadEntity;
        d: number;
        featureId?: string;
        holeIndex?: number;
      }> = [];
      if (bestSketch) cands.push({ kind: 'sketch', entity: bestSketch.ent, d: bestSketch.d });
      if (bestHole) {
        const h = bestHole as { ent: CircleEntity; d: number; featureId: string; holeIndex: number };
        cands.push({ kind: 'threadedHole', entity: h.ent, d: h.d, featureId: h.featureId, holeIndex: h.holeIndex });
      }
      if (bestSolidEdge) cands.push({ kind: 'solidEdge', entity: bestSolidEdge.ent, d: bestSolidEdge.d });
      if (cands.length === 0) return null;
      cands.sort((a, b) => a.d - b.d);
      const top = cands[0];
      return { kind: top.kind, entity: top.entity, featureId: top.featureId, holeIndex: top.holeIndex };
    };

    const onPointerMove = (e: PointerEvent) => {
      const tool = activeToolRef.current;
      const ptOnFace = rayToActiveFace(e.clientX, e.clientY);

      if (SKETCH_TOOLS_3D.has(tool)) {
        renderer.domElement.style.cursor = 'crosshair';
        if (ptOnFace) {
          setCursorLocal(ptOnFace);
          setHoverTarget(findHoveredTarget(ptOnFace));
          const st = drawStartRef.current;
          if (st) {
            if (tool === 'circle') setLiveReadout(`R=${dist(st, ptOnFace).toFixed(2)} mm`);
            else if (tool === 'rect' || tool === 'centerRect') {
              const w = Math.abs(ptOnFace.x - st.x) * (tool === 'centerRect' ? 2 : 1);
              const h = Math.abs(ptOnFace.y - st.y) * (tool === 'centerRect' ? 2 : 1);
              setLiveReadout(`${w.toFixed(1)} × ${h.toFixed(1)} mm`);
            } else {
              setLiveReadout(`L=${dist(st, ptOnFace).toFixed(2)} mm`);
            }
          } else {
            setLiveReadout(`(${ptOnFace.x.toFixed(1)}, ${ptOnFace.y.toFixed(1)})`);
          }
        }
        return;
      }

      // Select / Orbit mode: also highlight hovered sketch entity / solid edge on active face!
      if (ptOnFace) {
        setHoverTarget(findHoveredTarget(ptOnFace));
      } else {
        setHoverTarget(null);
      }

      // Highlight hovered 3D solid planar face
      const res = castSolidFace(e.clientX, e.clientY);
      const hm = hoverHighlightRef.current;
      if (!hm || !solidMeshRef.current) return;
      hm.geometry.dispose();
      if (res) {
        hm.geometry = buildCoplanarHighlightGeometry(solidMeshRef.current.geometry, res.normal, res.point);
        renderer.domElement.style.cursor = 'pointer';
      } else {
        hm.geometry = new THREE.BufferGeometry();
        renderer.domElement.style.cursor = 'grab';
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 0) {
        pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
      }
      if (e.button === 2 && SKETCH_TOOLS_3D.has(activeToolRef.current)) {
        if (drawStartRef.current) setDrawStart(null);
        else callbacksRef.current.onCancelTool();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button !== 0 || !pointerDownPosRef.current) return;
      const dPx = Math.hypot(e.clientX - pointerDownPosRef.current.x, e.clientY - pointerDownPosRef.current.y);
      pointerDownPosRef.current = null;
      if (dPx > 6) return;

      const tool = activeToolRef.current;

      // 1. Direct 3D Face Smart Dimension & Sketching!
      if (SKETCH_TOOLS_3D.has(tool)) {
        const pt = rayToActiveFace(e.clientX, e.clientY);
        if (!pt) return;

        // Smart Dimension directly on 3D face sketch entities, 3D solid edges, AND existing 3D threaded holes!
        if (tool === 'dimension') {
          const hitTarget = findHoveredTarget(pt);
          const pick = hitTarget ? { ...hitTarget, pickPt: pt } : null;

          const rect = renderer.domElement.getBoundingClientRect();
          const sp = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          const first = dimFirstPickRef.current;

          // Step 1: Nothing picked yet -> store first pick
          if (!first) {
            if (!pick) return;
            setDimFirstPick(pick);
            return;
          }

          // Step 2: Second click is empty space (or same entity) -> single-entity length/diameter dimension
          if (!pick || (pick.kind === first.kind && pick.entity.id === first.entity.id)) {
            if (first.kind === 'sketch') {
              const target = first.entity;
              if (target.type === 'circle' || target.type === 'arc') {
                const dimId = genId('dim');
                const isCircle = target.type === 'circle';
                const val = isCircle ? target.r * 2 : target.r;
                const dim: DimensionEntity = {
                  id: dimId,
                  type: 'dimension',
                  layer: '尺寸标注',
                  dimKind: isCircle ? 'diameter' : 'radius',
                  entityIds: [target.id],
                  value: val,
                  driving: true,
                  offsetX: pt.x,
                  offsetY: pt.y,
                };
                const con: Constraint = {
                  id: genId('c'),
                  type: isCircle ? 'diameter' : 'radius',
                  entityIds: [target.id],
                  value: val,
                  dimensionId: dimId,
                };
                callbacksRef.current.onAddSketchBundle([dim], [con], '已添加 3D 草图智能尺寸');
                callbacksRef.current.onEditDimension(dim, sp);
              } else if (target.type === 'line') {
                const len = Math.hypot(target.x2 - target.x1, target.y2 - target.y1);
                const dimId = genId('dim');
                const dim: DimensionEntity = {
                  id: dimId,
                  type: 'dimension',
                  layer: '尺寸标注',
                  dimKind: 'aligned',
                  entityIds: [target.id],
                  value: len,
                  driving: true,
                  offsetX: pt.x,
                  offsetY: pt.y,
                };
                const con: Constraint = {
                  id: genId('c'),
                  type: 'length',
                  entityIds: [target.id],
                  value: len,
                  dimensionId: dimId,
                };
                callbacksRef.current.onAddSketchBundle([dim], [con], '已添加 3D 直线长度尺寸');
                callbacksRef.current.onEditDimension(dim, sp);
              }
            }
            setDimFirstPick(null);
            return;
          }

          // Step 2.5: Direct Smart Dimension on an EXISTING 3D Threaded Hole <-> Solid Edge / Line / Another Threaded Hole!
          const holePick =
            first.kind === 'threadedHole'
              ? first
              : pick.kind === 'threadedHole'
                ? pick
                : null;
          const otherForHole = holePick === first ? pick : first;
          if (holePick && holePick.entity.type === 'circle' && holePick.featureId !== undefined && holePick.holeIndex !== undefined) {
            const hCir = holePick.entity;
            if (otherForHole.entity.type === 'line') {
              const refL = otherForHole.entity;
              const isVertEdge = Math.abs(refL.x2 - refL.x1) < Math.abs(refL.y2 - refL.y1);
              const axis: 'x' | 'y' = isVertEdge ? 'x' : 'y';
              const refCoord = isVertEdge ? (refL.x1 + refL.x2) * 0.5 : (refL.y1 + refL.y2) * 0.5;
              const curCoord = isVertEdge ? hCir.cx : hCir.cy;
              const sideSign: 1 | -1 = curCoord >= refCoord ? 1 : -1;
              const dFromCenter = Math.hypot(holePick.pickPt.x - hCir.cx, holePick.pickPt.y - hCir.cy);
              const isRim = dFromCenter >= hCir.r * 0.45;
              const rimOffset = isRim ? hCir.r : 0;
              const curDist = Math.max(0, Math.abs(curCoord - refCoord) - rimOffset);
              setHoleDimEdit({
                featureId: holePick.featureId,
                holeIndex: holePick.holeIndex,
                axis,
                refCoord,
                sideSign,
                rimOffset,
                curPos: { x: hCir.cx, y: hCir.cy },
                screenPos: sp,
                inputVal: Number(curDist.toFixed(2)).toString(),
                title: isRim
                  ? `修改螺纹孔边到边线${axis === 'x' ? '水平' : '垂直'}净距 (mm)`
                  : `修改螺纹孔心到边线${axis === 'x' ? '水平' : '垂直'}距离 (mm)`,
              });
              setDimFirstPick(null);
              return;
            }
            if (otherForHole.entity.type === 'circle' || otherForHole.entity.type === 'point') {
              const refP =
                otherForHole.entity.type === 'point'
                  ? { x: otherForHole.entity.x, y: otherForHole.entity.y }
                  : { x: otherForHole.entity.cx, y: otherForHole.entity.cy };
              const dx = Math.abs(hCir.cx - refP.x);
              const dy = Math.abs(hCir.cy - refP.y);
              const axis: 'x' | 'y' = dx >= dy ? 'x' : 'y';
              const refCoord = axis === 'x' ? refP.x : refP.y;
              const curCoord = axis === 'x' ? hCir.cx : hCir.cy;
              const sideSign: 1 | -1 = curCoord >= refCoord ? 1 : -1;
              setHoleDimEdit({
                featureId: holePick.featureId,
                holeIndex: holePick.holeIndex,
                axis,
                refCoord,
                sideSign,
                rimOffset: 0,
                curPos: { x: hCir.cx, y: hCir.cy },
                screenPos: sp,
                inputVal: Number(Math.abs(curCoord - refCoord).toFixed(2)).toString(),
                title: `修改螺纹孔心${axis === 'x' ? '水平' : '垂直'}间距 (mm)`,
              });
              setDimFirstPick(null);
              return;
            }
          }

          // Step 3: Two distinct picks — supports:
          //   (A) 3D Solid Edge <-> Sketch Circle/Arc/Line/Point
          //   (B) Sketch Line (including existing refLine / rect edge) <-> Sketch Circle/Arc/Line/Point
          //   (C) Circle/Arc <-> Circle/Arc
          // When picking a Circle/Arc + Line/Edge: clicking near the circle rim measures CIRCLE-EDGE clearance (quadN/S/E/W)!
          const findOrCreateRefLine = (edge: LineEntity): { line: LineEntity; isNew: boolean } => {
            const existing = sketchEntitiesRef.current.find(
              (se): se is LineEntity =>
                se.type === 'line' &&
                Boolean(se.fixed && se.construction) &&
                ((Math.hypot(se.x1 - edge.x1, se.y1 - edge.y1) < 0.2 && Math.hypot(se.x2 - edge.x2, se.y2 - edge.y2) < 0.2) ||
                  (Math.hypot(se.x1 - edge.x2, se.y1 - edge.y2) < 0.2 && Math.hypot(se.x2 - edge.x1, se.y2 - edge.y1) < 0.2))
            );
            if (existing) return { line: existing, isNew: false };
            return {
              line: {
                ...edge,
                id: genId('ref'),
                fixed: true,
                construction: true,
                layer: '中心线',
              },
              isNew: true,
            };
          };

          const pickA = first;
          const pickB = pick;

          // Identify (linePick, otherPick) pair regardless of click order
          let linePick: { kind: 'sketch' | 'solidEdge' | 'threadedHole'; entity: LineEntity; pickPt: Vec2 } | null = null;
          let otherPick: { kind: 'sketch' | 'solidEdge' | 'threadedHole'; entity: CadEntity; pickPt: Vec2 } | null = null;

          if (pickA.kind === 'solidEdge' && pickA.entity.type === 'line' && pickB.kind === 'sketch') {
            linePick = { kind: 'solidEdge', entity: pickA.entity, pickPt: pickA.pickPt };
            otherPick = pickB;
          } else if (pickB.kind === 'solidEdge' && pickB.entity.type === 'line' && pickA.kind === 'sketch') {
            linePick = { kind: 'solidEdge', entity: pickB.entity, pickPt: pickB.pickPt };
            otherPick = pickA;
          } else if (pickA.entity.type === 'line' && pickB.entity.type !== 'line') {
            linePick = { kind: pickA.kind, entity: pickA.entity, pickPt: pickA.pickPt };
            otherPick = pickB;
          } else if (pickB.entity.type === 'line' && pickA.entity.type !== 'line') {
            linePick = { kind: pickB.kind, entity: pickB.entity, pickPt: pickB.pickPt };
            otherPick = pickA;
          } else if (pickA.entity.type === 'line' && pickB.entity.type === 'line') {
            // Two lines (e.g. parallel sketch lines or existing refLine + sketch line)
            linePick = { kind: pickA.kind, entity: pickA.entity, pickPt: pickA.pickPt };
            otherPick = pickB;
          }

          if (linePick && otherPick) {
            const addedEnts: CadEntity[] = [];
            let refLine: LineEntity;
            if (linePick.kind === 'solidEdge') {
              const res = findOrCreateRefLine(linePick.entity);
              refLine = res.line;
              if (res.isNew) addedEnts.push(refLine);
            } else {
              refLine = linePick.entity;
            }

            // Line <-> Line: if non-parallel, create ANGLE constraint; if parallel, create distance constraint!
            if (otherPick.entity.type === 'line') {
              let lineB: LineEntity = otherPick.entity;
              if (otherPick.kind === 'solidEdge') {
                const resB = findOrCreateRefLine(otherPick.entity);
                lineB = resB.line;
                if (resB.isNew) addedEnts.push(lineB);
              }
              const dxA = refLine.x2 - refLine.x1;
              const dyA = refLine.y2 - refLine.y1;
              const dxB = lineB.x2 - lineB.x1;
              const dyB = lineB.y2 - lineB.y1;
              const lA = Math.max(1e-6, Math.hypot(dxA, dyA));
              const lB = Math.max(1e-6, Math.hypot(dxB, dyB));
              const crossNorm = Math.abs((dxA * dyB - dyA * dxB) / (lA * lB));

              if (crossNorm > 0.03) {
                const sector = computeAngleDimSector(refLine, lineB, pt);
                if (sector) {
                  const dimId = genId('dim');
                  const dim: DimensionEntity = {
                    id: dimId,
                    type: 'dimension',
                    layer: '尺寸标注',
                    dimKind: 'angle',
                    entityIds: [refLine.id, lineB.id],
                    value: sector.sweepDeg,
                    driving: true,
                    offsetX: pt.x,
                    offsetY: pt.y,
                  };
                  const con: Constraint = {
                    id: genId('c'),
                    type: 'angle',
                    entityIds: [refLine.id, lineB.id],
                    value: sector.sweepDeg,
                    angleSign: sector.angleSign,
                    dimensionId: dimId,
                  };
                  addedEnts.push(dim);
                  callbacksRef.current.onAddSketchBundle(addedEnts, [con], `已添加两线角度约束 (${sector.sweepDeg.toFixed(1)}°)`);
                  callbacksRef.current.onEditDimension(dim, sp);
                  setDimFirstPick(null);
                  return;
                }
              }
            }

            const isVertEdge = Math.abs(refLine.x2 - refLine.x1) < Math.abs(refLine.y2 - refLine.y1);
            const dimKind = isVertEdge ? 'horizontal' : 'vertical';
            const conType = isVertEdge ? 'distanceX' : 'distanceY';
            const refPtRef: PointRef = { entityId: refLine.id, kind: 'start' };

            let skPtRef: PointRef;
            let skPos: Vec2;
            let isRimMode = false;

            if (otherPick.entity.type === 'circle' || otherPick.entity.type === 'arc') {
              const cir = otherPick.entity;
              const dFromCenter = Math.hypot(otherPick.pickPt.x - cir.cx, otherPick.pickPt.y - cir.cy);
              // Clicking on the circle rim (not right on the center) measures exact circle-edge clearance!
              if (dFromCenter >= cir.r * 0.35) {
                isRimMode = true;
                if (isVertEdge) {
                  const edgeX = (refLine.x1 + refLine.x2) * 0.5;
                  const kind = cir.cx <= edgeX ? 'quadE' : 'quadW';
                  skPtRef = { entityId: cir.id, kind };
                  skPos = { x: kind === 'quadE' ? cir.cx + cir.r : cir.cx - cir.r, y: cir.cy };
                } else {
                  const edgeY = (refLine.y1 + refLine.y2) * 0.5;
                  const kind = cir.cy <= edgeY ? 'quadN' : 'quadS';
                  skPtRef = { entityId: cir.id, kind };
                  skPos = { x: cir.cx, y: kind === 'quadN' ? cir.cy + cir.r : cir.cy - cir.r };
                }
              } else {
                skPtRef = { entityId: cir.id, kind: 'center' };
                skPos = { x: cir.cx, y: cir.cy };
              }
            } else if (otherPick.entity.type === 'point') {
              skPtRef = { entityId: otherPick.entity.id, kind: 'point' };
              skPos = { x: otherPick.entity.x, y: otherPick.entity.y };
            } else if (otherPick.entity.type === 'line') {
              skPtRef = { entityId: otherPick.entity.id, kind: 'start' };
              skPos = { x: otherPick.entity.x1, y: otherPick.entity.y1 };
            } else {
              setDimFirstPick(null);
              return;
            }

            const val = isVertEdge ? Math.abs(skPos.x - refLine.x1) : Math.abs(skPos.y - refLine.y1);
            const dimId = genId('dim');
            const labelPos: Vec2 = isVertEdge
              ? { x: (refLine.x1 + skPos.x) * 0.5, y: skPos.y }
              : { x: skPos.x, y: (refLine.y1 + skPos.y) * 0.5 };

            const dim: DimensionEntity = {
              id: dimId,
              type: 'dimension',
              layer: '尺寸标注',
              dimKind,
              entityIds: [refLine.id, otherPick.entity.id],
              pointRefs: [refPtRef, skPtRef],
              value: val,
              driving: true,
              offsetX: labelPos.x,
              offsetY: labelPos.y,
            };
            const con: Constraint = {
              id: genId('c'),
              type: conType,
              entityIds: [refLine.id, otherPick.entity.id],
              pointRefs: [refPtRef, skPtRef],
              value: val,
              dimensionId: dimId,
            };
            addedEnts.push(dim);
            callbacksRef.current.onAddSketchBundle(
              addedEnts,
              [con],
              isRimMode ? '已添加圆边到边线的净距约束' : '已添加相对边线的定位尺寸'
            );
            callbacksRef.current.onEditDimension(dim, sp);
          } else if (
            (pickA.entity.type === 'circle' || pickA.entity.type === 'arc') &&
            (pickB.entity.type === 'circle' || pickB.entity.type === 'arc')
          ) {
            // Circle <-> Circle center distance
            const cA = pickA.entity;
            const cB = pickB.entity;
            const dx = Math.abs(cB.cx - cA.cx);
            const dy = Math.abs(cB.cy - cA.cy);
            const isHoriz = dx >= dy;
            const dimKind = isHoriz ? 'horizontal' : 'vertical';
            const conType = isHoriz ? 'distanceX' : 'distanceY';
            const val = isHoriz ? dx : dy;
            const dimId = genId('dim');
            const pRefs: PointRef[] = [
              { entityId: cA.id, kind: 'center' },
              { entityId: cB.id, kind: 'center' },
            ];
            const dim: DimensionEntity = {
              id: dimId,
              type: 'dimension',
              layer: '尺寸标注',
              dimKind,
              entityIds: [cA.id, cB.id],
              pointRefs: pRefs,
              value: val,
              driving: true,
              offsetX: (cA.cx + cB.cx) * 0.5,
              offsetY: (cA.cy + cB.cy) * 0.5,
            };
            const con: Constraint = {
              id: genId('c'),
              type: conType,
              entityIds: [cA.id, cB.id],
              pointRefs: pRefs,
              value: val,
              dimensionId: dimId,
            };
            callbacksRef.current.onAddSketchBundle([dim], [con], '已添加两圆心定位尺寸');
            callbacksRef.current.onEditDimension(dim, sp);
          } else if (
            (pickA.entity.type === 'point' || pickA.entity.type === 'circle' || pickA.entity.type === 'arc') &&
            (pickB.entity.type === 'point' || pickB.entity.type === 'circle' || pickB.entity.type === 'arc')
          ) {
            // Point <-> Point or Point <-> Circle/Arc center distance!
            const pA = pickA.entity.type === 'point' ? { x: pickA.entity.x, y: pickA.entity.y } : { x: pickA.entity.cx, y: pickA.entity.cy };
            const pB = pickB.entity.type === 'point' ? { x: pickB.entity.x, y: pickB.entity.y } : { x: pickB.entity.cx, y: pickB.entity.cy };
            const refA: PointRef = { entityId: pickA.entity.id, kind: pickA.entity.type === 'point' ? 'point' : 'center' };
            const refB: PointRef = { entityId: pickB.entity.id, kind: pickB.entity.type === 'point' ? 'point' : 'center' };
            const dx = Math.abs(pB.x - pA.x);
            const dy = Math.abs(pB.y - pA.y);
            const isHoriz = dx >= dy;
            const dimKind = isHoriz ? 'horizontal' : 'vertical';
            const conType = isHoriz ? 'distanceX' : 'distanceY';
            const val = isHoriz ? dx : dy;
            const dimId = genId('dim');
            const dim: DimensionEntity = {
              id: dimId,
              type: 'dimension',
              layer: '尺寸标注',
              dimKind,
              entityIds: [pickA.entity.id, pickB.entity.id],
              pointRefs: [refA, refB],
              value: val,
              driving: true,
              offsetX: (pA.x + pB.x) * 0.5,
              offsetY: (pA.y + pB.y) * 0.5,
            };
            const con: Constraint = {
              id: genId('c'),
              type: conType,
              entityIds: [pickA.entity.id, pickB.entity.id],
              pointRefs: [refA, refB],
              value: val,
              dimensionId: dimId,
            };
            callbacksRef.current.onAddSketchBundle([dim], [con], '已添加点与点定位尺寸');
            callbacksRef.current.onEditDimension(dim, sp);
          }
          setDimFirstPick(null);
          return;
        }

        if (tool === 'point') {
          callbacksRef.current.onAddSketchBundle(
            [{ id: genId('pt'), type: 'point', layer: '轮廓线', x: pt.x, y: pt.y }],
            [],
            '已在 3D 面上放置草图点'
          );
          return;
        }

        const st = drawStartRef.current;
        if (!st) {
          setDrawStart(pt);
          return;
        }

        if (dist(st, pt) < 0.2) {
          setDrawStart(null);
          return;
        }

        if (tool === 'line' || tool === 'centerline') {
          const ln: LineEntity = {
            id: genId('ln'),
            type: 'line',
            layer: tool === 'centerline' ? '中心线' : '轮廓线',
            construction: tool === 'centerline',
            x1: st.x,
            y1: st.y,
            x2: pt.x,
            y2: pt.y,
          };
          const newCons: Constraint[] = [];
          if (Math.abs(ln.y2 - ln.y1) < 1e-3) newCons.push({ id: genId('c'), type: 'horizontal', entityIds: [ln.id] });
          else if (Math.abs(ln.x2 - ln.x1) < 1e-3) newCons.push({ id: genId('c'), type: 'vertical', entityIds: [ln.id] });
          callbacksRef.current.onAddSketchBundle([ln], newCons);
          const hitExisting = sketchEntitiesRef.current.some(
            (ent) => ent.type === 'line' && (dist(pt, { x: ent.x1, y: ent.y1 }) < 0.5 || dist(pt, { x: ent.x2, y: ent.y2 }) < 0.5)
          );
          setDrawStart(hitExisting ? null : pt);
        } else if (tool === 'rect' || tool === 'centerRect') {
          const bundle = createRectangleBundle(st, pt, '轮廓线', tool === 'centerRect');
          callbacksRef.current.onAddSketchBundle(bundle.entities, bundle.constraints, '已在 3D 面上绘制参数化矩形');
          setDrawStart(null);
        } else if (tool === 'circle') {
          const c: CircleEntity = {
            id: genId('cir'),
            type: 'circle',
            layer: '轮廓线',
            cx: st.x,
            cy: st.y,
            r: dist(st, pt),
          };
          callbacksRef.current.onAddSketchBundle([c], [], `已在 3D 面上绘制圆 R=${c.r.toFixed(1)}`);
          setDrawStart(null);
        }
        return;
      }

      // 2. Select Mode: First check if clicking an existing 3D sketch curve (with generous camera-adaptive tolerance!)
      const localPt = rayToActiveFace(e.clientX, e.clientY);
      if (localPt && sketchEntitiesRef.current.length > 0) {
        const camDist = camera.position.distanceTo(controls.target);
        const pickTol = Math.max(4.5, camDist * 0.028);
        let bestHit: { id: string; d: number } | null = null;
        for (const ent of sketchEntitiesRef.current) {
          if (ent.type === 'dimension') continue;
          const r = distToEntity(localPt, ent);
          if (r.distance < pickTol && (!bestHit || r.distance < bestHit.d)) {
            bestHit = { id: ent.id, d: r.distance };
          }
        }
        if (bestHit) {
          // Clicking an edge of a closed loop selects the whole connected loop (so you can immediately extrude/cut it!), Shift adds/toggles
          const groupIds = collectConnectedLoopIds(bestHit.id, sketchEntitiesRef.current);
          const next = new Set(e.shiftKey || e.ctrlKey ? selectedIdsRef.current : []);
          const allIn = groupIds.every((id) => next.has(id));
          if (allIn && (e.shiftKey || e.ctrlKey)) {
            groupIds.forEach((id) => next.delete(id));
          } else {
            groupIds.forEach((id) => next.add(id));
          }
          callbacksRef.current.onSelectChange(next);
          return;
        }
      }

      // 3. Otherwise check if clicking a planar face on the 3D solid -> single select or Ctrl/Shift multi-select!
      const res = castSolidFace(e.clientX, e.clientY);
      if (res) {
        const picked = res.classified;
        if (e.ctrlKey || e.shiftKey) {
          const cur = selectedFacesRef.current;
          const exists = cur.some(
            (f) => f.plane === picked.plane && Math.abs(f.planeOffset - picked.planeOffset) < 0.05 && f.outwardMatchesPositiveDir === picked.outwardMatchesPositiveDir
          );
          const nextFaces = exists
            ? cur.filter(
                (f) => !(f.plane === picked.plane && Math.abs(f.planeOffset - picked.planeOffset) < 0.05 && f.outwardMatchesPositiveDir === picked.outwardMatchesPositiveDir)
              )
            : [...cur, picked];
          callbacksRef.current.onSelectFacesChange(nextFaces);
          if (nextFaces.length > 0) callbacksRef.current.onSelectFace(picked);
        } else {
          callbacksRef.current.onSelectFace(picked);
          callbacksRef.current.onSelectFacesChange([picked]);
        }
      } else if (!e.ctrlKey && !e.shiftKey) {
        callbacksRef.current.onSelectFacesChange([]);
      }
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    let rafId = 0;
    let frameCount = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);

      // Project 3D Smart Dimension badges to screen coordinates every 3 frames (~20fps, ultra-lightweight)
      frameCount++;
      if (frameCount % 3 === 0) {
        const dims = sketchEntitiesRef.current.filter((e): e is DimensionEntity => e.type === 'dimension');
        if (dims.length === 0) {
          setDimBadges((prev) => (prev.length === 0 ? prev : []));
        } else {
          const w = container.clientWidth;
          const h = container.clientHeight;
          const nextBadges = dims.map((dim) => {
            const p3 = localTo3D(dim.offsetX, dim.offsetY, selectedFaceRef.current, 0.4);
            p3.project(camera);
            const sx = (p3.x * 0.5 + 0.5) * w;
            const sy = (-p3.y * 0.5 + 0.5) * h;
            const text =
              dim.dimKind === 'diameter'
                ? `Ø${dim.value.toFixed(2)}`
                : dim.dimKind === 'radius'
                  ? `R${dim.value.toFixed(2)}`
                  : dim.dimKind === 'angle'
                    ? `${dim.value.toFixed(1)}°`
                    : dim.value.toFixed(2);
            return { dim, sx, sy, text };
          });
          setDimBadges(nextBadges);

          // Project Threaded Hole callout badges (e.g. "M6×1.0 贯穿")
          const tBadges: Array<{ key: string; sx: number; sy: number; text: string }> = [];
          for (const feat of features3dRef.current) {
            if (feat.suppressed || feat.kind !== 'threadedHole') continue;
            const spec = METRIC_THREAD_SPECS.find((s) => s.name === feat.threadSpec) || METRIC_THREAD_SPECS[5];
            const specName = feat.threadSpec || spec.name;
            const pitch = feat.threadPitch ?? spec.pitch;
            const nomDia = feat.nominalDia ?? spec.nominalDia;
            const pts = feat.holePoints || [];
            const fFace: SelectedFace3D = {
              plane: feat.plane,
              planeOffset: feat.planeOffset,
              outwardMatchesPositiveDir: !feat.reverseDir,
              label: feat.name,
            };
            const labelText = `${specName}×${pitch}${feat.throughAll ? ' 贯穿' : ` 深${feat.depth}`}`;
            pts.forEach((hp, idx) => {
              const p3 = localTo3D(hp.x + nomDia * 0.65, hp.y + nomDia * 0.65, fFace, 0.25);
              p3.project(camera);
              if (p3.z > 1) return;
              tBadges.push({
                key: `${feat.id}_${idx}`,
                sx: (p3.x * 0.5 + 0.5) * w,
                sy: (-p3.y * 0.5 + 0.5) * h,
                text: labelText,
              });
            });
          }
          setThreadBadges(tBadges);
        }
      }
    };
    animate();

    const ro = new ResizeObserver(() => {
      const w = Math.max(10, container.clientWidth);
      const h = Math.max(10, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
    };
  }, []);

  // Highlight ALL selected faces (supports Ctrl multi-face selection!)
  useEffect(() => {
    const selM = selectHighlightRef.current;
    const sm = solidMeshRef.current;
    if (!selM) return;
    selM.geometry.dispose();
    if (!sm || selectedFaces.length === 0) {
      selM.geometry = new THREE.BufferGeometry();
      return;
    }
    const mergedPositions: number[] = [];
    for (const f of selectedFaces) {
      const n =
        f.plane === 'XY'
          ? new THREE.Vector3(0, 0, f.outwardMatchesPositiveDir ? 1 : -1)
          : f.plane === 'XZ'
            ? new THREE.Vector3(0, f.outwardMatchesPositiveDir ? -1 : 1, 0)
            : new THREE.Vector3(f.outwardMatchesPositiveDir ? 1 : -1, 0, 0);
      const p =
        f.plane === 'XY'
          ? new THREE.Vector3(0, 0, f.planeOffset)
          : f.plane === 'XZ'
            ? new THREE.Vector3(0, -f.planeOffset, 0)
            : new THREE.Vector3(f.planeOffset, 0, 0);
      const part = buildCoplanarHighlightGeometry(sm.geometry, n, p);
      const arr = part.getAttribute('position').array as Float32Array;
      for (let i = 0; i < arr.length; i++) mergedPositions.push(arr[i]);
      part.dispose();
    }
    const combined = new THREE.BufferGeometry();
    combined.setAttribute('position', new THREE.Float32BufferAttribute(mergedPositions, 3));
    selM.geometry = combined;
  }, [selectedFaces, mesh]);

  // Toggle datum planes
  useEffect(() => {
    if (planesGroupRef.current) planesGroupRef.current.visible = showPlanes;
  }, [showPlanes]);

  // Render active sketch plane grid directly on the selected 3D face!
  useEffect(() => {
    const fg = faceGridGroupRef.current;
    if (!fg) return;
    while (fg.children.length > 0) {
      const c = fg.children.pop()!;
      if (c instanceof THREE.LineSegments) c.geometry.dispose();
    }
    const grid = new THREE.GridHelper(220, 22, 0x3b82f6, 0x263248);
    if (selectedFace.plane === 'XY') {
      grid.rotation.x = Math.PI / 2;
      grid.position.set(0, 0, selectedFace.planeOffset + (selectedFace.outwardMatchesPositiveDir ? 0.05 : -0.05));
    } else if (selectedFace.plane === 'XZ') {
      grid.position.set(0, -selectedFace.planeOffset + (selectedFace.outwardMatchesPositiveDir ? -0.05 : 0.05), 0);
    } else {
      grid.rotation.z = Math.PI / 2;
      grid.position.set(selectedFace.planeOffset + (selectedFace.outwardMatchesPositiveDir ? 0.05 : -0.05), 0, 0);
    }
    fg.add(grid);
  }, [selectedFace]);

  // Render 2D sketch entities directly on the active 3D face!
  useEffect(() => {
    const sg = sketchGroupRef.current;
    if (!sg) return;
    while (sg.children.length > 0) {
      const ch = sg.children.pop()!;
      if (ch instanceof THREE.Line) {
        ch.geometry.dispose();
        (ch.material as THREE.Material).dispose();
      }
    }
    for (const ent of sketchEntities) {
      if (ent.type === 'dimension' && ent.pointRefs && ent.pointRefs.length >= 2) {
        const p1 = resolvePointRef(sketchEntities, ent.pointRefs[0]);
        const p2 = resolvePointRef(sketchEntities, ent.pointRefs[1]);
        if (p1 && p2) {
          const a =
            ent.dimKind === 'horizontal'
              ? { x: p1.x, y: p2.y }
              : ent.dimKind === 'vertical'
                ? { x: p2.x, y: p1.y }
                : p1;
          const pts3 = [
            localTo3D(a.x, a.y, selectedFace, 0.14),
            localTo3D(p2.x, p2.y, selectedFace, 0.14),
          ];
          const geo = new THREE.BufferGeometry().setFromPoints(pts3);
          const mat = new THREE.LineBasicMaterial({ color: 0x22c55e, linewidth: 2 });
          sg.add(new THREE.Line(geo, mat));
        }
        continue;
      }
      const pts = buildEntity3DLinePoints(ent, selectedFace);
      if (pts.length < 2) continue;
      const isSel = selectedIds.has(ent.id);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({
        color: isSel ? 0x00e5ff : ent.construction ? 0xff8b60 : 0x38bdf8,
        linewidth: 2,
      });
      sg.add(new THREE.Line(geo, mat));
    }
  }, [sketchEntities, selectedIds, selectedFace]);

  // Render universal 3D highlights for ALL hovered, first-picked, and selected edges/lines/circles/points!
  useEffect(() => {
    const hg = highlightGroupRef.current;
    if (!hg) return;
    while (hg.children.length > 0) {
      const ch = hg.children.pop()!;
      if (ch instanceof THREE.Line) {
        ch.geometry.dispose();
        (ch.material as THREE.Material).dispose();
      }
    }

    const addHighlightEntity = (ent: CadEntity, color: number, zOff: number) => {
      const pts = buildEntity3DLinePoints(ent, selectedFace, zOff);
      if (pts.length >= 2) {
        hg.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color })));
      }
      // Also show key control points (endpoints / center / point marker) so user clearly sees what is highlighted
      if (ent.type === 'line') {
        hg.add(buildMarker3D({ x: ent.x1, y: ent.y1 }, selectedFace, 1.1, color, zOff + 0.02));
        hg.add(buildMarker3D({ x: ent.x2, y: ent.y2 }, selectedFace, 1.1, color, zOff + 0.02));
      } else if (ent.type === 'circle' || ent.type === 'arc') {
        hg.add(buildMarker3D({ x: ent.cx, y: ent.cy }, selectedFace, 1.1, color, zOff + 0.02));
      } else if (ent.type === 'point') {
        hg.add(buildMarker3D({ x: ent.x, y: ent.y }, selectedFace, 1.8, color, zOff + 0.02));
      }
    };

    // 1. Selected sketch entities -> Bright Cyan
    for (const ent of sketchEntities) {
      if (selectedIds.has(ent.id)) {
        addHighlightEntity(ent, 0x00e5ff, 0.22);
      }
    }
    // 2. Smart Dimension first picked target -> Vivid Orange
    if (dimFirstPick) {
      addHighlightEntity(dimFirstPick.entity, 0xfb923c, 0.26);
    }
    // 3. Hovered target (3D solid edge / line / circle / arc / point) -> Bright Gold Yellow
    if (hoverTarget) {
      addHighlightEntity(hoverTarget.entity, 0xfde047, 0.30);
    }
  }, [hoverTarget, dimFirstPick, selectedIds, sketchEntities, selectedFace]);

  // Render SOLIDWORKS-style Realistic 3D Cosmetic Threads:
  //   1. Inner dark metallic thread-wall cylinder (contrasts sharply with plain drilled holes)
  //   2. 3D double-contrast helical thread grooves (bright gold crest + dark shadow root) along the exact hole depth
  //   3. Crisp 270-deg GB/ISO cosmetic thread ring at entry (and exit for through-all holes)
  useEffect(() => {
    const tg = cosmeticThreadGroupRef.current;
    if (!tg) return;
    while (tg.children.length > 0) {
      const ch = tg.children.pop()!;
      if (ch instanceof THREE.Line || ch instanceof THREE.Mesh) {
        ch.geometry.dispose();
        if (Array.isArray(ch.material)) ch.material.forEach((m) => m.dispose());
        else ch.material.dispose();
      }
    }

    // Compute solid bounding box along each axis so through-all threads fit the exact wall thickness
    let minX = 0, maxX = 0, minY = 0, maxY = 0, minZ = 0, maxZ = 0;
    let hasBounds = false;
    if (mesh && mesh.vertices.length >= 3) {
      minX = Infinity; maxX = -Infinity;
      minY = Infinity; maxY = -Infinity;
      minZ = Infinity; maxZ = -Infinity;
      for (let i = 0; i + 2 < mesh.vertices.length; i += 3) {
        const vx = mesh.vertices[i], vy = mesh.vertices[i + 1], vz = mesh.vertices[i + 2];
        if (vx < minX) minX = vx; if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy; if (vy > maxY) maxY = vy;
        if (vz < minZ) minZ = vz; if (vz > maxZ) maxZ = vz;
      }
      hasBounds = Number.isFinite(minX);
    }

    const toPlaneWorld = (plane: SketchPlane, u: number, v: number, planeCoord: number): THREE.Vector3 => {
      if (plane === 'XY') return new THREE.Vector3(u, v, planeCoord);
      if (plane === 'XZ') return new THREE.Vector3(u, -planeCoord, v);
      return new THREE.Vector3(planeCoord, u, v);
    };

    for (const feat of features3d) {
      if (feat.suppressed || feat.kind !== 'threadedHole') continue;
      const spec = METRIC_THREAD_SPECS.find((s) => s.name === feat.threadSpec) || METRIC_THREAD_SPECS[5];
      const nomR = (feat.nominalDia ?? spec.nominalDia) * 0.5;
      const drillR = (feat.tapDrillDia ?? spec.tapDrillDia) * 0.5;
      const pitch = Math.max(0.4, feat.threadPitch ?? spec.pitch);
      const pts = feat.holePoints || [];

      // Determine exact start/end along the plane normal coordinate (in replicad planeOffset space)
      let startOff = feat.planeOffset;
      let endOff: number;
      if (feat.throughAll && hasBounds) {
        if (feat.plane === 'XY') {
          startOff = minZ;
          endOff = maxZ;
        } else if (feat.plane === 'XZ') {
          // XZ planeOffset = -worldY
          startOff = -maxY;
          endOff = -minY;
        } else {
          startOff = minX;
          endOff = maxX;
        }
      } else if (feat.symmetric) {
        const half = Math.max(1, feat.depth || 15) * 0.5;
        startOff = feat.planeOffset - half;
        endOff = feat.planeOffset + half;
      } else {
        const dirSign = feat.reverseDir ? -1 : 1;
        endOff = feat.planeOffset + dirSign * Math.max(1, feat.depth || 15);
      }

      const span = Math.abs(endOff - startOff);
      if (span < 0.2) continue;
      const stepSign = endOff >= startOff ? 1 : -1;
      const visualPitch = Math.max(pitch, 0.75);
      const turns = Math.min(40, Math.max(2, span / visualPitch));
      const segsPerTurn = 24;
      const totalSegs = Math.ceil(turns * segsPerTurn);
      const wallR = Math.max(0.2, drillR - 0.04);

      for (const hp of pts) {
        // 1. Shaded dark bronze/steel inner thread cylinder so threaded holes pop visually
        const cylGeo = new THREE.CylinderGeometry(wallR, wallR, Math.max(0.2, span - 0.08), 28, 1, true);
        if (feat.plane === 'XY') cylGeo.rotateX(Math.PI / 2);
        else if (feat.plane === 'YZ') cylGeo.rotateZ(Math.PI / 2);
        const midCoord = (startOff + endOff) * 0.5;
        const cylMesh = new THREE.Mesh(
          cylGeo,
          new THREE.MeshStandardMaterial({
            color: 0x3b2f1e,
            roughness: 0.65,
            metalness: 0.35,
            transparent: true,
            opacity: 0.52,
            side: THREE.DoubleSide,
            depthWrite: false,
          })
        );
        cylMesh.position.copy(toPlaneWorld(feat.plane, hp.x, hp.y, midCoord));
        tg.add(cylMesh);

        // 2. 3D Helical Thread Crest (bright gold) + Shadow Root (dark charcoal) along entire hole wall!
        const crestPts: THREE.Vector3[] = [];
        const rootPts: THREE.Vector3[] = [];
        for (let i = 0; i <= totalSegs; i++) {
          const frac = i / totalSegs;
          const angle = frac * turns * Math.PI * 2;
          const off = startOff + stepSign * (0.1 + frac * Math.max(0.1, span - 0.2));
          const u = hp.x + (wallR - 0.02) * Math.cos(angle);
          const v = hp.y + (wallR - 0.02) * Math.sin(angle);
          crestPts.push(toPlaneWorld(feat.plane, u, v, off));
          rootPts.push(toPlaneWorld(feat.plane, u, v, off + stepSign * (visualPitch * 0.38)));
        }
        tg.add(
          new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(crestPts),
            new THREE.LineBasicMaterial({ color: 0xfbbf24 })
          )
        );
        tg.add(
          new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(rootPts),
            new THREE.LineBasicMaterial({ color: 0x1e293b })
          )
        );

        // 3. Crisp double-ring GB/ISO 270-deg cosmetic thread arc at hole entrance (and exit if through-all)
        const drawCosmeticCap = (coord: number, liftDir: number) => {
          for (const dr of [0, 0.14]) {
            const ringPts: THREE.Vector3[] = [];
            const segs = 40;
            for (let i = 0; i <= segs; i++) {
              const a = Math.PI * 0.25 + (i / segs) * Math.PI * 1.5;
              ringPts.push(
                toPlaneWorld(
                  feat.plane,
                  hp.x + (nomR + dr) * Math.cos(a),
                  hp.y + (nomR + dr) * Math.sin(a),
                  coord + liftDir * 0.16
                )
              );
            }
            tg.add(
              new THREE.Line(
                new THREE.BufferGeometry().setFromPoints(ringPts),
                new THREE.LineBasicMaterial({ color: dr === 0 ? 0xf59e0b : 0xfde68a })
              )
            );
          }
        };
        drawCosmeticCap(startOff, -stepSign);
        if (feat.throughAll || feat.symmetric) {
          drawCosmeticCap(endOff, stepSign);
        }
      }
    }
  }, [features3d, mesh]);

  // Render live 3D rubber-band sketch preview on the active face!
  useEffect(() => {
    const pg = previewGroupRef.current;
    if (!pg) return;
    while (pg.children.length > 0) {
      const ch = pg.children.pop()!;
      if (ch instanceof THREE.Line) {
        ch.geometry.dispose();
        (ch.material as THREE.Material).dispose();
      }
    }
    if (!drawStart || !cursorLocal || !isSketching3D) return;
    let prevEnts: CadEntity[] = [];
    if (activeTool === 'line' || activeTool === 'centerline') {
      prevEnts = [{ id: 'p', type: 'line', layer: '0', x1: drawStart.x, y1: drawStart.y, x2: cursorLocal.x, y2: cursorLocal.y }];
    } else if (activeTool === 'rect' || activeTool === 'centerRect') {
      prevEnts = createRectangleBundle(drawStart, cursorLocal, '0', activeTool === 'centerRect').entities;
    } else if (activeTool === 'circle') {
      const r = dist(drawStart, cursorLocal);
      if (r > 0.1) prevEnts = [{ id: 'p', type: 'circle', layer: '0', cx: drawStart.x, cy: drawStart.y, r }];
    }
    for (const pe of prevEnts) {
      const pts = buildEntity3DLinePoints(pe, selectedFace);
      if (pts.length < 2) continue;
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({ color: 0xfacc15 });
      pg.add(new THREE.Line(geo, mat));
    }
  }, [drawStart, cursorLocal, activeTool, isSketching3D, selectedFace]);

  // Render SOLIDWORKS-style Live Translucent Yellow/Red 3D Extrude Preview before confirming!
  useEffect(() => {
    const eg = extrudePreviewGroupRef.current;
    if (!eg) return;
    while (eg.children.length > 0) {
      const ch = eg.children.pop()!;
      if (ch instanceof THREE.Mesh || ch instanceof THREE.LineSegments) {
        ch.geometry.dispose();
        if (Array.isArray(ch.material)) ch.material.forEach((m) => m.dispose());
        else ch.material.dispose();
      }
    }
    if (!previewExtrude) return;
    const contours = findClosedContours(previewExtrude.entities);
    if (contours.length === 0) return;

    const extrudeDepth = Math.max(0.2, Math.abs(previewExtrude.depth));
    const face = previewExtrude.face;
    const actualOffset = previewExtrude.symmetric
      ? face.planeOffset - extrudeDepth * 0.5
      : previewExtrude.reverseDir
        ? face.planeOffset - extrudeDepth
        : face.planeOffset;

    const fillColor = previewExtrude.isCut ? 0xef4444 : 0xfacc15;
    const edgeColor = previewExtrude.isCut ? 0xfca5a5 : 0xfef08a;

    for (const c of contours) {
      const shape = new THREE.Shape();
      if (c.kind === 'circle') {
        shape.absarc(c.cx, c.cy, c.r, 0, Math.PI * 2, false);
      } else if (c.points.length >= 3) {
        shape.moveTo(c.points[0].x, c.points[0].y);
        for (let i = 1; i < c.points.length; i++) shape.lineTo(c.points[i].x, c.points[i].y);
        shape.closePath();
      } else {
        continue;
      }

      const geo = new THREE.ExtrudeGeometry(shape, { depth: extrudeDepth, bevelEnabled: false, curveSegments: 32 });
      const mat4 = new THREE.Matrix4();
      if (face.plane === 'XY') {
        mat4.makeTranslation(0, 0, actualOffset);
      } else if (face.plane === 'XZ') {
        mat4.set(
          1, 0, 0, 0,
          0, 0, -1, -actualOffset,
          0, 1, 0, 0,
          0, 0, 0, 1
        );
      } else {
        mat4.set(
          0, 0, 1, actualOffset,
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 0, 1
        );
      }
      geo.applyMatrix4(mat4);

      const m = new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({
          color: fillColor,
          transparent: true,
          opacity: 0.44,
          roughness: 0.35,
          depthWrite: false,
          side: THREE.DoubleSide,
        })
      );
      eg.add(m);
      eg.add(
        new THREE.LineSegments(
          new THREE.EdgesGeometry(geo),
          new THREE.LineBasicMaterial({ color: edgeColor })
        )
      );
    }
  }, [previewExtrude]);

  // Update 3D B-Rep solid mesh + edges
  useEffect(() => {
    const group = solidGroupRef.current;
    if (!group) return;
    while (group.children.length > 0) {
      const child = group.children.pop()!;
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      }
    }
    solidMeshRef.current = null;

    if (!mesh || mesh.vertices.length === 0) {
      hadSolidRef.current = false;
      return;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(mesh.vertices, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
    geo.setIndex(new THREE.BufferAttribute(mesh.triangles, 1));
    geo.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      color: 0xa7bfd6,
      metalness: 0.22,
      roughness: 0.42,
      wireframe,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const solidMesh = new THREE.Mesh(geo, mat);
    solidMeshRef.current = solidMesh;
    group.add(solidMesh);

    if (mesh.edgeLines.length > 0 && !wireframe) {
      const edgeGeo = new THREE.BufferGeometry();
      edgeGeo.setAttribute('position', new THREE.BufferAttribute(mesh.edgeLines, 3));
      const edgeMat = new THREE.LineBasicMaterial({ color: 0x0f172a });
      group.add(new THREE.LineSegments(edgeGeo, edgeMat));
    }

    // Auto-frame camera when a 3D solid is first created or jumps far away from current camera target
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (cam && ctrl) {
      const box = new THREE.Box3().setFromObject(group);
      if (!box.isEmpty()) {
        const center = new THREE.Vector3();
        box.getCenter(center);
        const sp = new THREE.Sphere();
        box.getBoundingSphere(sp);
        const r = Math.max(25, sp.radius);
        if (!hadSolidRef.current || ctrl.target.distanceTo(center) > r * 1.6) {
          const d = r * 2.8;
          ctrl.target.copy(center);
          cam.position.set(center.x + d * 0.72, center.y - d * 0.72, center.z + d * 0.62);
          ctrl.update();
        }
      }
    }
    hadSolidRef.current = true;
  }, [mesh, wireframe]);

  const setPresetView = (kind: 'iso' | 'front' | 'top' | 'right' | 'normal' | 'fit') => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const center = new THREE.Vector3(0, 0, 0);
    let r = 80;
    if (solidGroupRef.current && solidGroupRef.current.children.length > 0) {
      const box = new THREE.Box3().setFromObject(solidGroupRef.current);
      if (!box.isEmpty()) {
        box.getCenter(center);
        const sp = new THREE.Sphere();
        box.getBoundingSphere(sp);
        r = Math.max(25, sp.radius);
      }
    }
    const d = r * 2.8;
    ctrl.target.copy(center);
    if (kind === 'normal') {
      const s = selectedFace.outwardMatchesPositiveDir ? 1 : -1;
      if (selectedFace.plane === 'XY') cam.position.set(center.x, center.y, selectedFace.planeOffset + d * s);
      else if (selectedFace.plane === 'XZ') cam.position.set(center.x, -selectedFace.planeOffset - d * s, center.z);
      else cam.position.set(selectedFace.planeOffset + d * s, center.y, center.z);
    } else if (kind === 'iso' || kind === 'fit') {
      cam.position.set(center.x + d * 0.72, center.y - d * 0.72, center.z + d * 0.62);
    } else if (kind === 'front') {
      cam.position.set(center.x, center.y, center.z + d);
    } else if (kind === 'top') {
      cam.position.set(center.x, center.y - d, center.z);
    } else if (kind === 'right') {
      cam.position.set(center.x + d, center.y, center.z);
    }
    ctrl.update();
  };

  return (
    <div className="viewport3d-wrap" onContextMenu={(e) => e.preventDefault()}>
      {/* SOLIDWORKS Heads-Up 3D View Bar */}
      <div className="view3d-hud">
        <button onClick={() => setPresetView('iso')}>等轴测</button>
        <button onClick={() => setPresetView('front')}>前视</button>
        <button onClick={() => setPresetView('top')}>上视</button>
        <button onClick={() => setPresetView('right')}>右视</button>
        <button onClick={() => setPresetView('normal')} title="将视角垂直摆正到当前草图面">
          <Crosshair size={12} style={{ marginRight: 3, verticalAlign: -2 }} />正视于
        </button>
        <div className="v-sep" />
        <button className={wireframe ? 'on' : ''} onClick={() => setWireframe((v) => !v)}>
          {wireframe ? '线框' : '带边线上色'}
        </button>
        <button className={showPlanes ? 'on' : ''} onClick={() => setShowPlanes((v) => !v)}>
          基准面
        </button>
      </div>

      {/* Active 3D Face & Live Sketch Readout */}
      <div className="face-context-bar">
        <PenTool size={13} color="#60a5fa" />
        {selectedFaces.length >= 2 ? (
          <>
            <span>已按 Ctrl 多选 <b>{selectedFaces.length} 个面</b>（点「3D 倒圆角/倒斜角」将只倒两面公共交线边）</span>
            <button className="qbtn" onClick={() => onSelectFacesChange([])}>清除选面</button>
          </>
        ) : selectedIds.size > 0 ? (
          <>
            <span>已选中 <b>{selectedIds.size} 个草图图元</b>（可直接点顶部「拉伸凸台 / 拉伸切除」或按 Del 删除）</span>
            <button className="qbtn" onClick={() => onSelectChange(new Set())}>取消选中</button>
          </>
        ) : (
          <>
            <span>当前草图面：<b>{selectedFace.label}</b></span>
            {isSketching3D ? (
              <span className="mono" style={{ color: '#facc15' }}>
                {activeTool === 'dimension'
                  ? dimFirstPick
                    ? '已选第 1 项：点另一条实体棱边/草图定位，或点空白处标自身尺寸'
                    : '点击 3D 实体棱边或草图线/圆标注尺寸'
                  : `3D 面上画图中 ${liveReadout}（中键旋转 / 右键结束）`}
              </span>
            ) : (
              <span style={{ color: '#94a3b8', fontSize: 11.5 }}>
                点草图线选中整个闭合轮廓；点实体面切草图面；Ctrl 选 2 面倒公共边
              </span>
            )}
          </>
        )}
      </div>

      {/* Projected 3D Smart Dimension Editable Badges */}
      {dimBadges.map((b) => (
        <button
          key={b.dim.id}
          className="dim3d-badge"
          style={{ left: b.sx, top: b.sy }}
          title="点击修改尺寸并实时驱动 3D 草图"
          onClick={(e) => {
            e.stopPropagation();
            onEditDimension(b.dim, { x: b.sx, y: b.sy });
          }}
        >
          {b.text}
        </button>
      ))}

      {/* Projected 3D Threaded Hole Spec Badges */}
      {threadBadges.map((tb) => (
        <div
          key={tb.key}
          className="dim3d-badge"
          style={{
            left: tb.sx,
            top: tb.sy,
            background: 'rgba(120, 53, 15, 0.88)',
            borderColor: '#fbbf24',
            color: '#fef3c7',
            pointerEvents: 'none',
          }}
        >
          {tb.text}
        </div>
      ))}

      {/* Inline Threaded Hole Smart Dimension Reposition Popover */}
      {holeDimEdit && (
        <div
          className="dim-popover"
          style={{
            left: Math.max(16, Math.min(window.innerWidth - 360, holeDimEdit.screenPos.x + 12)),
            top: Math.max(16, Math.min(window.innerHeight - 160, holeDimEdit.screenPos.y - 24)),
          }}
        >
          <div className="dim-popover-title">{holeDimEdit.title}</div>
          <div className="dim-popover-row">
            <input
              autoFocus
              type="number"
              step={1}
              value={holeDimEdit.inputVal}
              onChange={(e) => setHoleDimEdit({ ...holeDimEdit, inputVal: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const v = parseFloat(holeDimEdit.inputVal);
                  if (Number.isFinite(v) && v >= 0 && onMoveThreadedHole) {
                    const targetCoord = holeDimEdit.refCoord + holeDimEdit.sideSign * (v + holeDimEdit.rimOffset);
                    const nextPos: Vec2 =
                      holeDimEdit.axis === 'x'
                        ? { x: targetCoord, y: holeDimEdit.curPos.y }
                        : { x: holeDimEdit.curPos.x, y: targetCoord };
                    onMoveThreadedHole(holeDimEdit.featureId, holeDimEdit.holeIndex, nextPos);
                  }
                  setHoleDimEdit(null);
                } else if (e.key === 'Escape') {
                  setHoleDimEdit(null);
                }
              }}
            />
            <button
              className="dim-ok"
              onClick={() => {
                const v = parseFloat(holeDimEdit.inputVal);
                if (Number.isFinite(v) && v >= 0 && onMoveThreadedHole) {
                  const targetCoord = holeDimEdit.refCoord + holeDimEdit.sideSign * (v + holeDimEdit.rimOffset);
                  const nextPos: Vec2 =
                    holeDimEdit.axis === 'x'
                      ? { x: targetCoord, y: holeDimEdit.curPos.y }
                      : { x: holeDimEdit.curPos.x, y: targetCoord };
                  onMoveThreadedHole(holeDimEdit.featureId, holeDimEdit.holeIndex, nextPos);
                }
                setHoleDimEdit(null);
              }}
            >
              ✓
            </button>
            <button className="dim-cancel" onClick={() => setHoleDimEdit(null)}>✕</button>
          </div>
        </div>
      )}

      <div ref={hostRef} className="viewport3d-canvas" />

      {loading && (
        <div className="view3d-overlay">
          <div className="view3d-badge">正在运行 OpenCASCADE 工业级 B-Rep 3D 内核...</div>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="view3d-warnings">
          {warnings.map((w, i) => (
            <div key={i}>⚠ {w}</div>
          ))}
        </div>
      )}
    </div>
  );
};
