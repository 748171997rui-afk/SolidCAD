import React from 'react';
import { SnapResult, SolveState, ToolId, Vec2 } from '../core/types';

interface StatusBarProps {
  cursor: Vec2;
  snap: SnapResult | null;
  activeLayer: string;
  activeTool: ToolId;
  solveStatus: SolveState;
  zoom: number;
  toast: string | null;
}

const SNAP_NAMES: Record<string, string> = {
  origin: '原点',
  endpoint: '端点',
  midpoint: '中点',
  center: '圆心',
  quadrant: '象限点',
  intersection: '交点',
  perpendicular: '垂足',
  tangent: '切点',
  nearest: '线上点',
  grid: '网格',
};

const TOOL_TIPS: Partial<Record<ToolId, string>> = {
  select: '按住标注/文字可自由拖动位置；双击标注改值、双击文字编辑；按住 Shift 点选两点添加“重合”',
  line: '点击连续画直线；画线中途按 A（或拉出后再划回端点）切换相切圆弧；可直接键入长度回车',
  centerline: '绘制构造线/中心线（虚点线，可用作镜像轴）',
  rect: '依次点击两个对角点绘制参数化矩形（自动带水平/竖直/重合约束）',
  centerRect: '先点中心点，再点角点绘制中心矩形',
  circle: '先点圆心，再点圆周或直接键入半径回车',
  arc3pt: '依次点击起点、终点、圆弧上第三点',
  arcCenter: '先点圆心，再点圆弧起点，最后点圆弧终点（逆时针）',
  spline: '连续点击控制点绘制样条曲线，双击、右键或回车完成',
  measure: '点两点测距，点圆/弧测直径周长，点封闭轮廓内部测面积与周长（不留标注）',
  scale: '先选中图元，点击缩放基点后拖动或直接键入倍率回车',
  slot: '点击槽口两端圆心绘制直槽口',
  polygon: '先点中心，再点顶点绘制正多边形',
  point: '点击画布放置草图点（捕捉到端点/圆心时自动重合）',
  dimension: '点两个端点/圆心往外拉停下点击放置（自动识别水平/竖直/对齐）；或点两条线标角度',
  trim: '按住左键在图元上滑过即可强势裁剪 (Power Trim)',
  extend: '点击直线靠近待延伸的一端',
  fillet: '依次点击两条直线创建相切圆角',
  chamfer: '依次点击两条直线创建倒角',
  offset: '先点图元，再点击要偏移的一侧',
  mirror: '先选中图元，再点击镜像轴直线',
  move: '先选中图元，再依次点击基点与目标点移动（或左侧输入 ΔX/ΔY）',
  copy: '先选中图元，点击基点后可连续点击多个目标点批量复制',
  rotate: '先选中图元，点击旋转中心后拖动角度或直接键入角度回车',
  printWindow: '按住左键在画布上拖出打印范围矩形，松手后自动进入打印预览（右键/Esc 取消）',
};

export const StatusBar: React.FC<StatusBarProps> = ({
  cursor,
  snap,
  activeLayer,
  activeTool,
  solveStatus,
  zoom,
  toast,
}) => {
  const statusLabel =
    solveStatus === 'fully' ? '完全定义' : solveStatus === 'over' ? '过定义 / 冲突' : '欠定义';

  return (
    <footer className="statusbar">
      <div className="sb-left">
        <span className={`solve-pill solve-${solveStatus}`}>{statusLabel}</span>
        <span className="sb-tip">{toast || TOOL_TIPS[activeTool] || ''}</span>
      </div>

      <div className="sb-right">
        {snap?.kind && (
          <span className="sb-chip sb-snap">捕捉: {SNAP_NAMES[snap.kind] || snap.kind}</span>
        )}
        <span className="sb-chip">图层: {activeLayer}</span>
        <span className="sb-chip mono">
          X: {cursor.x.toFixed(2)} &nbsp; Y: {cursor.y.toFixed(2)} mm
        </span>
        <span className="sb-chip mono">{Math.round(zoom * 25)}%</span>
      </div>
    </footer>
  );
};
