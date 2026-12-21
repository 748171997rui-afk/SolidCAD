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
} from 'lucide-react';
import { ToolId } from '../core/types';

interface RibbonProps {
  activeTool: ToolId;
  onSelectTool: (t: ToolId) => void;
  onNew: () => void;
  onOpen: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onPrint: () => void;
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
  activeTool,
  onSelectTool,
  onNew,
  onOpen,
  onSave,
  onSaveAs,
  onPrint,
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
          <button
            className={`qbtn ${colorByStatus ? 'qbtn-on' : ''}`}
            onClick={onToggleColorByStatus}
            title="切换：参数化状态着色 / 按图层着色"
          >
            <Palette size={13} /> {colorByStatus ? '状态色' : '图层色'}
          </button>
        </div>
      </div>

      {/* SOLIDWORKS CommandManager Tool Strip */}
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
      </div>
    </header>
  );
};
