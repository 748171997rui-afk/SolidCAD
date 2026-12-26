import React, { useEffect, useRef, useState } from 'react';
import {
  ArcEntity,
  CadDocument,
  CadEntity,
  CircleEntity,
  Constraint,
  DimensionEntity,
  LineEntity,
  PointRef,
  SnapResult,
  SolveState,
  TextEntity,
  ToolId,
  Vec2,
  genId,
} from '../core/types';
import {
  circleFrom3Points,
  computeAngleDimSector,
  dist,
  distToEntity,
  entityInBox,
  normalizeAngle,
  pointInPolygon,
  polygonAreaAndPerimeter,
  resolvePointRef,
} from '../core/math';
import { findClosedContours } from '../core/contours';
import { computeSnap } from '../core/snap';
import { DragTarget } from '../core/solver';
import {
  chamferTwoLines,
  extendLineEntity,
  filletTwoLines,
  mirrorEntities,
  offsetEntity,
  powerTrimAtSegment,
  rotateSelectedEntities,
  scaleSelectedEntities,
  translateEntities,
} from '../core/modify';
import {
  createPolygonBundle,
  createRectangleBundle,
  createSlotBundle,
} from '../core/sketchHelpers';
import { PrintBounds } from '../core/print';
import { ViewTransform, renderViewport, screenToWorld, worldToScreen } from './renderer';

export interface ToolParams {
  filletRadius: number;
  chamferD1: number;
  chamferD2: number;
  offsetDistance: number;
  offsetBidirectional: boolean;
  polygonSides: number;
  slotRadius: number;
  mirrorCopy: boolean;
  textContent: string;
  textHeight: number;
}

export interface MeasureInfo {
  title: string;
  lines: string[];
}

interface ViewportProps {
  doc: CadDocument;
  activeTool: ToolId;
  toolParams: ToolParams;
  selectedIds: Set<string>;
  selectedPoints: PointRef[];
  entityStates: Record<string, SolveState>;
  conflictingConstraintIds: Set<string>;
  showGrid: boolean;
  showRelations: boolean;
  showShadedContours: boolean;
  colorByStatus: boolean;
  gridSnap: boolean;
  view: ViewTransform;
  onViewChange: (v: ViewTransform) => void;
  onSelectChange: (ids: Set<string>) => void;
  onSelectPointsChange: (pts: PointRef[]) => void;
  onCommitDoc: (entities: CadEntity[], constraints: Constraint[], toast?: string) => void;
  onLiveDrag: (drag: DragTarget) => void;
  onLiveMoveEntityPos: (entityId: string, pos: Vec2) => void;
  onEndDrag: () => void;
  onCursorMove: (worldPos: Vec2, snap: SnapResult | null) => void;
  onEditDimension: (dim: DimensionEntity, screenPos: Vec2) => void;
  onEditText: (txt: TextEntity, screenPos: Vec2) => void;
  onFinishPrintWindow: (bounds: PrintBounds) => void;
  onMeasureResult: (info: MeasureInfo | null) => void;
  onGestureSelectTool: (tool: ToolId) => void;
  onFitView: () => void;
  onCancelTool: () => void;
}

interface DrawSession {
  points: Vec2[];
  pointRefs: Array<PointRef | undefined>;
  tangentArcMode?: boolean;
  tangentDir?: Vec2;
  firstEntityId?: string;
  dimPickedIds?: string[];
  dimPointRefs?: PointRef[];
  dimLockedKind?: 'horizontal' | 'vertical';
}

export const Viewport: React.FC<ViewportProps> = ({
  doc,
  activeTool,
  toolParams,
  selectedIds,
  selectedPoints,
  entityStates,
  conflictingConstraintIds,
  showGrid,
  showRelations,
  showShadedContours,
  colorByStatus,
  gridSnap,
  view,
  onViewChange,
  onSelectChange,
  onSelectPointsChange,
  onCommitDoc,
  onLiveDrag,
  onLiveMoveEntityPos,
  onEndDrag,
  onCursorMove,
  onEditDimension,
  onEditText,
  onFinishPrintWindow,
  onMeasureResult,
  onGestureSelectTool,
  onFitView,
  onCancelTool,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [size, setSize] = useState({ width: 900, height: 600 });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [snap, setSnap] = useState<SnapResult | null>(null);
  const [drawSession, setDrawSession] = useState<DrawSession>({ points: [], pointRefs: [] });
  const [boxSelect, setBoxSelect] = useState<{ start: Vec2; end: Vec2 } | undefined>(undefined);
  const [printBox, setPrintBox] = useState<{ start: Vec2; end: Vec2 } | undefined>(undefined);
  const [measureSegment, setMeasureSegment] = useState<{ a: Vec2; b: Vec2 } | undefined>(undefined);
  const [gestureWheel, setGestureWheel] = useState<{ origin: Vec2; current: Vec2; activeDir: 'up' | 'right' | 'down' | 'left' | null } | undefined>(undefined);
  const [trimTrail, setTrimTrail] = useState<Vec2[]>([]);
  const [typedInput, setTypedInput] = useState<string>('');
  const [pendingMirror, setPendingMirror] = useState<{
    sourceIds: string[];
    axisLineId: string;
    copy: boolean;
  } | null>(null);

  const rmbStartRef = useRef<Vec2 | null>(null);
  const rmbGestureActiveRef = useRef(false);

  const isPanningRef = useRef(false);
  const panStartRef = useRef<{ sx: number; sy: number; ox: number; oy: number }>({
    sx: 0,
    sy: 0,
    ox: 0,
    oy: 0,
  });
  const isTrimmingRef = useRef(false);
  const lastTrimPtRef = useRef<Vec2 | null>(null);
  const dragRef = useRef<{ pointRef: PointRef; startWorld: Vec2 } | null>(null);
  const labelDragRef = useRef<{ entityId: string; moved: boolean; startScreen: Vec2 } | null>(null);
  const lastClickTimeRef = useRef(0);
  const lastMidClickTimeRef = useRef(0);
  const hasLeftAnchorRef = useRef(false);
  const returnedToAnchorRef = useRef(false);

  // Reset draw session when tool changes
  useEffect(() => {
    setDrawSession({ points: [], pointRefs: [] });
    setBoxSelect(undefined);
    setPrintBox(undefined);
    setMeasureSegment(undefined);
    setTrimTrail([]);
    setTypedInput('');
    setPendingMirror(null);
    if (activeTool !== 'measure') onMeasureResult(null);
    hasLeftAnchorRef.current = false;
    returnedToAnchorRef.current = false;
  }, [activeTool, onMeasureResult]);

  // Resize observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cr = entry.contentRect;
        setSize({ width: Math.max(100, cr.width), height: Math.max(100, cr.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Direct keyboard numeric input while drawing (e.g. type "50" + Enter)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape') {
        if (pendingMirror) {
          setPendingMirror(null);
          return;
        }
        if (
          drawSession.points.length > 0 ||
          drawSession.firstEntityId ||
          (drawSession.dimPickedIds && drawSession.dimPickedIds.length > 0) ||
          (drawSession.dimPointRefs && drawSession.dimPointRefs.length > 0)
        ) {
          setDrawSession({ points: [], pointRefs: [] });
          setTypedInput('');
          onSelectChange(new Set());
        } else {
          onCancelTool();
        }
        return;
      }

      if (e.key === 'Enter' && pendingMirror) {
        e.preventDefault();
        const res = mirrorEntities(
          doc.entities,
          doc.constraints,
          pendingMirror.sourceIds,
          pendingMirror.axisLineId,
          pendingMirror.copy
        );
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        setPendingMirror(null);
        onCancelTool();
        return;
      }
      // SOLIDWORKS 'A' key while drawing a line toggles Tangent Arc mode deliberately
      if (e.key.toLowerCase() === 'a' && activeTool === 'line' && drawSession.points.length === 1 && drawSession.tangentDir) {
        setDrawSession((s) => ({ ...s, tangentArcMode: !s.tangentArcMode }));
        e.preventDefault();
        return;
      }
      if (e.key === 'Enter' && activeTool === 'spline' && drawSession.points.length >= 2) {
        const spEnt: CadEntity = {
          id: genId('sp'),
          type: 'spline',
          layer: doc.activeLayer,
          points: drawSession.points.slice(),
        };
        onCommitDoc([...doc.entities, spEnt], doc.constraints, '已创建样条曲线');
        setDrawSession({ points: [], pointRefs: [] });
        e.preventDefault();
        return;
      }
      if (drawSession.points.length > 0 && (activeTool === 'line' || activeTool === 'centerline' || activeTool === 'circle' || activeTool === 'rotate' || activeTool === 'scale')) {
        if (/^[0-9.\-]$/.test(e.key)) {
          setTypedInput((prev) => prev + e.key);
          e.preventDefault();
        } else if (e.key === 'Backspace') {
          setTypedInput((prev) => prev.slice(0, -1));
          e.preventDefault();
        } else if (e.key === 'Enter' && typedInput.trim() !== '') {
          const val = parseFloat(typedInput);
          if (Number.isFinite(val)) {
            if (activeTool === 'rotate' && selectedIds.size > 0) {
              const res = rotateSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), drawSession.points[0], val, false);
              if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
              setDrawSession({ points: [], pointRefs: [] });
            } else if (activeTool === 'scale' && val > 0 && selectedIds.size > 0) {
              const res = scaleSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), drawSession.points[0], val, false);
              if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
              setDrawSession({ points: [], pointRefs: [] });
            } else if (val > 0 && snap) {
              commitNumericEntry(val);
            }
          }
          setTypedInput('');
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function commitNumericEntry(val: number) {
    const p0 = drawSession.points[0];
    const cur = snap?.point || p0;
    if (activeTool === 'circle') {
      const circle: CircleEntity = {
        id: genId('cir'),
        type: 'circle',
        layer: doc.activeLayer,
        cx: p0.x,
        cy: p0.y,
        r: val,
      };
      onCommitDoc([...doc.entities, circle], doc.constraints, `已绘制圆 R=${val}`);
      setDrawSession({ points: [], pointRefs: [] });
    } else if (activeTool === 'line' || activeTool === 'centerline') {
      const dx = cur.x - p0.x;
      const dy = cur.y - p0.y;
      const len = Math.hypot(dx, dy);
      const ux = len > 1e-4 ? dx / len : 1;
      const uy = len > 1e-4 ? dy / len : 0;
      const p1 = { x: p0.x + ux * val, y: p0.y + uy * val };
      const line: LineEntity = {
        id: genId('ln'),
        type: 'line',
        layer: activeTool === 'centerline' ? '中心线' : doc.activeLayer,
        construction: activeTool === 'centerline',
        x1: p0.x,
        y1: p0.y,
        x2: p1.x,
        y2: p1.y,
      };
      const nextConstraints = [...doc.constraints];
      if (drawSession.pointRefs[0]) {
        nextConstraints.push({
          id: genId('c'),
          type: 'coincident',
          entityIds: [drawSession.pointRefs[0].entityId, line.id],
          pointRefs: [drawSession.pointRefs[0], { entityId: line.id, kind: 'start' }],
        });
      }
      if (snap?.inferredConstraint) {
        nextConstraints.push({ id: genId('c'), type: snap.inferredConstraint, entityIds: [line.id] });
      }
      onCommitDoc([...doc.entities, line], nextConstraints, `已绘制直线 L=${val}`);
      setDrawSession({
        points: [p1],
        pointRefs: [{ entityId: line.id, kind: 'end' }],
        tangentDir: { x: ux, y: uy },
      });
    }
  }

  // Build preview entities for current drawing state
  const { previewEntities, previewDimension, previewLabel } = React.useMemo(() => {
    const pe: CadEntity[] = [];
    let pDim: DimensionEntity | undefined;
    let label: { pos: Vec2; text: string } | undefined;
    if (!snap) return { previewEntities: pe, previewDimension: pDim, previewLabel: label };
    const cur = snap.point;

    if ((activeTool === 'line' || activeTool === 'centerline') && drawSession.points.length === 1) {
      const p0 = drawSession.points[0];
      if (drawSession.tangentArcMode && drawSession.tangentDir) {
        const arc = computeTangentArc(p0, drawSession.tangentDir, cur, doc.activeLayer);
        if (arc) {
          pe.push(arc);
          label = { pos: cur, text: `切弧 R=${arc.r.toFixed(2)}` };
        }
      } else {
        pe.push({
          id: '__prev__',
          type: 'line',
          layer: doc.activeLayer,
          construction: activeTool === 'centerline',
          x1: p0.x,
          y1: p0.y,
          x2: cur.x,
          y2: cur.y,
        });
        const l = dist(p0, cur);
        const deg = (Math.atan2(cur.y - p0.y, cur.x - p0.x) * 180) / Math.PI;
        label = {
          pos: cur,
          text: typedInput ? `L = ${typedInput}↵` : `L=${l.toFixed(2)}  ∠${deg.toFixed(1)}°`,
        };
      }
    } else if ((activeTool === 'rect' || activeTool === 'centerRect') && drawSession.points.length === 1) {
      const p0 = drawSession.points[0];
      const bundle = createRectangleBundle(p0, cur, doc.activeLayer, activeTool === 'centerRect');
      pe.push(...bundle.entities);
      const w = activeTool === 'centerRect' ? Math.abs(cur.x - p0.x) * 2 : Math.abs(cur.x - p0.x);
      const h = activeTool === 'centerRect' ? Math.abs(cur.y - p0.y) * 2 : Math.abs(cur.y - p0.y);
      label = { pos: cur, text: `${w.toFixed(2)} × ${h.toFixed(2)}` };
    } else if (activeTool === 'circle' && drawSession.points.length === 1) {
      const c = drawSession.points[0];
      const r = dist(c, cur);
      if (r > 0.1) {
        pe.push({ id: '__prev__', type: 'circle', layer: doc.activeLayer, cx: c.x, cy: c.y, r });
        label = {
          pos: cur,
          text: typedInput ? `R = ${typedInput}↵` : `R=${r.toFixed(2)}  Ø${(r * 2).toFixed(2)}`,
        };
      }
    } else if (activeTool === 'arcCenter') {
      if (drawSession.points.length === 1) {
        const c = drawSession.points[0];
        const r = dist(c, cur);
        if (r > 0.1) {
          pe.push({ id: '__prev__', type: 'circle', layer: doc.activeLayer, construction: true, cx: c.x, cy: c.y, r });
          label = { pos: cur, text: `圆弧半径 R=${r.toFixed(2)} (点击起点)` };
        }
      } else if (drawSession.points.length === 2) {
        const [c, pStart] = drawSession.points;
        const r = dist(c, pStart);
        if (r > 0.1) {
          const startAngle = normalizeAngle(Math.atan2(pStart.y - c.y, pStart.x - c.x));
          const endAngle = normalizeAngle(Math.atan2(cur.y - c.y, cur.x - c.x));
          pe.push({ id: '__prev__', type: 'arc', layer: doc.activeLayer, cx: c.x, cy: c.y, r, startAngle, endAngle });
          const sweepDeg = (normalizeAngle(endAngle - startAngle) * 180) / Math.PI;
          label = { pos: cur, text: `R=${r.toFixed(2)}  扫角 ${sweepDeg.toFixed(1)}°` };
        }
      }
    } else if (activeTool === 'spline' && drawSession.points.length >= 1) {
      pe.push({ id: '__prev__', type: 'spline', layer: doc.activeLayer, points: [...drawSession.points, cur] });
      label = { pos: cur, text: `样条 (${drawSession.points.length + 1}点，右键/回车完成)` };
    } else if (activeTool === 'scale' && drawSession.points.length === 1 && selectedIds.size > 0) {
      const c = drawSession.points[0];
      const factor = Math.max(0.05, dist(c, cur) / 50);
      const preview = scaleSelectedEntities(doc.entities, [], Array.from(selectedIds), c, factor, true);
      pe.push(...preview.entities.slice(doc.entities.length));
      pe.push({ id: '__prev_vec__', type: 'line', layer: '中心线', construction: true, x1: c.x, y1: c.y, x2: cur.x, y2: cur.y });
      label = { pos: cur, text: typedInput ? `缩放 ×${typedInput}↵` : `缩放 ×${factor.toFixed(2)} (可直接输倍率回车)` };
    } else if (activeTool === 'measure' && drawSession.points.length === 1) {
      const p0 = drawSession.points[0];
      const d = dist(p0, cur);
      pe.push({ id: '__prev__', type: 'line', layer: '尺寸标注', construction: true, x1: p0.x, y1: p0.y, x2: cur.x, y2: cur.y });
      label = { pos: cur, text: `L=${d.toFixed(2)}  ΔX=${Math.abs(cur.x - p0.x).toFixed(2)}  ΔY=${Math.abs(cur.y - p0.y).toFixed(2)}` };
    } else if (activeTool === 'arc3pt') {
      if (drawSession.points.length === 1) {
        const p0 = drawSession.points[0];
        pe.push({ id: '__prev__', type: 'line', layer: doc.activeLayer, construction: true, x1: p0.x, y1: p0.y, x2: cur.x, y2: cur.y });
      } else if (drawSession.points.length === 2) {
        const [p1, p2] = drawSession.points;
        const c = circleFrom3Points(p1, p2, cur);
        if (c) {
          const arc = make3PtArc(p1, p2, cur, c, doc.activeLayer);
          pe.push(arc);
          label = { pos: cur, text: `R=${c.r.toFixed(2)}` };
        }
      }
    } else if (activeTool === 'slot' && drawSession.points.length === 1) {
      const p0 = drawSession.points[0];
      const bundle = createSlotBundle(p0, cur, toolParams.slotRadius, doc.activeLayer);
      pe.push(...bundle.entities);
      label = { pos: cur, text: `槽长=${dist(p0, cur).toFixed(2)}  R=${toolParams.slotRadius}` };
    } else if (activeTool === 'polygon' && drawSession.points.length === 1) {
      const p0 = drawSession.points[0];
      const bundle = createPolygonBundle(p0, cur, toolParams.polygonSides, doc.activeLayer);
      pe.push(...bundle.entities);
      label = { pos: cur, text: `${toolParams.polygonSides}边形  R=${dist(p0, cur).toFixed(2)}` };
    } else if ((activeTool === 'move' || activeTool === 'copy') && drawSession.points.length === 1 && selectedIds.size > 0) {
      const p0 = drawSession.points[0];
      const dx = cur.x - p0.x;
      const dy = cur.y - p0.y;
      const preview = translateEntities(doc.entities, [], Array.from(selectedIds), dx, dy, true);
      pe.push(...preview.entities.slice(doc.entities.length));
      pe.push({ id: '__prev_vec__', type: 'line', layer: '中心线', construction: true, x1: p0.x, y1: p0.y, x2: cur.x, y2: cur.y });
      label = { pos: cur, text: `${activeTool === 'copy' ? '复制' : '移动'} ΔX=${dx.toFixed(1)} ΔY=${dy.toFixed(1)}` };
    } else if (activeTool === 'rotate') {
      if (selectedIds.size === 0) {
        label = { pos: cur, text: '请先框选要旋转的图形' };
      } else if (drawSession.points.length === 0) {
        label = { pos: cur, text: `已选 ${selectedIds.size} 个图元：点选第 1 个点（旋转基点）` };
      } else if (drawSession.points.length === 1) {
        const p1 = drawSession.points[0];
        pe.push({ id: '__prev_ref__', type: 'line', layer: '中心线', construction: true, x1: p1.x, y1: p1.y, x2: cur.x, y2: cur.y });
        label = { pos: cur, text: typedInput ? `旋转 ${typedInput}°↵` : '点选第 2 个点（确定旋转参考线）' };
      } else if (drawSession.points.length >= 2) {
        const p1 = drawSession.points[0];
        const p2 = drawSession.points[1];
        const { deltaDeg, snappedTarget, orthoLabel } = compute2PtRotate(p1, p2, cur);
        const preview = rotateSelectedEntities(doc.entities, [], Array.from(selectedIds), p1, deltaDeg, true);
        pe.push(...preview.entities.slice(doc.entities.length));
        // Original reference line (P1 -> P2) & target direction line (P1 -> snappedTarget)
        pe.push({ id: '__prev_ref__', type: 'line', layer: '中心线', construction: true, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        pe.push({ id: '__prev_vec__', type: 'line', layer: '尺寸标注', construction: true, x1: p1.x, y1: p1.y, x2: snappedTarget.x, y2: snappedTarget.y });
        label = {
          pos: cur,
          text: typedInput
            ? `旋转 ${typedInput}°↵`
            : `沿参考线旋转 ${deltaDeg.toFixed(1)}°${orthoLabel ? ` [${orthoLabel}]` : ''} (点击确定或输角度回车)`,
        };
      }
    } else if (activeTool === 'mirror') {
      const axisId =
        pendingMirror?.axisLineId ||
        (selectedIds.size > 0 && hoveredId && doc.entities.find((x) => x.id === hoveredId)?.type === 'line'
          ? hoveredId
          : null);
      const srcIds = pendingMirror ? pendingMirror.sourceIds : Array.from(selectedIds);
      if (axisId && srcIds.length > 0) {
        const preview = mirrorEntities(doc.entities, [], srcIds, axisId, true);
        if (preview.changed) {
          pe.push(...preview.entities.slice(doc.entities.length));
        }
        const axisEnt = doc.entities.find((x) => x.id === axisId);
        if (axisEnt && axisEnt.type === 'line') {
          pe.push({ ...axisEnt, id: '__prev_mirror_axis__', construction: true });
        }
        if (!pendingMirror) {
          label = { pos: cur, text: '点击该中心线锁定镜像预览' };
        }
      } else if (selectedIds.size === 0) {
        label = { pos: cur, text: '请先框选要镜像的图形' };
      } else {
        label = { pos: cur, text: `已选 ${selectedIds.size} 个图元：请点击中心线/直线预览镜像` };
      }
    } else if (activeTool === 'dimension') {
      const ptRefs = drawSession.dimPointRefs || [];
      const ids = drawSession.dimPickedIds || [];

      if (ptRefs.length === 1) {
        const p1 = resolvePointRef(doc.entities, ptRefs[0]);
        if (p1) {
          pe.push({ id: '__prev__', type: 'line', layer: '尺寸标注', construction: true, x1: p1.x, y1: p1.y, x2: cur.x, y2: cur.y });
          label = {
            pos: cur,
            text:
              snap?.kind === 'perpendicular'
                ? `⊥ 垂足距离 = ${dist(p1, cur).toFixed(2)} mm（点击锁定）`
                : '移向边线自动吸附垂足，或点第二个点',
          };
        }
      } else if (ptRefs.length === 2) {
        const p1 = resolvePointRef(doc.entities, ptRefs[0]);
        const p2 = resolvePointRef(doc.entities, ptRefs[1]);
        if (p1 && p2) {
          const inferred = inferLinearDimOrientation(p1, p2, cur);
          const dimKind = drawSession.dimLockedKind || inferred.dimKind;
          const value =
            dimKind === 'horizontal'
              ? Math.abs(p2.x - p1.x)
              : dimKind === 'vertical'
                ? Math.abs(p2.y - p1.y)
                : dist(p1, p2);
          pDim = {
            id: '__prev_dim__',
            type: 'dimension',
            layer: '尺寸标注',
            dimKind,
            entityIds: Array.from(new Set([ptRefs[0].entityId, ptRefs[1].entityId])),
            pointRefs: [ptRefs[0], ptRefs[1]],
            value,
            driving: true,
            offsetX: cur.x,
            offsetY: cur.y,
          };
        }
      } else if (ids.length === 1) {
        const e1 = doc.entities.find((x) => x.id === ids[0]);
        if (e1?.type === 'line') {
          const p1 = { x: e1.x1, y: e1.y1 };
          const p2 = { x: e1.x2, y: e1.y2 };
          const { dimKind, value } = inferLinearDimOrientation(p1, p2, cur);
          pDim = {
            id: '__prev_dim__',
            type: 'dimension',
            layer: '尺寸标注',
            dimKind,
            entityIds: [e1.id],
            value,
            driving: true,
            offsetX: cur.x,
            offsetY: cur.y,
          };
        } else if (e1?.type === 'circle' || e1?.type === 'arc') {
          const isCircle = e1.type === 'circle';
          pDim = {
            id: '__prev_dim__',
            type: 'dimension',
            layer: '尺寸标注',
            dimKind: isCircle ? 'diameter' : 'radius',
            entityIds: [e1.id],
            value: isCircle ? e1.r * 2 : e1.r,
            driving: true,
            offsetX: cur.x,
            offsetY: cur.y,
          };
        }
      } else if (ids.length === 2) {
        const l1 = doc.entities.find((x) => x.id === ids[0]) as LineEntity | undefined;
        const l2 = doc.entities.find((x) => x.id === ids[1]) as LineEntity | undefined;
        if (l1?.type === 'line' && l2?.type === 'line') {
          const dx1 = l1.x2 - l1.x1, dy1 = l1.y2 - l1.y1;
          const dx2 = l2.x2 - l2.x1, dy2 = l2.y2 - l2.y1;
          const lA = Math.max(1e-5, Math.hypot(dx1, dy1));
          const lB = Math.max(1e-5, Math.hypot(dx2, dy2));
          const cosA = Math.max(-1, Math.min(1, (dx1 * dx2 + dy1 * dy2) / (lA * lB)));
          const deg = (Math.acos(cosA) * 180) / Math.PI;
          if (deg < 0.5 || Math.abs(deg - 180) < 0.5) {
            const perpDist = Math.abs((l2.x1 - l1.x1) * dy1 - (l2.y1 - l1.y1) * dx1) / lA;
            pDim = {
              id: '__prev_dim__',
              type: 'dimension',
              layer: '尺寸标注',
              dimKind: 'aligned',
              entityIds: [l1.id, l2.id],
              pointRefs: [
                { entityId: l1.id, kind: 'start' },
                { entityId: l2.id, kind: 'start' },
              ],
              value: perpDist,
              driving: true,
              offsetX: cur.x,
              offsetY: cur.y,
            };
          } else {
            const sec = computeAngleDimSector(l1, l2, cur);
            pDim = {
              id: '__prev_dim__',
              type: 'dimension',
              layer: '尺寸标注',
              dimKind: 'angle',
              entityIds: [l1.id, l2.id],
              value: sec ? sec.sweepDeg : deg,
              driving: true,
              offsetX: cur.x,
              offsetY: cur.y,
            };
          }
        }
      }
    }

    return { previewEntities: pe, previewDimension: pDim, previewLabel: label };
  }, [activeTool, drawSession, snap, doc.entities, doc.activeLayer, toolParams, typedInput, pendingMirror, hoveredId, selectedIds]);

  // Render canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.width * dpr);
    canvas.height = Math.round(size.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    renderViewport(ctx, {
      doc,
      view,
      width: size.width,
      height: size.height,
      selectedIds,
      selectedPoints,
      hoveredId,
      entityStates,
      conflictingConstraintIds,
      showGrid,
      showRelations,
      showShadedContours,
      colorByStatus,
      snap,
      previewEntities,
      previewDimension,
      previewLabel,
      boxSelect,
      printBox,
      measureSegment,
      gestureWheel,
      trimTrail,
    });
  }, [
    doc,
    view,
    size,
    selectedIds,
    selectedPoints,
    hoveredId,
    entityStates,
    conflictingConstraintIds,
    showGrid,
    showRelations,
    showShadedContours,
    colorByStatus,
    snap,
    previewEntities,
    previewDimension,
    previewLabel,
    boxSelect,
    printBox,
    measureSegment,
    gestureWheel,
    trimTrail,
  ]);

  function getScreenPos(e: React.MouseEvent): Vec2 {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function pickEntityAt(worldPos: Vec2, tolWorld: number): CadEntity | null {
    const hiddenLayers = new Set(doc.layers.filter((l) => !l.visible).map((l) => l.name));
    let best: { e: CadEntity; d: number } | null = null;
    const wx = worldPos.x;
    const wy = worldPos.y;
    for (const e of doc.entities) {
      if (hiddenLayers.has(e.layer)) continue;
      const hitTol = e.type === 'dimension' ? tolWorld * 2.2 : tolWorld;
      // Fast AABB pre-reject before expensive distance math
      if (e.type === 'line') {
        if (
          wx < Math.min(e.x1, e.x2) - hitTol ||
          wx > Math.max(e.x1, e.x2) + hitTol ||
          wy < Math.min(e.y1, e.y2) - hitTol ||
          wy > Math.max(e.y1, e.y2) + hitTol
        ) {
          continue;
        }
      } else if (e.type === 'circle' || e.type === 'arc') {
        const rTol = e.r + hitTol;
        if (Math.abs(wx - e.cx) > rTol || Math.abs(wy - e.cy) > rTol) continue;
      } else if (e.type === 'point') {
        if (Math.abs(wx - e.x) > hitTol || Math.abs(wy - e.y) > hitTol) continue;
      }
      const d = distToEntity(worldPos, e).distance;
      if (d <= hitTol && (!best || d < best.d)) {
        best = { e, d };
      }
    }
    return best ? best.e : null;
  }

  function handleMouseDown(e: React.MouseEvent) {
    const sp = getScreenPos(e);
    const wp = screenToWorld(sp, view);
    const tolWorld = 12 / view.zoom;

    // Middle mouse button or Alt+Left: Pan (Double-click Middle Button = Zoom Fit, just like AutoCAD/SW!)
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      if (e.button === 1) {
        const nowMid = Date.now();
        if (nowMid - lastMidClickTimeRef.current < 340) {
          lastMidClickTimeRef.current = 0;
          onFitView();
          return;
        }
        lastMidClickTimeRef.current = nowMid;
      }
      isPanningRef.current = true;
      panStartRef.current = { sx: sp.x, sy: sp.y, ox: view.offsetX, oy: view.offsetY };
      return;
    }

    // Right click: start tracking for SOLIDWORKS Mouse Gesture (drag >= 18px) vs short right-click cancel/finish
    if (e.button === 2) {
      e.preventDefault();
      rmbStartRef.current = sp;
      rmbGestureActiveRef.current = false;
      return;
    }

    if (e.button !== 0) return;

    const now = Date.now();
    const isDoubleClick = now - lastClickTimeRef.current < 320;
    lastClickTimeRef.current = now;

    const dimFromPt =
      activeTool === 'dimension' && drawSession.dimPointRefs?.length === 1
        ? resolvePointRef(doc.entities, drawSession.dimPointRefs[0]) || undefined
        : undefined;
    const curSnap = computeSnap({
      worldCursor: wp,
      toleranceWorld: tolWorld,
      entities: doc.entities,
      layers: doc.layers,
      fromPoint: dimFromPt || drawSession.points[drawSession.points.length - 1],
      gridSnap,
    });
    const pt = curSnap.point;

    // 0. PRINT WINDOW BOX SELECTION
    if (activeTool === 'printWindow') {
      setPrintBox({ start: sp, end: sp });
      return;
    }

    // 1. SELECT TOOL
    if (activeTool === 'select') {
      const hit = pickEntityAt(wp, tolWorld);
      if (hit && hit.type === 'dimension') {
        if (isDoubleClick) {
          onEditDimension(hit, sp);
          return;
        }
        onSelectChange(new Set([hit.id]));
        onSelectPointsChange([]);
        labelDragRef.current = { entityId: hit.id, moved: false, startScreen: sp };
        return;
      }
      if (hit && hit.type === 'text') {
        if (isDoubleClick) {
          onEditText(hit, sp);
          return;
        }
        onSelectChange(new Set([hit.id]));
        onSelectPointsChange([]);
        labelDragRef.current = { entityId: hit.id, moved: false, startScreen: sp };
        return;
      }
      // Shift/Ctrl + Click on origin/endpoint/center/point selects exact PointRefs for Coincident / Alignment relations!
      if (
        (e.shiftKey || e.ctrlKey) &&
        curSnap.pointRef &&
        (curSnap.kind === 'origin' || curSnap.kind === 'endpoint' || curSnap.kind === 'center' || curSnap.kind === 'midpoint')
      ) {
        const ref = curSnap.pointRef;
        const exists = selectedPoints.some((p) => p.entityId === ref.entityId && p.kind === ref.kind);
        const nextPts = exists
          ? selectedPoints.filter((p) => !(p.entityId === ref.entityId && p.kind === ref.kind))
          : [...selectedPoints, ref];
        onSelectPointsChange(nextPts);
        return;
      }
      // Single click on Origin selects the Origin point cleanly (without dragging)
      if (curSnap.kind === 'origin' && curSnap.pointRef) {
        onSelectChange(new Set());
        onSelectPointsChange([curSnap.pointRef]);
        return;
      }
      // Check if grabbing an endpoint/center/point handle for live parametric drag
      if (curSnap.pointRef && (curSnap.kind === 'endpoint' || curSnap.kind === 'center')) {
        dragRef.current = { pointRef: curSnap.pointRef, startWorld: pt };
        onSelectChange(new Set([curSnap.pointRef.entityId]));
        onSelectPointsChange([curSnap.pointRef]);
        return;
      }
      if (hit) {
        if (e.shiftKey || e.ctrlKey) {
          const next = new Set(selectedIds);
          if (next.has(hit.id)) next.delete(hit.id);
          else next.add(hit.id);
          onSelectChange(next);
        } else {
          onSelectChange(new Set([hit.id]));
          onSelectPointsChange(hit.type === 'point' ? [{ entityId: hit.id, kind: 'point' }] : []);
        }
      } else {
        if (!e.shiftKey) {
          onSelectChange(new Set());
          onSelectPointsChange([]);
        }
        setBoxSelect({ start: sp, end: sp });
      }
      return;
    }

    // 2. POWER TRIM (swipe to trim)
    if (activeTool === 'trim') {
      isTrimmingRef.current = true;
      lastTrimPtRef.current = wp;
      setTrimTrail([wp]);
      const res = powerTrimAtSegment(doc.entities, doc.constraints, wp, wp, tolWorld);
      if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
      return;
    }

    // 3. EXTEND
    if (activeTool === 'extend') {
      const hit = pickEntityAt(wp, tolWorld);
      if (hit) {
        const res = extendLineEntity(doc.entities, doc.constraints, hit.id, wp);
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
      }
      return;
    }

    // 4. FILLET / CHAMFER (click 2 lines)
    if (activeTool === 'fillet' || activeTool === 'chamfer') {
      const hit = pickEntityAt(wp, tolWorld);
      if (!hit || hit.type !== 'line') return;
      if (!drawSession.firstEntityId) {
        setDrawSession({ points: [], pointRefs: [], firstEntityId: hit.id });
        onSelectChange(new Set([hit.id]));
      } else if (drawSession.firstEntityId !== hit.id) {
        const res =
          activeTool === 'fillet'
            ? filletTwoLines(doc.entities, doc.constraints, drawSession.firstEntityId, hit.id, toolParams.filletRadius)
            : chamferTwoLines(doc.entities, doc.constraints, drawSession.firstEntityId, hit.id, toolParams.chamferD1, toolParams.chamferD2);
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        setDrawSession({ points: [], pointRefs: [] });
        onSelectChange(new Set());
      }
      return;
    }

    // 5. OFFSET
    if (activeTool === 'offset') {
      if (!drawSession.firstEntityId) {
        const hit = pickEntityAt(wp, tolWorld);
        if (hit && (hit.type === 'line' || hit.type === 'circle' || hit.type === 'arc')) {
          setDrawSession({ points: [], pointRefs: [], firstEntityId: hit.id });
          onSelectChange(new Set([hit.id]));
        }
      } else {
        const res = offsetEntity(
          doc.entities,
          doc.constraints,
          drawSession.firstEntityId,
          toolParams.offsetDistance,
          wp,
          toolParams.offsetBidirectional
        );
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        setDrawSession({ points: [], pointRefs: [] });
        onSelectChange(new Set());
      }
      return;
    }

    // 6. MIRROR (SOLIDWORKS flow: box-select entities -> pick axis line for LIVE PREVIEW -> click Confirm!)
    if (activeTool === 'mirror') {
      if (selectedIds.size === 0) {
        // Allow direct box-select or single click to pick entities to mirror
        const hit = pickEntityAt(wp, tolWorld);
        if (hit && hit.type !== 'dimension') {
          onSelectChange(new Set([hit.id]));
        } else {
          setBoxSelect({ start: sp, end: sp });
        }
        return;
      }
      const hit = pickEntityAt(wp, tolWorld);
      if (hit && hit.type === 'line') {
        const srcIds = Array.from(selectedIds).filter((id) => id !== hit.id);
        if (srcIds.length > 0) {
          setPendingMirror({
            sourceIds: srcIds,
            axisLineId: hit.id,
            copy: toolParams.mirrorCopy,
          });
        }
      } else {
        // Clicking empty space in mirror mode starts a new box selection of entities to mirror
        setPendingMirror(null);
        setBoxSelect({ start: sp, end: sp });
      }
      return;
    }

    // 6b. MOVE / COPY (click base point -> click target point)
    if (activeTool === 'move' || activeTool === 'copy') {
      if (selectedIds.size === 0) return;
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [] });
      } else {
        const p0 = drawSession.points[0];
        const res = translateEntities(doc.entities, doc.constraints, Array.from(selectedIds), pt.x - p0.x, pt.y - p0.y, activeTool === 'copy');
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        if (activeTool === 'move') {
          setDrawSession({ points: [], pointRefs: [] });
        }
      }
      return;
    }

    // 6c. ROTATE (2-point reference line rotation: pick P1 -> pick P2 to define reference line -> rotate along that line!)
    if (activeTool === 'rotate') {
      if (selectedIds.size === 0) {
        const hit = pickEntityAt(wp, tolWorld);
        if (hit && hit.type !== 'dimension') {
          onSelectChange(new Set([hit.id]));
        } else {
          setBoxSelect({ start: sp, end: sp });
        }
        return;
      }
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [] });
      } else if (drawSession.points.length === 1) {
        if (dist(drawSession.points[0], pt) < 1e-4) return;
        setDrawSession({ points: [drawSession.points[0], pt], pointRefs: [] });
      } else {
        const p1 = drawSession.points[0];
        const p2 = drawSession.points[1];
        const { deltaDeg } = compute2PtRotate(p1, p2, pt);
        const res = rotateSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), p1, deltaDeg, false);
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 6d. SCALE (click base point -> click factor or type factor + Enter)
    if (activeTool === 'scale') {
      if (selectedIds.size === 0) return;
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [] });
      } else {
        const c = drawSession.points[0];
        const factor = Math.max(0.05, dist(c, pt) / 50);
        const res = scaleSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), c, factor, false);
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 6e. MEASURE RULER (temporary measurement without modifying drawing)
    if (activeTool === 'measure') {
      const hit = pickEntityAt(wp, tolWorld);
      if (drawSession.points.length === 0 && !curSnap.pointRef && hit && (hit.type === 'circle' || hit.type === 'arc')) {
        const area = Math.PI * hit.r * hit.r;
        const circum = 2 * Math.PI * hit.r;
        setMeasureSegment(undefined);
        onMeasureResult({
          title: hit.type === 'circle' ? '圆测量结果' : '圆弧测量结果',
          lines: [
            `半径 R = ${hit.r.toFixed(3)} mm`,
            `直径 Ø = ${(hit.r * 2).toFixed(3)} mm`,
            `周长 = ${circum.toFixed(3)} mm`,
            `圆面积 = ${area.toFixed(2)} mm² (${(area / 100).toFixed(3)} cm²)`,
          ],
        });
        return;
      }
      if (drawSession.points.length === 0 && !curSnap.pointRef && !hit) {
        const visibleLayers = new Set(doc.layers.filter((l) => l.visible).map((l) => l.name));
        const contours = findClosedContours(doc.entities, visibleLayers);
        for (const c of contours) {
          if (c.kind === 'circle' && dist(wp, { x: c.cx, y: c.cy }) <= c.r) {
            const area = Math.PI * c.r * c.r;
            onMeasureResult({
              title: '封闭圆形区域测量',
              lines: [
                `面积 = ${area.toFixed(2)} mm² (${(area / 100).toFixed(3)} cm²)`,
                `周长 = ${(2 * Math.PI * c.r).toFixed(3)} mm`,
              ],
            });
            return;
          }
          if (c.kind === 'polygon' && pointInPolygon(wp, c.points)) {
            const { area, perimeter } = polygonAreaAndPerimeter(c.points);
            onMeasureResult({
              title: '封闭轮廓面积测量',
              lines: [
                `面积 = ${area.toFixed(2)} mm² (${(area / 100).toFixed(3)} cm²)`,
                `周长 = ${perimeter.toFixed(3)} mm`,
              ],
            });
            return;
          }
        }
      }
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [] });
        setMeasureSegment(undefined);
        onMeasureResult({ title: '测距中...', lines: [`起点: (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`, '请点击第二点'] });
      } else {
        const p0 = drawSession.points[0];
        const d = dist(p0, pt);
        const dx = Math.abs(pt.x - p0.x);
        const dy = Math.abs(pt.y - p0.y);
        const deg = (Math.atan2(pt.y - p0.y, pt.x - p0.x) * 180) / Math.PI;
        setMeasureSegment({ a: p0, b: pt });
        onMeasureResult({
          title: '两点测量结果',
          lines: [
            `直线距离 L = ${d.toFixed(3)} mm`,
            `水平距离 ΔX = ${dx.toFixed(3)} mm`,
            `竖直距离 ΔY = ${dy.toFixed(3)} mm`,
            `方向角 ∠ = ${deg.toFixed(2)}°`,
          ],
        });
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 7. SMART DIMENSION (Authentic SOLIDWORKS flow)
    // Mode 1 (2-Point Pull): Click endpoint/center 1 -> click endpoint/center 2 -> pull outward & click to place!
    // Mode 2 (Line/Arc/Circle): Click line -> pull outward & click to place, OR click 2nd line for Angle / Parallel Distance!
    if (activeTool === 'dimension') {
      const ptRefs = drawSession.dimPointRefs || [];
      const picked = drawSession.dimPickedIds || [];
      const hit = pickEntityAt(wp, tolWorld);
      const isPointSnap =
        curSnap.pointRef &&
        (curSnap.kind === 'origin' || curSnap.kind === 'endpoint' || curSnap.kind === 'center' || curSnap.kind === 'midpoint');

      // Case 1: Already picked 2 points -> click anywhere to place the pulled dimension at wp!
      if (ptRefs.length === 2) {
        const p1 = resolvePointRef(doc.entities, ptRefs[0]);
        const p2 = resolvePointRef(doc.entities, ptRefs[1]);
        if (p1 && p2) {
          const inferred = inferLinearDimOrientation(p1, p2, wp);
          const dimKind = drawSession.dimLockedKind || inferred.dimKind;
          const value =
            dimKind === 'horizontal'
              ? Math.abs(p2.x - p1.x)
              : dimKind === 'vertical'
                ? Math.abs(p2.y - p1.y)
                : dist(p1, p2);
          const dimId = genId('dim');
          const entIds = Array.from(new Set([ptRefs[0].entityId, ptRefs[1].entityId]));
          const dim: DimensionEntity = {
            id: dimId,
            type: 'dimension',
            layer: '尺寸标注',
            dimKind,
            entityIds: entIds,
            pointRefs: [ptRefs[0], ptRefs[1]],
            value,
            driving: true,
            offsetX: wp.x,
            offsetY: wp.y,
          };
          const conType =
            dimKind === 'horizontal' ? 'distanceX' : dimKind === 'vertical' ? 'distanceY' : 'distance';
          const con: Constraint = {
            id: genId('c'),
            type: conType,
            entityIds: entIds,
            pointRefs: [ptRefs[0], ptRefs[1]],
            value,
            dimensionId: dimId,
          };
          onCommitDoc([...doc.entities, dim], [...doc.constraints, con], '已放置智能尺寸');
          onEditDimension(dim, sp);
        }
        setDrawSession({ points: [], pointRefs: [] });
        onSelectChange(new Set());
        return;
      }

      // Case 2: Already picked 1 point (e.g. Circle Center!) -> pick 2nd point OR perpendicular edge line!
      if (ptRefs.length === 1) {
        const p1 = resolvePointRef(doc.entities, ptRefs[0]);
        if (p1) {
          // 2a. Snapped perpendicular foot on a line, OR directly clicked a line -> Center/Point to Edge perpendicular distance!
          const perpLine =
            curSnap.kind === 'perpendicular' && curSnap.entityId
              ? doc.entities.find((x): x is LineEntity => x.id === curSnap.entityId && x.type === 'line')
              : hit && hit.type === 'line'
                ? hit
                : undefined;
          if (perpLine && curSnap.kind !== 'endpoint' && curSnap.kind !== 'midpoint') {
            const isVertEdge = Math.abs(perpLine.x2 - perpLine.x1) < Math.abs(perpLine.y2 - perpLine.y1);
            const lockedKind: 'horizontal' | 'vertical' = isVertEdge ? 'horizontal' : 'vertical';
            setDrawSession({
              points: [],
              pointRefs: [],
              dimPointRefs: [ptRefs[0], { entityId: perpLine.id, kind: 'start' }],
              dimLockedKind: lockedKind,
            });
            onSelectChange(new Set([ptRefs[0].entityId, perpLine.id]));
            return;
          }
          // 2b. Snapped to another point / center / endpoint / midpoint
          if (isPointSnap && curSnap.pointRef) {
            const p2 = resolvePointRef(doc.entities, curSnap.pointRef);
            if (p2 && dist(p1, p2) > 1e-4) {
              setDrawSession({ points: [], pointRefs: [], dimPointRefs: [ptRefs[0], curSnap.pointRef] });
            }
          }
        }
        return;
      }

      // Case 3: Nothing picked yet -> check if clicking an endpoint/center first, otherwise pick entity
      if (picked.length === 0) {
        if (isPointSnap && curSnap.pointRef) {
          setDrawSession({ points: [], pointRefs: [], dimPointRefs: [curSnap.pointRef] });
          return;
        }
        if (!hit || hit.type === 'text' || hit.type === 'dimension') return;
        setDrawSession({ points: [], pointRefs: [], dimPickedIds: [hit.id] });
        onSelectChange(new Set([hit.id]));
        return;
      }

      // Case 4: One entity already picked
      if (picked.length === 1) {
        const e1 = doc.entities.find((x) => x.id === picked[0]);
        if (!e1) {
          setDrawSession({ points: [], pointRefs: [] });
          return;
        }
        // If first was a line and user clicks a SECOND line -> Angle (or parallel distance)!
        if (e1.type === 'line' && hit && hit.type === 'line' && hit.id !== e1.id) {
          setDrawSession({ points: [], pointRefs: [], dimPickedIds: [e1.id, hit.id] });
          onSelectChange(new Set([e1.id, hit.id]));
          return;
        }
        // If first was a line and user clicks a circle center -> Circle Center to Edge perpendicular distance!
        if (e1.type === 'line' && curSnap.kind === 'center' && curSnap.pointRef) {
          const isVertEdge = Math.abs(e1.x2 - e1.x1) < Math.abs(e1.y2 - e1.y1);
          setDrawSession({
            points: [],
            pointRefs: [],
            dimPointRefs: [{ entityId: e1.id, kind: 'start' }, curSnap.pointRef],
            dimLockedKind: isVertEdge ? 'horizontal' : 'vertical',
          });
          onSelectChange(new Set([e1.id, curSnap.pointRef.entityId]));
          return;
        }
        // Circle/Arc <-> Line -> Circle-edge (nearest quadrant) to Line clearance distance!
        const pairLine = e1.type === 'line' ? e1 : hit && hit.type === 'line' ? hit : null;
        const pairCir =
          e1.type === 'circle' || e1.type === 'arc'
            ? e1
            : hit && (hit.type === 'circle' || hit.type === 'arc')
              ? hit
              : null;
        if (pairLine && pairCir) {
          const isVertEdge = Math.abs(pairLine.x2 - pairLine.x1) < Math.abs(pairLine.y2 - pairLine.y1);
          const qKind = isVertEdge
            ? pairCir.cx <= (pairLine.x1 + pairLine.x2) * 0.5
              ? 'quadE'
              : 'quadW'
            : pairCir.cy <= (pairLine.y1 + pairLine.y2) * 0.5
              ? 'quadN'
              : 'quadS';
          const ref1: PointRef = { entityId: pairLine.id, kind: 'start' };
          const ref2: PointRef = { entityId: pairCir.id, kind: qKind };
          setDrawSession({ points: [], pointRefs: [], dimPointRefs: [ref1, ref2] });
          onSelectChange(new Set([pairLine.id, pairCir.id]));
          return;
        }
        // Otherwise place single-entity dimension at pulled cursor wp!
        const dimId = genId('dim');
        if (e1.type === 'circle' || e1.type === 'arc') {
          const isCircle = e1.type === 'circle';
          const val = isCircle ? e1.r * 2 : e1.r;
          const dim: DimensionEntity = {
            id: dimId,
            type: 'dimension',
            layer: '尺寸标注',
            dimKind: isCircle ? 'diameter' : 'radius',
            entityIds: [e1.id],
            value: val,
            driving: true,
            offsetX: wp.x,
            offsetY: wp.y,
          };
          const con: Constraint = {
            id: genId('c'),
            type: isCircle ? 'diameter' : 'radius',
            entityIds: [e1.id],
            value: val,
            dimensionId: dimId,
          };
          onCommitDoc([...doc.entities, dim], [...doc.constraints, con], '已添加智能尺寸');
          onEditDimension(dim, sp);
        } else if (e1.type === 'line') {
          const p1 = { x: e1.x1, y: e1.y1 };
          const p2 = { x: e1.x2, y: e1.y2 };
          const { dimKind, value } = inferLinearDimOrientation(p1, p2, wp);
          const dim: DimensionEntity = {
            id: dimId,
            type: 'dimension',
            layer: '尺寸标注',
            dimKind,
            entityIds: [e1.id],
            value,
            driving: true,
            offsetX: wp.x,
            offsetY: wp.y,
          };
          const conType =
            dimKind === 'horizontal' ? 'distanceX' : dimKind === 'vertical' ? 'distanceY' : 'length';
          const con: Constraint = {
            id: genId('c'),
            type: conType,
            entityIds: [e1.id],
            value,
            dimensionId: dimId,
          };
          onCommitDoc([...doc.entities, dim], [...doc.constraints, con], '已添加直线尺寸');
          onEditDimension(dim, sp);
        }
        setDrawSession({ points: [], pointRefs: [] });
        onSelectChange(new Set());
        return;
      }

      // Case 5: Two lines picked -> click to place Angle (or parallel distance) dimension!
      if (picked.length === 2) {
        const l1 = doc.entities.find((x) => x.id === picked[0]) as LineEntity | undefined;
        const l2 = doc.entities.find((x) => x.id === picked[1]) as LineEntity | undefined;
        if (l1?.type === 'line' && l2?.type === 'line') {
          const dx1 = l1.x2 - l1.x1, dy1 = l1.y2 - l1.y1;
          const dx2 = l2.x2 - l2.x1, dy2 = l2.y2 - l2.y1;
          const lA = Math.max(1e-5, Math.hypot(dx1, dy1));
          const lB = Math.max(1e-5, Math.hypot(dx2, dy2));
          const cosA = Math.max(-1, Math.min(1, (dx1 * dx2 + dy1 * dy2) / (lA * lB)));
          const deg = (Math.acos(cosA) * 180) / Math.PI;
          const dimId = genId('dim');

          if (deg < 0.5 || Math.abs(deg - 180) < 0.5) {
            const dVal = Math.abs((l2.x1 - l1.x1) * dy1 - (l2.y1 - l1.y1) * dx1) / lA;
            const dim: DimensionEntity = {
              id: dimId,
              type: 'dimension',
              layer: '尺寸标注',
              dimKind: 'aligned',
              entityIds: [l1.id, l2.id],
              pointRefs: [
                { entityId: l1.id, kind: 'start' },
                { entityId: l2.id, kind: 'start' },
              ],
              value: dVal,
              driving: true,
              offsetX: wp.x,
              offsetY: wp.y,
            };
            const con: Constraint = {
              id: genId('c'),
              type: 'distance',
              entityIds: [l1.id, l2.id],
              pointRefs: [
                { entityId: l1.id, kind: 'start' },
                { entityId: l2.id, kind: 'start' },
              ],
              value: dVal,
              dimensionId: dimId,
            };
            onCommitDoc([...doc.entities, dim], [...doc.constraints, con], '已添加平行间距尺寸');
            onEditDimension(dim, sp);
          } else {
            const sec = computeAngleDimSector(l1, l2, wp);
            const finalDeg = sec ? sec.sweepDeg : deg;
            const dim: DimensionEntity = {
              id: dimId,
              type: 'dimension',
              layer: '尺寸标注',
              dimKind: 'angle',
              entityIds: [l1.id, l2.id],
              value: finalDeg,
              driving: true,
              offsetX: wp.x,
              offsetY: wp.y,
            };
            const con: Constraint = {
              id: genId('c'),
              type: 'angle',
              entityIds: [l1.id, l2.id],
              value: finalDeg,
              angleSign: sec ? sec.angleSign : 1,
              dimensionId: dimId,
            };
            onCommitDoc([...doc.entities, dim], [...doc.constraints, con], '已添加角度智能尺寸');
            onEditDimension(dim, sp);
          }
        }
        setDrawSession({ points: [], pointRefs: [] });
        onSelectChange(new Set());
      }
      return;
    }

    // 8. POINT
    if (activeTool === 'point') {
      const pointEnt: CadEntity = {
        id: genId('pt'),
        type: 'point',
        layer: doc.activeLayer,
        x: pt.x,
        y: pt.y,
      };
      const nextConstraints = [...doc.constraints];
      if (curSnap.pointRef) {
        nextConstraints.push({
          id: genId('c'),
          type: 'coincident',
          entityIds: [pointEnt.id, curSnap.pointRef.entityId],
          pointRefs: [{ entityId: pointEnt.id, kind: 'point' }, curSnap.pointRef],
        });
      }
      onCommitDoc([...doc.entities, pointEnt], nextConstraints, '已放置草图点');
      return;
    }

    // 8b. TEXT
    if (activeTool === 'text') {
      const txt: CadEntity = {
        id: genId('txt'),
        type: 'text',
        layer: '文字说明',
        x: pt.x,
        y: pt.y,
        text: toolParams.textContent || '文字标注',
        height: toolParams.textHeight || 6,
        rotation: 0,
      };
      onCommitDoc([...doc.entities, txt], doc.constraints, '已放置文字');
      return;
    }

    // 9. LINE / CENTERLINE (with SW continuous chaining + deliberate auto-tangent arc transition)
    if (activeTool === 'line' || activeTool === 'centerline') {
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [curSnap.pointRef] });
        hasLeftAnchorRef.current = false;
        returnedToAnchorRef.current = false;
      } else {
        const p0 = drawSession.points[0];
        if (dist(p0, pt) < 1e-4) {
          setDrawSession({ points: [], pointRefs: [] });
          return;
        }

        if (drawSession.tangentArcMode && drawSession.tangentDir) {
          const arc = computeTangentArc(p0, drawSession.tangentDir, pt, doc.activeLayer);
          if (arc) {
            const nextConstraints = [...doc.constraints];
            if (drawSession.pointRefs[0]) {
              nextConstraints.push({
                id: genId('c'),
                type: 'tangent',
                entityIds: [drawSession.pointRefs[0].entityId, arc.id],
              });
            }
            onCommitDoc([...doc.entities, arc], nextConstraints, '已绘制相切圆弧');
            // Resume chaining in line mode from arc end
            setDrawSession({
              points: [pt],
              pointRefs: [{ entityId: arc.id, kind: 'end' }],
              tangentArcMode: false,
            });
            hasLeftAnchorRef.current = false;
            returnedToAnchorRef.current = false;
            return;
          }
        }

        const line: LineEntity = {
          id: genId('ln'),
          type: 'line',
          layer: activeTool === 'centerline' ? '中心线' : doc.activeLayer,
          construction: activeTool === 'centerline',
          x1: p0.x,
          y1: p0.y,
          x2: pt.x,
          y2: pt.y,
        };
        const nextConstraints = [...doc.constraints];
        if (drawSession.pointRefs[0]) {
          nextConstraints.push({
            id: genId('c'),
            type: 'coincident',
            entityIds: [drawSession.pointRefs[0].entityId, line.id],
            pointRefs: [drawSession.pointRefs[0], { entityId: line.id, kind: 'start' }],
          });
        }
        if (curSnap.pointRef) {
          nextConstraints.push({
            id: genId('c'),
            type: 'coincident',
            entityIds: [line.id, curSnap.pointRef.entityId],
            pointRefs: [{ entityId: line.id, kind: 'end' }, curSnap.pointRef],
          });
        }
        if (curSnap.inferredConstraint) {
          nextConstraints.push({ id: genId('c'), type: curSnap.inferredConstraint, entityIds: [line.id] });
        }

        onCommitDoc([...doc.entities, line], nextConstraints);

        // If closed onto an existing endpoint or double clicked, finish chain; else continue chaining
        if (curSnap.kind === 'endpoint' || isDoubleClick) {
          setDrawSession({ points: [], pointRefs: [] });
          hasLeftAnchorRef.current = false;
          returnedToAnchorRef.current = false;
        } else {
          const len = dist(p0, pt);
          setDrawSession({
            points: [pt],
            pointRefs: [{ entityId: line.id, kind: 'end' }],
            tangentArcMode: false,
            tangentDir: { x: (pt.x - p0.x) / len, y: (pt.y - p0.y) / len },
          });
          hasLeftAnchorRef.current = false;
          returnedToAnchorRef.current = false;
        }
      }
      return;
    }

    // 10. RECTANGLE / CENTER RECTANGLE
    if (activeTool === 'rect' || activeTool === 'centerRect') {
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [curSnap.pointRef] });
      } else {
        const p0 = drawSession.points[0];
        const bundle = createRectangleBundle(p0, pt, doc.activeLayer, activeTool === 'centerRect');
        onCommitDoc([...doc.entities, ...bundle.entities], [...doc.constraints, ...bundle.constraints], '已创建参数化矩形');
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 11. CIRCLE
    if (activeTool === 'circle') {
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [curSnap.pointRef] });
      } else {
        const c = drawSession.points[0];
        const r = dist(c, pt);
        if (r > 0.1) {
          const circle: CircleEntity = {
            id: genId('cir'),
            type: 'circle',
            layer: doc.activeLayer,
            cx: c.x,
            cy: c.y,
            r,
          };
          onCommitDoc([...doc.entities, circle], doc.constraints);
        }
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 12. 3-POINT ARC
    if (activeTool === 'arc3pt') {
      if (drawSession.points.length < 2) {
        setDrawSession({
          points: [...drawSession.points, pt],
          pointRefs: [...drawSession.pointRefs, curSnap.pointRef],
        });
      } else {
        const [p1, p2] = drawSession.points;
        const c = circleFrom3Points(p1, p2, pt);
        if (c) {
          const arc = make3PtArc(p1, p2, pt, c, doc.activeLayer);
          onCommitDoc([...doc.entities, arc], doc.constraints);
        }
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 12b. CENTER-START-END ARC
    if (activeTool === 'arcCenter') {
      if (drawSession.points.length < 2) {
        setDrawSession({ points: [...drawSession.points, pt], pointRefs: [] });
      } else {
        const [c, pStart] = drawSession.points;
        const r = dist(c, pStart);
        if (r > 0.1) {
          const startAngle = normalizeAngle(Math.atan2(pStart.y - c.y, pStart.x - c.x));
          const endAngle = normalizeAngle(Math.atan2(pt.y - c.y, pt.x - c.x));
          const arc: ArcEntity = {
            id: genId('arc'),
            type: 'arc',
            layer: doc.activeLayer,
            cx: c.x,
            cy: c.y,
            r,
            startAngle,
            endAngle,
          };
          onCommitDoc([...doc.entities, arc], doc.constraints, `已创建圆心弧 R=${r.toFixed(2)}`);
        }
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 12c. SPLINE (click points, double-click / right-click / Enter to finish)
    if (activeTool === 'spline') {
      if (isDoubleClick && drawSession.points.length >= 2) {
        const spEnt: CadEntity = {
          id: genId('sp'),
          type: 'spline',
          layer: doc.activeLayer,
          points: drawSession.points.slice(),
        };
        onCommitDoc([...doc.entities, spEnt], doc.constraints, '已创建样条曲线');
        setDrawSession({ points: [], pointRefs: [] });
      } else {
        setDrawSession({ points: [...drawSession.points, pt], pointRefs: [] });
      }
      return;
    }

    // 13. STRAIGHT SLOT
    if (activeTool === 'slot') {
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [curSnap.pointRef] });
      } else {
        const bundle = createSlotBundle(drawSession.points[0], pt, toolParams.slotRadius, doc.activeLayer);
        if (bundle.entities.length > 0) {
          onCommitDoc([...doc.entities, ...bundle.entities], [...doc.constraints, ...bundle.constraints], '已创建直槽口');
        }
        setDrawSession({ points: [], pointRefs: [] });
      }
      return;
    }

    // 14. POLYGON
    if (activeTool === 'polygon') {
      if (drawSession.points.length === 0) {
        setDrawSession({ points: [pt], pointRefs: [curSnap.pointRef] });
      } else {
        const bundle = createPolygonBundle(drawSession.points[0], pt, toolParams.polygonSides, doc.activeLayer);
        if (bundle.entities.length > 0) {
          onCommitDoc([...doc.entities, ...bundle.entities], [...doc.constraints, ...bundle.constraints], `已创建正${toolParams.polygonSides}边形`);
        }
        setDrawSession({ points: [], pointRefs: [] });
      }
    }
  }

  function handleMouseMove(e: React.MouseEvent) {
    const sp = getScreenPos(e);
    const wp = screenToWorld(sp, view);
    const tolWorld = 12 / view.zoom;

    // SOLIDWORKS Right-Click Mouse Gesture tracking
    if (rmbStartRef.current) {
      const dx = sp.x - rmbStartRef.current.x;
      const dy = sp.y - rmbStartRef.current.y;
      const d = Math.hypot(dx, dy);
      if (d >= 18) {
        rmbGestureActiveRef.current = true;
        let activeDir: 'up' | 'right' | 'down' | 'left' = 'right';
        if (Math.abs(dx) >= Math.abs(dy)) activeDir = dx >= 0 ? 'right' : 'left';
        else activeDir = dy >= 0 ? 'down' : 'up';
        setGestureWheel({ origin: rmbStartRef.current, current: sp, activeDir });
      } else if (rmbGestureActiveRef.current) {
        setGestureWheel({ origin: rmbStartRef.current, current: sp, activeDir: null });
      }
      return;
    }

    if (isPanningRef.current) {
      const dx = sp.x - panStartRef.current.sx;
      const dy = sp.y - panStartRef.current.sy;
      onViewChange({
        ...view,
        offsetX: panStartRef.current.ox + dx,
        offsetY: panStartRef.current.oy + dy,
      });
      return;
    }

    // Live dimension / text label dragging
    if (labelDragRef.current) {
      if (!labelDragRef.current.moved && Math.hypot(sp.x - labelDragRef.current.startScreen.x, sp.y - labelDragRef.current.startScreen.y) > 3) {
        labelDragRef.current.moved = true;
      }
      if (labelDragRef.current.moved) {
        onLiveMoveEntityPos(labelDragRef.current.entityId, wp);
      }
      return;
    }

    // Live parametric point dragging
    if (dragRef.current) {
      onLiveDrag({ pointRef: dragRef.current.pointRef, target: wp });
      return;
    }

    // Power Trim drag swipe
    if (isTrimmingRef.current && lastTrimPtRef.current) {
      const prev = lastTrimPtRef.current;
      if (dist(prev, wp) > tolWorld * 0.25) {
        setTrimTrail((t) => [...t.slice(-24), wp]);
        const res = powerTrimAtSegment(doc.entities, doc.constraints, prev, wp, tolWorld);
        if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
        lastTrimPtRef.current = wp;
      }
      return;
    }

    // Print window drag
    if (printBox) {
      setPrintBox({ ...printBox, end: sp });
      return;
    }

    // Box selection drag
    if (boxSelect) {
      setBoxSelect({ ...boxSelect, end: sp });
      return;
    }

    // Fast path for browsing/selecting on large engineering drawings (>250 entities): skip heavy snap computation
    if (activeTool === 'select' && doc.entities.length > 250) {
      const hit = pickEntityAt(wp, tolWorld);
      const nextHov = hit ? hit.id : null;
      if (nextHov !== hoveredId) setHoveredId(nextHov);
      return;
    }

    const dimFromPtMove =
      activeTool === 'dimension' && drawSession.dimPointRefs?.length === 1
        ? resolvePointRef(doc.entities, drawSession.dimPointRefs[0]) || undefined
        : undefined;
    const fromPoint = dimFromPtMove || drawSession.points[drawSession.points.length - 1];
    const nextSnap = computeSnap({
      worldCursor: wp,
      toleranceWorld: tolWorld,
      entities: doc.entities,
      layers: doc.layers,
      fromPoint,
      gridSnap,
    });
    setSnap(nextSnap);
    onCursorMove(nextSnap.point, nextSnap);

    // SOLIDWORKS Line -> Tangent Arc gesture: MUST first move away (>28px), then deliberately return (<8px) and leave (>16px)
    if (activeTool === 'line' && drawSession.points.length === 1 && drawSession.tangentDir) {
      const anchorScreen = worldToScreen(drawSession.points[0], view);
      const dPx = Math.hypot(sp.x - anchorScreen.x, sp.y - anchorScreen.y);
      if (!hasLeftAnchorRef.current) {
        if (dPx > 28) hasLeftAnchorRef.current = true;
      } else if (!returnedToAnchorRef.current) {
        if (dPx < 8) returnedToAnchorRef.current = true;
      } else if (dPx > 16) {
        returnedToAnchorRef.current = false;
        hasLeftAnchorRef.current = true;
        setDrawSession((s) => ({ ...s, tangentArcMode: !s.tangentArcMode }));
      }
    }

    // Hover highlight
    const hit = pickEntityAt(wp, tolWorld);
    setHoveredId(hit ? hit.id : null);
  }

  function handleMouseUp(e?: React.MouseEvent) {
    if (rmbStartRef.current && (!e || e.button === 2)) {
      const wasGesture = rmbGestureActiveRef.current;
      const activeDir = gestureWheel?.activeDir || null;
      rmbStartRef.current = null;
      rmbGestureActiveRef.current = false;
      setGestureWheel(undefined);

      if (wasGesture && activeDir) {
        const map: Record<'up' | 'right' | 'down' | 'left', ToolId> = {
          up: 'dimension',
          right: 'circle',
          down: 'rect',
          left: 'line',
        };
        onGestureSelectTool(map[activeDir]);
        return;
      }

      // Short right-click: finish spline if >= 2 points, or finish chain / cancel tool
      if (activeTool === 'spline' && drawSession.points.length >= 2) {
        const spEnt: CadEntity = {
          id: genId('sp'),
          type: 'spline',
          layer: doc.activeLayer,
          points: drawSession.points.slice(),
        };
        onCommitDoc([...doc.entities, spEnt], doc.constraints, '已创建样条曲线');
        setDrawSession({ points: [], pointRefs: [] });
        return;
      }
      if (
        drawSession.points.length > 0 ||
        drawSession.firstEntityId ||
        (drawSession.dimPickedIds && drawSession.dimPickedIds.length > 0) ||
        (drawSession.dimPointRefs && drawSession.dimPointRefs.length > 0)
      ) {
        setDrawSession({ points: [], pointRefs: [] });
        setTypedInput('');
        onSelectChange(new Set());
      } else if (activeTool !== 'select') {
        onCancelTool();
      }
      return;
    }
    if (isPanningRef.current) {
      isPanningRef.current = false;
      return;
    }
    if (labelDragRef.current) {
      const moved = labelDragRef.current.moved;
      labelDragRef.current = null;
      if (moved) onEndDrag();
      return;
    }
    if (dragRef.current) {
      dragRef.current = null;
      onEndDrag();
      return;
    }
    if (isTrimmingRef.current) {
      isTrimmingRef.current = false;
      lastTrimPtRef.current = null;
      setTrimTrail([]);
      return;
    }
    if (printBox) {
      const wStart = screenToWorld(printBox.start, view);
      const wEnd = screenToWorld(printBox.end, view);
      const dxPx = Math.abs(printBox.end.x - printBox.start.x);
      const dyPx = Math.abs(printBox.end.y - printBox.start.y);
      setPrintBox(undefined);
      if (dxPx > 8 && dyPx > 8) {
        onFinishPrintWindow({
          minX: Math.min(wStart.x, wEnd.x),
          minY: Math.min(wStart.y, wEnd.y),
          maxX: Math.max(wStart.x, wEnd.x),
          maxY: Math.max(wStart.y, wEnd.y),
        });
      }
      return;
    }
    if (boxSelect) {
      const wStart = screenToWorld(boxSelect.start, view);
      const wEnd = screenToWorld(boxSelect.end, view);
      const crossing = boxSelect.end.x < boxSelect.start.x;
      const minX = Math.min(wStart.x, wEnd.x);
      const maxX = Math.max(wStart.x, wEnd.x);
      const minY = Math.min(wStart.y, wEnd.y);
      const maxY = Math.max(wStart.y, wEnd.y);
      if (Math.hypot(boxSelect.end.x - boxSelect.start.x, boxSelect.end.y - boxSelect.start.y) > 4) {
        const hiddenLayers = new Set(doc.layers.filter((l) => !l.visible).map((l) => l.name));
        const next = new Set<string>();
        for (const ent of doc.entities) {
          if (hiddenLayers.has(ent.layer)) continue;
          if (entityInBox(ent, minX, minY, maxX, maxY, crossing)) next.add(ent.id);
        }
        onSelectChange(next);
      }
      setBoxSelect(undefined);
    }
  }

  function handleWheel(e: React.WheelEvent) {
    e.preventDefault();
    const sp = getScreenPos(e);
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZoom = Math.max(0.05, Math.min(200, view.zoom * factor));
    const wx = (sp.x - view.offsetX) / view.zoom;
    const wy = (view.offsetY - sp.y) / view.zoom;
    onViewChange({
      zoom: nextZoom,
      offsetX: sp.x - wx * nextZoom,
      offsetY: sp.y + wy * nextZoom,
    });
  }

  const cursorClass =
    activeTool === 'select'
      ? 'cursor-default'
      : activeTool === 'trim'
        ? 'cursor-cell'
        : 'cursor-crosshair';

  return (
    <div
      ref={containerRef}
      className={`viewport-container ${cursorClass}`}
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas
        ref={canvasRef}
        style={{ width: size.width, height: size.height, display: 'block' }}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onWheel={handleWheel}
      />

      {/* SOLIDWORKS-style Mirror Preview Confirmation Card */}
      {pendingMirror && (
        <div
          className="feat3d-floating-dialog"
          style={{ width: 280, top: 14, right: 14 }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="print-header">
            <div className="print-title">镜像预览 — 确认</div>
            <button className="icon-btn" onClick={() => setPendingMirror(null)}>✕</button>
          </div>
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="pm-hint">
              已框选 <b style={{ color: '#4ade80' }}>{pendingMirror.sourceIds.length} 个</b> 图元，已选定镜像中心线（画布虚线为预览效果）
            </div>
            <label className="pm-check">
              <input
                type="checkbox"
                checked={pendingMirror.copy}
                onChange={(e) => setPendingMirror({ ...pendingMirror, copy: e.target.checked })}
              />
              <span>复制（保留原图形）</span>
            </label>
          </div>
          <div className="print-footer">
            <button className="qbtn" onClick={() => setPendingMirror(null)}>重选轴线</button>
            <div className="print-footer-actions">
              <button
                className="qbtn"
                onClick={() => {
                  setPendingMirror(null);
                  onCancelTool();
                }}
              >
                取消
              </button>
              <button
                className="qbtn qbtn-primary"
                onClick={() => {
                  const res = mirrorEntities(
                    doc.entities,
                    doc.constraints,
                    pendingMirror.sourceIds,
                    pendingMirror.axisLineId,
                    pendingMirror.copy
                  );
                  if (res.changed) onCommitDoc(res.entities, res.constraints, res.message);
                  setPendingMirror(null);
                  onCancelTool();
                }}
              >
                ✓ 确定镜像
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function compute2PtRotate(
  p1: Vec2,
  p2: Vec2,
  cursor: Vec2
): { deltaDeg: number; snappedTarget: Vec2; orthoLabel: string | null } {
  const baseAng = Math.atan2(p2.y - p1.y, p2.x - p1.x);
  let targetAng = Math.atan2(cursor.y - p1.y, cursor.x - p1.x);
  const r = Math.max(10, dist(p1, cursor));

  // Snap target ray to exact Horizontal (0 / 180) or Vertical (90 / -90) within ±4° for effortless straightening!
  const orthoAngles: Array<{ ang: number; label: string }> = [
    { ang: 0, label: '水平' },
    { ang: Math.PI, label: '水平' },
    { ang: -Math.PI, label: '水平' },
    { ang: Math.PI / 2, label: '垂直' },
    { ang: -Math.PI / 2, label: '垂直' },
  ];
  const snapRad = (4 * Math.PI) / 180;
  let orthoLabel: string | null = null;
  for (const oa of orthoAngles) {
    if (Math.abs(targetAng - oa.ang) <= snapRad) {
      targetAng = oa.ang;
      orthoLabel = oa.label;
      break;
    }
  }
  const snappedTarget = {
    x: p1.x + r * Math.cos(targetAng),
    y: p1.y + r * Math.sin(targetAng),
  };
  let deltaDeg = ((targetAng - baseAng) * 180) / Math.PI;
  while (deltaDeg > 180) deltaDeg -= 360;
  while (deltaDeg <= -180) deltaDeg += 360;
  return { deltaDeg, snappedTarget, orthoLabel };
}

function inferLinearDimOrientation(
  p1: Vec2,
  p2: Vec2,
  cursor: Vec2
): { dimKind: 'horizontal' | 'vertical' | 'aligned'; value: number } {
  const dx = Math.abs(p2.x - p1.x);
  const dy = Math.abs(p2.y - p1.y);
  if (dy < 1e-3) return { dimKind: 'horizontal', value: dx };
  if (dx < 1e-3) return { dimKind: 'vertical', value: dy };

  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);

  const inXSpan = cursor.x >= minX && cursor.x <= maxX;
  const inYSpan = cursor.y >= minY && cursor.y <= maxY;

  if (inXSpan && !inYSpan) {
    return { dimKind: 'horizontal', value: dx };
  }
  if (inYSpan && !inXSpan) {
    return { dimKind: 'vertical', value: dy };
  }
  return { dimKind: 'aligned', value: Math.hypot(dx, dy) };
}

function make3PtArc(
  p1: Vec2,
  p2: Vec2,
  p3: Vec2,
  c: { cx: number; cy: number; r: number },
  layer: string
): ArcEntity {
  const a1 = normalizeAngle(Math.atan2(p1.y - c.cy, p1.x - c.cx));
  const a2 = normalizeAngle(Math.atan2(p2.y - c.cy, p2.x - c.cx));
  const a3 = normalizeAngle(Math.atan2(p3.y - c.cy, p3.x - c.cx));
  // Check whether p3 lies between p1 -> p2 CCW
  const sweep12 = normalizeAngle(a2 - a1);
  const sweep13 = normalizeAngle(a3 - a1);
  const ccw = sweep13 <= sweep12;
  return {
    id: genId('arc'),
    type: 'arc',
    layer,
    cx: c.cx,
    cy: c.cy,
    r: c.r,
    startAngle: ccw ? a1 : a2,
    endAngle: ccw ? a2 : a1,
  };
}

function computeTangentArc(start: Vec2, tangentDir: Vec2, end: Vec2, layer: string): ArcEntity | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const chordSq = dx * dx + dy * dy;
  if (chordSq < 1e-4) return null;
  // Normal to tangentDir
  const nx = -tangentDir.y;
  const ny = tangentDir.x;
  const denom = 2 * (dx * nx + dy * ny);
  if (Math.abs(denom) < 1e-4) return null;
  const t = chordSq / denom;
  const cx = start.x + nx * t;
  const cy = start.y + ny * t;
  const r = Math.abs(t);
  if (!Number.isFinite(r) || r < 0.2 || r > 50000) return null;

  const aStart = normalizeAngle(Math.atan2(start.y - cy, start.x - cx));
  const aEnd = normalizeAngle(Math.atan2(end.y - cy, end.x - cx));
  const ccw = t > 0;
  return {
    id: genId('arc'),
    type: 'arc',
    layer,
    cx,
    cy,
    r,
    startAngle: ccw ? aStart : aEnd,
    endAngle: ccw ? aEnd : aStart,
  };
}
