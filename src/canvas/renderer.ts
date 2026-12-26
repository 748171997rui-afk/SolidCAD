import {
  ArcEntity,
  CadDocument,
  CadEntity,
  Constraint,
  DimensionEntity,
  Layer,
  LineEntity,
  LineType,
  PointRef,
  SnapResult,
  SolveState,
  Vec2,
} from '../core/types';
import { angleSweepCCW, arcMidPoint, arcPoint, computeAngleDimSector, dist, getEntityPoint, resolvePointRef, sampleSplinePoints } from '../core/math';
import { ORIGIN_ID } from '../core/types';
import { findClosedContours } from '../core/contours';

export interface ViewTransform {
  offsetX: number; // screen px of world (0,0)
  offsetY: number; // screen px of world (0,0)
  zoom: number;    // px per world unit (mm)
}

export function worldToScreen(p: Vec2, view: ViewTransform): Vec2 {
  return {
    x: view.offsetX + p.x * view.zoom,
    y: view.offsetY - p.y * view.zoom,
  };
}

export function screenToWorld(p: Vec2, view: ViewTransform): Vec2 {
  return {
    x: (p.x - view.offsetX) / view.zoom,
    y: (view.offsetY - p.y) / view.zoom,
  };
}

export interface RenderState {
  doc: CadDocument;
  view: ViewTransform;
  width: number;
  height: number;
  selectedIds: Set<string>;
  selectedPoints?: PointRef[];
  hoveredId: string | null;
  entityStates: Record<string, SolveState>;
  conflictingConstraintIds: Set<string>;
  showGrid: boolean;
  showRelations: boolean;
  showShadedContours: boolean;
  colorByStatus: boolean;
  snap: SnapResult | null;
  previewEntities: CadEntity[];
  previewDimension?: DimensionEntity;
  previewLabel?: { pos: Vec2; text: string };
  boxSelect?: { start: Vec2; end: Vec2 }; // screen coords
  printBox?: { start: Vec2; end: Vec2 }; // screen coords for print window selection
  measureSegment?: { a: Vec2; b: Vec2 }; // world coords temporary ruler
  gestureWheel?: { origin: Vec2; current: Vec2; activeDir: 'up' | 'right' | 'down' | 'left' | null };
  trimTrail?: Vec2[]; // world coords
}

function getLineDash(lt: LineType | undefined, construction?: boolean): number[] {
  if (construction || lt === 'CENTER') return [14, 4, 3, 4];
  if (lt === 'DASHED') return [8, 5];
  if (lt === 'DASHDOT') return [10, 4, 2, 4];
  return [];
}

function resolveColor(
  e: CadEntity,
  layerMap: Map<string, Layer>,
  state: RenderState
): string {
  if (state.selectedIds.has(e.id)) return '#00e5ff';
  if (state.hoveredId === e.id) return '#ffd166';
  // Explicit custom entity color always takes priority (except over-defined conflict red)
  if (e.color) {
    if (state.colorByStatus && (state.entityStates[e.id] === 'over')) return '#ff5252';
    return e.color;
  }
  if (e.construction) return '#ff8b60';
  if (e.type === 'dimension') return '#7ee787';
  if (state.colorByStatus && (e.type === 'line' || e.type === 'circle' || e.type === 'arc' || e.type === 'point' || e.type === 'spline')) {
    const st = state.entityStates[e.id] || 'under';
    if (st === 'over') return '#ff5252';
    if (st === 'fully') return '#f0f6fc';
    return '#4da6ff'; // SOLIDWORKS Under-defined Blue
  }
  return layerMap.get(e.layer)?.color || '#e6edf3';
}

export function renderViewport(ctx: CanvasRenderingContext2D, state: RenderState) {
  const { width, height, view, doc } = state;

  // Background
  ctx.fillStyle = '#181c23';
  ctx.fillRect(0, 0, width, height);

  // Adaptive Grid
  if (state.showGrid) {
    drawGrid(ctx, width, height, view);
  }

  // Origin Triad (SOLIDWORKS style)
  drawOrigin(ctx, view);

  const layerMap = new Map<string, Layer>();
  for (const l of doc.layers) layerMap.set(l.name, l);

  const entityMap = new Map<string, CadEntity>();
  for (const e of doc.entities) entityMap.set(e.id, e);

  // SOLIDWORKS-style Shaded Closed Sketch Contours (auto-skipped on large >350-entity engineering drawings for 60FPS)
  if (state.showShadedContours && doc.entities.length <= 350) {
    const visibleLayers = new Set(doc.layers.filter((l) => l.visible).map((l) => l.name));
    const contours = findClosedContours(doc.entities, visibleLayers);
    if (contours.length > 0) {
      ctx.save();
      ctx.fillStyle = 'rgba(77, 166, 255, 0.11)';
      for (const c of contours) {
        ctx.beginPath();
        if (c.kind === 'circle') {
          const sc = worldToScreen({ x: c.cx, y: c.cy }, view);
          ctx.arc(sc.x, sc.y, Math.max(0.5, c.r * view.zoom), 0, Math.PI * 2);
        } else {
          const p0 = worldToScreen(c.points[0], view);
          ctx.moveTo(p0.x, p0.y);
          for (let i = 1; i < c.points.length; i++) {
            const pi = worldToScreen(c.points[i], view);
            ctx.lineTo(pi.x, pi.y);
          }
          ctx.closePath();
        }
        ctx.fill();
      }
      ctx.restore();
    }
  }

  // Viewport world-space frustum bounds for fast off-screen culling
  const padW = 24 / Math.max(1e-6, view.zoom);
  const viewMinX = -view.offsetX / view.zoom - padW;
  const viewMaxX = (width - view.offsetX) / view.zoom + padW;
  const viewMinY = (view.offsetY - height) / view.zoom - padW;
  const viewMaxY = view.offsetY / view.zoom + padW;
  const isLargeDrawing = doc.entities.length > 200;

  // Draw Document Entities
  for (const e of doc.entities) {
    const layer = layerMap.get(e.layer);
    if (layer && !layer.visible) continue;

    // Fast AABB viewport culling (massive speedup on 3,000~30,000 entity DWG/DXF drawings)
    if (e.type === 'line') {
      if (
        (e.x1 < viewMinX && e.x2 < viewMinX) ||
        (e.x1 > viewMaxX && e.x2 > viewMaxX) ||
        (e.y1 < viewMinY && e.y2 < viewMinY) ||
        (e.y1 > viewMaxY && e.y2 > viewMaxY)
      ) {
        continue;
      }
    } else if (e.type === 'circle' || e.type === 'arc') {
      if (e.cx + e.r < viewMinX || e.cx - e.r > viewMaxX || e.cy + e.r < viewMinY || e.cy - e.r > viewMaxY) {
        continue;
      }
    } else if (e.type === 'point' || e.type === 'text') {
      if (e.x < viewMinX || e.x > viewMaxX || e.y < viewMinY || e.y > viewMaxY) {
        continue;
      }
    }

    const color = resolveColor(e, layerMap, state);
    const isSel = state.selectedIds.has(e.id);
    const isHov = state.hoveredId === e.id;
    const baseWidth = isLargeDrawing
      ? 1.0
      : Math.min(2.2, Math.max(1.1, (layer?.lineWeight || 0.3) * 4.0));
    const strokeWidth = isSel ? Math.max(2.0, baseWidth + 1.0) : isHov ? Math.max(1.8, baseWidth + 0.7) : baseWidth;

    if (e.type === 'dimension') {
      drawDimension(ctx, e, entityMap, view, color, isSel || isHov);
    } else {
      drawGeometryEntity(ctx, e, view, color, strokeWidth, e.lineType || layer?.lineType);
    }

    // Draw endpoints for selected / hovered geometry
    if ((isSel || isHov) && (e.type === 'line' || e.type === 'arc' || e.type === 'circle' || e.type === 'spline')) {
      drawEntityHandles(ctx, e, view, isSel ? '#00e5ff' : '#ffd166');
    }
  }

  // Draw Preview Entities (rubber band)
  for (const pe of state.previewEntities) {
    drawGeometryEntity(ctx, pe, view, '#79c0ff', 1.6, pe.construction ? 'CENTER' : 'DASHED');
  }

  // Draw Live Pulling Smart Dimension Preview
  if (state.previewDimension) {
    drawDimension(ctx, state.previewDimension, entityMap, view, '#7ee787', true);
  }

  // Draw SOLIDWORKS Constraint Relation Badges
  if (state.showRelations) {
    drawConstraintBadges(ctx, doc.constraints, entityMap, view, state.conflictingConstraintIds);
  }

  // Draw Selected Points (for Coincident / Point-to-Point relations)
  if (state.selectedPoints && state.selectedPoints.length > 0) {
    ctx.save();
    for (const pr of state.selectedPoints) {
      const wp = resolvePointRef(doc.entities, pr);
      if (!wp) continue;
      const sp = worldToScreen(wp, view);
      ctx.fillStyle = 'rgba(235, 47, 150, 0.35)';
      ctx.strokeStyle = '#ff85c0';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  // Draw Snap Inference Guides & Marker
  if (state.snap) {
    drawSnapFeedback(ctx, state.snap, view);
  }

  // Draw Preview Callout Label
  if (state.previewLabel) {
    const sp = worldToScreen(state.previewLabel.pos, view);
    drawPillLabel(ctx, sp.x + 14, sp.y - 18, state.previewLabel.text, '#1f2937', '#fbbf24', '#fef3c7');
  }

  // Draw Power Trim Trail
  if (state.trimTrail && state.trimTrail.length > 1) {
    ctx.save();
    ctx.strokeStyle = '#ff6b6b';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = '#ff6b6b';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    const s0 = worldToScreen(state.trimTrail[0], view);
    ctx.moveTo(s0.x, s0.y);
    for (let i = 1; i < state.trimTrail.length; i++) {
      const si = worldToScreen(state.trimTrail[i], view);
      ctx.lineTo(si.x, si.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Draw Box Select (Left->Right = Window Blue, Right->Left = Crossing Green)
  if (state.boxSelect) {
    const { start, end } = state.boxSelect;
    const crossing = end.x < start.x;
    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    const w = Math.abs(end.x - start.x);
    const h = Math.abs(end.y - start.y);
    ctx.save();
    ctx.fillStyle = crossing ? 'rgba(82, 196, 26, 0.14)' : 'rgba(64, 150, 255, 0.15)';
    ctx.strokeStyle = crossing ? '#52c41a' : '#4096ff';
    ctx.lineWidth = 1.2;
    if (crossing) ctx.setLineDash([6, 4]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  // Draw Print Window Selection Box (Amber dashed box with live mm size)
  if (state.printBox) {
    const { start, end } = state.printBox;
    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    const w = Math.abs(end.x - start.x);
    const h = Math.abs(end.y - start.y);
    const wStart = screenToWorld(start, view);
    const wEnd = screenToWorld(end, view);
    const mmW = Math.abs(wEnd.x - wStart.x);
    const mmH = Math.abs(wEnd.y - wStart.y);
    ctx.save();
    ctx.fillStyle = 'rgba(251, 191, 36, 0.14)';
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 1.8;
    ctx.setLineDash([8, 4]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
    drawPillLabel(
      ctx,
      end.x + 10,
      end.y - 16,
      `打印范围: ${mmW.toFixed(1)} × ${mmH.toFixed(1)} mm`,
      '#292524',
      '#fbbf24',
      '#fef3c7'
    );
  }

  // Draw Temporary Measure Ruler Line
  if (state.measureSegment) {
    const sa = worldToScreen(state.measureSegment.a, view);
    const sb = worldToScreen(state.measureSegment.b, view);
    ctx.save();
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(sa.x, sa.y);
    ctx.lineTo(sb.x, sb.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#fbbf24';
    for (const pt of [sa, sb]) {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Draw SOLIDWORKS 4-Way Right-Click Mouse Gesture Wheel
  if (state.gestureWheel) {
    drawGestureWheel(ctx, state.gestureWheel);
  }
}

function drawGrid(ctx: CanvasRenderingContext2D, width: number, height: number, view: ViewTransform) {
  // Choose nice grid step in world units (1, 2, 5, 10, 20, 50, 100...)
  const targetPx = 40;
  const rawStep = targetPx / view.zoom;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * mag;
  const majorStep = step * 5;

  const tl = screenToWorld({ x: 0, y: 0 }, view);
  const br = screenToWorld({ x: width, y: height }, view);
  const minX = Math.floor(tl.x / step) * step;
  const maxX = Math.ceil(br.x / step) * step;
  const minY = Math.floor(br.y / step) * step;
  const maxY = Math.ceil(tl.y / step) * step;

  ctx.save();
  ctx.lineWidth = 1;

  // Minor lines
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.04)';
  ctx.beginPath();
  for (let x = minX; x <= maxX; x += step) {
    const sx = Math.round(view.offsetX + x * view.zoom) + 0.5;
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, height);
  }
  for (let y = minY; y <= maxY; y += step) {
    const sy = Math.round(view.offsetY - y * view.zoom) + 0.5;
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
  }
  ctx.stroke();

  // Major lines
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.beginPath();
  const minMX = Math.floor(tl.x / majorStep) * majorStep;
  const minMY = Math.floor(br.y / majorStep) * majorStep;
  for (let x = minMX; x <= maxX; x += majorStep) {
    const sx = Math.round(view.offsetX + x * view.zoom) + 0.5;
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, height);
  }
  for (let y = minMY; y <= maxY; y += majorStep) {
    const sy = Math.round(view.offsetY - y * view.zoom) + 0.5;
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
  }
  ctx.stroke();

  // Axes
  ctx.strokeStyle = 'rgba(255, 99, 99, 0.28)';
  ctx.beginPath();
  ctx.moveTo(0, view.offsetY);
  ctx.lineTo(width, view.offsetY);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(82, 196, 26, 0.28)';
  ctx.beginPath();
  ctx.moveTo(view.offsetX, 0);
  ctx.lineTo(view.offsetX, height);
  ctx.stroke();

  ctx.restore();
}

function drawOrigin(ctx: CanvasRenderingContext2D, view: ViewTransform) {
  const o = worldToScreen({ x: 0, y: 0 }, view);
  ctx.save();
  // Red X arrow
  ctx.strokeStyle = '#ff6b6b';
  ctx.fillStyle = '#ff6b6b';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(o.x, o.y);
  ctx.lineTo(o.x + 26, o.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(o.x + 28, o.y);
  ctx.lineTo(o.x + 21, o.y - 3.5);
  ctx.lineTo(o.x + 21, o.y + 3.5);
  ctx.closePath();
  ctx.fill();

  // Green Y arrow
  ctx.strokeStyle = '#52c41a';
  ctx.fillStyle = '#52c41a';
  ctx.beginPath();
  ctx.moveTo(o.x, o.y);
  ctx.lineTo(o.x, o.y - 26);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(o.x, o.y - 28);
  ctx.lineTo(o.x - 3.5, o.y - 21);
  ctx.lineTo(o.x + 3.5, o.y - 21);
  ctx.closePath();
  ctx.fill();

  // Origin dot
  ctx.fillStyle = '#fadb14';
  ctx.beginPath();
  ctx.arc(o.x, o.y, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawGeometryEntity(
  ctx: CanvasRenderingContext2D,
  e: CadEntity,
  view: ViewTransform,
  color: string,
  lineWidth: number,
  lineType?: LineType
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.setLineDash(getLineDash(lineType, e.construction));

  if (e.type === 'line') {
    const p1 = worldToScreen({ x: e.x1, y: e.y1 }, view);
    const p2 = worldToScreen({ x: e.x2, y: e.y2 }, view);
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
  } else if (e.type === 'circle') {
    const c = worldToScreen({ x: e.cx, y: e.cy }, view);
    const r = Math.max(0.5, e.r * view.zoom);
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.stroke();

    // Subtle center crosshair only when circle is large enough on screen
    if (r >= 8) {
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
      ctx.globalAlpha = 0.45;
      ctx.beginPath();
      ctx.moveTo(c.x - 4, c.y);
      ctx.lineTo(c.x + 4, c.y);
      ctx.moveTo(c.x, c.y - 4);
      ctx.lineTo(c.x, c.y + 4);
      ctx.stroke();
    }
  } else if (e.type === 'arc') {
    const c = worldToScreen({ x: e.cx, y: e.cy }, view);
    const r = Math.max(0.5, e.r * view.zoom);
    // Because canvas Y is flipped downward, world CCW becomes canvas CW (anticlockwise=true) with negated angles
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, -e.startAngle, -e.endAngle, true);
    ctx.stroke();
  } else if (e.type === 'spline') {
    const sampled = sampleSplinePoints(e, 14);
    if (sampled.length >= 2) {
      ctx.beginPath();
      const s0 = worldToScreen(sampled[0], view);
      ctx.moveTo(s0.x, s0.y);
      for (let i = 1; i < sampled.length; i++) {
        const si = worldToScreen(sampled[i], view);
        ctx.lineTo(si.x, si.y);
      }
      ctx.stroke();
    }
  } else if (e.type === 'point') {
    const p = worldToScreen({ x: e.x, y: e.y }, view);
    const sz = 5;
    ctx.setLineDash([]);
    ctx.lineWidth = Math.max(1.8, lineWidth);
    ctx.beginPath();
    ctx.moveTo(p.x - sz, p.y - sz);
    ctx.lineTo(p.x + sz, p.y + sz);
    ctx.moveTo(p.x + sz, p.y - sz);
    ctx.lineTo(p.x - sz, p.y + sz);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
    ctx.fill();
  } else if (e.type === 'text') {
    const rawFontPx = e.height * view.zoom;
    if (rawFontPx < 3.5) {
      ctx.restore();
      return;
    }
    const p = worldToScreen({ x: e.x, y: e.y }, view);
    const fontPx = Math.max(6, Math.min(72, rawFontPx));
    ctx.translate(p.x, p.y);
    if (e.rotation) ctx.rotate((-e.rotation * Math.PI) / 180);
    ctx.font = `${fontPx}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.fillText(e.text, 0, 0);
  }
  ctx.restore();
}

function drawEntityHandles(ctx: CanvasRenderingContext2D, e: CadEntity, view: ViewTransform, color: string) {
  const pts: Vec2[] = [];
  if (e.type === 'line') {
    pts.push({ x: e.x1, y: e.y1 }, { x: e.x2, y: e.y2 });
  } else if (e.type === 'circle') {
    pts.push({ x: e.cx, y: e.cy });
  } else if (e.type === 'arc') {
    pts.push({ x: e.cx, y: e.cy }, arcPoint(e, e.startAngle), arcPoint(e, e.endAngle));
  } else if (e.type === 'spline') {
    pts.push(...e.points);
  }
  ctx.save();
  for (const p of pts) {
    const sp = worldToScreen(p, view);
    ctx.fillStyle = '#181c23';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

function drawDimension(
  ctx: CanvasRenderingContext2D,
  dim: DimensionEntity,
  entityMap: Map<string, CadEntity>,
  view: ViewTransform,
  color: string,
  highlight: boolean
) {
  const labelPos = worldToScreen({ x: dim.offsetX, y: dim.offsetY }, view);
  const text =
    dim.textOverride ||
    (dim.dimKind === 'radius'
      ? `R${dim.value.toFixed(2)}`
      : dim.dimKind === 'diameter'
        ? `Ø${dim.value.toFixed(2)}`
        : dim.dimKind === 'angle'
          ? `${dim.value.toFixed(1)}°`
          : dim.value.toFixed(2));

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = highlight ? 1.8 : 1.1;

  if (dim.dimKind === 'radius' || dim.dimKind === 'diameter') {
    const target = entityMap.get(dim.entityIds[0]);
    if (target && (target.type === 'circle' || target.type === 'arc')) {
      const c = worldToScreen({ x: target.cx, y: target.cy }, view);
      const ang = Math.atan2(dim.offsetY - target.cy, dim.offsetX - target.cx);
      const rim = worldToScreen(
        { x: target.cx + target.r * Math.cos(ang), y: target.cy + target.r * Math.sin(ang) },
        view
      );
      ctx.beginPath();
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(rim.x, rim.y);
      ctx.lineTo(labelPos.x, labelPos.y);
      ctx.stroke();
    }
  } else if (dim.dimKind === 'angle' && dim.entityIds.length >= 2) {
    const l1 = entityMap.get(dim.entityIds[0]) as LineEntity | undefined;
    const l2 = entityMap.get(dim.entityIds[1]) as LineEntity | undefined;
    if (l1?.type === 'line' && l2?.type === 'line') {
      const sector = computeAngleDimSector(l1, l2, { x: dim.offsetX, y: dim.offsetY });
      if (sector) {
        const sV = worldToScreen(sector.vertex, view);
        const rPx = Math.max(18, sector.radius * view.zoom);
        const rWorld = rPx / view.zoom;

        const pStartW = {
          x: sector.vertex.x + rWorld * Math.cos(sector.startAngle),
          y: sector.vertex.y + rWorld * Math.sin(sector.startAngle),
        };
        const pEndW = {
          x: sector.vertex.x + rWorld * Math.cos(sector.endAngle),
          y: sector.vertex.y + rWorld * Math.sin(sector.endAngle),
        };
        const sStart = worldToScreen(pStartW, view);
        const sEnd = worldToScreen(pEndW, view);

        // Extension lines from vertex / nearer line endpoints out to arc
        ctx.globalAlpha = 0.55;
        ctx.beginPath();
        const extStart = dist(sector.vertex, pStartW) > 1e-3 ? sV : sStart;
        ctx.moveTo(extStart.x, extStart.y);
        ctx.lineTo(sStart.x, sStart.y);
        ctx.moveTo(sV.x, sV.y);
        ctx.lineTo(sEnd.x, sEnd.y);
        ctx.stroke();

        // Main angular dimension arc (CCW in world => anticlockwise=true in canvas)
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(sV.x, sV.y, rPx, -sector.startAngle, -sector.endAngle, true);
        ctx.stroke();

        // Tangent arrowheads at both ends of the arc (pointing outward to start/end along the arc)
        const tanStartScreen = {
          x: sStart.x - Math.sin(sector.startAngle) * 10,
          y: sStart.y - Math.cos(sector.startAngle) * 10,
        };
        const tanEndScreen = {
          x: sEnd.x + Math.sin(sector.endAngle) * 10,
          y: sEnd.y + Math.cos(sector.endAngle) * 10,
        };
        drawArrowHead(ctx, sStart, tanStartScreen, color);
        drawArrowHead(ctx, sEnd, tanEndScreen, color);
      }
    }
  } else {
    let a: Vec2 | null = null;
    let b: Vec2 | null = null;
    if (dim.pointRefs && dim.pointRefs.length >= 2) {
      const prA = dim.pointRefs[0];
      const prB = dim.pointRefs[1];
      a = prA.entityId === ORIGIN_ID ? { x: 0, y: 0 } : entityMap.get(prA.entityId) ? getEntityPoint(entityMap.get(prA.entityId)!, prA.kind) : null;
      b = prB.entityId === ORIGIN_ID ? { x: 0, y: 0 } : entityMap.get(prB.entityId) ? getEntityPoint(entityMap.get(prB.entityId)!, prB.kind) : null;
    } else if (dim.entityIds.length === 1) {
      const ent = entityMap.get(dim.entityIds[0]);
      if (ent?.type === 'line') {
        a = { x: ent.x1, y: ent.y1 };
        b = { x: ent.x2, y: ent.y2 };
      }
    }
    if (a && b) {
      const sa = worldToScreen(a, view);
      const sb = worldToScreen(b, view);
      let da: Vec2 | null = null;
      let db: Vec2 | null = null;

      if (dim.dimKind === 'horizontal') {
        da = { x: sa.x, y: labelPos.y };
        db = { x: sb.x, y: labelPos.y };
      } else if (dim.dimKind === 'vertical') {
        da = { x: labelPos.x, y: sa.y };
        db = { x: labelPos.x, y: sb.y };
      } else {
        const dx = sb.x - sa.x;
        const dy = sb.y - sa.y;
        const len = Math.hypot(dx, dy);
        if (len > 1) {
          const nx = -dy / len;
          const ny = dx / len;
          const proj = (labelPos.x - sa.x) * nx + (labelPos.y - sa.y) * ny;
          da = { x: sa.x + nx * proj, y: sa.y + ny * proj };
          db = { x: sb.x + nx * proj, y: sb.y + ny * proj };
        }
      }

      if (da && db) {
        // Extension lines
        ctx.globalAlpha = 0.65;
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.lineTo(da.x, da.y);
        ctx.moveTo(sb.x, sb.y);
        ctx.lineTo(db.x, db.y);
        ctx.stroke();

        // Dimension line
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.moveTo(da.x, da.y);
        ctx.lineTo(db.x, db.y);
        ctx.stroke();

        // Arrows
        drawArrowHead(ctx, da, db, color);
        drawArrowHead(ctx, db, da, color);
      }
    }
  }

  ctx.restore();
  drawPillLabel(
    ctx,
    labelPos.x,
    labelPos.y,
    text,
    highlight ? '#0e3a4a' : '#1b2621',
    highlight ? '#00e5ff' : color,
    '#ffffff',
    true
  );
}

function drawArrowHead(ctx: CanvasRenderingContext2D, tip: Vec2, from: Vec2, color: string) {
  const dx = tip.x - from.x;
  const dy = tip.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const sz = 7;
  const w = 3;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - ux * sz + uy * w, tip.y - uy * sz - ux * w);
  ctx.lineTo(tip.x - ux * sz - uy * w, tip.y - uy * sz + ux * w);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

const CONSTRAINT_GLYPH: Partial<Record<Constraint['type'], string>> = {
  horizontal: 'H',
  vertical: 'V',
  equal: '=',
  parallel: '//',
  perpendicular: '⊥',
  tangent: 'T',
  concentric: '◎',
  fixed: '⚓',
  midpoint: 'M',
};

function drawConstraintBadges(
  ctx: CanvasRenderingContext2D,
  constraints: Constraint[],
  entityMap: Map<string, CadEntity>,
  view: ViewTransform,
  conflicting: Set<string>
) {
  const placedCount = new Map<string, number>();

  for (const c of constraints) {
    const glyph = CONSTRAINT_GLYPH[c.type];
    if (!glyph) continue;
    const target = entityMap.get(c.entityIds[0]);
    if (!target) continue;

    let anchor: Vec2 | null = null;
    if (target.type === 'line') {
      anchor = { x: (target.x1 + target.x2) * 0.5, y: (target.y1 + target.y2) * 0.5 };
    } else if (target.type === 'circle') {
      anchor = { x: target.cx + target.r * 0.707, y: target.cy + target.r * 0.707 };
    } else if (target.type === 'arc') {
      anchor = arcMidPoint(target as ArcEntity);
    }
    if (!anchor) continue;

    const slot = placedCount.get(target.id) || 0;
    placedCount.set(target.id, slot + 1);

    const sp = worldToScreen(anchor, view);
    const bx = sp.x + 8 + slot * 18;
    const by = sp.y - 16;
    const isErr = conflicting.has(c.id);

    ctx.save();
    ctx.fillStyle = isErr ? '#d9363e' : '#2e7d32';
    ctx.strokeStyle = isErr ? '#ffccc7' : '#a5d6a7';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx - 7, by - 7, 15, 15, 3);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 9.5px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(glyph, bx + 0.5, by + 0.5);
    ctx.restore();
  }
}

function drawSnapFeedback(ctx: CanvasRenderingContext2D, snap: SnapResult, view: ViewTransform) {
  ctx.save();

  // Dashed inference guides
  for (const g of snap.guides) {
    const a = worldToScreen(g.from, view);
    const b = worldToScreen(g.to, view);
    ctx.strokeStyle = g.kind === 'horizontal' || g.kind === 'vertical' ? '#fadb14' : '#4096ff';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  const sp = worldToScreen(snap.point, view);

  // Snap glyph
  if (snap.kind && snap.kind !== 'grid') {
    ctx.strokeStyle = '#ff9f1c';
    ctx.fillStyle = 'rgba(255, 159, 28, 0.25)';
    ctx.lineWidth = 1.8;
    const r = 5.5;
    if (snap.kind === 'endpoint' || snap.kind === 'origin') {
      ctx.fillRect(sp.x - r, sp.y - r, r * 2, r * 2);
      ctx.strokeRect(sp.x - r, sp.y - r, r * 2, r * 2);
    } else if (snap.kind === 'midpoint') {
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y - r - 1);
      ctx.lineTo(sp.x + r + 1, sp.y + r);
      ctx.lineTo(sp.x - r - 1, sp.y + r);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (snap.kind === 'center' || snap.kind === 'tangent') {
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (snap.kind === 'quadrant') {
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y - r - 1);
      ctx.lineTo(sp.x + r + 1, sp.y);
      ctx.lineTo(sp.x, sp.y + r + 1);
      ctx.lineTo(sp.x - r - 1, sp.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(sp.x - r, sp.y - r);
      ctx.lineTo(sp.x + r, sp.y + r);
      ctx.moveTo(sp.x + r, sp.y - r);
      ctx.lineTo(sp.x - r, sp.y + r);
      ctx.stroke();
    }
  }

  // SOLIDWORKS yellow implicit H / V inference badge next to cursor
  if (snap.inferredConstraint) {
    ctx.fillStyle = '#fadb14';
    ctx.strokeStyle = '#222';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(sp.x + 12, sp.y + 8, 16, 16, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#111';
    ctx.font = 'bold 10px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(snap.inferredConstraint === 'horizontal' ? 'H' : 'V', sp.x + 20, sp.y + 16);
  }

  ctx.restore();
}

function drawPillLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  bg: string,
  border: string,
  fg: string,
  centered = false
) {
  ctx.save();
  ctx.font = '600 12px "JetBrains Mono", "Consolas", "Segoe UI", monospace';
  const metrics = ctx.measureText(text);
  const padX = 7;
  const w = metrics.width + padX * 2;
  const h = 21;
  const rx = centered ? x - w * 0.5 : x;
  const ry = centered ? y - h * 0.5 : y;

  ctx.fillStyle = bg;
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.roundRect(rx, ry, w, h, 4);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rx + w * 0.5, ry + h * 0.5 + 0.5);
  ctx.restore();
}

export function getArcSweepLabel(arc: ArcEntity): string {
  return `${((angleSweepCCW(arc.startAngle, arc.endAngle) * 180) / Math.PI).toFixed(1)}°`;
}

function drawGestureWheel(
  ctx: CanvasRenderingContext2D,
  gw: { origin: Vec2; current: Vec2; activeDir: 'up' | 'right' | 'down' | 'left' | null }
) {
  const { origin, current, activeDir } = gw;
  const rOuter = 68;
  const rInner = 20;
  const items: Array<{ dir: 'up' | 'right' | 'down' | 'left'; label: string; startA: number; endA: number; tx: number; ty: number }> = [
    { dir: 'up', label: '智能尺寸', startA: -Math.PI * 0.75, endA: -Math.PI * 0.25, tx: 0, ty: -44 },
    { dir: 'right', label: '圆', startA: -Math.PI * 0.25, endA: Math.PI * 0.25, tx: 44, ty: 0 },
    { dir: 'down', label: '矩形', startA: Math.PI * 0.25, endA: Math.PI * 0.75, tx: 0, ty: 44 },
    { dir: 'left', label: '直线', startA: Math.PI * 0.75, endA: Math.PI * 1.25, tx: -44, ty: 0 },
  ];

  ctx.save();
  for (const it of items) {
    const active = activeDir === it.dir;
    ctx.beginPath();
    ctx.arc(origin.x, origin.y, rOuter, it.startA, it.endA);
    ctx.arc(origin.x, origin.y, rInner, it.endA, it.startA, true);
    ctx.closePath();
    ctx.fillStyle = active ? 'rgba(37, 99, 235, 0.88)' : 'rgba(24, 30, 42, 0.84)';
    ctx.strokeStyle = active ? '#93c5fd' : '#475569';
    ctx.lineWidth = active ? 2 : 1;
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = active ? '#ffffff' : '#cbd5e1';
    ctx.font = '600 11.5px "Microsoft YaHei", "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(it.label, origin.x + it.tx, origin.y + it.ty);
  }

  // Gesture pointer line
  ctx.strokeStyle = '#60a5fa';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(origin.x, origin.y);
  ctx.lineTo(current.x, current.y);
  ctx.stroke();
  ctx.restore();
}
