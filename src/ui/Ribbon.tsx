import React from 'react';
import {
  MousePointer2,
  Minus,
  Spline,
  Square,
  Maximize2,
  Circle,
  Hexagon,
  Ruler,
  Scissors,
  ArrowUpRight,
  CornerUpRight,
  Slash,
  Copy,
  Move,
  RotateCw,
  Scaling,
  DraftingCompass,
  Waypoints,
  FlipHorizontal2,
  Grid2x2,
  Orbit,
  Crosshair,
  Type,
  Layers,
  Box,
  PenTool,
  Download,
  Trash2,
  FolderOpen,
  Save,
  Printer,
  FilePlus2,
  Undo2,
  Redo2,
  Scan,
  Eye,
  Palette,
  Magnet,
  Link2,
} from 'lucide-react';
import { ToolId } from '../core/types';

interface RibbonProps {
  workspaceMode: '2d' | '3d';
  onChangeMode: (m: '2d' | '3d') => void;
  featureCount3d: number;
  hasSolid3d: boolean;
  onQuick3DAction: (kind: 'extrudeBoss' | 'extrudeCut' | 'revolveBoss' | 'fillet3d' | 'chamfer3d' | 'shell3d' | 'threadedHole') => void;
  onGenerate3Views: () => void;
  onExportStep: () => void;
  onExportStl: () => void;
  onClearSketch: () => void;
  activeTool: ToolId;
  onSelectTool: (t: ToolId) => void;
  onNew: () => void;
  onOpen: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onPrint: () => void;
  onRegisterAssoc?: () => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onFitView: () => void;
  showGrid: boolean;
  onToggleGrid: () => void;
  gridSnap: boolean;
  onToggleGridSnap: () => void;
  showRelations: boolean;
  onToggleRelations: () => void;
  showShadedContours: boolean;
  onToggleShadedContours: () => void;
  hasImportedDims?: boolean;
  showImportedDims?: boolean;
  onToggleImportedDims?: () => void;
  colorByStatus: boolean;
  onToggleColorByStatus: () => void;
  fileName: string;
  dirty: boolean;
}

interface ToolDef {
  id: ToolId;
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
}

const SKETCH_TOOLS: ToolDef[] = [
  { id: 'select', label: '选择', shortcut: 'Esc', icon: <MousePointer2 size={16} /> },
  { id: 'line', label: '直线', shortcut: 'L', icon: <Minus size={16} /> },
  { id: 'centerline', label: '中心线', icon: <Slash size={16} /> },
  { id: 'rect', label: '边角矩形', shortcut: 'R', icon: <Square size={16} /> },
  { id: 'centerRect', label: '中心矩形', icon: <Maximize2 size={16} /> },
  { id: 'circle', label: '圆', shortcut: 'C', icon: <Circle size={16} /> },
  { id: 'arc3pt', label: '三点圆弧', shortcut: 'A', icon: <Spline size={16} /> },
  { id: 'arcCenter', label: '圆心弧', icon: <DraftingCompass size={16} /> },
  { id: 'spline', label: '样条曲线', icon: <Waypoints size={16} /> },
  { id: 'slot', label: '直槽口', icon: <CornerUpRight size={16} /> },
  { id: 'polygon', label: '多边形', icon: <Hexagon size={16} /> },
  { id: 'point', label: '点', shortcut: 'P', icon: <Crosshair size={16} /> },
  { id: 'text', label: '文字', icon: <Type size={16} /> },
];

const MODIFY_TOOLS: ToolDef[] = [
  { id: 'dimension', label: '智能尺寸', shortcut: 'D', icon: <Ruler size={16} /> },
  { id: 'measure', label: '测量尺', icon: <DraftingCompass size={16} /> },
  { id: 'trim', label: '强势裁剪', shortcut: 'T', icon: <Scissors size={16} /> },
  { id: 'extend', label: '延伸', icon: <ArrowUpRight size={16} /> },
  { id: 'fillet', label: '倒圆角', shortcut: 'F', icon: <CornerUpRight size={16} /> },
  { id: 'chamfer', label: '倒角', icon: <Slash size={16} /> },
  { id: 'offset', label: '等距实体', shortcut: 'O', icon: <Copy size={16} /> },
  { id: 'mirror', label: '镜像实体', shortcut: 'M', icon: <FlipHorizontal2 size={16} /> },
  { id: 'move', label: '移动', icon: <Move size={16} /> },
  { id: 'copy', label: '复制', icon: <Copy size={16} /> },
  { id: 'rotate', label: '旋转', icon: <RotateCw size={16} /> },
  { id: 'scale', label: '缩放', icon: <Scaling size={16} /> },
  { id: 'linearPattern', label: '线性阵列', icon: <Grid2x2 size={16} /> },
  { id: 'circularPattern', label: '圆周阵列', icon: <Orbit size={16} /> },
];

export const Ribbon: React.FC<RibbonProps> = ({
  workspaceMode,
  onChangeMode,
  featureCount3d,
  hasSolid3d,
  onQuick3DAction,
  onGenerate3Views,
  onExportStep,
  onExportStl,
  onClearSketch,
  activeTool,
  onSelectTool,
  onNew,
  onOpen,
  onSave,
  onSaveAs,
  onPrint,
  onRegisterAssoc,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  onFitView,
  showGrid,
  onToggleGrid,
  gridSnap,
  onToggleGridSnap,
  showRelations,
  onToggleRelations,
  showShadedContours,
  onToggleShadedContours,
  hasImportedDims,
  showImportedDims,
  onToggleImportedDims,
  colorByStatus,
  onToggleColorByStatus,
  fileName,
  dirty,
}) => {
  return (
    <header className="ribbon">
      {/* Top Quick Bar */}
      <div className="ribbon-topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span className="brand-title">SolidCAD</span>
          <span className="file-badge">
            {fileName}
            {dirty ? ' *' : ''}
          </span>
          <div className="mode-switch">
            <button
              className={workspaceMode === '2d' ? 'active' : ''}
              onClick={() => onChangeMode('2d')}
              title="2D 工程图纸与参数化草图"
            >
              <PenTool size={13} /> 图纸
            </button>
            <button
              className={workspaceMode === '3d' ? 'active' : ''}
              onClick={() => onChangeMode('3d')}
              title="3D 实体建模（原地选面画图、拉伸、切除、旋转）"
            >
              <Box size={13} /> 3D 实体{featureCount3d > 0 ? ` (${featureCount3d})` : ''}
            </button>
          </div>
        </div>

        <div className="quick-actions">
          <button className="qbtn" onClick={onNew} title="新建图纸 (Ctrl+N)">
            <FilePlus2 size={14} /> 新建
          </button>
          <button className="qbtn" onClick={onOpen} title="打开 DXF / DWG 图纸 (Ctrl+O)">
            <FolderOpen size={14} /> 打开图纸
          </button>
          <button className="qbtn qbtn-primary" onClick={onSave} title="保存 DXF / DWG (Ctrl+S)">
            <Save size={14} /> 保存
          </button>
          <button className="qbtn" onClick={onSaveAs} title="另存为 DXF">
            另存为
          </button>
          <button className="qbtn" onClick={onPrint} title="打印 / 框选打印范围 (Ctrl+P)">
            <Printer size={14} /> 打印
          </button>
          {onRegisterAssoc && (
            <button
              className="qbtn"
              onClick={onRegisterAssoc}
              title="将 .dxf / .dwg / .solidcad 设为默认用 SolidCAD 打开（无需管理员权限）"
            >
              <Link2 size={13} /> 设为默认
            </button>
          )}

          <div className="v-sep" />

          <button className="qbtn" onClick={onUndo} disabled={!canUndo} title="撤销 (Ctrl+Z)">
            <Undo2 size={14} />
          </button>
          <button className="qbtn" onClick={onRedo} disabled={!canRedo} title="重做 (Ctrl+Y)">
            <Redo2 size={14} />
          </button>

          <div className="v-sep" />

          <button className="qbtn" onClick={onFitView} title="缩放至全图">
            <Scan size={14} /> 全图
          </button>
          <button
            className={`qbtn ${showGrid ? 'qbtn-on' : ''}`}
            onClick={onToggleGrid}
            title="显示/隐藏网格"
          >
            网格
          </button>
          <button
            className={`qbtn ${gridSnap ? 'qbtn-on' : ''}`}
            onClick={onToggleGridSnap}
            title="网格吸附"
          >
            <Magnet size={13} /> 吸附
          </button>
          <button
            className={`qbtn ${showRelations ? 'qbtn-on' : ''}`}
            onClick={onToggleRelations}
            title="显示几何约束图标"
          >
            <Eye size={13} /> 约束
          </button>
          <button
            className={`qbtn ${showShadedContours ? 'qbtn-on' : ''}`}
            onClick={onToggleShadedContours}
            title="SOLIDWORKS 封闭轮廓阴影高亮"
          >
            <Layers size={13} /> 阴影轮廓
          </button>
          {hasImportedDims && onToggleImportedDims && (
            <button
              className={`qbtn ${showImportedDims ? 'qbtn-on' : ''}`}
              onClick={onToggleImportedDims}
              title="显示/隐藏打开图纸自带的原有尺寸标注（默认隐藏）"
            >
              <Ruler size={13} /> 原图标注
            </button>
          )}
          <button
            className={`qbtn ${colorByStatus ? 'qbtn-on' : ''}`}
            onClick={onToggleColorByStatus}
            title="切换：参数化状态着色 / 按图层着色"
          >
            <Palette size={13} /> {colorByStatus ? '状态色' : '图层色'}
          </button>
        </div>
      </div>

      {/* SOLIDWORKS CommandManager Tool Strip (2D Sketch Mode) */}
      {workspaceMode === '2d' && (
      <div className="ribbon-tools">
        <div className="tool-group">
          <div className="tool-group-items">
            {SKETCH_TOOLS.map((t) => (
              <button
                key={t.id}
                className={`tbtn ${activeTool === t.id ? 'tbtn-active' : ''}`}
                onClick={() => onSelectTool(t.id)}
                title={t.shortcut ? `${t.label} (${t.shortcut})` : t.label}
              >
                <span className="tbtn-icon">{t.icon}</span>
                <span className="tbtn-label">{t.label}</span>
              </button>
            ))}
          </div>
          <div className="tool-group-title">草图绘制</div>
        </div>

        <div className="ribbon-divider" />

        <div className="tool-group">
          <div className="tool-group-items">
            {MODIFY_TOOLS.map((t) => (
              <button
                key={t.id}
                className={`tbtn ${activeTool === t.id ? 'tbtn-active' : ''} ${
                  t.id === 'dimension' ? 'tbtn-accent' : ''
                }`}
                onClick={() => onSelectTool(t.id)}
                title={t.shortcut ? `${t.label} (${t.shortcut})` : t.label}
              >
                <span className="tbtn-icon">{t.icon}</span>
                <span className="tbtn-label">{t.label}</span>
              </button>
            ))}
          </div>
          <div className="tool-group-title">标注与修改</div>
        </div>

        <div className="ribbon-divider" />

        <div className="tool-group">
          <div className="tool-group-items">
            <button className="tbtn tbtn-3d" onClick={() => onQuick3DAction('extrudeBoss')} title="将选中（或全部）封闭轮廓直接拉伸为 3D 实体">
              <span className="tbtn-icon"><Box size={15} /></span>
              <span className="tbtn-label">拉伸凸台</span>
            </button>
            <button className="tbtn tbtn-3d-cut" disabled={!hasSolid3d} onClick={() => onQuick3DAction('extrudeCut')} title="将选中（或全部）封闭轮廓直接拉伸切除">
              <span className="tbtn-icon"><Scissors size={15} /></span>
              <span className="tbtn-label">拉伸切除</span>
            </button>
            <button className="tbtn tbtn-3d" onClick={() => onQuick3DAction('revolveBoss')} title="将封闭轮廓绕中心线旋转 360°">
              <span className="tbtn-icon"><RotateCw size={15} /></span>
              <span className="tbtn-label">旋转凸台</span>
            </button>
            <button className="tbtn" onClick={() => onChangeMode('3d')} title="进入 3D 实体视角继续选面画图">
              <span className="tbtn-icon"><Orbit size={15} /></span>
              <span className="tbtn-label">3D 视角</span>
            </button>
          </div>
          <div className="tool-group-title">3D 实体</div>
        </div>
      </div>
      )}

      {/* 3D Solid Modeling Ribbon (In-Place 3D Face Sketch + 3D Features) */}
      {workspaceMode === '3d' && (
      <div className="ribbon-tools">
        <div className="tool-group">
          <div className="tool-group-items">
            <button className="tbtn tbtn-3d" onClick={() => onQuick3DAction('extrudeBoss')} title="拉伸选中轮廓（或当前面全部封闭轮廓）">
              <span className="tbtn-icon"><Box size={15} /></span>
              <span className="tbtn-label">拉伸凸台</span>
            </button>
            <button className="tbtn tbtn-3d-cut" disabled={!hasSolid3d} onClick={() => onQuick3DAction('extrudeCut')} title="从当前面往实体内拉伸切除">
              <span className="tbtn-icon"><Scissors size={15} /></span>
              <span className="tbtn-label">拉伸切除</span>
            </button>
            <button className="tbtn tbtn-3d" onClick={() => onQuick3DAction('revolveBoss')} title="绕中心线旋转 360°">
              <span className="tbtn-icon"><RotateCw size={15} /></span>
              <span className="tbtn-label">旋转凸台</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={() => onQuick3DAction('fillet3d')} title="3D 边倒圆角">
              <span className="tbtn-icon"><CornerUpRight size={15} /></span>
              <span className="tbtn-label">3D 倒圆角</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={() => onQuick3DAction('chamfer3d')} title="3D 边倒斜角">
              <span className="tbtn-icon"><Slash size={15} /></span>
              <span className="tbtn-label">3D 倒斜角</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={() => onQuick3DAction('shell3d')} title="选中开口面进行 3D 抽壳">
              <span className="tbtn-icon"><Box size={15} /></span>
              <span className="tbtn-label">3D 抽壳</span>
            </button>
            <button className="tbtn tbtn-3d-cut" disabled={!hasSolid3d} onClick={() => onQuick3DAction('threadedHole')} title="SOLIDWORKS 异型孔向导：选择 M2~M24 公制螺纹规格打螺纹孔">
              <span className="tbtn-icon"><Circle size={15} /></span>
              <span className="tbtn-label">螺纹孔 (M)</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={onGenerate3Views} title="一键投影生成国标 2D 三视图（含隐藏虚线）">
              <span className="tbtn-icon"><Grid2x2 size={15} /></span>
              <span className="tbtn-label">生成三视图</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={onExportStep} title="导出工业级 .STEP 实体">
              <span className="tbtn-icon"><Download size={15} /></span>
              <span className="tbtn-label">导出 STEP</span>
            </button>
            <button className="tbtn" disabled={!hasSolid3d} onClick={onExportStl} title="导出 3D 打印 .STL">
              <span className="tbtn-icon"><Download size={15} /></span>
              <span className="tbtn-label">导出 STL</span>
            </button>
          </div>
          <div className="tool-group-title">3D 特征</div>
        </div>

        <div className="ribbon-divider" />

        <div className="tool-group">
          <div className="tool-group-items">
            <button className={`tbtn ${activeTool === 'select' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('select')} title="单击实体任意面切换草图面，或点选局部草图线">
              <span className="tbtn-icon"><MousePointer2 size={15} /></span>
              <span className="tbtn-label">选面/选择</span>
            </button>
            <button className={`tbtn ${activeTool === 'line' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('line')} title="直接在当前 3D 实体面上画直线">
              <span className="tbtn-icon"><Minus size={15} /></span>
              <span className="tbtn-label">面上直线</span>
            </button>
            <button className={`tbtn ${activeTool === 'rect' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('rect')} title="直接在当前 3D 实体面上画矩形">
              <span className="tbtn-icon"><Square size={15} /></span>
              <span className="tbtn-label">面上矩形</span>
            </button>
            <button className={`tbtn ${activeTool === 'centerRect' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('centerRect')} title="直接在当前 3D 实体面上画中心矩形">
              <span className="tbtn-icon"><Maximize2 size={15} /></span>
              <span className="tbtn-label">中心矩形</span>
            </button>
            <button className={`tbtn ${activeTool === 'circle' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('circle')} title="直接在当前 3D 实体面上画圆">
              <span className="tbtn-icon"><Circle size={15} /></span>
              <span className="tbtn-label">面上画圆</span>
            </button>
            <button className={`tbtn ${activeTool === 'point' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('point')} title="直接在当前 3D 面上放置定位点（可用于螺纹孔定位并标注智能尺寸）">
              <span className="tbtn-icon"><Crosshair size={15} /></span>
              <span className="tbtn-label">面上打点</span>
            </button>
            <button className={`tbtn ${activeTool === 'centerline' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('centerline')} title="在当前 3D 面上画旋转中心线">
              <span className="tbtn-icon"><Slash size={15} /></span>
              <span className="tbtn-label">中心线</span>
            </button>
            <button className={`tbtn tbtn-accent ${activeTool === 'dimension' ? 'tbtn-active' : ''}`} onClick={() => onSelectTool('dimension')} title="给 3D 面上的直线或圆标注智能尺寸并实时驱动 (D)">
              <span className="tbtn-icon"><Ruler size={15} /></span>
              <span className="tbtn-label">智能尺寸</span>
            </button>
            <button className="tbtn" onClick={onClearSketch} title="清空当前面上的临时草图">
              <span className="tbtn-icon"><Trash2 size={15} /></span>
              <span className="tbtn-label">清空草图</span>
            </button>
          </div>
          <div className="tool-group-title">3D 面上直接画草图</div>
        </div>
      </div>
      )}
    </header>
  );
};
