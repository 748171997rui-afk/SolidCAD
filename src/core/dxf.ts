import {
  ArcEntity,
  CadDocument,
  CadEntity,
  CircleEntity,
  Constraint,
  DEFAULT_LAYERS,
  DimensionEntity,
  Layer,
  LineEntity,
  LineType,
  RawDxfEntity,
  TextEntity,
  genId,
} from './types';
import { getEntityPoint, normalizeAngle, sampleSplinePoints } from './math';

const ACI_PALETTE: Record<number, string> = {
  1: '#ff4d4f', // Red
  2: '#fadb14', // Yellow
  3: '#52c41a', // Green
  4: '#13c2c2', // Cyan
  5: '#4096ff', // Blue
  6: '#eb2f96', // Magenta
  7: '#e6edf3', // White/Light
  8: '#8c8c8c', // Dark Gray
  9: '#bfbfbf', // Light Gray
  30: '#fa8c16', // Orange
  40: '#d4b106',
  140: '#2f54eb',
  250: '#595959',
};

export function aciToHex(aci: number): string {
  const abs = Math.abs(aci);
  if (ACI_PALETTE[abs]) return ACI_PALETTE[abs];
  return '#e6edf3';
}

export function hexToAci(hex: string): number {
  const norm = hex.toLowerCase();
  for (const [k, v] of Object.entries(ACI_PALETTE)) {
    if (v.toLowerCase() === norm) return Number(k);
  }
  const r = parseInt(norm.slice(1, 3), 16) || 200;
  const g = parseInt(norm.slice(3, 5), 16) || 200;
  const b = parseInt(norm.slice(5, 7), 16) || 200;
  if (r > 200 && g > 200 && b > 200) return 7;
  if (r > 180 && g < 110 && b < 110) return 1;
  if (r > 180 && g > 170 && b < 100) return 2;
  if (g > 160 && r < 140 && b < 140) return 3;
  if (g > 160 && b > 160 && r < 100) return 4;
  if (b > 170 && r < 130) return 5;
  if (r > 170 && b > 140 && g < 110) return 6;
  return 7;
}

function normalizeLineType(lt?: string): LineType {
  if (!lt) return 'CONTINUOUS';
  const u = lt.toUpperCase();
  if (u.includes('CENTER')) return 'CENTER';
  if (u.includes('DASHDOT')) return 'DASHDOT';
  if (u.includes('DASH') || u.includes('HIDDEN')) return 'DASHED';
  return 'CONTINUOUS';
}

interface Pair {
  code: number;
  value: string;
}

function tokenizeDxf(content: string): Pair[] {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const pairs: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const codeStr = lines[i].trim();
    if (codeStr === '') continue;
    const code = parseInt(codeStr, 10);
    if (Number.isNaN(code)) continue;
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

function cleanMText(raw: string): string {
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\{\\[^;]*;([^}]*)\}/g, '$1')
    .replace(/[{}]/g, '')
    .trim();
}

function lwPolylineToEntities(
  pairs: Pair[],
  layer: string,
  color?: string,
  lineType?: LineType
): CadEntity[] {
  const verts: Array<{ x: number; y: number; bulge: number }> = [];
  let closed = false;
  let cur: { x: number; y: number; bulge: number } | null = null;

  for (const p of pairs) {
    if (p.code === 70) {
      closed = (parseInt(p.value, 10) & 1) === 1;
    } else if (p.code === 10) {
      if (cur) verts.push(cur);
      cur = { x: parseFloat(p.value) || 0, y: 0, bulge: 0 };
    } else if (p.code === 20 && cur) {
      cur.y = parseFloat(p.value) || 0;
    } else if (p.code === 42 && cur) {
      cur.bulge = parseFloat(p.value) || 0;
    }
  }
  if (cur) verts.push(cur);

  const out: CadEntity[] = [];
  const count = closed ? verts.length : verts.length - 1;
  for (let i = 0; i < count; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) continue;
    if (Math.abs(a.bulge) < 1e-6) {
      out.push({
        id: genId('ln'),
        type: 'line',
        layer,
        color,
        lineType,
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
      });
    } else {
      // Convert bulge segment to ArcEntity
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const chord = Math.hypot(dx, dy);
      const theta = 4 * Math.atan(Math.abs(a.bulge));
      const r = chord / (2 * Math.sin(theta * 0.5));
      const h = (r * Math.cos(theta * 0.5)) * (a.bulge > 0 ? 1 : -1);
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const nx = -dy / chord;
      const ny = dx / chord;
      const cx = mx + nx * h;
      const cy = my + ny * h;
      const angA = normalizeAngle(Math.atan2(a.y - cy, a.x - cx));
      const angB = normalizeAngle(Math.atan2(b.y - cy, b.x - cx));
      out.push({
        id: genId('arc'),
        type: 'arc',
        layer,
        color,
        lineType,
        cx,
        cy,
        r,
        startAngle: a.bulge > 0 ? angA : angB,
        endAngle: a.bulge > 0 ? angB : angA,
      });
    }
  }
  return out;
}

export function parseDxf(content: string): CadDocument {
  const pairs = tokenizeDxf(content);
  const layersMap = new Map<string, Layer>();
  for (const l of DEFAULT_LAYERS) layersMap.set(l.name, { ...l });

  const entities: CadEntity[] = [];
  const rawDxfEntities: RawDxfEntity[] = [];
  const rawDxfBlocks: string[] = [];
  let metaChunks: string[] = [];

  let i = 0;
  let currentSection = '';

  while (i < pairs.length) {
    const p = pairs[i];

    // Collect SolidCAD parametric metadata embedded in 999 comments
    if (p.code === 999 && p.value.startsWith('SOLIDCAD_META:')) {
      metaChunks.push(p.value.slice('SOLIDCAD_META:'.length));
      i++;
      continue;
    }

    if (p.code === 0 && p.value === 'SECTION' && i + 1 < pairs.length && pairs[i + 1].code === 2) {
      currentSection = pairs[i + 1].value.toUpperCase();
      i += 2;
      continue;
    }
    if (p.code === 0 && p.value === 'ENDSEC') {
      currentSection = '';
      i++;
      continue;
    }

    if (currentSection === 'TABLES' && p.code === 0 && p.value === 'LAYER') {
      i++;
      let name = '';
      let aci = 7;
      let lineType: LineType = 'CONTINUOUS';
      let lineWeight = 0.25;
      let visible = true;
      let locked = false;

      while (i < pairs.length && pairs[i].code !== 0) {
        const tp = pairs[i];
        if (tp.code === 2) name = tp.value;
        else if (tp.code === 62) {
          const val = parseInt(tp.value, 10);
          if (!Number.isNaN(val)) {
            visible = val >= 0;
            aci = Math.abs(val) || 7;
          }
        } else if (tp.code === 6) lineType = normalizeLineType(tp.value);
        else if (tp.code === 370) {
          const lw = parseInt(tp.value, 10);
          if (lw > 0) lineWeight = lw / 100;
        } else if (tp.code === 70) {
          const flags = parseInt(tp.value, 10) || 0;
          if ((flags & 4) !== 0) locked = true;
          if ((flags & 1) !== 0) visible = false;
        }
        i++;
      }
      if (name) {
        layersMap.set(name, {
          name,
          color: aciToHex(aci),
          aci,
          lineType,
          lineWeight,
          visible,
          locked,
        });
      }
      continue;
    }

    if (currentSection === 'ENTITIES' && p.code === 0 && p.value !== 'ENDSEC' && p.value !== 'EOF') {
      const dxfType = p.value.toUpperCase();
      i++;
      const entPairs: Pair[] = [];
      while (i < pairs.length && pairs[i].code !== 0) {
        entPairs.push(pairs[i]);
        i++;
      }

      const getStr = (code: number, def = '') => entPairs.find((x) => x.code === code)?.value ?? def;
      const getNum = (code: number, def = 0) => {
        const raw = entPairs.find((x) => x.code === code)?.value;
        const n = raw !== undefined ? parseFloat(raw) : NaN;
        return Number.isFinite(n) ? n : def;
      };

      const layer = getStr(8, '0') || '0';
      if (!layersMap.has(layer)) {
        layersMap.set(layer, {
          name: layer,
          color: '#e6edf3',
          aci: 7,
          lineType: 'CONTINUOUS',
          lineWeight: 0.25,
          visible: true,
          locked: false,
        });
      }

      const aciRaw = entPairs.find((x) => x.code === 62)?.value;
      const color = aciRaw && parseInt(aciRaw, 10) !== 256 ? aciToHex(parseInt(aciRaw, 10)) : undefined;
      const ltRaw = entPairs.find((x) => x.code === 6)?.value;
      const lineType = ltRaw && ltRaw.toUpperCase() !== 'BYLAYER' ? normalizeLineType(ltRaw) : undefined;
      const construction = lineType === 'CENTER' || layer === '中心线';

      if (dxfType === 'LINE') {
        entities.push({
          id: genId('ln'),
          type: 'line',
          layer,
          color,
          lineType,
          construction,
          x1: getNum(10),
          y1: getNum(20),
          x2: getNum(11),
          y2: getNum(21),
        });
      } else if (dxfType === 'CIRCLE') {
        entities.push({
          id: genId('cir'),
          type: 'circle',
          layer,
          color,
          lineType,
          construction,
          cx: getNum(10),
          cy: getNum(20),
          r: Math.max(0.05, getNum(40, 10)),
        });
      } else if (dxfType === 'ARC') {
        entities.push({
          id: genId('arc'),
          type: 'arc',
          layer,
          color,
          lineType,
          construction,
          cx: getNum(10),
          cy: getNum(20),
          r: Math.max(0.05, getNum(40, 10)),
          startAngle: (getNum(50, 0) * Math.PI) / 180,
          endAngle: (getNum(51, 90) * Math.PI) / 180,
        });
      } else if (dxfType === 'LWPOLYLINE') {
        entities.push(...lwPolylineToEntities(entPairs, layer, color, lineType));
      } else if (dxfType === 'POINT') {
        entities.push({
          id: genId('pt'),
          type: 'point',
          layer,
          color,
          x: getNum(10),
          y: getNum(20),
        });
      } else if (dxfType === 'TEXT' || dxfType === 'MTEXT') {
        const text = dxfType === 'MTEXT' ? cleanMText(getStr(1, '')) : getStr(1, '');
        if (text) {
          entities.push({
            id: genId('txt'),
            type: 'text',
            layer,
            color,
            x: getNum(10),
            y: getNum(20),
            text,
            height: Math.max(1, getNum(40, 5)),
            rotation: getNum(50, 0),
          });
        }
      } else {
        // Preserve unsupported entities (HATCH, SPLINE, INSERT, DIMENSION, ELLIPSE, etc.) losslessly
        rawDxfEntities.push({ dxfType, layer, rawPairs: entPairs });
      }
      continue;
    }

    i++;
  }

  // Restore SolidCAD parametric constraints & smart dimensions if embedded
  let constraints: Constraint[] = [];
  let restoredEntities = entities;
  if (metaChunks.length > 0) {
    try {
      const jsonStr = decodeURIComponent(escape(atob(metaChunks.join(''))));
      const meta = JSON.parse(jsonStr) as {
        entities?: CadEntity[];
        constraints?: Constraint[];
      };
      if (Array.isArray(meta.entities) && meta.entities.length > 0) {
        // Use exact parametric entities + constraints when saved by SolidCAD
        restoredEntities = meta.entities;
      }
      if (Array.isArray(meta.constraints)) {
        constraints = meta.constraints;
      }
    } catch {
      // Fall back cleanly to geometry parsed from DXF entities
    }
  }

  return {
    layers: Array.from(layersMap.values()),
    activeLayer: '0',
    entities: restoredEntities,
    constraints,
    rawDxfBlocks,
    rawDxfEntities,
  };
}

function fmt(n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(6)).toString() : '0';
}

export function exportDxf(doc: CadDocument): string {
  const out: string[] = [];
  const push = (code: number, value: string | number) => {
    out.push(String(code), String(value));
  };

  // Embed SolidCAD parametric metadata as standard DXF 999 comments (ignored by AutoCAD/SW, restored by SolidCAD)
  try {
    const payload = JSON.stringify({
      v: 1,
      entities: doc.entities,
      constraints: doc.constraints,
    });
    const b64 = btoa(unescape(encodeURIComponent(payload)));
    for (let i = 0; i < b64.length; i += 180) {
      push(999, `SOLIDCAD_META:${b64.slice(i, i + 180)}`);
    }
  } catch {
    // Non-fatal
  }

  // HEADER (AC1009 = R12 universal compatibility across AutoCAD / SOLIDWORKS / ZWCAD / GstarCAD / LibreCAD)
  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1009');
  push(9, '$INSUNITS');
  push(70, 4); // Millimeters
  push(9, '$MEASUREMENT');
  push(70, 1); // Metric
  push(0, 'ENDSEC');

  // TABLES
  push(0, 'SECTION');
  push(2, 'TABLES');

  // LTYPE table
  push(0, 'TABLE');
  push(2, 'LTYPE');
  push(70, 4);

  const ltypes: Array<{ name: string; desc: string; pattern: number[] }> = [
    { name: 'CONTINUOUS', desc: 'Solid line', pattern: [] },
    { name: 'DASHED', desc: 'Dashed __ __ __', pattern: [6, -3] },
    { name: 'CENTER', desc: 'Center ____ _ ____', pattern: [12, -2, 2, -2] },
    { name: 'DASHDOT', desc: 'Dash dot ___ . ___', pattern: [8, -2, 0, -2] },
  ];
  for (const lt of ltypes) {
    push(0, 'LTYPE');
    push(2, lt.name);
    push(70, 0);
    push(3, lt.desc);
    push(72, 65);
    push(73, lt.pattern.length);
    const totalLen = lt.pattern.reduce((s, v) => s + Math.abs(v), 0);
    push(40, fmt(totalLen));
    for (const seg of lt.pattern) push(49, fmt(seg));
  }
  push(0, 'ENDTAB');

  // LAYER table
  push(0, 'TABLE');
  push(2, 'LAYER');
  push(70, doc.layers.length);
  for (const layer of doc.layers) {
    push(0, 'LAYER');
    push(2, layer.name);
    push(70, layer.locked ? 4 : 0);
    const aci = layer.aci || hexToAci(layer.color);
    push(62, layer.visible ? aci : -aci);
    push(6, layer.lineType || 'CONTINUOUS');
  }
  push(0, 'ENDTAB');

  push(0, 'ENDSEC');

  // ENTITIES
  push(0, 'SECTION');
  push(2, 'ENTITIES');

  const emitCommon = (e: CadEntity) => {
    push(8, e.layer || '0');
    if (e.color) push(62, hexToAci(e.color));
    if (e.lineType) push(6, e.lineType);
    else if (e.construction) push(6, 'CENTER');
  };

  const byId = new Map<string, CadEntity>();
  for (const e of doc.entities) byId.set(e.id, e);

  for (const e of doc.entities) {
    if (e.type === 'line') {
      push(0, 'LINE');
      emitCommon(e);
      push(10, fmt(e.x1));
      push(20, fmt(e.y1));
      push(30, '0');
      push(11, fmt(e.x2));
      push(21, fmt(e.y2));
      push(31, '0');
    } else if (e.type === 'circle') {
      push(0, 'CIRCLE');
      emitCommon(e);
      push(10, fmt(e.cx));
      push(20, fmt(e.cy));
      push(30, '0');
      push(40, fmt(e.r));
    } else if (e.type === 'arc') {
      push(0, 'ARC');
      emitCommon(e);
      push(10, fmt(e.cx));
      push(20, fmt(e.cy));
      push(30, '0');
      push(40, fmt(e.r));
      push(50, fmt((normalizeAngle(e.startAngle) * 180) / Math.PI));
      push(51, fmt((normalizeAngle(e.endAngle) * 180) / Math.PI));
    } else if (e.type === 'spline') {
      const sampled = sampleSplinePoints(e, 10);
      for (let s = 0; s + 1 < sampled.length; s++) {
        push(0, 'LINE');
        emitCommon(e);
        push(10, fmt(sampled[s].x));
        push(20, fmt(sampled[s].y));
        push(30, '0');
        push(11, fmt(sampled[s + 1].x));
        push(21, fmt(sampled[s + 1].y));
        push(31, '0');
      }
    } else if (e.type === 'point') {
      push(0, 'POINT');
      emitCommon(e);
      push(10, fmt(e.x));
      push(20, fmt(e.y));
      push(30, '0');
    } else if (e.type === 'text') {
      push(0, 'TEXT');
      emitCommon(e);
      push(10, fmt(e.x));
      push(20, fmt(e.y));
      push(30, '0');
      push(40, fmt(e.height));
      push(1, e.text);
      if (e.rotation) push(50, fmt(e.rotation));
    } else if (e.type === 'dimension') {
      emitDimensionToDxf(e, byId, push);
    }
  }

  // Re-emit preserved raw DXF entities losslessly
  for (const raw of doc.rawDxfEntities) {
    push(0, raw.dxfType);
    for (const pair of raw.rawPairs) {
      push(pair.code, pair.value);
    }
  }

  push(0, 'ENDSEC');
  push(0, 'EOF');

  return out.join('\r\n') + '\r\n';
}

function emitDimensionToDxf(
  dim: DimensionEntity,
  byId: Map<string, CadEntity>,
  push: (code: number, val: string | number) => void
) {
  const layer = dim.layer || '尺寸标注';
  const label =
    dim.textOverride ||
    (dim.dimKind === 'radius'
      ? `R${dim.value.toFixed(2)}`
      : dim.dimKind === 'diameter'
        ? `%%c${dim.value.toFixed(2)}`
        : dim.dimKind === 'angle'
          ? `${dim.value.toFixed(1)}%%d`
          : dim.value.toFixed(2));

  // Emit clean readable TEXT at dimension label position so AutoCAD / SW always displays it cleanly
  push(0, 'TEXT');
  push(8, layer);
  push(10, fmt(dim.offsetX));
  push(20, fmt(dim.offsetY));
  push(30, '0');
  push(40, '3.5');
  push(1, label);

  // If linear dimension on a line, also emit subtle witness line to dim position
  if (dim.entityIds.length === 1) {
    const target = byId.get(dim.entityIds[0]);
    if (target?.type === 'line') {
      const mid = getEntityPoint(target, 'mid');
      if (mid) {
        push(0, 'LINE');
        push(8, layer);
        push(10, fmt(mid.x));
        push(20, fmt(mid.y));
        push(30, '0');
        push(11, fmt(dim.offsetX));
        push(21, fmt(dim.offsetY));
        push(31, '0');
      }
    }
  }
}
