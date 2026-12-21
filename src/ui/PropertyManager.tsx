import React, { useState } from 'react';
import { Eye, EyeOff, Lock, Unlock, Plus, Trash2, Layers, Sliders, FileCode2 } from 'lucide-react';
import {
  CadDocument,
  CadEntity,
  Constraint,
  ConstraintType,
  Layer,
  LineType,
  PointRef,
  ToolId,
} from '../core/types';
import { ToolParams } from '../canvas/Viewport';

interface PropertyManagerProps {
  doc: CadDocument;
  activeTool: ToolId;
  toolParams: ToolParams;
  onChangeToolParams: (patch: Partial<ToolParams>) => void;
  selectedIds: Set<string>;
  selectedPoints: PointRef[];
  conflictingConstraintIds: Set<string>;
  onAddConstraint: (type: ConstraintType) => void;
  onDeleteConstraint: (id: string) => void;
  onUpdateEntity: (id: string, patch: Partial<CadEntity>) => void;
  onBatchUpdateSelected: (patch: Partial<CadEntity>) => void;
  onDeleteSelected: () => void;
  onApplyLinearPattern: (cx: number, sx: number, cy: number, sy: number) => void;
  onApplyCircularPattern: (cx: number, cy: number, count: number, angleDeg: number) => void;
  onApplyTranslate: (dx: number, dy: number, copy: boolean) => void;
  onApplyRotate: (cx: number, cy: number, angleDeg: number) => void;
  onApplyScale: (cx: number, cy: number, factor: number) => void;
  onSetActiveLayer: (name: string) => void;
  onAddLayer: (layer: Layer) => void;
  onUpdateLayer: (name: string, patch: Partial<Layer>) => void;
  onLoadDemo: () => void;
}

const CONSTRAINT_LABELS: Record<ConstraintType, string> = {
  horizontal: '水平 (H)',
  vertical: '竖直 (V)',
  coincident: '重合',
  midpoint: '中点',
  equal: '相等 (=)',
  parallel: '平行 (//)',
  perpendicular: '垂直 (⊥)',
  tangent: '相切 (T)',
  concentric: '同心 (◎)',
  fixed: '固定 (⚓)',
  length: '长度驱动',
  distance: '距离驱动',
  distanceX: '水平距离',
  distanceY: '竖直距离',
  radius: '半径驱动',
  diameter: '直径驱动',
  angle: '角度驱动',
};

export const PropertyManager: React.FC<PropertyManagerProps> = ({
  doc,
  activeTool,
  toolParams,
  onChangeToolParams,
  selectedIds,
  selectedPoints,
  conflictingConstraintIds,
  onAddConstraint,
  onDeleteConstraint,
  onUpdateEntity,
  onBatchUpdateSelected,
  onDeleteSelected,
  onApplyLinearPattern,
  onApplyCircularPattern,
  onApplyTranslate,
  onApplyRotate,
  onApplyScale,
  onSetActiveLayer,
  onAddLayer,
  onUpdateLayer,
  onLoadDemo,
}) => {
  const [tab, setTab] = useState<'props' | 'layers' | 'info'>('props');
  const [newLayerName, setNewLayerName] = useState('');
  const [linCx, setLinCx] = useState(3);
  const [linSx, setLinSx] = useState(30);
  const [linCy, setLinCy] = useState(1);
  const [linSy, setLinSy] = useState(30);
  const [cirX, setCirX] = useState(0);
  const [cirY, setCirY] = useState(0);
  const [cirCount, setCirCount] = useState(6);
  const [cirAngle, setCirAngle] = useState(360);
  const [moveDx, setMoveDx] = useState(20);
  const [moveDy, setMoveDy] = useState(0);
  const [rotCx, setRotCx] = useState(0);
  const [rotCy, setRotCy] = useState(0);
  const [rotDeg, setRotDeg] = useState(45);
  const [scaleFactor, setScaleFactor] = useState(2);

  const selectedEntities = doc.entities.filter((e) => selectedIds.has(e.id));
  const single = selectedEntities.length === 1 ? selectedEntities[0] : null;
  const relatedConstraints = doc.constraints.filter(
    (c) =>
      selectedIds.size === 0 ||
      c.entityIds.some((id) => selectedIds.has(id)) ||
      (c.pointRefs && c.pointRefs.some((p) => selectedIds.has(p.entityId)))
  );

  const handleCreateLayer = () => {
    const name = newLayerName.trim();
    if (!name || doc.layers.some((l) => l.name === name)) return;
    onAddLayer({
      name,
      color: '#6cb6ff',
      aci: 5,
      lineType: 'CONTINUOUS',
      lineWeight: 0.25,
      visible: true,
      locked: false,
    });
    setNewLayerName('');
  };

  return (
    <aside className="prop-panel">
      <div className="prop-tabs">
        <button className={tab === 'props' ? 'active' : ''} onClick={() => setTab('props')}>
          <Sliders size={13} /> 属性/约束
        </button>
        <button className={tab === 'layers' ? 'active' : ''} onClick={() => setTab('layers')}>
          <Layers size={13} /> 图层 ({doc.layers.length})
        </button>
        <button className={tab === 'info' ? 'active' : ''} onClick={() => setTab('info')}>
          <FileCode2 size={13} /> 图纸
        </button>
      </div>

      <div className="prop-body">
        {tab === 'props' && (
          <>
            {/* Active Tool Contextual Settings */}
            {activeTool === 'fillet' && (
              <div className="pm-card">
                <div className="pm-title">草图倒圆角 (依次点两条直线)</div>
                <label className="pm-row">
                  <span>圆角半径 R (mm)</span>
                  <input
                    type="number"
                    min={0.1}
                    step={1}
                    value={toolParams.filletRadius}
                    onChange={(e) => onChangeToolParams({ filletRadius: Math.max(0.1, Number(e.target.value)) })}
                  />
                </label>
              </div>
            )}

            {activeTool === 'chamfer' && (
              <div className="pm-card">
                <div className="pm-title">草图倒角 (依次点两条直线)</div>
                <label className="pm-row">
                  <span>距离 D1 (mm)</span>
                  <input
                    type="number"
                    min={0.1}
                    value={toolParams.chamferD1}
                    onChange={(e) => onChangeToolParams({ chamferD1: Math.max(0.1, Number(e.target.value)) })}
                  />
                </label>
                <label className="pm-row">
                  <span>距离 D2 (mm)</span>
                  <input
                    type="number"
                    min={0.1}
                    value={toolParams.chamferD2}
                    onChange={(e) => onChangeToolParams({ chamferD2: Math.max(0.1, Number(e.target.value)) })}
                  />
                </label>
              </div>
            )}

            {activeTool === 'offset' && (
              <div className="pm-card">
                <div className="pm-title">等距实体 (先点图元，再点偏移侧)</div>
                <label className="pm-row">
                  <span>偏移距离 (mm)</span>
                  <input
                    type="number"
                    min={0.1}
                    value={toolParams.offsetDistance}
                    onChange={(e) => onChangeToolParams({ offsetDistance: Math.max(0.1, Number(e.target.value)) })}
                  />
                </label>
                <label className="pm-check">
                  <input
                    type="checkbox"
                    checked={toolParams.offsetBidirectional}
                    onChange={(e) => onChangeToolParams({ offsetBidirectional: e.target.checked })}
                  />
                  <span>双向等距</span>
                </label>
              </div>
            )}

            {activeTool === 'slot' && (
              <div className="pm-card">
                <div className="pm-title">直槽口</div>
                <label className="pm-row">
                  <span>槽口半径 R (mm)</span>
                  <input
                    type="number"
                    min={0.5}
                    value={toolParams.slotRadius}
                    onChange={(e) => onChangeToolParams({ slotRadius: Math.max(0.5, Number(e.target.value)) })}
                  />
                </label>
              </div>
            )}

            {activeTool === 'polygon' && (
              <div className="pm-card">
                <div className="pm-title">正多边形</div>
                <label className="pm-row">
                  <span>边数 (3–24)</span>
                  <input
                    type="number"
                    min={3}
                    max={24}
                    value={toolParams.polygonSides}
                    onChange={(e) => onChangeToolParams({ polygonSides: Math.max(3, Math.min(24, Number(e.target.value))) })}
                  />
                </label>
              </div>
            )}

            {activeTool === 'mirror' && (
              <div className="pm-card">
                <div className="pm-title">镜像实体</div>
                <div className="pm-hint">已选中 {selectedIds.size} 个图元，点击画布中一条直线/中心线作为镜像轴。</div>
                <label className="pm-check">
                  <input
                    type="checkbox"
                    checked={toolParams.mirrorCopy}
                    onChange={(e) => onChangeToolParams({ mirrorCopy: e.target.checked })}
                  />
                  <span>保留原图元 (复制)</span>
                </label>
              </div>
            )}

            {(activeTool === 'move' || activeTool === 'copy') && (
              <div className="pm-card">
                <div className="pm-title">{activeTool === 'copy' ? '复制图元' : '移动图元'} (已选 {selectedIds.size} 个)</div>
                <div className="pm-hint">在画布上依次点击基点与目标点，或在下方输入精确位移：</div>
                <label className="pm-row">
                  <span>位移 ΔX (mm)</span>
                  <input type="number" value={moveDx} onChange={(e) => setMoveDx(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>位移 ΔY (mm)</span>
                  <input type="number" value={moveDy} onChange={(e) => setMoveDy(Number(e.target.value))} />
                </label>
                <button
                  className="pm-action-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => onApplyTranslate(moveDx, moveDy, activeTool === 'copy')}
                >
                  {activeTool === 'copy' ? '执行精确复制' : '执行精确移动'}
                </button>
              </div>
            )}

            {activeTool === 'rotate' && (
              <div className="pm-card">
                <div className="pm-title">旋转图元 (已选 {selectedIds.size} 个)</div>
                <div className="pm-hint">在画布点击旋转中心后拖动（或键入角度回车），也可在下方直接输入：</div>
                <label className="pm-row">
                  <span>中心 X</span>
                  <input type="number" value={rotCx} onChange={(e) => setRotCx(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>中心 Y</span>
                  <input type="number" value={rotCy} onChange={(e) => setRotCy(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>角度 (° 逆时针)</span>
                  <input type="number" value={rotDeg} onChange={(e) => setRotDeg(Number(e.target.value))} />
                </label>
                <button
                  className="pm-action-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => onApplyRotate(rotCx, rotCy, rotDeg)}
                >
                  执行精确旋转
                </button>
              </div>
            )}

            {activeTool === 'scale' && (
              <div className="pm-card">
                <div className="pm-title">缩放图元 (已选 {selectedIds.size} 个)</div>
                <div className="pm-hint">在画布点击基点后拖动（或键入倍率回车），也可直接点下方快捷倍率：</div>
                <label className="pm-row">
                  <span>缩放倍率</span>
                  <input type="number" step={0.1} min={0.01} value={scaleFactor} onChange={(e) => setScaleFactor(Math.max(0.01, Number(e.target.value)))} />
                </label>
                <div className="rel-grid">
                  <button disabled={selectedIds.size === 0} onClick={() => onApplyScale(0, 0, 0.5)}>×0.5</button>
                  <button disabled={selectedIds.size === 0} onClick={() => onApplyScale(0, 0, 2)}>×2</button>
                  <button disabled={selectedIds.size === 0} onClick={() => onApplyScale(0, 0, 10)}>×10</button>
                  <button disabled={selectedIds.size === 0} onClick={() => onApplyScale(0, 0, 25.4)}>×25.4 (英→公)</button>
                </div>
                <button
                  className="pm-action-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => onApplyScale(rotCx, rotCy, scaleFactor)}
                >
                  执行精确缩放
                </button>
              </div>
            )}

            {activeTool === 'text' && (
              <div className="pm-card">
                <div className="pm-title">文字标注</div>
                <label className="pm-row">
                  <span>内容</span>
                  <input
                    type="text"
                    value={toolParams.textContent}
                    onChange={(e) => onChangeToolParams({ textContent: e.target.value })}
                  />
                </label>
                <label className="pm-row">
                  <span>字高 (mm)</span>
                  <input
                    type="number"
                    min={1}
                    value={toolParams.textHeight}
                    onChange={(e) => onChangeToolParams({ textHeight: Math.max(1, Number(e.target.value)) })}
                  />
                </label>
              </div>
            )}

            {activeTool === 'linearPattern' && (
              <div className="pm-card">
                <div className="pm-title">线性草图阵列 (已选 {selectedIds.size} 个)</div>
                <label className="pm-row">
                  <span>X 数量</span>
                  <input type="number" min={1} max={50} value={linCx} onChange={(e) => setLinCx(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>X 间距</span>
                  <input type="number" value={linSx} onChange={(e) => setLinSx(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>Y 数量</span>
                  <input type="number" min={1} max={50} value={linCy} onChange={(e) => setLinCy(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>Y 间距</span>
                  <input type="number" value={linSy} onChange={(e) => setLinSy(Number(e.target.value))} />
                </label>
                <button
                  className="pm-action-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => onApplyLinearPattern(linCx, linSx, linCy, linSy)}
                >
                  执行线性阵列
                </button>
              </div>
            )}

            {activeTool === 'circularPattern' && (
              <div className="pm-card">
                <div className="pm-title">圆周草图阵列 (已选 {selectedIds.size} 个)</div>
                <label className="pm-row">
                  <span>中心 X</span>
                  <input type="number" value={cirX} onChange={(e) => setCirX(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>中心 Y</span>
                  <input type="number" value={cirY} onChange={(e) => setCirY(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>阵列数量</span>
                  <input type="number" min={2} max={64} value={cirCount} onChange={(e) => setCirCount(Number(e.target.value))} />
                </label>
                <label className="pm-row">
                  <span>总角度 (°)</span>
                  <input type="number" value={cirAngle} onChange={(e) => setCirAngle(Number(e.target.value))} />
                </label>
                <button
                  className="pm-action-btn"
                  disabled={selectedIds.size === 0}
                  onClick={() => onApplyCircularPattern(cirX, cirY, cirCount, cirAngle)}
                >
                  执行圆周阵列
                </button>
              </div>
            )}

            {/* Add Geometric Relations (SOLIDWORKS style) */}
            <div className="pm-card">
              <div className="pm-title">
                添加几何关系 (已选 {selectedIds.size} 图元 / {selectedPoints.length} 点)
              </div>
              <div className="rel-grid">
                <button
                  disabled={selectedPoints.length < 2 && selectedEntities.filter((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc').length < 2}
                  onClick={() => onAddConstraint('coincident')}
                >
                  重合 ●
                </button>
                <button disabled={selectedIds.size < 1 && selectedPoints.length < 2} onClick={() => onAddConstraint('horizontal')}>水平 H</button>
                <button disabled={selectedIds.size < 1 && selectedPoints.length < 2} onClick={() => onAddConstraint('vertical')}>竖直 V</button>
                <button disabled={selectedIds.size < 2} onClick={() => onAddConstraint('equal')}>相等 =</button>
                <button disabled={selectedIds.size < 2} onClick={() => onAddConstraint('parallel')}>平行 //</button>
                <button disabled={selectedIds.size < 2} onClick={() => onAddConstraint('perpendicular')}>垂直 ⊥</button>
                <button disabled={selectedIds.size < 2} onClick={() => onAddConstraint('tangent')}>相切 T</button>
                <button disabled={selectedIds.size < 2} onClick={() => onAddConstraint('concentric')}>同心 ◎</button>
                <button disabled={selectedIds.size < 1 && selectedPoints.length < 1} onClick={() => onAddConstraint('fixed')}>固定 ⚓</button>
              </div>
              <div className="pm-hint">
                按住 <b>Shift</b> 依次点击两个端点/圆心/点，再点<b>重合</b>即可两点合一。
              </div>
            </div>

            {/* Batch Color & LineType for Selected Entities */}
            {selectedEntities.length > 0 && (
              <div className="pm-card">
                <div className="pm-title-row">
                  <span>颜色与线型 (已选 {selectedEntities.length} 项)</span>
                  <button
                    className="icon-btn"
                    style={{ fontSize: 11 }}
                    onClick={() => onBatchUpdateSelected({ color: undefined, lineType: undefined })}
                    title="恢复随图层默认颜色和线型"
                  >
                    随图层
                  </button>
                </div>
                <div className="color-swatches">
                  {[
                    { hex: '#ff4d4f', name: '红' },
                    { hex: '#fa8c16', name: '橙' },
                    { hex: '#fadb14', name: '黄' },
                    { hex: '#52c41a', name: '绿' },
                    { hex: '#13c2c2', name: '青' },
                    { hex: '#4096ff', name: '蓝' },
                    { hex: '#eb2f96', name: '洋红' },
                    { hex: '#e6edf3', name: '白' },
                    { hex: '#8c8c8c', name: '灰' },
                  ].map((sw) => (
                    <button
                      key={sw.hex}
                      className={`swatch-btn ${single?.color?.toLowerCase() === sw.hex ? 'active' : ''}`}
                      style={{ background: sw.hex }}
                      title={sw.name}
                      onClick={() => onBatchUpdateSelected({ color: sw.hex })}
                    />
                  ))}
                  <input
                    type="color"
                    className="swatch-picker"
                    title="自定义任意颜色"
                    value={single?.color || '#4096ff'}
                    onChange={(e) => onBatchUpdateSelected({ color: e.target.value })}
                  />
                </div>
                <label className="pm-row">
                  <span>线型</span>
                  <select
                    value={single?.lineType || ''}
                    onChange={(e) =>
                      onBatchUpdateSelected({
                        lineType: (e.target.value || undefined) as LineType | undefined,
                      })
                    }
                  >
                    <option value="">随图层 (ByLayer)</option>
                    <option value="CONTINUOUS">实线 (CONTINUOUS)</option>
                    <option value="DASHED">虚线 (DASHED)</option>
                    <option value="CENTER">中心线 (CENTER)</option>
                    <option value="DASHDOT">点划线 (DASHDOT)</option>
                  </select>
                </label>
                <label className="pm-row">
                  <span>所属图层</span>
                  <select
                    value={single?.layer || ''}
                    onChange={(e) => {
                      if (e.target.value) onBatchUpdateSelected({ layer: e.target.value });
                    }}
                  >
                    {!single && <option value="">(多项 — 选择批量归层)</option>}
                    {doc.layers.map((l) => (
                      <option key={l.name} value={l.name}>{l.name}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {/* Selected Entity Properties */}
            {single && (
              <div className="pm-card">
                <div className="pm-title-row">
                  <span>选中图元：{single.type.toUpperCase()}</span>
                  <button className="icon-btn danger" onClick={onDeleteSelected} title="删除图元">
                    <Trash2 size={13} />
                  </button>
                </div>

                <label className="pm-row">
                  <span>图层</span>
                  <select
                    value={single.layer}
                    onChange={(e) => onUpdateEntity(single.id, { layer: e.target.value })}
                  >
                    {doc.layers.map((l) => (
                      <option key={l.name} value={l.name}>{l.name}</option>
                    ))}
                  </select>
                </label>

                {single.type === 'point' && (
                  <>
                    <label className="pm-row">
                      <span>坐标 X</span>
                      <input type="number" step={0.5} value={Number(single.x.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { x: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>坐标 Y</span>
                      <input type="number" step={0.5} value={Number(single.y.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { y: Number(e.target.value) })} />
                    </label>
                  </>
                )}

                {single.type === 'line' && (
                  <>
                    <div className="pm-row">
                      <span>长度</span>
                      <span className="mono">{Math.hypot(single.x2 - single.x1, single.y2 - single.y1).toFixed(3)} mm</span>
                    </div>
                    <label className="pm-row">
                      <span>起点 X1</span>
                      <input type="number" step={0.5} value={Number(single.x1.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { x1: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>起点 Y1</span>
                      <input type="number" step={0.5} value={Number(single.y1.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { y1: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>终点 X2</span>
                      <input type="number" step={0.5} value={Number(single.x2.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { x2: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>终点 Y2</span>
                      <input type="number" step={0.5} value={Number(single.y2.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { y2: Number(e.target.value) })} />
                    </label>
                  </>
                )}

                {(single.type === 'circle' || single.type === 'arc') && (
                  <>
                    <label className="pm-row">
                      <span>圆心 X</span>
                      <input type="number" step={0.5} value={Number(single.cx.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { cx: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>圆心 Y</span>
                      <input type="number" step={0.5} value={Number(single.cy.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { cy: Number(e.target.value) })} />
                    </label>
                    <label className="pm-row">
                      <span>半径 R</span>
                      <input type="number" min={0.1} step={0.5} value={Number(single.r.toFixed(3))} onChange={(e) => onUpdateEntity(single.id, { r: Math.max(0.1, Number(e.target.value)) })} />
                    </label>
                  </>
                )}

                {single.type !== 'text' && single.type !== 'dimension' && (
                  <div className="pm-checks">
                    <label className="pm-check">
                      <input
                        type="checkbox"
                        checked={Boolean(single.construction)}
                        onChange={(e) => onUpdateEntity(single.id, { construction: e.target.checked })}
                      />
                      <span>作为构造线/中心线</span>
                    </label>
                    <label className="pm-check">
                      <input
                        type="checkbox"
                        checked={Boolean(single.fixed)}
                        onChange={(e) => onUpdateEntity(single.id, { fixed: e.target.checked })}
                      />
                      <span>固定图元 (不可移动)</span>
                    </label>
                  </div>
                )}
              </div>
            )}

            {/* Existing Constraints List */}
            <div className="pm-card">
              <div className="pm-title">
                {selectedIds.size > 0 ? '选中图元已有约束' : '全部几何约束'} ({relatedConstraints.length})
              </div>
              <div className="constraint-list">
                {relatedConstraints.length === 0 ? (
                  <div className="pm-hint">暂无几何约束。画水平/竖直线会自动添加，或选中图元点击上方按钮。</div>
                ) : (
                  relatedConstraints.slice(0, 40).map((c) => (
                    <div
                      key={c.id}
                      className={`constraint-item ${conflictingConstraintIds.has(c.id) ? 'conflict' : ''}`}
                    >
                      <span>
                        {CONSTRAINT_LABELS[c.type] || c.type}
                        {c.value !== undefined ? ` = ${c.value.toFixed(2)}` : ''}
                      </span>
                      <button className="icon-btn" onClick={() => onDeleteConstraint(c.id)} title="删除约束">
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}

        {tab === 'layers' && (
          <div className="pm-card">
            <div className="pm-title">CAD 图层管理 (DXF 兼容)</div>
            <div className="layer-add">
              <input
                type="text"
                placeholder="新图层名称..."
                value={newLayerName}
                onChange={(e) => setNewLayerName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleCreateLayer()}
              />
              <button className="pm-small-btn" onClick={handleCreateLayer}>
                <Plus size={14} />
              </button>
            </div>

            <div className="layer-list">
              {doc.layers.map((layer) => (
                <div
                  key={layer.name}
                  className={`layer-item ${doc.activeLayer === layer.name ? 'layer-active' : ''}`}
                  onClick={() => onSetActiveLayer(layer.name)}
                >
                  <input
                    type="color"
                    value={layer.color}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => onUpdateLayer(layer.name, { color: e.target.value })}
                    className="layer-color"
                  />
                  <span className="layer-name">{layer.name}</span>
                  <select
                    className="layer-lt"
                    value={layer.lineType}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => onUpdateLayer(layer.name, { lineType: e.target.value as LineType })}
                  >
                    <option value="CONTINUOUS">实线</option>
                    <option value="DASHED">虚线</option>
                    <option value="CENTER">中心线</option>
                    <option value="DASHDOT">点划线</option>
                  </select>
                  <button
                    className="icon-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateLayer(layer.name, { visible: !layer.visible });
                    }}
                    title={layer.visible ? '隐藏图层' : '显示图层'}
                  >
                    {layer.visible ? <Eye size={13} /> : <EyeOff size={13} />}
                  </button>
                  <button
                    className="icon-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateLayer(layer.name, { locked: !layer.locked });
                    }}
                    title={layer.locked ? '解锁图层' : '锁定图层'}
                  >
                    {layer.locked ? <Lock size={13} /> : <Unlock size={13} />}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'info' && (
          <div className="pm-card">
            <div className="pm-title">图纸与 DXF 兼容状态</div>
            <div className="pm-row"><span>可编辑图元</span><span className="mono">{doc.entities.length}</span></div>
            <div className="pm-row"><span>参数化约束</span><span className="mono">{doc.constraints.length}</span></div>
            <div className="pm-row"><span>图层数量</span><span className="mono">{doc.layers.length}</span></div>
            <div className="pm-row"><span>无损保留的原始 DXF 图元</span><span className="mono">{doc.rawDxfEntities.length}</span></div>
            <button className="pm-action-btn" style={{ marginTop: 12 }} onClick={onLoadDemo}>
              加载示例参数化零件草图
            </button>
            <div className="pm-hint" style={{ marginTop: 10 }}>
              操作提示：
              <br />• <b>中键拖动</b>平移，<b>滚轮</b>缩放，<b>右键/Esc</b> 结束连续画线
              <br />• 画直线时将鼠标<b>移回上一点再拉出</b>，像 SW 一样自动切换<b>相切圆弧</b>
              <br />• 画线/画圆时可直接<b>键盘输入数字 + 回车</b>精确定长
              <br />• 双击任意<b>绿色智能尺寸</b>修改数值，草图自动联动变形
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
