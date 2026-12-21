import React, { useEffect, useState } from 'react';
import { Box, Scissors, RotateCw, Eye, EyeOff, Trash2, Download, Pencil, PlusCircle, FileDown, LayoutGrid } from 'lucide-react';
import { Feature3D, Feature3DKind, SketchPlane, SolidStats } from '../core/cad3d';
import { SelectedFace3D } from '../canvas/Viewport3D';

const MATERIALS: Array<{ name: string; density: number }> = [
  { name: '6061 铝合金 (2.70)', density: 2.70 },
  { name: '45号钢 / 碳钢 (7.85)', density: 7.85 },
  { name: '304 不锈钢 (7.93)', density: 7.93 },
  { name: 'ABS 工程塑料 (1.05)', density: 1.05 },
  { name: 'PLA 3D打印 (1.24)', density: 1.24 },
  { name: 'H62 黄铜 (8.50)', density: 8.50 },
];

interface FeaturePanel3DProps {
  features: Feature3D[];
  sketchContourCount: number;
  hasSolid: boolean;
  stats: SolidStats | null;
  rebuilding: boolean;
  activeSketchFace: SelectedFace3D | null;
  selectedFacesCount: number;
  onAddFeature: (opts: {
    kind: Feature3DKind;
    plane: SketchPlane;
    planeOffset: number;
    depth: number;
    symmetric: boolean;
    throughAll: boolean;
    reverseDir: boolean;
    radius: number;
  }) => void;
  onUpdateFeature: (id: string, patch: Partial<Feature3D>) => void;
  onDeleteFeature: (id: string) => void;
  onEditFeatureSketch: (feat: Feature3D) => void;
  onStartNewSketch: () => void;
  onGenerate3Views: () => void;
  onSaveProject: () => void;
  onExportStep: () => void;
  onExportStl: () => void;
}

const PLANE_LABELS: Record<SketchPlane, string> = {
  XY: '前视基准面 (XY)',
  XZ: '上视基准面 (XZ)',
  YZ: '右视基准面 (YZ)',
};

export const FeaturePanel3D: React.FC<FeaturePanel3DProps> = ({
  features,
  sketchContourCount,
  hasSolid,
  stats,
  rebuilding,
  activeSketchFace,
  selectedFacesCount,
  onAddFeature,
  onUpdateFeature,
  onDeleteFeature,
  onEditFeatureSketch,
  onStartNewSketch,
  onGenerate3Views,
  onSaveProject,
  onExportStep,
  onExportStl,
}) => {
  const [plane, setPlane] = useState<SketchPlane>('XY');
  const [planeOffset, setPlaneOffset] = useState(0);
  const [depth, setDepth] = useState(20);
  const [symmetric, setSymmetric] = useState(false);
  const [throughAll, setThroughAll] = useState(true);
  const [reverseDir, setReverseDir] = useState(false);
  const [edgeRadius, setEdgeRadius] = useState(2);
  const [matIdx, setMatIdx] = useState(0);

  // Sync panel plane & offset automatically when user clicks a 3D face!
  useEffect(() => {
    if (activeSketchFace) {
      setPlane(activeSketchFace.plane);
      setPlaneOffset(activeSketchFace.planeOffset);
      setReverseDir(!activeSketchFace.outwardMatchesPositiveDir);
    }
  }, [activeSketchFace]);

  const emit = (kind: Feature3DKind) => {
    // When cutting from a clicked face, cut INWARD (opposite of outward normal) unless throughAll is checked!
    const effectiveReverse =
      kind === 'extrudeCut' && activeSketchFace && !throughAll
        ? activeSketchFace.outwardMatchesPositiveDir
        : reverseDir;
    onAddFeature({
      kind,
      plane,
      planeOffset,
      depth,
      symmetric,
      throughAll,
      reverseDir: effectiveReverse,
      radius: edgeRadius,
    });
  };

  return (
    <aside className="prop-panel">
      <div className="prop-tabs">
        <button className="active">
          <Box size={13} /> 3D 特征管理器 (B-Rep)
        </button>
      </div>

      <div className="prop-body">
        {/* Create Feature from Current 2D Sketch */}
        <div className="pm-card">
          <div className="pm-title-row">
            <span>从当前 2D 草图生成特征</span>
            <span className="mono" style={{ fontSize: 11, color: sketchContourCount > 0 ? '#4ade80' : '#fbbf24' }}>
              {sketchContourCount} 封闭轮廓
            </span>
          </div>

          <label className="pm-row">
            <span>草图基准面</span>
            <select value={plane} onChange={(e) => setPlane(e.target.value as SketchPlane)}>
              <option value="XY">前视 (XY)</option>
              <option value="XZ">上视 (XZ)</option>
              <option value="YZ">右视 (YZ)</option>
            </select>
          </label>
          <label className="pm-row">
            <span>基准面偏移 (mm)</span>
            <input type="number" step={5} value={planeOffset} onChange={(e) => setPlaneOffset(Number(e.target.value))} />
          </label>
          <label className="pm-row">
            <span>拉伸深度 (mm)</span>
            <input type="number" min={0.5} step={5} value={depth} onChange={(e) => setDepth(Math.max(0.5, Number(e.target.value)))} />
          </label>

          <div className="pm-checks">
            <label className="pm-check">
              <input type="checkbox" checked={symmetric} onChange={(e) => setSymmetric(e.target.checked)} />
              <span>两侧对称拉伸</span>
            </label>
            <label className="pm-check">
              <input type="checkbox" checked={reverseDir} onChange={(e) => setReverseDir(e.target.checked)} />
              <span>反向拉伸</span>
            </label>
            <label className="pm-check">
              <input type="checkbox" checked={throughAll} onChange={(e) => setThroughAll(e.target.checked)} />
              <span>切除时完全贯穿</span>
            </label>
          </div>

          <div className="rel-grid">
            <button
              disabled={rebuilding || sketchContourCount === 0}
              onClick={() => emit('extrudeBoss')}
              style={{ background: '#1d4ed8', color: '#fff', borderColor: '#3b82f6' }}
            >
              <Box size={12} style={{ marginRight: 4, verticalAlign: -2 }} />
              拉伸凸台
            </button>
            <button
              disabled={rebuilding || sketchContourCount === 0 || !hasSolid}
              onClick={() => emit('extrudeCut')}
              style={{ background: '#991b1b', color: '#fff', borderColor: '#ef4444' }}
            >
              <Scissors size={12} style={{ marginRight: 4, verticalAlign: -2 }} />
              拉伸切除
            </button>
            <button
              disabled={rebuilding || sketchContourCount === 0}
              onClick={() => emit('revolveBoss')}
            >
              <RotateCw size={12} style={{ marginRight: 4, verticalAlign: -2 }} />
              旋转凸台 360°
            </button>
            <button onClick={onStartNewSketch}>
              <PlusCircle size={12} style={{ marginRight: 4, verticalAlign: -2 }} />
              画下一草图
            </button>
          </div>
          <div className="pm-hint">
            提示：先画封闭轮廓点<b>拉伸凸台</b>；再点<b>画下一草图</b>画孔/槽后点<b>拉伸切除</b>即可挖穿！
          </div>
        </div>

        {/* 3D Edge Fillet / Chamfer */}
        <div className="pm-card">
          <div className="pm-title-row">
            <span>3D 实体边修饰</span>
            <span className="mono" style={{ fontSize: 11, color: '#60a5fa' }}>
              {selectedFacesCount >= 2 ? '两面公共边' : selectedFacesCount === 1 ? '单面全边' : '全部边'}
            </span>
          </div>
          <label className="pm-row">
            <span>半径 / 倒角距 (mm)</span>
            <input type="number" min={0.2} step={0.5} value={edgeRadius} onChange={(e) => setEdgeRadius(Math.max(0.2, Number(e.target.value)))} />
          </label>
          <div className="rel-grid">
            <button disabled={rebuilding || !hasSolid} onClick={() => emit('fillet3d')}>3D 边倒圆角</button>
            <button disabled={rebuilding || !hasSolid} onClick={() => emit('chamfer3d')}>3D 边倒斜角</button>
            <button disabled={rebuilding || !hasSolid} onClick={() => emit('shell3d')} style={{ gridColumn: 'span 2' }}>
              3D 抽壳 (壁厚 {edgeRadius} mm，选中开口面)
            </button>
          </div>
          <div className="pm-hint">
            按住 <b>Ctrl</b> 点选两个相邻面可只倒公共边；单击 1 个开口面点 <b>3D 抽壳</b> 掏空成盒体！
          </div>
        </div>

        {/* Solid Mass & Bounding Box Properties */}
        {stats && hasSolid && (
          <div className="pm-card">
            <div className="pm-title">质量属性与外形尺寸</div>
            <div className="pm-row">
              <span>外形 L×W×H</span>
              <span className="mono">{stats.sizeX.toFixed(1)}×{stats.sizeY.toFixed(1)}×{stats.sizeZ.toFixed(1)} mm</span>
            </div>
            <div className="pm-row">
              <span>实体体积</span>
              <span className="mono">{(stats.volumeMm3 / 1000).toFixed(2)} cm³</span>
            </div>
            <div className="pm-row">
              <span>表面积</span>
              <span className="mono">{(stats.areaMm2 / 100).toFixed(2)} cm²</span>
            </div>
            <label className="pm-row">
              <span>材质</span>
              <select value={matIdx} onChange={(e) => setMatIdx(Number(e.target.value))}>
                {MATERIALS.map((m, i) => (
                  <option key={m.name} value={i}>{m.name}</option>
                ))}
              </select>
            </label>
            <div className="pm-row">
              <span>估算重量</span>
              <span className="mono" style={{ color: '#4ade80', fontWeight: 700 }}>
                {(() => {
                  const grams = (stats.volumeMm3 / 1000) * MATERIALS[matIdx].density;
                  return grams >= 1000 ? `${(grams / 1000).toFixed(3)} kg` : `${grams.toFixed(1)} g`;
                })()}
              </span>
            </div>
          </div>
        )}

        {/* FeatureManager Tree */}
        <div className="pm-card">
          <div className="pm-title">特征树 FeatureManager ({features.length})</div>
          {features.length === 0 ? (
            <div className="pm-hint">暂无 3D 特征。</div>
          ) : (
            <div className="feature-tree">
              {features.map((f) => (
                <div key={f.id} className={`feature-node ${f.suppressed ? 'suppressed' : ''}`}>
                  <div className="feature-node-head">
                    <span className="feature-node-name">{f.name}</span>
                    <div style={{ display: 'flex', gap: 2 }}>
                      {(f.kind === 'extrudeBoss' || f.kind === 'extrudeCut' || f.kind === 'revolveBoss') && (
                        <button className="icon-btn" onClick={() => onEditFeatureSketch(f)} title="载入此草图到 2D 视图">
                          <Pencil size={12} />
                        </button>
                      )}
                      <button
                        className="icon-btn"
                        onClick={() => onUpdateFeature(f.id, { suppressed: !f.suppressed })}
                        title={f.suppressed ? '解除压缩' : '压缩特征'}
                      >
                        {f.suppressed ? <EyeOff size={12} /> : <Eye size={12} />}
                      </button>
                      <button className="icon-btn danger" onClick={() => onDeleteFeature(f.id)} title="删除特征">
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="feature-node-meta">
                    {(f.kind === 'extrudeBoss' || f.kind === 'extrudeCut') && (
                      <>
                        <span>{PLANE_LABELS[f.plane]} ({f.planeOffset >= 0 ? `+${f.planeOffset}` : f.planeOffset})</span>
                        {f.throughAll && f.kind === 'extrudeCut' ? (
                          <span className="mono">完全贯穿</span>
                        ) : (
                          <input
                            type="number"
                            className="feat-inline-num"
                            min={0.5}
                            step={1}
                            value={f.depth}
                            onChange={(e) => onUpdateFeature(f.id, { depth: Math.max(0.5, Number(e.target.value)) })}
                          />
                        )}
                      </>
                    )}
                    {(f.kind === 'fillet3d' || f.kind === 'chamfer3d' || f.kind === 'shell3d') && (
                      <>
                        <span>
                          {f.kind === 'shell3d' ? '抽壳壁厚' : f.kind === 'fillet3d' ? '圆角 R' : '斜角 C'}
                        </span>
                        <input
                          type="number"
                          className="feat-inline-num"
                          min={0.2}
                          step={0.5}
                          value={f.radius || 2}
                          onChange={(e) => onUpdateFeature(f.id, { radius: Math.max(0.2, Number(e.target.value)) })}
                        />
                      </>
                    )}
                    {f.kind === 'revolveBoss' && <span>{PLANE_LABELS[f.plane]} · 360°</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Industrial Export & 2D 3-Views */}
        <div className="pm-card">
          <div className="pm-title">工程图投影与 3D 导出</div>
          <button
            className="pm-action-btn"
            style={{ background: '#4338ca', borderColor: '#6366f1' }}
            disabled={!hasSolid || rebuilding}
            onClick={onGenerate3Views}
          >
            <LayoutGrid size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
            一键生成 2D 工程三视图
          </button>
          <button
            className="pm-action-btn"
            style={{ background: '#334155', borderColor: '#64748b' }}
            disabled={features.length === 0}
            onClick={onSaveProject}
          >
            <FileDown size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
            保存 3D 工程 (.solidcad)
          </button>
          <button className="pm-action-btn" disabled={!hasSolid || rebuilding} onClick={onExportStep}>
            <Download size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
            导出 .STEP (SOLIDWORKS / CNC)
          </button>
          <button
            className="pm-action-btn"
            style={{ background: '#0f766e', borderColor: '#14b8a6' }}
            disabled={!hasSolid || rebuilding}
            onClick={onExportStl}
          >
            <Download size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
            导出 .STL (3D 打印)
          </button>
        </div>
      </div>
    </aside>
  );
};
