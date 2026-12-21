import {
  ArcEntity,
  CadEntity,
  CircleEntity,
  Constraint,
  DimensionEntity,
  LineEntity,
  ORIGIN_ID,
  PointRef,
  SolveResult,
  SolveState,
  Vec2,
} from './types';
import { EPS, arcPoint, computeAngleDimSector, getEntityPoint } from './math';

export interface DragTarget {
  pointRef?: PointRef;
  entityId?: string;
  delta?: Vec2;
  target?: Vec2;
}

interface VarLayout {
  entityIndex: Map<string, number>; // entityId -> starting var index
  totalVars: number;
  fixedVars: Set<number>;
}

function buildLayout(entities: CadEntity[], constraints: Constraint[]): VarLayout {
  const entityIndex = new Map<string, number>();
  const fixedVars = new Set<number>();
  let idx = 0;

  const fixedEntityIds = new Set<string>();
  for (const e of entities) {
    if (e.fixed) fixedEntityIds.add(e.id);
  }
  for (const c of constraints) {
    if (c.type === 'fixed' && !c.pointRefs?.length) {
      for (const eid of c.entityIds) fixedEntityIds.add(eid);
    }
  }

  for (const e of entities) {
    if (e.type === 'line') {
      entityIndex.set(e.id, idx);
      if (fixedEntityIds.has(e.id)) {
        fixedVars.add(idx);
        fixedVars.add(idx + 1);
        fixedVars.add(idx + 2);
        fixedVars.add(idx + 3);
      }
      idx += 4;
    } else if (e.type === 'circle') {
      entityIndex.set(e.id, idx);
      if (fixedEntityIds.has(e.id)) {
        fixedVars.add(idx);
        fixedVars.add(idx + 1);
        fixedVars.add(idx + 2);
      }
      idx += 3;
    } else if (e.type === 'arc') {
      entityIndex.set(e.id, idx);
      if (fixedEntityIds.has(e.id)) {
        fixedVars.add(idx);
        fixedVars.add(idx + 1);
        fixedVars.add(idx + 2);
        fixedVars.add(idx + 3);
        fixedVars.add(idx + 4);
      }
      idx += 5;
    } else if (e.type === 'point') {
      entityIndex.set(e.id, idx);
      if (fixedEntityIds.has(e.id)) {
        fixedVars.add(idx);
        fixedVars.add(idx + 1);
      }
      idx += 2;
    }
  }

  return { entityIndex, totalVars: idx, fixedVars };
}

function packVars(entities: CadEntity[], layout: VarLayout): Float64Array {
  const x = new Float64Array(layout.totalVars);
  for (const e of entities) {
    const i = layout.entityIndex.get(e.id);
    if (i === undefined) continue;
    if (e.type === 'line') {
      x[i] = e.x1;
      x[i + 1] = e.y1;
      x[i + 2] = e.x2;
      x[i + 3] = e.y2;
    } else if (e.type === 'circle') {
      x[i] = e.cx;
      x[i + 1] = e.cy;
      x[i + 2] = e.r;
    } else if (e.type === 'arc') {
      x[i] = e.cx;
      x[i + 1] = e.cy;
      x[i + 2] = e.r;
      x[i + 3] = e.startAngle;
      x[i + 4] = e.endAngle;
    } else if (e.type === 'point') {
      x[i] = e.x;
      x[i + 1] = e.y;
    }
  }
  return x;
}

function unpackEntities(entities: CadEntity[], x: Float64Array, layout: VarLayout): CadEntity[] {
  return entities.map((e) => {
    const i = layout.entityIndex.get(e.id);
    if (i === undefined) return { ...e };
    if (e.type === 'line') {
      return { ...e, x1: x[i], y1: x[i + 1], x2: x[i + 2], y2: x[i + 3] };
    }
    if (e.type === 'circle') {
      return { ...e, cx: x[i], cy: x[i + 1], r: Math.max(0.05, Math.abs(x[i + 2])) };
    }
    if (e.type === 'arc') {
      return {
        ...e,
        cx: x[i],
        cy: x[i + 1],
        r: Math.max(0.05, Math.abs(x[i + 2])),
        startAngle: x[i + 3],
        endAngle: x[i + 4],
      };
    }
    if (e.type === 'point') {
      return { ...e, x: x[i], y: x[i + 1] };
    }
    return { ...e };
  });
}

function getPtFromX(
  x: Float64Array,
  layout: VarLayout,
  entityMap: Map<string, CadEntity>,
  ref: PointRef
): Vec2 | null {
  if (ref.entityId === ORIGIN_ID) return { x: 0, y: 0 };
  const ent = entityMap.get(ref.entityId);
  const i = layout.entityIndex.get(ref.entityId);
  if (!ent || i === undefined) return null;
  if (ent.type === 'line') {
    if (ref.kind === 'start') return { x: x[i], y: x[i + 1] };
    if (ref.kind === 'end') return { x: x[i + 2], y: x[i + 3] };
    return { x: (x[i] + x[i + 2]) * 0.5, y: (x[i + 1] + x[i + 3]) * 0.5 };
  }
  if (ent.type === 'circle') {
    const r = Math.abs(x[i + 2]);
    if (ref.kind === 'quadN') return { x: x[i], y: x[i + 1] + r };
    if (ref.kind === 'quadS') return { x: x[i], y: x[i + 1] - r };
    if (ref.kind === 'quadE') return { x: x[i] + r, y: x[i + 1] };
    if (ref.kind === 'quadW') return { x: x[i] - r, y: x[i + 1] };
    return { x: x[i], y: x[i + 1] };
  }
  if (ent.type === 'arc') {
    const r = Math.abs(x[i + 2]);
    if (ref.kind === 'center') return { x: x[i], y: x[i + 1] };
    if (ref.kind === 'quadN') return { x: x[i], y: x[i + 1] + r };
    if (ref.kind === 'quadS') return { x: x[i], y: x[i + 1] - r };
    if (ref.kind === 'quadE') return { x: x[i] + r, y: x[i + 1] };
    if (ref.kind === 'quadW') return { x: x[i] - r, y: x[i + 1] };
    if (ref.kind === 'start') {
      return { x: x[i] + x[i + 2] * Math.cos(x[i + 3]), y: x[i + 1] + x[i + 2] * Math.sin(x[i + 3]) };
    }
    if (ref.kind === 'end') {
      return { x: x[i] + x[i + 2] * Math.cos(x[i + 4]), y: x[i + 1] + x[i + 2] * Math.sin(x[i + 4]) };
    }
    const midA = (x[i + 3] + x[i + 4]) * 0.5;
    return { x: x[i] + x[i + 2] * Math.cos(midA), y: x[i + 1] + x[i + 2] * Math.sin(midA) };
  }
  if (ent.type === 'point') {
    return { x: x[i], y: x[i + 1] };
  }
  return null;
}

interface ResidualEntry {
  constraintId: string;
  value: number;
}

function evalResiduals(
  x: Float64Array,
  x0: Float64Array,
  layout: VarLayout,
  entityMap: Map<string, CadEntity>,
  constraints: Constraint[],
  drag?: DragTarget
): ResidualEntry[] {
  const out: ResidualEntry[] = [];

  for (const c of constraints) {
    if (c.type === 'horizontal') {
      if (c.pointRefs && c.pointRefs.length >= 2) {
        const a = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
        const b = getPtFromX(x, layout, entityMap, c.pointRefs[1]);
        if (a && b) out.push({ constraintId: c.id, value: b.y - a.y });
      } else {
        const i = layout.entityIndex.get(c.entityIds[0]);
        if (i !== undefined) out.push({ constraintId: c.id, value: x[i + 3] - x[i + 1] });
      }
    } else if (c.type === 'vertical') {
      if (c.pointRefs && c.pointRefs.length >= 2) {
        const a = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
        const b = getPtFromX(x, layout, entityMap, c.pointRefs[1]);
        if (a && b) out.push({ constraintId: c.id, value: b.x - a.x });
      } else {
        const i = layout.entityIndex.get(c.entityIds[0]);
        if (i !== undefined) out.push({ constraintId: c.id, value: x[i + 2] - x[i] });
      }
    } else if (c.type === 'coincident' && c.pointRefs && c.pointRefs.length >= 2) {
      const a = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
      const b = getPtFromX(x, layout, entityMap, c.pointRefs[1]);
      if (a && b) {
        out.push({ constraintId: c.id, value: a.x - b.x });
        out.push({ constraintId: c.id, value: a.y - b.y });
      }
    } else if (c.type === 'midpoint' && c.pointRefs && c.pointRefs.length >= 1 && c.entityIds.length >= 1) {
      const p = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
      const li = layout.entityIndex.get(c.entityIds[0]);
      if (p && li !== undefined) {
        out.push({ constraintId: c.id, value: p.x - (x[li] + x[li + 2]) * 0.5 });
        out.push({ constraintId: c.id, value: p.y - (x[li + 1] + x[li + 3]) * 0.5 });
      }
    } else if (c.type === 'fixed' && c.pointRefs && c.pointRefs.length >= 1 && c.anchor) {
      const p = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
      if (p) {
        out.push({ constraintId: c.id, value: (p.x - c.anchor.x) * 4 });
        out.push({ constraintId: c.id, value: (p.y - c.anchor.y) * 4 });
      }
    } else if (c.type === 'equal' && c.entityIds.length >= 2) {
      const eA = entityMap.get(c.entityIds[0]);
      const eB = entityMap.get(c.entityIds[1]);
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (eA && eB && iA !== undefined && iB !== undefined) {
        if (eA.type === 'line' && eB.type === 'line') {
          const lA = Math.hypot(x[iA + 2] - x[iA], x[iA + 3] - x[iA + 1]);
          const lB = Math.hypot(x[iB + 2] - x[iB], x[iB + 3] - x[iB + 1]);
          out.push({ constraintId: c.id, value: lA - lB });
        } else if ((eA.type === 'circle' || eA.type === 'arc') && (eB.type === 'circle' || eB.type === 'arc')) {
          out.push({ constraintId: c.id, value: x[iA + 2] - x[iB + 2] });
        }
      }
    } else if (c.type === 'parallel' && c.entityIds.length >= 2) {
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (iA !== undefined && iB !== undefined) {
        const dxA = x[iA + 2] - x[iA];
        const dyA = x[iA + 3] - x[iA + 1];
        const dxB = x[iB + 2] - x[iB];
        const dyB = x[iB + 3] - x[iB + 1];
        const norm = Math.max(1, Math.hypot(dxA, dyA) * Math.hypot(dxB, dyB));
        out.push({ constraintId: c.id, value: ((dxA * dyB - dyA * dxB) / norm) * 50 });
      }
    } else if (c.type === 'perpendicular' && c.entityIds.length >= 2) {
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (iA !== undefined && iB !== undefined) {
        const dxA = x[iA + 2] - x[iA];
        const dyA = x[iA + 3] - x[iA + 1];
        const dxB = x[iB + 2] - x[iB];
        const dyB = x[iB + 3] - x[iB + 1];
        const norm = Math.max(1, Math.hypot(dxA, dyA) * Math.hypot(dxB, dyB));
        out.push({ constraintId: c.id, value: ((dxA * dxB + dyA * dyB) / norm) * 50 });
      }
    } else if (c.type === 'concentric' && c.entityIds.length >= 2) {
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (iA !== undefined && iB !== undefined) {
        out.push({ constraintId: c.id, value: x[iA] - x[iB] });
        out.push({ constraintId: c.id, value: x[iA + 1] - x[iB + 1] });
      }
    } else if (c.type === 'tangent' && c.entityIds.length >= 2) {
      const eA = entityMap.get(c.entityIds[0]);
      const eB = entityMap.get(c.entityIds[1]);
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (eA && eB && iA !== undefined && iB !== undefined) {
        if (eA.type === 'line' && (eB.type === 'circle' || eB.type === 'arc')) {
          const dx = x[iA + 2] - x[iA];
          const dy = x[iA + 3] - x[iA + 1];
          const len = Math.max(EPS, Math.hypot(dx, dy));
          const distLine = Math.abs((x[iB] - x[iA]) * dy - (x[iB + 1] - x[iA + 1]) * dx) / len;
          out.push({ constraintId: c.id, value: distLine - Math.abs(x[iB + 2]) });
        } else if ((eA.type === 'circle' || eA.type === 'arc') && eB.type === 'line') {
          const dx = x[iB + 2] - x[iB];
          const dy = x[iB + 3] - x[iB + 1];
          const len = Math.max(EPS, Math.hypot(dx, dy));
          const distLine = Math.abs((x[iA] - x[iB]) * dy - (x[iA + 1] - x[iB + 1]) * dx) / len;
          out.push({ constraintId: c.id, value: distLine - Math.abs(x[iA + 2]) });
        } else if ((eA.type === 'circle' || eA.type === 'arc') && (eB.type === 'circle' || eB.type === 'arc')) {
          const d = Math.hypot(x[iA] - x[iB], x[iA + 1] - x[iB + 1]);
          const rSum = Math.abs(x[iA + 2]) + Math.abs(x[iB + 2]);
          const rDiff = Math.abs(Math.abs(x[iA + 2]) - Math.abs(x[iB + 2]));
          const resExt = d - rSum;
          const resInt = d - rDiff;
          out.push({ constraintId: c.id, value: Math.abs(resExt) <= Math.abs(resInt) ? resExt : resInt });
        }
      }
    } else if (c.type === 'length' && c.value !== undefined) {
      const i = layout.entityIndex.get(c.entityIds[0]);
      if (i !== undefined) {
        const len = Math.hypot(x[i + 2] - x[i], x[i + 3] - x[i + 1]);
        out.push({ constraintId: c.id, value: len - c.value });
      }
    } else if ((c.type === 'distance' || c.type === 'distanceX' || c.type === 'distanceY') && c.value !== undefined) {
      let a: Vec2 | null = null;
      let b: Vec2 | null = null;
      if (c.pointRefs && c.pointRefs.length >= 2) {
        a = getPtFromX(x, layout, entityMap, c.pointRefs[0]);
        b = getPtFromX(x, layout, entityMap, c.pointRefs[1]);
      } else if (c.entityIds.length === 1) {
        const i = layout.entityIndex.get(c.entityIds[0]);
        if (i !== undefined) {
          a = { x: x[i], y: x[i + 1] };
          b = { x: x[i + 2], y: x[i + 3] };
        }
      }
      if (a && b) {
        if (c.type === 'distance') {
          out.push({ constraintId: c.id, value: Math.hypot(b.x - a.x, b.y - a.y) - c.value });
        } else if (c.type === 'distanceX') {
          let s = b.x - a.x >= 0 ? 1 : -1;
          if (c.pointRefs && c.pointRefs.length >= 2) {
            const a0 = getPtFromX(x0, layout, entityMap, c.pointRefs[0]);
            const b0 = getPtFromX(x0, layout, entityMap, c.pointRefs[1]);
            if (a0 && b0 && Math.abs(b0.x - a0.x) > 1e-6) {
              s = b0.x >= a0.x ? 1 : -1;
            }
          }
          out.push({ constraintId: c.id, value: (b.x - a.x) * s - c.value });
        } else {
          let s = b.y - a.y >= 0 ? 1 : -1;
          if (c.pointRefs && c.pointRefs.length >= 2) {
            const a0 = getPtFromX(x0, layout, entityMap, c.pointRefs[0]);
            const b0 = getPtFromX(x0, layout, entityMap, c.pointRefs[1]);
            if (a0 && b0 && Math.abs(b0.y - a0.y) > 1e-6) {
              s = b0.y >= a0.y ? 1 : -1;
            }
          }
          out.push({ constraintId: c.id, value: (b.y - a.y) * s - c.value });
        }
      }
    } else if (c.type === 'radius' && c.value !== undefined) {
      const i = layout.entityIndex.get(c.entityIds[0]);
      if (i !== undefined) out.push({ constraintId: c.id, value: Math.abs(x[i + 2]) - c.value });
    } else if (c.type === 'diameter' && c.value !== undefined) {
      const i = layout.entityIndex.get(c.entityIds[0]);
      if (i !== undefined) out.push({ constraintId: c.id, value: 2 * Math.abs(x[i + 2]) - c.value });
    } else if (c.type === 'angle' && c.value !== undefined && c.entityIds.length >= 2) {
      const iA = layout.entityIndex.get(c.entityIds[0]);
      const iB = layout.entityIndex.get(c.entityIds[1]);
      if (iA !== undefined && iB !== undefined) {
        const dxA = x[iA + 2] - x[iA];
        const dyA = x[iA + 3] - x[iA + 1];
        const dxB = x[iB + 2] - x[iB];
        const dyB = x[iB + 3] - x[iB + 1];
        const lA = Math.max(EPS, Math.hypot(dxA, dyA));
        const lB = Math.max(EPS, Math.hypot(dxB, dyB));
        const sign = c.angleSign ?? 1;
        const cosCur = Math.max(-1, Math.min(1, sign * ((dxA * dxB + dyA * dyB) / (lA * lB))));
        const cosTarget = Math.cos((c.value * Math.PI) / 180);
        out.push({ constraintId: c.id, value: (cosCur - cosTarget) * 50 });
      }
    }
  }

  // Soft drag target pull (allows interactive dragging of constrained sketches like SOLIDWORKS)
  if (drag && drag.pointRef && drag.target) {
    const p = getPtFromX(x, layout, entityMap, drag.pointRef);
    if (p) {
      out.push({ constraintId: '__drag__', value: (p.x - drag.target.x) * 0.2 });
      out.push({ constraintId: '__drag__', value: (p.y - drag.target.y) * 0.2 });
    }
  }

  // Tiny regularization towards initial state so under-defined geometry moves minimally.
  // For circles/arcs WITHOUT explicit radius/diameter/equal constraints, give radius higher stiffness
  // so circle-edge distance constraints translate cx/cy instead of resizing r.
  const radiusConstrainedIds = new Set<string>();
  for (const c of constraints) {
    if (c.type === 'radius' || c.type === 'diameter' || c.type === 'equal') {
      for (const eid of c.entityIds) radiusConstrainedIds.add(eid);
    }
  }
  const radiusVarIndices = new Set<number>();
  for (const [eid, ent] of entityMap) {
    if ((ent.type === 'circle' || ent.type === 'arc') && !radiusConstrainedIds.has(eid)) {
      const idx = layout.entityIndex.get(eid);
      if (idx !== undefined) radiusVarIndices.add(idx + 2);
    }
  }
  for (let i = 0; i < x.length; i++) {
    if (!layout.fixedVars.has(i)) {
      const w = radiusVarIndices.has(i) ? 1e-2 : 1e-4;
      out.push({ constraintId: '__reg__', value: (x[i] - x0[i]) * w });
    }
  }

  return out;
}

function solveLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const M = new Float64Array(A);
  const rhs = new Float64Array(b);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(M[row * n + col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-12) continue;
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k];
        M[col * n + k] = M[pivotRow * n + k];
        M[pivotRow * n + k] = tmp;
      }
      const tmpB = rhs[col];
      rhs[col] = rhs[pivotRow];
      rhs[pivotRow] = tmpB;
    }
    const diag = M[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col] / diag;
      if (Math.abs(factor) < 1e-15) continue;
      for (let k = col; k < n; k++) {
        M[row * n + k] -= factor * M[col * n + k];
      }
      rhs[row] -= factor * rhs[col];
    }
  }

  const sol = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = rhs[row];
    for (let k = row + 1; k < n; k++) {
      sum -= M[row * n + k] * sol[k];
    }
    const diag = M[row * n + row];
    sol[row] = Math.abs(diag) > 1e-12 ? sum / diag : 0;
  }
  return sol;
}

export function solveConstraints(
  entities: CadEntity[],
  constraints: Constraint[],
  drag?: DragTarget,
  maxIterations = 35
): SolveResult {
  if (constraints.length === 0 && !drag) {
    const entityStates: Record<string, SolveState> = {};
    for (const e of entities) entityStates[e.id] = e.fixed ? 'fully' : 'under';
    return {
      entities: entities.map((e) => ({ ...e })),
      status: entities.length > 0 && entities.every((e) => e.fixed) ? 'fully' : 'under',
      maxResidual: 0,
      conflictingConstraintIds: [],
      entityStates,
      iterations: 0,
    };
  }

  const layout = buildLayout(entities, constraints);
  const entityMap = new Map<string, CadEntity>();
  for (const e of entities) entityMap.set(e.id, e);

  const freeIndices: number[] = [];
  for (let i = 0; i < layout.totalVars; i++) {
    if (!layout.fixedVars.has(i)) freeIndices.push(i);
  }
  const nFree = freeIndices.length;

  const x0 = packVars(entities, layout);
  const x = new Float64Array(x0);

  let lambda = 1e-3;
  let iterations = 0;
  const h = 1e-5;

  if (nFree > 0) {
    for (let iter = 0; iter < maxIterations; iter++) {
      iterations = iter + 1;
      const resList = evalResiduals(x, x0, layout, entityMap, constraints, drag);
      const m = resList.length;
      if (m === 0) break;

      let cost = 0;
      let maxRealRes = 0;
      for (let r = 0; r < m; r++) {
        const v = resList[r].value;
        cost += v * v;
        if (resList[r].constraintId !== '__reg__' && resList[r].constraintId !== '__drag__') {
          if (Math.abs(v) > maxRealRes) maxRealRes = Math.abs(v);
        }
      }
      if (maxRealRes < 1e-5 && !drag) break;

      // Finite-difference Jacobian J (m x nFree)
      const J = new Float64Array(m * nFree);
      for (let col = 0; col < nFree; col++) {
        const varIdx = freeIndices[col];
        const orig = x[varIdx];
        x[varIdx] = orig + h;
        const rPlus = evalResiduals(x, x0, layout, entityMap, constraints, drag);
        x[varIdx] = orig;
        for (let r = 0; r < m; r++) {
          J[r * nFree + col] = (rPlus[r].value - resList[r].value) / h;
        }
      }

      // Compute J^T J and -J^T r
      const JTJ = new Float64Array(nFree * nFree);
      const JTr = new Float64Array(nFree);
      for (let i = 0; i < nFree; i++) {
        let sumR = 0;
        for (let r = 0; r < m; r++) {
          sumR += J[r * nFree + i] * resList[r].value;
        }
        JTr[i] = -sumR;
        for (let j = i; j < nFree; j++) {
          let sum = 0;
          for (let r = 0; r < m; r++) {
            sum += J[r * nFree + i] * J[r * nFree + j];
          }
          JTJ[i * nFree + j] = sum;
          JTJ[j * nFree + i] = sum;
        }
        JTJ[i * nFree + i] += lambda;
      }

      const delta = solveLinearSystem(JTJ, JTr, nFree);
      if (!delta) break;

      let stepNorm = 0;
      const xTry = new Float64Array(x);
      for (let i = 0; i < nFree; i++) {
        // Clamp individual step to avoid jumping to faraway roots
        const d = Math.max(-500, Math.min(500, delta[i]));
        stepNorm += d * d;
        xTry[freeIndices[i]] += d;
      }

      const tryRes = evalResiduals(xTry, x0, layout, entityMap, constraints, drag);
      let tryCost = 0;
      for (let r = 0; r < tryRes.length; r++) tryCost += tryRes[r].value * tryRes[r].value;

      if (tryCost < cost) {
        x.set(xTry);
        lambda = Math.max(1e-7, lambda * 0.3);
        if (Math.sqrt(stepNorm) < 1e-6) break;
      } else {
        lambda = Math.min(1e6, lambda * 5);
      }
    }
  }

  // Evaluate final residuals without drag/reg to detect conflicts
  const finalRes = evalResiduals(x, x0, layout, entityMap, constraints);
  const conflictingSet = new Set<string>();
  let maxResidual = 0;
  for (const r of finalRes) {
    if (r.constraintId === '__reg__' || r.constraintId === '__drag__') continue;
    const absV = Math.abs(r.value);
    if (absV > maxResidual) maxResidual = absV;
    if (absV > 0.05) conflictingSet.add(r.constraintId);
  }

  const solvedEntities = unpackEntities(entities, x, layout);

  // Sync driven/driving dimension display values
  const syncedEntities = syncDimensions(solvedEntities, constraints);

  // Compute entity status (under / fully / over)
  const conflictEntityIds = new Set<string>();
  for (const c of constraints) {
    if (conflictingSet.has(c.id)) {
      c.entityIds.forEach((id) => conflictEntityIds.add(id));
      c.pointRefs?.forEach((p) => conflictEntityIds.add(p.entityId));
    }
  }

  const constraintCountByEntity = new Map<string, number>();
  for (const c of constraints) {
    for (const eid of c.entityIds) {
      constraintCountByEntity.set(eid, (constraintCountByEntity.get(eid) || 0) + 1);
    }
    if (c.pointRefs) {
      for (const pr of c.pointRefs) {
        constraintCountByEntity.set(pr.entityId, (constraintCountByEntity.get(pr.entityId) || 0) + 1);
      }
    }
  }

  const entityStates: Record<string, SolveState> = {};
  let hasUnder = false;
  for (const e of syncedEntities) {
    if (e.type === 'text' || e.type === 'dimension') {
      entityStates[e.id] = 'fully';
      continue;
    }
    if (conflictEntityIds.has(e.id)) {
      entityStates[e.id] = 'over';
    } else if (e.fixed) {
      entityStates[e.id] = 'fully';
    } else {
      const dof = e.type === 'line' ? 4 : e.type === 'circle' ? 3 : e.type === 'point' ? 2 : 5;
      const cnt = constraintCountByEntity.get(e.id) || 0;
      if (cnt >= dof) {
        entityStates[e.id] = 'fully';
      } else {
        entityStates[e.id] = 'under';
        hasUnder = true;
      }
    }
  }

  const status: SolveState =
    conflictingSet.size > 0 ? 'over' : hasUnder ? 'under' : 'fully';

  return {
    entities: syncedEntities,
    status,
    maxResidual,
    conflictingConstraintIds: Array.from(conflictingSet),
    entityStates,
    iterations,
  };
}

export function syncDimensions(entities: CadEntity[], _constraints: Constraint[]): CadEntity[] {
  const byId = new Map<string, CadEntity>();
  for (const e of entities) byId.set(e.id, e);

  return entities.map((e) => {
    if (e.type !== 'dimension') return e;
    const dim: DimensionEntity = { ...e };
    if (dim.dimKind === 'radius' || dim.dimKind === 'diameter') {
      const target = byId.get(dim.entityIds[0]);
      if (target && (target.type === 'circle' || target.type === 'arc')) {
        dim.value = dim.dimKind === 'radius' ? target.r : target.r * 2;
      }
    } else if (dim.dimKind === 'angle' && dim.entityIds.length >= 2) {
      const l1 = byId.get(dim.entityIds[0]) as LineEntity | undefined;
      const l2 = byId.get(dim.entityIds[1]) as LineEntity | undefined;
      if (l1?.type === 'line' && l2?.type === 'line') {
        const sec = computeAngleDimSector(l1, l2, { x: dim.offsetX, y: dim.offsetY });
        if (sec) {
          dim.value = sec.sweepDeg;
        }
      }
    } else {
      let a: Vec2 | null = null;
      let b: Vec2 | null = null;
      if (dim.pointRefs && dim.pointRefs.length >= 2) {
        const prA = dim.pointRefs[0];
        const prB = dim.pointRefs[1];
        a = prA.entityId === ORIGIN_ID ? { x: 0, y: 0 } : byId.get(prA.entityId) ? getEntityPoint(byId.get(prA.entityId)!, prA.kind) : null;
        b = prB.entityId === ORIGIN_ID ? { x: 0, y: 0 } : byId.get(prB.entityId) ? getEntityPoint(byId.get(prB.entityId)!, prB.kind) : null;
      } else if (dim.entityIds.length === 1) {
        const ent = byId.get(dim.entityIds[0]);
        if (ent?.type === 'line') {
          a = { x: ent.x1, y: ent.y1 };
          b = { x: ent.x2, y: ent.y2 };
        }
      }
      if (a && b) {
        if (dim.dimKind === 'horizontal') dim.value = Math.abs(b.x - a.x);
        else if (dim.dimKind === 'vertical') dim.value = Math.abs(b.y - a.y);
        else dim.value = Math.hypot(b.x - a.x, b.y - a.y);
      }
    }
    return dim;
  });
}

// Helper for getting exact endpoints of arc when needed externally
export function getArcEndpoints(arc: ArcEntity): { start: Vec2; end: Vec2 } {
  return {
    start: arcPoint(arc, arc.startAngle),
    end: arcPoint(arc, arc.endAngle),
  };
}

export function getCircleCenter(c: CircleEntity): Vec2 {
  return { x: c.cx, y: c.cy };
}
