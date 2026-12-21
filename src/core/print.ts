import {
  CadDocument,
  CadEntity,
  DimensionEntity,
  Layer,
  LineEntity,
  LineType,
  ORIGIN_ID,
  Vec2,
} from './types';
import { angleSweepCCW, arcPoint, computeAngleDimSector, computeBounds, getEntityPoint, sampleSplinePoints } from './math';

export interface PrintBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface PrintSettings {
  scope: 'extents' | 'window';
  paper: 'A4' | 'A3';
  orientation: 'landscape' | 'portrait';
  scaleMode: 'fit' | '1:1' | 'custom';
  customScale: number; // e.g., 0.5 means 1:2, 2 means 2:1
  colorMode: 'mono' | 'color';
  showBorder: boolean;
}

export const PAPER_MM: Record<'A4' | 'A3', { w: number; h: number }> = {
  A4: { w: 210, h: 297 },
  A3: { w: 297, h: 420 },
};

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSvgDash(lt: LineType | undefined, construction: boolean | undefined, unit: number): string {
  if (construction || lt === 'CENTER') return `${(8 * unit).toFixed(2)},${(2.2 * unit).toFixed(2)},${(1.8 * unit).toFixed(2)},${(2.2 * unit).toFixed(2)}`;
  if (lt === 'DASHED') return `${(4.5 * unit).toFixed(2)},${(2.8 * unit).toFixed(2)}`;
  if (lt === 'DASHDOT') return `${(6 * unit).toFixed(2)},${(2 * unit).toFixed(2)},${(1.2 * unit).toFixed(2)},${(2 * unit).toFixed(2)}`;
  return '';
}

function mapPrintColor(hex: string | undefined, colorMode: 'mono' | 'color'): string {
  if (colorMode === 'mono') return '#111111';
  if (!hex) return '#111111';
  const norm = hex.toLowerCase();
  // Dark-theme white/light lines become crisp black on white paper
  if (norm === '#e6edf3' || norm === '#f0f6fc' || norm === '#ffffff') return '#111111';
  return hex;
}

export function getEffectivePrintBounds(doc: CadDocument, settings: PrintSettings, windowBounds: PrintBounds | null): PrintBounds {
  if (settings.scope === 'window' && windowBounds) {
    const w = Math.abs(windowBounds.maxX - windowBounds.minX);
    const h = Math.abs(windowBounds.maxY - windowBounds.minY);
    if (w > 1e-3 && h > 1e-3) {
      return {
        minX: Math.min(windowBounds.minX, windowBounds.maxX),
        minY: Math.min(windowBounds.minY, windowBounds.maxY),
        maxX: Math.max(windowBounds.minX, windowBounds.maxX),
        maxY: Math.max(windowBounds.minY, windowBounds.maxY),
      };
    }
  }
  const b = computeBounds(doc.entities);
  if (!b) return { minX: -50, minY: -50, maxX: 50, maxY: 50 };
  const padX = Math.max(5, (b.maxX - b.minX) * 0.06);
  const padY = Math.max(5, (b.maxY - b.minY) * 0.06);
  return {
    minX: b.minX - padX,
    minY: b.minY - padY,
    maxX: b.maxX + padX,
    maxY: b.maxY + padY,
  };
}

/**
 * Generates a crisp vector SVG (in exact paper millimeters) clipped to the chosen print bounds.
 */
export function buildPrintSvg(
  doc: CadDocument,
  settings: PrintSettings,
  windowBounds: PrintBounds | null
): { svg: string; paperW: number; paperH: number; appliedScale: number } {
  const basePaper = PAPER_MM[settings.paper];
  const paperW = settings.orientation === 'landscape' ? basePaper.h : basePaper.w;
  const paperH = settings.orientation === 'landscape' ? basePaper.w : basePaper.h;
  const margin = 10; // mm
  const printableW = paperW - margin * 2;
  const printableH = paperH - margin * 2;

  const bounds = getEffectivePrintBounds(doc, settings, windowBounds);
  const bw = Math.max(1e-3, bounds.maxX - bounds.minX);
  const bh = Math.max(1e-3, bounds.maxY - bounds.minY);

  const fitScale = Math.min(printableW / bw, printableH / bh);
  const scale =
    settings.scaleMode === '1:1'
      ? 1
      : settings.scaleMode === 'custom'
        ? Math.max(0.001, settings.customScale)
        : fitScale;

  const drawW = bw * scale;
  const drawH = bh * scale;
  const originX = (paperW - drawW) * 0.5;
  const originY = (paperH - drawH) * 0.5;

  // World (x, y) -> SVG paper mm (sx, sy) with +Y flipped upward
  const toSvg = (p: Vec2): Vec2 => ({
    x: originX + (p.x - bounds.minX) * scale,
    y: originY + (bounds.maxY - p.y) * scale,
  });

  const layerMap = new Map<string, Layer>();
  for (const l of doc.layers) layerMap.set(l.name, l);
  const entityMap = new Map<string, CadEntity>();
  for (const e of doc.entities) entityMap.set(e.id, e);

  const elements: string[] = [];

  for (const e of doc.entities) {
    const layer = layerMap.get(e.layer);
    if (layer && !layer.visible) continue;

    const stroke = mapPrintColor(e.color || layer?.color, settings.colorMode);
    const sw = Math.max(0.18, layer?.lineWeight || 0.3);
    const dash = getSvgDash(e.lineType || layer?.lineType, e.construction, 1);
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : '';

    if (e.type === 'line') {
      const p1 = toSvg({ x: e.x1, y: e.y1 });
      const p2 = toSvg({ x: e.x2, y: e.y2 });
      elements.push(
        `<line x1="${p1.x.toFixed(3)}" y1="${p1.y.toFixed(3)}" x2="${p2.x.toFixed(3)}" y2="${p2.y.toFixed(3)}" stroke="${stroke}" stroke-width="${sw.toFixed(2)}" stroke-linecap="round"${dashAttr} />`
      );
    } else if (e.type === 'circle') {
      const c = toSvg({ x: e.cx, y: e.cy });
      const r = e.r * scale;
      elements.push(
        `<circle cx="${c.x.toFixed(3)}" cy="${c.y.toFixed(3)}" r="${r.toFixed(3)}" fill="none" stroke="${stroke}" stroke-width="${sw.toFixed(2)}"${dashAttr} />`
      );
    } else if (e.type === 'arc') {
      const sPt = toSvg(arcPoint(e, e.startAngle));
      const ePt = toSvg(arcPoint(e, e.endAngle));
      const r = e.r * scale;
      const sweep = angleSweepCCW(e.startAngle, e.endAngle);
      const largeArc = sweep > Math.PI ? 1 : 0;
      // World CCW => SVG sweep-flag = 0 (counter-clockwise in Y-down SVG)
      elements.push(
        `<path d="M ${sPt.x.toFixed(3)} ${sPt.y.toFixed(3)} A ${r.toFixed(3)} ${r.toFixed(3)} 0 ${largeArc} 0 ${ePt.x.toFixed(3)} ${ePt.y.toFixed(3)}" fill="none" stroke="${stroke}" stroke-width="${sw.toFixed(2)}" stroke-linecap="round"${dashAttr} />`
      );
    } else if (e.type === 'spline') {
      const sampled = sampleSplinePoints(e, 14);
      if (sampled.length >= 2) {
        const dPts = sampled.map((pt, idx) => {
          const sp = toSvg(pt);
          return `${idx === 0 ? 'M' : 'L'} ${sp.x.toFixed(3)} ${sp.y.toFixed(3)}`;
        });
        elements.push(
          `<path d="${dPts.join(' ')}" fill="none" stroke="${stroke}" stroke-width="${sw.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"${dashAttr} />`
        );
      }
    } else if (e.type === 'point') {
      const p = toSvg({ x: e.x, y: e.y });
      const s = 1.2;
      elements.push(
        `<g stroke="${stroke}" stroke-width="0.25"><line x1="${(p.x - s).toFixed(2)}" y1="${(p.y - s).toFixed(2)}" x2="${(p.x + s).toFixed(2)}" y2="${(p.y + s).toFixed(2)}" /><line x1="${(p.x + s).toFixed(2)}" y1="${(p.y - s).toFixed(2)}" x2="${(p.x - s).toFixed(2)}" y2="${(p.y + s).toFixed(2)}" /></g>`
      );
    } else if (e.type === 'text') {
      const p = toSvg({ x: e.x, y: e.y });
      const fh = Math.max(2.2, e.height * scale);
      const rot = e.rotation ? ` transform="rotate(${(-e.rotation).toFixed(2)} ${p.x.toFixed(2)} ${p.y.toFixed(2)})"` : '';
      elements.push(
        `<text x="${p.x.toFixed(3)}" y="${p.y.toFixed(3)}" fill="${stroke}" font-size="${fh.toFixed(2)}" font-family="Microsoft YaHei, Segoe UI, sans-serif"${rot}>${escXml(e.text)}</text>`
      );
    } else if (e.type === 'dimension') {
      elements.push(renderDimensionSvg(e, entityMap, toSvg, scale, stroke));
    }
  }

  const clipRectX = Math.max(margin, originX);
  const clipRectY = Math.max(margin, originY);
  const clipRectW = Math.min(printableW, drawW);
  const clipRectH = Math.min(printableH, drawH);

  const borderEl = settings.showBorder
    ? `<rect x="${clipRectX.toFixed(2)}" y="${clipRectY.toFixed(2)}" width="${clipRectW.toFixed(2)}" height="${clipRectH.toFixed(2)}" fill="none" stroke="#333333" stroke-width="0.35" />`
    : '';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${paperW}mm" height="${paperH}mm" viewBox="0 0 ${paperW} ${paperH}" style="background:#ffffff;display:block;">`,
    `<defs><clipPath id="print-clip"><rect x="${clipRectX.toFixed(3)}" y="${clipRectY.toFixed(3)}" width="${clipRectW.toFixed(3)}" height="${clipRectH.toFixed(3)}" /></clipPath></defs>`,
    `<rect x="0" y="0" width="${paperW}" height="${paperH}" fill="#ffffff" />`,
    `<g clip-path="url(#print-clip)">`,
    ...elements,
    `</g>`,
    borderEl,
    `</svg>`,
  ].join('\n');

  return { svg, paperW, paperH, appliedScale: scale };
}

function svgArrow(tip: Vec2, from: Vec2, color: string): string {
  const dx = tip.x - from.x;
  const dy = tip.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return '';
  const ux = dx / len;
  const uy = dy / len;
  const sz = 2.4;
  const w = 0.85;
  const p1x = tip.x - ux * sz + uy * w;
  const p1y = tip.y - uy * sz - ux * w;
  const p2x = tip.x - ux * sz - uy * w;
  const p2y = tip.y - uy * sz + ux * w;
  return `<polygon points="${tip.x.toFixed(2)},${tip.y.toFixed(2)} ${p1x.toFixed(2)},${p1y.toFixed(2)} ${p2x.toFixed(2)},${p2y.toFixed(2)}" fill="${color}" />`;
}

function renderDimensionSvg(
  dim: DimensionEntity,
  entityMap: Map<string, CadEntity>,
  toSvg: (p: Vec2) => Vec2,
  scale: number,
  color: string
): string {
  const lp = toSvg({ x: dim.offsetX, y: dim.offsetY });
  const text =
    dim.textOverride ||
    (dim.dimKind === 'radius'
      ? `R${dim.value.toFixed(2)}`
      : dim.dimKind === 'diameter'
        ? `Ø${dim.value.toFixed(2)}`
        : dim.dimKind === 'angle'
          ? `${dim.value.toFixed(1)}°`
          : dim.value.toFixed(2));

  const parts: string[] = [];

  if (dim.dimKind === 'radius' || dim.dimKind === 'diameter') {
    const target = entityMap.get(dim.entityIds[0]);
    if (target && (target.type === 'circle' || target.type === 'arc')) {
      const c = toSvg({ x: target.cx, y: target.cy });
      const ang = Math.atan2(dim.offsetY - target.cy, dim.offsetX - target.cx);
      const rim = toSvg({ x: target.cx + target.r * Math.cos(ang), y: target.cy + target.r * Math.sin(ang) });
      parts.push(
        `<polyline points="${c.x.toFixed(2)},${c.y.toFixed(2)} ${rim.x.toFixed(2)},${rim.y.toFixed(2)} ${lp.x.toFixed(2)},${lp.y.toFixed(2)}" fill="none" stroke="${color}" stroke-width="0.22" />`
      );
      parts.push(svgArrow(rim, c, color));
    }
  } else if (dim.dimKind === 'angle' && dim.entityIds.length >= 2) {
    const l1 = entityMap.get(dim.entityIds[0]) as LineEntity | undefined;
    const l2 = entityMap.get(dim.entityIds[1]) as LineEntity | undefined;
    if (l1?.type === 'line' && l2?.type === 'line') {
      const sec = computeAngleDimSector(l1, l2, { x: dim.offsetX, y: dim.offsetY });
      if (sec) {
        const sV = toSvg(sec.vertex);
        const rMm = Math.max(4, sec.radius * scale);
        const rW = rMm / scale;
        const sStart = toSvg({
          x: sec.vertex.x + rW * Math.cos(sec.startAngle),
          y: sec.vertex.y + rW * Math.sin(sec.startAngle),
        });
        const sEnd = toSvg({
          x: sec.vertex.x + rW * Math.cos(sec.endAngle),
          y: sec.vertex.y + rW * Math.sin(sec.endAngle),
        });
        const sweep = angleSweepCCW(sec.startAngle, sec.endAngle);
        const largeArc = sweep > Math.PI ? 1 : 0;
        parts.push(
          `<line x1="${sV.x.toFixed(2)}" y1="${sV.y.toFixed(2)}" x2="${sStart.x.toFixed(2)}" y2="${sStart.y.toFixed(2)}" stroke="${color}" stroke-width="0.18" opacity="0.7" />`,
          `<line x1="${sV.x.toFixed(2)}" y1="${sV.y.toFixed(2)}" x2="${sEnd.x.toFixed(2)}" y2="${sEnd.y.toFixed(2)}" stroke="${color}" stroke-width="0.18" opacity="0.7" />`,
          `<path d="M ${sStart.x.toFixed(2)} ${sStart.y.toFixed(2)} A ${rMm.toFixed(2)} ${rMm.toFixed(2)} 0 ${largeArc} 0 ${sEnd.x.toFixed(2)} ${sEnd.y.toFixed(2)}" fill="none" stroke="${color}" stroke-width="0.22" />`
        );
        parts.push(
          svgArrow(sStart, { x: sStart.x - Math.sin(sec.startAngle) * 5, y: sStart.y - Math.cos(sec.startAngle) * 5 }, color),
          svgArrow(sEnd, { x: sEnd.x + Math.sin(sec.endAngle) * 5, y: sEnd.y + Math.cos(sec.endAngle) * 5 }, color)
        );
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
      const sa = toSvg(a);
      const sb = toSvg(b);
      let da: Vec2 | null = null;
      let db: Vec2 | null = null;
      if (dim.dimKind === 'horizontal') {
        da = { x: sa.x, y: lp.y };
        db = { x: sb.x, y: lp.y };
      } else if (dim.dimKind === 'vertical') {
        da = { x: lp.x, y: sa.y };
        db = { x: lp.x, y: sb.y };
      } else {
        const dx = sb.x - sa.x;
        const dy = sb.y - sa.y;
        const len = Math.hypot(dx, dy);
        if (len > 0.1) {
          const nx = -dy / len;
          const ny = dx / len;
          const proj = (lp.x - sa.x) * nx + (lp.y - sa.y) * ny;
          da = { x: sa.x + nx * proj, y: sa.y + ny * proj };
          db = { x: sb.x + nx * proj, y: sb.y + ny * proj };
        }
      }
      if (da && db) {
        parts.push(
          `<line x1="${sa.x.toFixed(2)}" y1="${sa.y.toFixed(2)}" x2="${da.x.toFixed(2)}" y2="${da.y.toFixed(2)}" stroke="${color}" stroke-width="0.18" opacity="0.7" />`,
          `<line x1="${sb.x.toFixed(2)}" y1="${sb.y.toFixed(2)}" x2="${db.x.toFixed(2)}" y2="${db.y.toFixed(2)}" stroke="${color}" stroke-width="0.18" opacity="0.7" />`,
          `<line x1="${da.x.toFixed(2)}" y1="${da.y.toFixed(2)}" x2="${db.x.toFixed(2)}" y2="${db.y.toFixed(2)}" stroke="${color}" stroke-width="0.22" />`,
          svgArrow(da, db, color),
          svgArrow(db, da, color)
        );
      }
    }
  }

  // Solid white break box behind dimension text so dimension line / arc never crosses through the numbers
  const fontSize = 3.2;
  const maskW = text.length * fontSize * 0.62 + 2.4;
  const maskH = fontSize + 1.4;
  parts.push(
    `<rect x="${(lp.x - maskW * 0.5).toFixed(2)}" y="${(lp.y - maskH * 0.5).toFixed(2)}" width="${maskW.toFixed(2)}" height="${maskH.toFixed(2)}" rx="0.5" fill="#ffffff" stroke="none" />`,
    `<text x="${lp.x.toFixed(2)}" y="${(lp.y + 1.1).toFixed(2)}" text-anchor="middle" font-size="${fontSize}" font-family="Consolas, Segoe UI, sans-serif" fill="${color}">${escXml(text)}</text>`
  );

  return `<g>${parts.join('')}</g>`;
}

/**
 * Triggers native Windows / OS print dialog via an isolated hidden iframe with exact @page size.
 */
export function triggerNativePrint(svgMarkup: string, settings: PrintSettings) {
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const doc = iframe.contentDocument || iframe.contentWindow?.document;
  if (!doc || !iframe.contentWindow) {
    document.body.removeChild(iframe);
    return;
  }

  const pageCss = `@page { size: ${settings.paper} ${settings.orientation}; margin: 0; }`;
  doc.open();
  doc.write(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>SolidCAD 打印</title>
<style>
  ${pageCss}
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #fff; overflow: hidden; }
  svg { width: 100%; height: 100%; display: block; }
</style>
</head>
<body>${svgMarkup}</body>
</html>`);
  doc.close();

  const win = iframe.contentWindow;
  window.setTimeout(() => {
    win.focus();
    win.print();
    window.setTimeout(() => {
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
    }, 2000);
  }, 150);
}
