export interface Vec2 {
  x: number;
  y: number;
}

export type LineType = 'CONTINUOUS' | 'DASHED' | 'CENTER' | 'DASHDOT';

export interface Layer {
  name: string;
  color: string;
  aci: number;
  lineType: LineType;
  lineWeight: number; // mm, e.g. 0.25, 0.35, 0.5
  visible: boolean;
  locked: boolean;
}

export type EntityType = 'line' | 'circle' | 'arc' | 'spline' | 'point' | 'text' | 'dimension';

export interface BaseEntity {
  id: string;
  type: EntityType;
  layer: string;
  color?: string; // undefined => BYLAYER
  lineType?: LineType; // undefined => BYLAYER
  construction?: boolean; // SOLIDWORKS construction / centerline
  fixed?: boolean;
}

export interface LineEntity extends BaseEntity {
  type: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface CircleEntity extends BaseEntity {
  type: 'circle';
  cx: number;
  cy: number;
  r: number;
}

export interface ArcEntity extends BaseEntity {
  type: 'arc';
  cx: number;
  cy: number;
  r: number;
  startAngle: number; // radians, CCW from +X
  endAngle: number;   // radians, CCW from +X
}

export interface SplineEntity extends BaseEntity {
  type: 'spline';
  points: Vec2[];
  closed?: boolean;
}

export interface PointEntity extends BaseEntity {
  type: 'point';
  x: number;
  y: number;
}

export interface TextEntity extends BaseEntity {
  type: 'text';
  x: number;
  y: number;
  text: string;
  height: number;
  rotation: number; // degrees
}

export type PointKind = 'start' | 'end' | 'center' | 'mid' | 'point' | 'quadN' | 'quadS' | 'quadE' | 'quadW';

export interface PointRef {
  entityId: string;
  kind: PointKind;
}

export const ORIGIN_ID = '__origin__';
export const ORIGIN_POINT_REF: PointRef = { entityId: ORIGIN_ID, kind: 'point' };

export type DimensionKind = 'aligned' | 'horizontal' | 'vertical' | 'radius' | 'diameter' | 'angle';

export interface DimensionEntity extends BaseEntity {
  type: 'dimension';
  dimKind: DimensionKind;
  entityIds: string[];
  pointRefs?: PointRef[];
  value: number;
  driving: boolean;
  offsetX: number;
  offsetY: number;
  textOverride?: string;
}

export type CadEntity = LineEntity | CircleEntity | ArcEntity | SplineEntity | PointEntity | TextEntity | DimensionEntity;

export type ConstraintType =
  | 'horizontal'
  | 'vertical'
  | 'coincident'
  | 'midpoint'
  | 'equal'
  | 'parallel'
  | 'perpendicular'
  | 'tangent'
  | 'concentric'
  | 'fixed'
  | 'length'
  | 'distance'
  | 'distanceX'
  | 'distanceY'
  | 'radius'
  | 'diameter'
  | 'angle';

export interface Constraint {
  id: string;
  type: ConstraintType;
  entityIds: string[];
  pointRefs?: PointRef[];
  value?: number;
  dimensionId?: string;
  anchor?: Vec2; // used for fixed point/entity
  angleSign?: 1 | -1; // aligns sector angle with directed line vectors
}

export interface RawDxfEntity {
  dxfType: string;
  layer: string;
  rawPairs: Array<{ code: number; value: string }>;
}

export interface CadDocument {
  layers: Layer[];
  activeLayer: string;
  entities: CadEntity[];
  constraints: Constraint[];
  rawDxfBlocks: string[];
  rawDxfEntities: RawDxfEntity[];
  filePath?: string;
}

export type SolveState = 'under' | 'fully' | 'over';

export interface SolveResult {
  entities: CadEntity[];
  status: SolveState;
  maxResidual: number;
  conflictingConstraintIds: string[];
  entityStates: Record<string, SolveState>;
  iterations: number;
}

export type ToolId =
  | 'select'
  | 'line'
  | 'centerline'
  | 'rect'
  | 'centerRect'
  | 'circle'
  | 'arc3pt'
  | 'arcCenter'
  | 'spline'
  | 'slot'
  | 'polygon'
  | 'point'
  | 'text'
  | 'dimension'
  | 'measure'
  | 'trim'
  | 'extend'
  | 'fillet'
  | 'chamfer'
  | 'offset'
  | 'mirror'
  | 'move'
  | 'copy'
  | 'rotate'
  | 'scale'
  | 'linearPattern'
  | 'circularPattern'
  | 'printWindow';

export type SnapKind =
  | 'endpoint'
  | 'midpoint'
  | 'center'
  | 'quadrant'
  | 'intersection'
  | 'perpendicular'
  | 'tangent'
  | 'nearest'
  | 'origin'
  | 'grid';

export interface InferenceGuide {
  from: Vec2;
  to: Vec2;
  kind: 'horizontal' | 'vertical' | 'extension' | 'perpendicular';
}

export interface SnapResult {
  point: Vec2;
  kind: SnapKind | null;
  entityId?: string;
  pointRef?: PointRef;
  guides: InferenceGuide[];
  inferredConstraint?: 'horizontal' | 'vertical';
}

export const DEFAULT_LAYERS: Layer[] = [
  { name: '0', color: '#e6edf3', aci: 7, lineType: 'CONTINUOUS', lineWeight: 0.35, visible: true, locked: false },
  { name: '轮廓线', color: '#e6edf3', aci: 7, lineType: 'CONTINUOUS', lineWeight: 0.5, visible: true, locked: false },
  { name: '中心线', color: '#ff6b6b', aci: 1, lineType: 'CENTER', lineWeight: 0.18, visible: true, locked: false },
  { name: '虚线', color: '#6cb6ff', aci: 5, lineType: 'DASHED', lineWeight: 0.25, visible: true, locked: false },
  { name: '尺寸标注', color: '#7ee787', aci: 3, lineType: 'CONTINUOUS', lineWeight: 0.18, visible: true, locked: false },
  { name: '文字说明', color: '#f2cc60', aci: 2, lineType: 'CONTINUOUS', lineWeight: 0.25, visible: true, locked: false },
];

let _idCounter = 1;
export function genId(prefix = 'e'): string {
  _idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${_idCounter.toString(36)}`;
}

export function createEmptyDocument(): CadDocument {
  return {
    layers: DEFAULT_LAYERS.map((l) => ({ ...l })),
    activeLayer: '0',
    entities: [],
    constraints: [],
    rawDxfBlocks: [],
    rawDxfEntities: [],
  };
}
