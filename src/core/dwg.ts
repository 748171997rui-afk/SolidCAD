// Native Binary AutoCAD .DWG Parser powered by built-in GNU LibreDWG WASM (@mlightcad/libredwg-web)
// Opens AC1009 ~ AC1032 (AutoCAD R12 ~ 2024) .dwg files directly with ZERO external converters!

import { Dwg_File_Type, LibreDwg } from '@mlightcad/libredwg-web';
import {
  CadDocument,
  CadEntity,
  Layer,
  Vec2,
  createEmptyDocument,
  genId,
} from './types';
import { aciToHex } from './dxf';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let libredwgPromise: Promise<any> | null = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getLibreDwg(wasmDir?: string): Promise<any> {
  if (!libredwgPromise) {
    const dir = wasmDir || './wasm';
    libredwgPromise = LibreDwg.create(dir);
  }
  return libredwgPromise;
}

function cleanMText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/%%c/gi, 'Ø')
    .replace(/%%d/gi, '°')
    .replace(/%%p/gi, '±')
    .trim();
}

function addBulgeSegment(
  out: CadEntity[],
  p1: Vec2,
  p2: Vec2,
  bulge: number,
  layer: string,
  color?: string
): void {
  const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  if (chord < 1e-6) return;
  if (!bulge || Math.abs(bulge) < 1e-5) {
    out.push({
      id: genId('ln'),
      type: 'line',
      layer,
      color,
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
    });
    return;
  }
  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta * 0.5);
  if (Math.abs(sinHalf) < 1e-6) {
    out.push({
      id: genId('ln'),
      type: 'line',
      layer,
      color,
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
    });
    return;
  }
  const radius = Math.abs(chord / (2 * sinHalf));
  const midX = (p1.x + p2.x) * 0.5;
  const midY = (p1.y + p2.y) * 0.5;
  const dx = (p2.x - p1.x) / chord;
  const dy = (p2.y - p1.y) / chord;
  const h = (chord * 0.5) / Math.tan(theta * 0.5);
  const cx = midX - dy * h;
  const cy = midY + dx * h;
  const a1 = Math.atan2(p1.y - cy, p1.x - cx);
  const a2 = Math.atan2(p2.y - cy, p2.x - cx);
  out.push({
    id: genId('ar'),
    type: 'arc',
    layer,
    color,
    cx,
    cy,
    r: radius,
    startAngle: bulge > 0 ? a1 : a2,
    endAngle: bulge > 0 ? a2 : a1,
  });
}

interface Xform2D {
  tx: number;
  ty: number;
  sx: number;
  sy: number;
  rot: number; // radians
}

function applyXform(p: Vec2, xf: Xform2D): Vec2 {
  const x0 = p.x * xf.sx;
  const y0 = p.y * xf.sy;
  const c = Math.cos(xf.rot);
  const s = Math.sin(xf.rot);
  return {
    x: x0 * c - y0 * s + xf.tx,
    y: x0 * s + y0 * c + xf.ty,
  };
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export const IMPORTED_DIM_LAYER = '原图尺寸标注';

/**
 * Parse a binary AutoCAD .dwg buffer directly into a SolidCAD CadDocument.
 */
export async function parseDwgBytes(bytes: Uint8Array, wasmDir?: string): Promise<CadDocument> {
  const libredwg = await getLibreDwg(wasmDir);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const dwg = libredwg.dwg_read_data(ab, Dwg_File_Type.DWG);
  if (!dwg) {
    throw new Error('LibreDWG 无法读取该 DWG 文件（文件可能已损坏或版本不受支持）');
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any;
  try {
    db = libredwg.convert(dwg);
  } finally {
    libredwg.dwg_free(dwg);
  }

  const doc = createEmptyDocument();
  const layerMap = new Map<string, Layer>();
  for (const l of doc.layers) layerMap.set(l.name, l);

  // Dedicated layer for imported original drawing dimensions (hidden by default per user preference!)
  const importedDimLayer: Layer = {
    name: IMPORTED_DIM_LAYER,
    color: '#6ee7b7',
    aci: 3,
    lineType: 'CONTINUOUS',
    lineWeight: 0.2,
    visible: false,
    locked: false,
  };
  doc.layers.push(importedDimLayer);
  layerMap.set(IMPORTED_DIM_LAYER, importedDimLayer);

  // 1. Import layers
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawLayers: any[] = db?.tables?.LAYER?.entries || [];
  for (const rl of rawLayers) {
    const name = String(rl?.name || '').trim();
    if (!name) continue;
    const aci = typeof rl.colorIndex === 'number' && rl.colorIndex > 0 && rl.colorIndex < 256 ? rl.colorIndex : 7;
    const color = aciToHex(aci);
    const isDimLayerName = /dim|标注|尺寸/i.test(name);
    if (!layerMap.has(name)) {
      const layer: Layer = {
        name,
        color,
        aci,
        lineType: 'CONTINUOUS',
        lineWeight: 0.25,
        visible: isDimLayerName ? false : !rl.off && !rl.frozen,
        locked: false,
      };
      doc.layers.push(layer);
      layerMap.set(name, layer);
    }
  }

  // 2. Build block table map (including anonymous *D... dimension blocks!)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const blockMap = new Map<string, any[]>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawBlocks: any[] = db?.tables?.BLOCK_RECORD?.entries || [];
  for (const blk of rawBlocks) {
    if (blk?.name && Array.isArray(blk.entities) && blk.entities.length > 0) {
      blockMap.set(String(blk.name), blk.entities);
    }
  }

  const entities: CadEntity[] = [];
  const MAX_ENTITIES = 35000;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const convertList = (list: any[], xf: Xform2D, depth: number, inheritedLayer?: string, forceLayer?: string) => {
    if (!Array.isArray(list) || depth > 5 || entities.length >= MAX_ENTITIES) return;
    const uniformScale = (Math.abs(xf.sx) + Math.abs(xf.sy)) * 0.5;

    for (const e of list) {
      if (!e || entities.length >= MAX_ENTITIES) break;
      const t = String(e.type || '').toUpperCase();
      if (t === 'VIEWPORT' || t === 'HATCH' || t === 'WIPEOUT' || t === 'IMAGE') continue;

      const rawLayer = String(e.layer || '').trim();
      const layer = forceLayer || (rawLayer && rawLayer !== '0' ? rawLayer : inheritedLayer || rawLayer || '0');
      if (!layerMap.has(layer)) {
        const nl: Layer = { name: layer, color: '#e2e8f0', aci: 7, lineType: 'CONTINUOUS', lineWeight: 0.25, visible: true, locked: false };
        doc.layers.push(nl);
        layerMap.set(layer, nl);
      }
      const aci = typeof e.colorIndex === 'number' && e.colorIndex > 0 && e.colorIndex < 256 ? e.colorIndex : undefined;
      const color = aci ? aciToHex(aci) : undefined;

      if (t === 'LINE' && e.startPoint && e.endPoint) {
        const p1 = applyXform({ x: Number(e.startPoint.x) || 0, y: Number(e.startPoint.y) || 0 }, xf);
        const p2 = applyXform({ x: Number(e.endPoint.x) || 0, y: Number(e.endPoint.y) || 0 }, xf);
        if (Math.hypot(p2.x - p1.x, p2.y - p1.y) > 1e-6) {
          entities.push({ id: genId('ln'), type: 'line', layer, color, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        }
      } else if (t === 'CIRCLE' && e.center && typeof e.radius === 'number') {
        const c = applyXform({ x: Number(e.center.x) || 0, y: Number(e.center.y) || 0 }, xf);
        const r = Math.abs(e.radius * uniformScale);
        if (r > 1e-5) {
          entities.push({ id: genId('ci'), type: 'circle', layer, color, cx: c.x, cy: c.y, r });
        }
      } else if (t === 'ARC' && e.center && typeof e.radius === 'number') {
        const c = applyXform({ x: Number(e.center.x) || 0, y: Number(e.center.y) || 0 }, xf);
        const r = Math.abs(e.radius * uniformScale);
        if (r > 1e-5) {
          const sa = (Number(e.startAngle) || 0) + xf.rot;
          const ea = (Number(e.endAngle) || 0) + xf.rot;
          entities.push({ id: genId('ar'), type: 'arc', layer, color, cx: c.x, cy: c.y, r, startAngle: sa, endAngle: ea });
        }
      } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE2D' || t === 'POLYLINE3D') && Array.isArray(e.vertices)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const verts = e.vertices.filter((v: any) => v && Number.isFinite(v.x) && Number.isFinite(v.y));
        const closed = Boolean((Number(e.flag) || 0) & 1);
        for (let i = 0; i < verts.length - 1; i++) {
          const p1 = applyXform({ x: verts[i].x, y: verts[i].y }, xf);
          const p2 = applyXform({ x: verts[i + 1].x, y: verts[i + 1].y }, xf);
          const bulge = Number(verts[i].bulge) || 0;
          addBulgeSegment(entities, p1, p2, xf.sx * xf.sy < 0 ? -bulge : bulge, layer, color);
        }
        if (closed && verts.length >= 2) {
          const last = verts[verts.length - 1];
          const first = verts[0];
          const p1 = applyXform({ x: last.x, y: last.y }, xf);
          const p2 = applyXform({ x: first.x, y: first.y }, xf);
          const bulge = Number(last.bulge) || 0;
          addBulgeSegment(entities, p1, p2, xf.sx * xf.sy < 0 ? -bulge : bulge, layer, color);
        }
      } else if (t === 'SPLINE' && Array.isArray(e.controlPoints) && e.controlPoints.length >= 2) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pts = e.controlPoints.map((p: any) => applyXform({ x: Number(p.x) || 0, y: Number(p.y) || 0 }, xf));
        entities.push({ id: genId('sp'), type: 'spline', layer, color, points: pts });
      } else if (t === 'ELLIPSE' && e.center && e.majorAxisEndPoint) {
        const cx0 = Number(e.center.x) || 0;
        const cy0 = Number(e.center.y) || 0;
        const mx = Number(e.majorAxisEndPoint.x) || 1;
        const my = Number(e.majorAxisEndPoint.y) || 0;
        const ratio = Number(e.axisRatio) || 1;
        const a = Math.hypot(mx, my);
        const b = a * ratio;
        const phi = Math.atan2(my, mx);
        const t0 = Number(e.startAngle) || 0;
        const t1 = Number(e.endAngle) || Math.PI * 2;
        const segs = 28;
        let prev: Vec2 | null = null;
        for (let i = 0; i <= segs; i++) {
          const u = t0 + ((t1 - t0) * i) / segs;
          const lx = a * Math.cos(u);
          const ly = b * Math.sin(u);
          const wx = cx0 + lx * Math.cos(phi) - ly * Math.sin(phi);
          const wy = cy0 + lx * Math.sin(phi) + ly * Math.cos(phi);
          const cur = applyXform({ x: wx, y: wy }, xf);
          if (prev) {
            entities.push({ id: genId('ln'), type: 'line', layer, color, x1: prev.x, y1: prev.y, x2: cur.x, y2: cur.y });
          }
          prev = cur;
        }
      } else if (t === 'POINT' && e.position) {
        const p = applyXform({ x: Number(e.position.x) || 0, y: Number(e.position.y) || 0 }, xf);
        entities.push({ id: genId('pt'), type: 'point', layer, color, x: p.x, y: p.y });
      } else if ((t === 'TEXT' || t === 'MTEXT' || t === 'ATTRIB') && (e.text || e.string)) {
        const pos = e.startPoint || e.insertionPoint || e.position || e.endPoint;
        const txt = cleanMText(String(e.text || e.string || ''));
        if (pos && txt) {
          const p = applyXform({ x: Number(pos.x) || 0, y: Number(pos.y) || 0 }, xf);
          const h = Math.max(1, (Number(e.textHeight) || Number(e.height) || 5) * uniformScale);
          const rotDeg = (((Number(e.rotation) || 0) + xf.rot) * 180) / Math.PI;
          entities.push({ id: genId('tx'), type: 'text', layer, color, x: p.x, y: p.y, text: txt, height: h, rotation: rotDeg });
        }
      } else if (t === 'SOLID' && e.corner1 && e.corner2 && e.corner3) {
        const rawPts = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3];
        const pts = rawPts.map((c) => applyXform({ x: Number(c.x) || 0, y: Number(c.y) || 0 }, xf));
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % pts.length];
          if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-4) {
            entities.push({ id: genId('ln'), type: 'line', layer, color, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
          }
        }
      } else if (t === 'LEADER' && Array.isArray(e.vertices) && e.vertices.length >= 2) {
        const leaderLayer = forceLayer || IMPORTED_DIM_LAYER;
        for (let i = 0; i < e.vertices.length - 1; i++) {
          const p1 = applyXform({ x: Number(e.vertices[i].x) || 0, y: Number(e.vertices[i].y) || 0 }, xf);
          const p2 = applyXform({ x: Number(e.vertices[i + 1].x) || 0, y: Number(e.vertices[i + 1].y) || 0 }, xf);
          entities.push({ id: genId('ln'), type: 'line', layer: leaderLayer, color, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });
        }
      } else if (t === 'INSERT' && e.name) {
        const blkEnts = blockMap.get(String(e.name));
        if (blkEnts && blkEnts.length > 0) {
          const ins = e.insertionPoint || { x: 0, y: 0 };
          const insPos = applyXform({ x: Number(ins.x) || 0, y: Number(ins.y) || 0 }, xf);
          const childXf: Xform2D = {
            tx: insPos.x,
            ty: insPos.y,
            sx: xf.sx * (Number(e.xScale) || 1),
            sy: xf.sy * (Number(e.yScale) || 1),
            rot: xf.rot + (Number(e.rotation) || 0),
          };
          convertList(blkEnts, childXf, depth + 1, layer, forceLayer);
        }
      } else if (t === 'DIMENSION' && e.name) {
        // Expand AutoCAD's pre-rendered anonymous dimension block (*D...) into the hidden-by-default imported dimensions layer!
        const dimBlk = blockMap.get(String(e.name));
        if (dimBlk && dimBlk.length > 0) {
          convertList(dimBlk, xf, depth + 1, IMPORTED_DIM_LAYER, IMPORTED_DIM_LAYER);
        }
      }
    }
  };

  convertList(db?.entities || [], { tx: 0, ty: 0, sx: 1, sy: 1, rot: 0 }, 0);
  doc.entities = entities;
  return doc;
}
