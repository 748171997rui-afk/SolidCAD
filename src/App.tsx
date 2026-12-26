import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CadDocument,
  CadEntity,
  Constraint,
  ConstraintType,
  DimensionEntity,
  Layer,
  PointRef,
  SnapResult,
  TextEntity,
  ToolId,
  Vec2,
  createEmptyDocument,
  genId,
} from './core/types';
import { computeBounds, resolvePointRef } from './core/math';
import { DragTarget, solveConstraints } from './core/solver';
import {
  circularPatternEntities,
  linearPatternEntities,
  pruneOrphans,
  recenterEntitiesToOrigin,
  rotateSelectedEntities,
  scaleSelectedEntities,
  translateEntities,
} from './core/modify';
import { exportDxf, hexToAci, parseDxf } from './core/dxf';
import { IMPORTED_DIM_LAYER, base64ToUint8Array, parseDwgBytes } from './core/dwg';
import { PrintBounds, PrintSettings } from './core/print';
import { createDemoPartBundle } from './core/sketchHelpers';
import { findClosedContours } from './core/contours';
import {
  Feature3D,
  Feature3DKind,
  METRIC_THREAD_SPECS,
  MeshPayload,
  SketchPlane,
  SolidStats,
  exportSolidToStepBytes,
  exportSolidToStlBytes,
  projectSolidTo3Views,
  rebuild3DModel,
} from './core/cad3d';
import type { Shape3D } from 'replicad';
import { ViewTransform } from './canvas/renderer';
import { MeasureInfo, ToolParams, Viewport } from './canvas/Viewport';
import { PreviewExtrude3D, Viewport3D, SelectedFace3D } from './canvas/Viewport3D';
import { Ribbon } from './ui/Ribbon';
import { PropertyManager } from './ui/PropertyManager';
import { FeaturePanel3D } from './ui/FeaturePanel3D';
import { StatusBar } from './ui/StatusBar';
import { PrintModal } from './ui/PrintModal';
import {
  flushLogs,
  installGlobalLogHooks,
  logAction,
  logError,
  logWarn,
  summarizeEntityDiff,
} from './core/logger';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
    __solidcadDropPaths?: (paths: string[]) => void;
    cadApi?: {
      isElectron: boolean;
      openDxf: () => Promise<{ filePath: string; content: string } | null>;
      saveDxf: (payload: { filePath?: string; content: string }) => Promise<{ filePath: string } | null>;
      saveDxfAs: (payload: { defaultName?: string; content: string }) => Promise<{ filePath: string } | null>;
      setTitle: (title: string) => void;
      onMenuAction: (cb: (action: string) => void) => () => void;
      onOpenedFile: (cb: (data: { filePath: string; content: string }) => void) => () => void;
    };
  }
}

interface HistorySnapshot {
  doc: CadDocument;
  features3d: Feature3D[];
}

interface DocTab {
  id: string;
  label: string;
  doc: CadDocument;
  features3d: Feature3D[];
  history: HistorySnapshot[];
  future: HistorySnapshot[];
  dirty: boolean;
  view: ViewTransform;
}

function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__?.invoke);
}

function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return window.__TAURI_INTERNALS__!.invoke<T>(cmd, args);
}

function createInitialDoc(): CadDocument {
  const base = createEmptyDocument();
  return { ...base, activeLayer: '轮廓线' };
}

function createDemoDoc(): CadDocument {
  const base = createEmptyDocument();
  const demo = createDemoPartBundle();
  const solved = solveConstraints(demo.entities, demo.constraints);
  return { ...base, activeLayer: '轮廓线', entities: solved.entities, constraints: demo.constraints };
}

function extractBaseName(filePath?: string, fallback = '未命名.dxf'): string {
  if (!filePath) return fallback;
  const parts = filePath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || fallback;
}

let tabSeq = 1;
function makeNewTab(doc?: CadDocument, label?: string): DocTab {
  const d = doc ?? createInitialDoc();
  const name = label ?? (d.filePath ? extractBaseName(d.filePath) : `未命名${tabSeq++}.dxf`);
  return {
    id: genId('tab'),
    label: name,
    doc: d,
    features3d: [],
    history: [],
    future: [],
    dirty: false,
    view: { offsetX: 480, offsetY: 380, zoom: 3.5 },
  };
}

function computeFitTransform(ents: CadEntity[]): ViewTransform {
  const b = computeBounds(ents);
  if (!b) return { offsetX: 480, offsetY: 360, zoom: 3.5 };
  const w = Math.max(10, b.maxX - b.minX);
  const h = Math.max(10, b.maxY - b.minY);
  const vpW = Math.max(400, window.innerWidth - 310);
  const vpH = Math.max(300, window.innerHeight - 190);
  const zoom = Math.max(0.1, Math.min(40, Math.min((vpW * 0.72) / w, (vpH * 0.72) / h)));
  const cx = (b.minX + b.maxX) * 0.5;
  const cy = (b.minY + b.maxY) * 0.5;
  return { zoom, offsetX: vpW * 0.5 - cx * zoom, offsetY: vpH * 0.5 + cy * zoom };
}

export const App: React.FC = () => {
  const [tabs, setTabs] = useState<DocTab[]>(() => [makeNewTab()]);
  const [activeTabId, setActiveTabId] = useState<string>(() => '');

  const currentTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0],
    [tabs, activeTabId]
  );

  // Sync activeTabId on first mount / tab deletion
  useEffect(() => {
    if (currentTab && currentTab.id !== activeTabId) {
      setActiveTabId(currentTab.id);
    }
  }, [currentTab, activeTabId]);

  const doc = currentTab.doc;
  const view = currentTab.view;
  const dirty = currentTab.dirty;

  const [activeTool, setActiveTool] = useState<ToolId>('select');
  const [workspaceMode, setWorkspaceMode] = useState<'2d' | '3d'>('2d');
  const [mesh3d, setMesh3d] = useState<MeshPayload | null>(null);
  const [stats3d, setStats3d] = useState<SolidStats | null>(null);
  const [loading3d, setLoading3d] = useState(false);
  const [warnings3d, setWarnings3d] = useState<string[]>([]);
  const [selectedFace3d, setSelectedFace3d] = useState<SelectedFace3D>({
    plane: 'XY',
    planeOffset: 0,
    outwardMatchesPositiveDir: true,
    label: '前视基准面 (XY, Z=+0)',
  });
  const [selectedFaces3d, setSelectedFaces3d] = useState<SelectedFace3D[]>([]);
  const [pendingFeat3d, setPendingFeat3d] = useState<{
    kind: Feature3DKind;
    depth: string;
    radius: string;
    direction: 'forward' | 'reverse' | 'symmetric';
    throughAll: boolean;
    threadSpec?: string;
    threadNominalDia?: string;
    threadPitch?: string;
    threadTapDrill?: string;
  } | null>(null);
  const solid3dRef = useRef<Shape3D | null>(null);
  const [toolParams, setToolParams] = useState<ToolParams>({
    filletRadius: 10,
    chamferD1: 8,
    chamferD2: 8,
    offsetDistance: 10,
    offsetBidirectional: false,
    polygonSides: 6,
    slotRadius: 10,
    mirrorCopy: true,
    textContent: '技术要求',
    textHeight: 6,
  });

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedPoints, setSelectedPoints] = useState<PointRef[]>([]);
  const [clipboard, setClipboard] = useState<{ sourceTabId: string; entities: CadEntity[] } | null>(null);

  const [showGrid, setShowGrid] = useState(true);
  const [gridSnap, setGridSnap] = useState(false);
  const [showRelations, setShowRelations] = useState(true);
  const [showShadedContours, setShowShadedContours] = useState(true);
  const [colorByStatus, setColorByStatus] = useState(true);

  const [cursor, setCursor] = useState<Vec2>({ x: 0, y: 0 });
  const [snap, setSnap] = useState<SnapResult | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [measureInfo, setMeasureInfo] = useState<MeasureInfo | null>(null);

  const [dimEdit, setDimEdit] = useState<{ dim: DimensionEntity; screenPos: Vec2; inputVal: string } | null>(null);
  const [textEdit, setTextEdit] = useState<{ txt: TextEntity; screenPos: Vec2; text: string; height: string; rotation: string } | null>(null);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<Array<{ label: string; doc: CadDocument }> | null>(() => {
    try {
      const raw = localStorage.getItem('solidcad_autosave_v1');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Array<{ label: string; doc: CadDocument }>;
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
    } catch {
      return null;
    }
  });
  const [printBounds, setPrintBounds] = useState<PrintBounds | null>(null);
  const [printSettings, setPrintSettings] = useState<PrintSettings>({
    scope: 'extents',
    paper: 'A4',
    orientation: 'landscape',
    scaleMode: 'fit',
    customScale: 1,
    colorMode: 'mono',
    showBorder: true,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragSnapshotRef = useRef<CadDocument | null>(null);

  const showToast = useCallback((msg: string) => {
    logAction('TOAST', msg);
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  // Install global error / click / change / unload logging hooks once
  useEffect(() => {
    installGlobalLogHooks();
  }, []);

  // Track tool, workspace mode, and 3D face selection changes
  const prevToolRef = useRef<ToolId>(activeTool);
  useEffect(() => {
    if (prevToolRef.current !== activeTool) {
      logAction('TOOL', `切换工具: ${prevToolRef.current} -> ${activeTool}`);
      prevToolRef.current = activeTool;
    }
  }, [activeTool]);

  const prevModeRef = useRef(workspaceMode);
  useEffect(() => {
    if (prevModeRef.current !== workspaceMode) {
      logAction('MODE', `切换工作区: ${prevModeRef.current} -> ${workspaceMode}`);
      prevModeRef.current = workspaceMode;
    }
  }, [workspaceMode]);

  const prevFaceLabelRef = useRef(selectedFace3d.label);
  useEffect(() => {
    if (prevFaceLabelRef.current !== selectedFace3d.label) {
      logAction('FACE_3D', `切换草图基准面: ${selectedFace3d.label}`, {
        plane: selectedFace3d.plane,
        offset: Number(selectedFace3d.planeOffset.toFixed(3)),
      });
      prevFaceLabelRef.current = selectedFace3d.label;
    }
  }, [selectedFace3d]);

  const prevMultiFaceCountRef = useRef(selectedFaces3d.length);
  useEffect(() => {
    if (prevMultiFaceCountRef.current !== selectedFaces3d.length) {
      logAction('FACE_3D', `3D 多选面变更: ${selectedFaces3d.length} 个面`, selectedFaces3d.map((f) => f.label));
      prevMultiFaceCountRef.current = selectedFaces3d.length;
    }
  }, [selectedFaces3d]);

  const updateActiveTab = useCallback(
    (updater: (tab: DocTab) => DocTab) => {
      setTabs((prev) => prev.map((t) => (t.id === currentTab.id ? updater(t) : t)));
    },
    [currentTab.id]
  );

  const setView = useCallback(
    (v: ViewTransform) => {
      updateActiveTab((t) => ({ ...t, view: v }));
    },
    [updateActiveTab]
  );

  // Solve status memo
  const solveInfo = useMemo(() => {
    return solveConstraints(doc.entities, doc.constraints, undefined, 1);
  }, [doc.entities, doc.constraints]);

  const conflictingSet = useMemo(
    () => new Set(solveInfo.conflictingConstraintIds),
    [solveInfo.conflictingConstraintIds]
  );

  const sketchContourCount = useMemo(
    () => (doc.entities.length > 350 ? 0 : findClosedContours(doc.entities).length),
    [doc.entities]
  );

  // Rebuild OpenCASCADE 3D B-Rep model whenever the active tab's feature tree changes
  useEffect(() => {
    if (workspaceMode !== '3d' && currentTab.features3d.length === 0) return;
    if (currentTab.features3d.length === 0) {
      solid3dRef.current = null;
      setMesh3d(null);
      setStats3d(null);
      setWarnings3d([]);
      return;
    }
    let cancelled = false;
    setLoading3d(true);
    const t0 = performance.now();
    logAction('CAD3D', `开始重建 3D 实体 (${currentTab.features3d.length} 个特征)`);
    rebuild3DModel(currentTab.features3d)
      .then((res) => {
        if (cancelled) return;
        const ms = Math.round(performance.now() - t0);
        solid3dRef.current = res.solid;
        setMesh3d(res.mesh);
        setStats3d(res.stats || null);
        setWarnings3d(res.warnings);
        logAction('CAD3D', `3D 实体重建完成 (${ms}ms)`, {
          hasSolid: Boolean(res.solid),
          warnings: res.warnings.length,
          stats: res.stats ? `${res.stats.sizeX.toFixed(1)}x${res.stats.sizeY.toFixed(1)}x${res.stats.sizeZ.toFixed(1)}` : null,
        });
        if (res.warnings.length > 0) {
          logWarn('CAD3D', `3D 重建警告: ${res.warnings.join('; ')}`);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        logError('CAD3D', `3D 内核错误: ${errMsg}`);
        setWarnings3d([`3D 内核错误：${errMsg}`]);
      })
      .finally(() => {
        if (!cancelled) setLoading3d(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentTab.features3d, workspaceMode]);

  const handleAddFeature3D = useCallback(
    (opts: {
      kind: Feature3DKind;
      plane: SketchPlane;
      planeOffset: number;
      depth: number;
      symmetric: boolean;
      throughAll: boolean;
      reverseDir: boolean;
      radius: number;
      threadSpec?: string;
      threadNominalDia?: number;
      threadPitch?: number;
      threadTapDrill?: number;
    }) => {
      const names: Record<Feature3DKind, string> = {
        extrudeBoss: '拉伸凸台',
        extrudeCut: '拉伸切除',
        revolveBoss: '旋转凸台',
        fillet3d: '3D倒圆角',
        chamfer3d: '3D倒斜角',
        shell3d: '3D抽壳',
        threadedHole: '螺纹孔',
      };
      // Selected-contour extrusion: if user selected/box-selected specific entities forming closed contour(s), extrude ONLY those!
      let sourceEntities = doc.entities;
      if (selectedIds.size > 0 && (opts.kind === 'extrudeBoss' || opts.kind === 'extrudeCut' || opts.kind === 'revolveBoss')) {
        const picked = doc.entities.filter((e) => selectedIds.has(e.id));
        if (findClosedContours(picked).length > 0) {
          sourceEntities = picked;
        }
      }

      const targetFaces =
        (opts.kind === 'fillet3d' || opts.kind === 'chamfer3d' || opts.kind === 'shell3d') && selectedFaces3d.length > 0
          ? selectedFaces3d.map((f) => ({ plane: f.plane, planeOffset: f.planeOffset, label: f.label }))
          : undefined;

      const idx = currentTab.features3d.filter((f) => f.kind === opts.kind).length + 1;
      const tSpec = opts.kind === 'threadedHole'
        ? METRIC_THREAD_SPECS.find((s) => s.name === opts.threadSpec)
        : undefined;
      const resolvedNominal = opts.threadNominalDia && opts.threadNominalDia > 0
        ? opts.threadNominalDia
        : tSpec?.nominalDia ?? 6;
      const resolvedPitch = opts.threadPitch && opts.threadPitch > 0
        ? opts.threadPitch
        : tSpec?.pitch ?? 1.0;
      const resolvedTapDrill = opts.threadTapDrill && opts.threadTapDrill > 0
        ? opts.threadTapDrill
        : tSpec?.tapDrillDia ?? Math.max(0.5, resolvedNominal - resolvedPitch);
      const resolvedSpecName = opts.kind === 'threadedHole'
        ? (opts.threadSpec && opts.threadSpec !== 'CUSTOM' ? opts.threadSpec : `M${Number(resolvedNominal.toFixed(2))}`)
        : undefined;
      const holePts: Vec2[] | undefined =
        opts.kind === 'threadedHole'
          ? (selectedIds.size > 0
              ? doc.entities.filter((e) => selectedIds.has(e.id))
              : doc.entities
            )
              .filter((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc')
              .map((e) => (e.type === 'point' ? { x: e.x, y: e.y } : { x: e.cx, y: e.cy }))
          : undefined;

      if (opts.kind === 'threadedHole' && (!holePts || holePts.length === 0)) {
        showToast('请先在当前 3D 面上点击放置至少一个定位点（或画圆作为孔心）');
        return;
      }

      const newFeat: Feature3D = {
        id: genId('f3d'),
        name: resolvedSpecName ? `${resolvedSpecName}螺纹孔${idx}` : `${names[opts.kind]}${idx}`,
        kind: opts.kind,
        plane: opts.plane,
        planeOffset: opts.planeOffset,
        entities: JSON.parse(JSON.stringify(sourceEntities)),
        depth: opts.depth,
        symmetric: opts.symmetric,
        throughAll: opts.throughAll,
        reverseDir: opts.reverseDir,
        radius: opts.radius,
        targetFaces,
        threadSpec: resolvedSpecName,
        tapDrillDia: opts.kind === 'threadedHole' ? resolvedTapDrill : undefined,
        nominalDia: opts.kind === 'threadedHole' ? resolvedNominal : undefined,
        threadPitch: opts.kind === 'threadedHole' ? resolvedPitch : undefined,
        holePoints: holePts,
        suppressed: false,
      };
      logAction('FEATURE_3D', `创建 3D 特征: ${newFeat.name}`, {
        kind: opts.kind,
        plane: opts.plane,
        offset: Number(opts.planeOffset.toFixed(3)),
        depth: opts.depth,
        radius: opts.radius,
        symmetric: opts.symmetric,
        throughAll: opts.throughAll,
        reverseDir: opts.reverseDir,
        sourceEntities: sourceEntities.length,
        targetFaces: targetFaces?.map((f) => f.label),
      });
      updateActiveTab((t) => ({
        ...t,
        history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
        future: [],
        dirty: true,
        features3d: [...t.features3d, newFeat],
        // Clear consumed sketch entities when in 3D mode so the face is clean for the next sketch
        doc: workspaceMode === '3d' ? { ...t.doc, entities: [], constraints: [] } : t.doc,
      }));
      setSelectedIds(new Set());
      if (
        opts.kind === 'fillet3d' ||
        opts.kind === 'chamfer3d' ||
        opts.kind === 'shell3d' ||
        opts.kind === 'extrudeCut' ||
        opts.kind === 'threadedHole'
      ) {
        setSelectedFaces3d([]);
      }
      setActiveTool('select');
      setWorkspaceMode('3d');
      showToast(
        targetFaces && targetFaces.length >= 2
          ? `已按所选 2 个面的公共边创建：${newFeat.name}`
          : targetFaces && targetFaces.length === 1
            ? `已按所选单面创建：${newFeat.name}`
            : selectedIds.size > 0 && sourceEntities.length < doc.entities.length
              ? `已按框选局部轮廓创建：${newFeat.name}`
              : `已创建特征：${newFeat.name}`
      );
    },
    [currentTab.features3d, doc.entities, selectedIds, selectedFaces3d, workspaceMode, updateActiveTab, showToast]
  );

  const handleExport3D = useCallback(
    async (format: 'step' | 'stl') => {
      const solid = solid3dRef.current;
      if (!solid) {
        showToast('当前没有可导出的 3D 实体');
        return;
      }
      try {
        const bytes =
          format === 'step'
            ? await exportSolidToStepBytes(solid)
            : await exportSolidToStlBytes(solid);
        const base = currentTab.label.replace(/\.(dxf|dwg)$/i, '') || 'SolidCAD_Part';
        const defaultName = `${base}.${format}`;
        if (isTauri()) {
          const res = await tauriInvoke<{ filePath: string } | null>('save_binary_file', {
            defaultName,
            filterName: format === 'step' ? 'STEP 工业实体 (*.step)' : 'STL 3D 打印网格 (*.stl)',
            ext: format,
            data: Array.from(bytes),
          });
          if (res) showToast(`已导出 ${format.toUpperCase()}：${res.filePath}`);
        } else {
          const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = defaultName;
          a.click();
          URL.revokeObjectURL(url);
          showToast(`已导出 ${defaultName}`);
        }
      } catch (err) {
        showToast(`导出 ${format.toUpperCase()} 失败：${String(err)}`);
      }
    },
    [currentTab.label, showToast]
  );

  const handleGenerate3Views = useCallback(() => {
    const solid = solid3dRef.current;
    if (!solid) {
      showToast('请先生成一个 3D 实体');
      return;
    }
    const ents = projectSolidTo3Views(solid);
    if (ents.length === 0) {
      showToast('三视图投影失败');
      return;
    }
    const newDoc = createInitialDoc();
    newDoc.entities = ents;
    const baseName = currentTab.label.replace(/\.(dxf|dwg|solidcad)$/i, '');
    const nt: DocTab = {
      id: genId('tab'),
      label: `${baseName}_三视图.dxf`,
      doc: newDoc,
      features3d: [],
      history: [],
      future: [],
      dirty: true,
      view: computeFitTransform(ents),
    };
    setTabs((prev) => [...prev, nt]);
    setActiveTabId(nt.id);
    setWorkspaceMode('2d');
    showToast(`已生成国标工程三视图（${ents.length} 条投影线，含可见实线与隐藏虚线）`);
  }, [currentTab.label, showToast]);

  const handleSaveProject = useCallback(async () => {
    const payload = JSON.stringify(
      {
        solidcadProject: true,
        v: 1,
        doc,
        features3d: currentTab.features3d,
        selectedFace3d,
      },
      null,
      2
    );
    const base = currentTab.label.replace(/\.(dxf|dwg|solidcad)$/i, '') || 'SolidCAD_Part';
    const defaultName = `${base}.solidcad`;
    try {
      if (isTauri()) {
        const bytes = new TextEncoder().encode(payload);
        const res = await tauriInvoke<{ filePath: string } | null>('save_binary_file', {
          defaultName,
          filterName: 'SolidCAD 3D 工程 (*.solidcad)',
          ext: 'solidcad',
          data: Array.from(bytes),
        });
        if (res) {
          updateActiveTab((t) => ({ ...t, label: extractBaseName(res.filePath), dirty: false }));
          showToast(`已保存 3D 工程：${res.filePath}`);
        }
      } else {
        const blob = new Blob([payload], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`已导出 ${defaultName}`);
      }
    } catch (err) {
      showToast(`保存工程失败：${String(err)}`);
    }
  }, [doc, currentTab.features3d, currentTab.label, selectedFace3d, updateActiveTab, showToast]);

  // Live 3D translucent preview payload while Extrude / Cut / ThreadedHole dialog is open
  const previewExtrude3d: PreviewExtrude3D | null = useMemo(() => {
    if (
      !pendingFeat3d ||
      (pendingFeat3d.kind !== 'extrudeBoss' &&
        pendingFeat3d.kind !== 'extrudeCut' &&
        pendingFeat3d.kind !== 'threadedHole')
    ) {
      return null;
    }
    let sourceEntities = doc.entities;
    if (pendingFeat3d.kind === 'threadedHole') {
      const spec = METRIC_THREAD_SPECS.find((s) => s.name === pendingFeat3d.threadSpec) || METRIC_THREAD_SPECS[5];
      const tapDia = Math.max(0.5, parseFloat(pendingFeat3d.threadTapDrill || '') || spec.tapDrillDia);
      const baseList =
        selectedIds.size > 0 ? doc.entities.filter((e) => selectedIds.has(e.id)) : doc.entities;
      const pts = baseList
        .filter((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc')
        .map((e) => (e.type === 'point' ? { x: e.x, y: e.y } : { x: e.cx, y: e.cy }));
      if (pts.length === 0) return null;
      sourceEntities = pts.map((p, idx) => ({
        id: `prev_th_${idx}`,
        type: 'circle' as const,
        layer: '0',
        cx: p.x,
        cy: p.y,
        r: tapDia * 0.5,
      }));
    } else if (selectedIds.size > 0) {
      const picked = doc.entities.filter((e) => selectedIds.has(e.id));
      if (findClosedContours(picked).length > 0) sourceEntities = picked;
    }
    const d = pendingFeat3d.throughAll ? 200 : Math.max(0.2, parseFloat(pendingFeat3d.depth) || 15);
    const isSym = pendingFeat3d.throughAll || pendingFeat3d.direction === 'symmetric';
    const isRev =
      pendingFeat3d.direction === 'reverse'
        ? selectedFace3d.outwardMatchesPositiveDir
        : !selectedFace3d.outwardMatchesPositiveDir;
    return {
      face: selectedFace3d,
      entities: sourceEntities,
      depth: d,
      symmetric: isSym,
      reverseDir: isRev,
      isCut: pendingFeat3d.kind === 'extrudeCut' || pendingFeat3d.kind === 'threadedHole',
    };
  }, [pendingFeat3d, doc.entities, selectedIds, selectedFace3d]);

  const fileName = currentTab.label;

  useEffect(() => {
    const title = `SolidCAD — ${fileName}${dirty ? ' *' : ''}`;
    if (isTauri()) {
      tauriInvoke('set_window_title', { title }).catch(() => {});
    } else {
      window.cadApi?.setTitle(title);
    }
  }, [fileName, dirty]);

  const commitDoc = useCallback(
    (entities: CadEntity[], constraints: Constraint[], msg?: string) => {
      const pruned = pruneOrphans(entities, constraints);
      const solved = solveConstraints(pruned.entities, pruned.constraints);
      updateActiveTab((t) => {
        const diffSummary = summarizeEntityDiff(t.doc.entities, solved.entities);
        logAction(
          'SKETCH',
          `${msg || '文档变更'} | ${diffSummary} | 约束 ${pruned.constraints.length}` +
            (solved.conflictingConstraintIds.length > 0 ? ` | 冲突 ${solved.conflictingConstraintIds.length}` : '')
        );
        return {
          ...t,
          history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
          future: [],
          dirty: true,
          doc: { ...t.doc, entities: solved.entities, constraints: pruned.constraints },
        };
      });
      if (msg) showToast(msg);
    },
    [updateActiveTab, showToast]
  );

  const handleLiveDrag = useCallback(
    (drag: DragTarget) => {
      updateActiveTab((t) => {
        if (!dragSnapshotRef.current) dragSnapshotRef.current = t.doc;
        const solved = solveConstraints(t.doc.entities, t.doc.constraints, drag, 12);
        return { ...t, doc: { ...t.doc, entities: solved.entities } };
      });
    },
    [updateActiveTab]
  );

  const handleLiveMoveEntityPos = useCallback(
    (entityId: string, pos: Vec2) => {
      updateActiveTab((t) => {
        if (!dragSnapshotRef.current) dragSnapshotRef.current = t.doc;
        return {
          ...t,
          doc: {
            ...t.doc,
            entities: t.doc.entities.map((e) => {
              if (e.id !== entityId) return e;
              if (e.type === 'dimension') return { ...e, offsetX: pos.x, offsetY: pos.y };
              if (e.type === 'text') return { ...e, x: pos.x, y: pos.y };
              return e;
            }),
          },
        };
      });
    },
    [updateActiveTab]
  );

  const handleEndDrag = useCallback(() => {
    if (dragSnapshotRef.current) {
      const snapDoc = dragSnapshotRef.current;
      dragSnapshotRef.current = null;
      logAction('SKETCH', '完成拖拽图元/标注位置');
      updateActiveTab((t) => ({
        ...t,
        history: [...t.history.slice(-49), { doc: snapDoc, features3d: t.features3d }],
        future: [],
        dirty: true,
      }));
    }
  }, [updateActiveTab]);

  const handleUndo = useCallback(() => {
    if (currentTab.history.length === 0) return;
    updateActiveTab((t) => {
      if (t.history.length === 0) return t;
      const prev = t.history[t.history.length - 1];
      return {
        ...t,
        doc: prev.doc,
        features3d: prev.features3d,
        history: t.history.slice(0, -1),
        future: [{ doc: t.doc, features3d: t.features3d }, ...t.future.slice(0, 49)],
      };
    });
    setSelectedIds(new Set());
    setSelectedPoints([]);
    showToast('已撤销上一步');
  }, [currentTab.history.length, updateActiveTab, showToast]);

  const handleRedo = useCallback(() => {
    if (currentTab.future.length === 0) return;
    updateActiveTab((t) => {
      if (t.future.length === 0) return t;
      const next = t.future[0];
      return {
        ...t,
        doc: next.doc,
        features3d: next.features3d,
        history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
        future: t.future.slice(1),
      };
    });
    setSelectedIds(new Set());
    setSelectedPoints([]);
    showToast('已重做下一步');
  }, [currentTab.future.length, updateActiveTab, showToast]);

  const handleFitView = useCallback(
    (targetEntities?: CadEntity[]) => {
      const ents = targetEntities ?? doc.entities;
      setView(computeFitTransform(ents));
    },
    [doc.entities, setView]
  );

  const handleNewTab = useCallback(() => {
    const nt = makeNewTab();
    setTabs((prev) => [...prev, nt]);
    setActiveTabId(nt.id);
    setSelectedIds(new Set());
    setSelectedPoints([]);
    showToast(`已新建标签页：${nt.label}`);
  }, [showToast]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((t) => t.id === tabId);
      if (target?.dirty) {
        const ok = window.confirm(`图纸「${target.label}」尚未保存，确定放弃更改并关闭吗？`);
        if (!ok) return;
      }
      logAction('TAB', `关闭标签页: ${target?.label ?? tabId}`);
      setTabs((prev) => {
        if (prev.length <= 1) {
          const fresh = makeNewTab();
          setActiveTabId(fresh.id);
          return [fresh];
        }
        const idx = prev.findIndex((t) => t.id === tabId);
        const nextList = prev.filter((t) => t.id !== tabId);
        if (tabId === activeTabId) {
          const fallback = nextList[Math.max(0, idx - 1)] || nextList[0];
          setActiveTabId(fallback.id);
        }
        return nextList;
      });
      setSelectedIds(new Set());
      setSelectedPoints([]);
    },
    [tabs, activeTabId]
  );

  // Warn before closing window if any tab has unsaved changes
  useEffect(() => {
    const hasDirty = tabs.some((t) => t.dirty);
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasDirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [tabs]);

  // Debounced autosave draft to localStorage whenever any tab has unsaved entities
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const unsaved = tabs
        .filter((t) => t.dirty && t.doc.entities.length > 0)
        .map((t) => ({ label: t.label, doc: t.doc }));
      try {
        if (unsaved.length > 0) {
          localStorage.setItem('solidcad_autosave_v1', JSON.stringify(unsaved));
        } else {
          localStorage.removeItem('solidcad_autosave_v1');
        }
      } catch {
        // Ignore storage quota errors
      }
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [tabs]);

  const loadDxfText = useCallback(
    async (content: string, filePath?: string, isBinaryDwg = false) => {
      if (!isBinaryDwg && content.trimStart().startsWith('{')) {
        try {
          const proj = JSON.parse(content) as {
            solidcadProject?: boolean;
            doc?: CadDocument;
            features3d?: Feature3D[];
            selectedFace3d?: SelectedFace3D;
          };
          if (proj.solidcadProject && proj.doc) {
            const label = extractBaseName(filePath, '工程.solidcad');
            const nt: DocTab = {
              id: genId('tab'),
              label,
              doc: proj.doc,
              features3d: Array.isArray(proj.features3d) ? proj.features3d : [],
              history: [],
              future: [],
              dirty: false,
              view: computeFitTransform(proj.doc.entities),
            };
            if (currentTab.doc.entities.length === 0 && currentTab.features3d.length === 0 && !currentTab.dirty) {
              updateActiveTab(() => nt);
            } else {
              setTabs((prev) => [...prev, nt]);
              setActiveTabId(nt.id);
            }
            if (proj.selectedFace3d) setSelectedFace3d(proj.selectedFace3d);
            if (nt.features3d.length > 0) setWorkspaceMode('3d');
            showToast(`已打开 3D 工程：${label}（${nt.features3d.length} 个特征）`);
            return;
          }
        } catch {
          // Not JSON project, fall through to DXF parser
        }
      }

      let parsed: CadDocument;
      if (isBinaryDwg) {
        showToast('正在使用内置 DWG 引擎解析图纸...');
        try {
          parsed = await parseDwgBytes(base64ToUint8Array(content));
        } catch (err) {
          logError('DWG', `内置 DWG 解析失败: ${String(err)}`);
          showToast(`DWG 解析失败：${String(err)}`);
          return;
        }
      } else {
        parsed = parseDxf(content);
        // Move any pre-existing dimensions in opened DXF into the hidden-by-default '原图尺寸标注' layer
        const hasDims = parsed.entities.some((e) => e.type === 'dimension');
        if (hasDims) {
          if (!parsed.layers.some((l) => l.name === IMPORTED_DIM_LAYER)) {
            parsed.layers.push({
              name: IMPORTED_DIM_LAYER,
              color: '#6ee7b7',
              aci: 3,
              lineType: 'CONTINUOUS',
              lineWeight: 0.2,
              visible: false,
              locked: false,
            });
          }
          parsed.entities = parsed.entities.map((e) =>
            e.type === 'dimension' ? { ...e, layer: IMPORTED_DIM_LAYER } : e
          );
        }
        // Also hide pre-existing external DIM/标注 layers by default
        parsed.layers = parsed.layers.map((l) =>
          l.name !== '尺寸标注' && /dim|标注/i.test(l.name) ? { ...l, visible: false } : l
        );
      }

      const centered = recenterEntitiesToOrigin(parsed.entities, parsed.constraints);
      parsed.entities = centered.entities;
      parsed.constraints = centered.constraints;
      parsed.filePath = filePath;
      const label = extractBaseName(filePath);
      const hiddenNames = new Set(parsed.layers.filter((l) => !l.visible).map((l) => l.name));
      const visibleEnts = parsed.entities.filter((e) => !hiddenNames.has(e.layer));
      const fitView = computeFitTransform(visibleEnts.length > 0 ? visibleEnts : parsed.entities);

      if (centered.shifted) {
        logAction('FILE', `导入图纸自动归位至原点: ${label}`, {
          offsetX: Number(centered.offset.x.toFixed(2)),
          offsetY: Number(centered.offset.y.toFixed(2)),
          entities: parsed.entities.length,
        });
      }

      // If current tab is completely blank and untitled, reuse it; otherwise open in a new tab!
      if (currentTab.doc.entities.length === 0 && !currentTab.doc.filePath && !currentTab.dirty) {
        updateActiveTab((t) => ({
          ...t,
          label,
          doc: parsed,
          history: [],
          future: [],
          dirty: false,
          view: fitView,
        }));
      } else {
        const nt: DocTab = {
          id: genId('tab'),
          label,
          doc: parsed,
          features3d: [],
          history: [],
          future: [],
          dirty: false,
          view: fitView,
        };
        setTabs((prev) => [...prev, nt]);
        setActiveTabId(nt.id);
      }
      setSelectedIds(new Set());
      setSelectedPoints([]);
      showToast(
        centered.shifted
          ? `已打开 ${label}（${parsed.entities.length} 个图元，已自动归位至坐标原点）`
          : `已打开 ${label}（${parsed.entities.length} 个图元）`
      );
    },
    [currentTab, updateActiveTab, showToast]
  );

  const handleOpen = useCallback(async () => {
    try {
      if (isTauri()) {
        const res = await tauriInvoke<{ filePath: string; content: string; isBinaryDwg?: boolean } | null>('open_dxf_file');
        if (res) await loadDxfText(res.content, res.filePath, Boolean(res.isBinaryDwg));
      } else if (window.cadApi?.isElectron) {
        const res = await window.cadApi.openDxf();
        if (res) await loadDxfText(res.content, res.filePath, false);
      } else {
        fileInputRef.current?.click();
      }
    } catch (err) {
      showToast(`打开失败：${String(err)}`);
    }
  }, [loadDxfText, showToast]);

  const handleSave = useCallback(async () => {
    const dxfContent = exportDxf(doc);
    try {
      if (isTauri()) {
        const res = await tauriInvoke<{ filePath: string } | null>('save_dxf_file', {
          filePath: doc.filePath ?? null,
          content: dxfContent,
        });
        if (res) {
          updateActiveTab((t) => ({
            ...t,
            label: extractBaseName(res.filePath),
            dirty: false,
            doc: { ...t.doc, filePath: res.filePath },
          }));
          showToast(`已保存：${res.filePath}`);
        }
      } else if (window.cadApi?.isElectron) {
        const res = await window.cadApi.saveDxf({ filePath: doc.filePath, content: dxfContent });
        if (res) {
          updateActiveTab((t) => ({
            ...t,
            label: extractBaseName(res.filePath),
            dirty: false,
            doc: { ...t.doc, filePath: res.filePath },
          }));
          showToast(`已保存：${res.filePath}`);
        }
      } else {
        const blob = new Blob([dxfContent], { type: 'application/dxf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName.endsWith('.dxf') ? fileName : `${fileName}.dxf`;
        a.click();
        URL.revokeObjectURL(url);
        updateActiveTab((t) => ({ ...t, dirty: false }));
        showToast('已导出 DXF 文件');
      }
    } catch (err) {
      showToast(`保存失败：${String(err)}`);
    }
  }, [doc, fileName, updateActiveTab, showToast]);

  const handleSaveAs = useCallback(async () => {
    const dxfContent = exportDxf(doc);
    try {
      if (isTauri()) {
        const res = await tauriInvoke<{ filePath: string } | null>('save_dxf_as', {
          defaultName: fileName,
          content: dxfContent,
        });
        if (res) {
          updateActiveTab((t) => ({
            ...t,
            label: extractBaseName(res.filePath),
            dirty: false,
            doc: { ...t.doc, filePath: res.filePath },
          }));
          showToast(`已另存为：${res.filePath}`);
        }
      } else if (window.cadApi?.isElectron) {
        const res = await window.cadApi.saveDxfAs({ defaultName: fileName, content: dxfContent });
        if (res) {
          updateActiveTab((t) => ({
            ...t,
            label: extractBaseName(res.filePath),
            dirty: false,
            doc: { ...t.doc, filePath: res.filePath },
          }));
          showToast(`已另存为：${res.filePath}`);
        }
      } else {
        handleSave();
      }
    } catch (err) {
      showToast(`另存为失败：${String(err)}`);
    }
  }, [doc, fileName, handleSave, updateActiveTab, showToast]);

  const handleCopyClipboard = useCallback(() => {
    const picked = doc.entities.filter((e) => selectedIds.has(e.id) && e.type !== 'dimension');
    if (picked.length === 0) {
      showToast('请先选中要复制的图元');
      return;
    }
    const payload = { sourceTabId: currentTab.id, entities: JSON.parse(JSON.stringify(picked)) as CadEntity[] };
    setClipboard(payload);
    try {
      const json = JSON.stringify(payload);
      localStorage.setItem('solidcad_clipboard_v1', json);
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(`SOLIDCAD_CLIP:${json}`).catch(() => {});
      }
    } catch {
      // Ignore clipboard permission errors
    }
    showToast(`已复制 ${picked.length} 个图元（支持跨标签页/跨窗口 Ctrl+V 粘贴）`);
  }, [doc.entities, selectedIds, currentTab.id, showToast]);

  const handlePasteClipboard = useCallback(async () => {
    let source = clipboard;
    // Also check localStorage & system clipboard so copy/paste works across separate SolidCAD windows!
    if (!source || source.entities.length === 0) {
      try {
        const rawLs = localStorage.getItem('solidcad_clipboard_v1');
        if (rawLs) {
          const parsed = JSON.parse(rawLs) as { sourceTabId: string; entities: CadEntity[] };
          if (Array.isArray(parsed?.entities) && parsed.entities.length > 0) source = parsed;
        }
      } catch {
        // ignore
      }
    }
    if (!source || source.entities.length === 0) {
      try {
        if (navigator.clipboard?.readText) {
          const txt = await navigator.clipboard.readText();
          if (txt.startsWith('SOLIDCAD_CLIP:')) {
            const parsed = JSON.parse(txt.slice('SOLIDCAD_CLIP:'.length)) as { sourceTabId: string; entities: CadEntity[] };
            if (Array.isArray(parsed?.entities) && parsed.entities.length > 0) source = parsed;
          }
        }
      } catch {
        // ignore
      }
    }
    if (!source || source.entities.length === 0) {
      showToast('剪贴板为空，请先选中图元按 Ctrl+C 复制');
      return;
    }

    const sameTab = source.sourceTabId === currentTab.id;
    const isTargetBlank = doc.entities.length === 0;
    let dx = sameTab ? 15 : 0;
    let dy = sameTab ? 15 : 0;

    if (!sameTab) {
      const b = computeBounds(source.entities);
      if (b) {
        const cx = (b.minX + b.maxX) * 0.5;
        const cy = (b.minY + b.maxY) * 0.5;
        if (isTargetBlank) {
          // Recenter cleanly to Origin (0,0) when pasting into a blank new drawing!
          dx = -cx;
          dy = -cy;
        } else {
          // Place around current viewport center so pasted entities are immediately visible
          const viewCenterX = (window.innerWidth * 0.45 - view.offsetX) / Math.max(1e-6, view.zoom);
          const viewCenterY = (view.offsetY - window.innerHeight * 0.45) / Math.max(1e-6, view.zoom);
          dx = viewCenterX - cx;
          dy = viewCenterY - cy;
        }
      }
    }

    const pasted: CadEntity[] = source.entities.map((e) => {
      const id = genId(e.type.slice(0, 2));
      if (e.type === 'line') {
        return { ...e, id, fixed: false, x1: e.x1 + dx, y1: e.y1 + dy, x2: e.x2 + dx, y2: e.y2 + dy };
      }
      if (e.type === 'circle' || e.type === 'arc') {
        return { ...e, id, fixed: false, cx: e.cx + dx, cy: e.cy + dy };
      }
      if (e.type === 'spline') {
        return { ...e, id, fixed: false, points: e.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
      }
      if (e.type === 'point') {
        return { ...e, id, fixed: false, x: e.x + dx, y: e.y + dy };
      }
      if (e.type === 'text') {
        return { ...e, id, x: e.x + dx, y: e.y + dy };
      }
      return { ...e, id };
    });

    // Ensure any layer names referenced by pasted entities exist in the target document's layers list!
    const existingLayerNames = new Set(doc.layers.map((l) => l.name));
    const missingLayers: Layer[] = [];
    for (const pe of pasted) {
      if (pe.layer && !existingLayerNames.has(pe.layer)) {
        existingLayerNames.add(pe.layer);
        missingLayers.push({
          name: pe.layer,
          color: pe.color || '#e2e8f0',
          aci: pe.color ? hexToAci(pe.color) : 7,
          lineType: 'CONTINUOUS',
          lineWeight: 0.25,
          visible: true,
          locked: false,
        });
      }
    }
    if (missingLayers.length > 0) {
      updateActiveTab((t) => ({
        ...t,
        doc: { ...t.doc, layers: [...t.doc.layers, ...missingLayers] },
      }));
    }

    const nextEntities = [...doc.entities, ...pasted];
    commitDoc(
      nextEntities,
      doc.constraints,
      isTargetBlank
        ? `已粘贴 ${pasted.length} 个图元并归位至原点（可直接按 M 镜像或拉伸 3D）`
        : `已粘贴 ${pasted.length} 个图元`
    );
    setSelectedIds(new Set(pasted.map((p) => p.id)));
    if (isTargetBlank) {
      setView(computeFitTransform(pasted));
    }
  }, [clipboard, currentTab.id, doc.entities, doc.constraints, doc.layers, view.offsetX, view.offsetY, view.zoom, updateActiveTab, commitDoc, setView, showToast]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedIds.size === 0) return;
    const remaining = doc.entities.filter((e) => !selectedIds.has(e.id));
    const pruned = pruneOrphans(remaining, doc.constraints);
    commitDoc(pruned.entities, pruned.constraints, `已删除 ${selectedIds.size} 个图元`);
    setSelectedIds(new Set());
  }, [doc.entities, doc.constraints, selectedIds, commitDoc]);

  const handleAddConstraint = useCallback(
    (type: ConstraintType) => {
      const ids = Array.from(selectedIds);
      const newConstraints: Constraint[] = [];

      const resolvedPts: PointRef[] = [...selectedPoints];
      if (resolvedPts.length < 2) {
        for (const id of ids) {
          const ent = doc.entities.find((e) => e.id === id);
          if (!ent) continue;
          if (ent.type === 'point' && !resolvedPts.some((p) => p.entityId === ent.id)) {
            resolvedPts.push({ entityId: ent.id, kind: 'point' });
          } else if ((ent.type === 'circle' || ent.type === 'arc') && !resolvedPts.some((p) => p.entityId === ent.id)) {
            resolvedPts.push({ entityId: ent.id, kind: 'center' });
          }
        }
      }

      if (type === 'coincident') {
        if (resolvedPts.length < 2) {
          showToast('请按住 Shift 依次点击两个端点、原点、圆心或草图点');
          return;
        }
        for (let i = 1; i < resolvedPts.length; i++) {
          newConstraints.push({
            id: genId('c'),
            type: 'coincident',
            entityIds: Array.from(new Set([resolvedPts[0].entityId, resolvedPts[i].entityId])),
            pointRefs: [resolvedPts[0], resolvedPts[i]],
          });
        }
        commitDoc(doc.entities, [...doc.constraints, ...newConstraints], '已添加重合约束');
        setSelectedPoints([]);
        return;
      }

      if (
        (type === 'horizontal' || type === 'vertical') &&
        resolvedPts.length >= 2 &&
        ids.every((id) => doc.entities.find((e) => e.id === id)?.type !== 'line')
      ) {
        for (let i = 1; i < resolvedPts.length; i++) {
          newConstraints.push({
            id: genId('c'),
            type,
            entityIds: Array.from(new Set([resolvedPts[0].entityId, resolvedPts[i].entityId])),
            pointRefs: [resolvedPts[0], resolvedPts[i]],
          });
        }
        commitDoc(doc.entities, [...doc.constraints, ...newConstraints], `已添加两点${type === 'horizontal' ? '水平' : '竖直'}对齐`);
        return;
      }

      if (type === 'fixed' && resolvedPts.length > 0 && ids.length === 0) {
        for (const pr of resolvedPts) {
          const anchor = resolvePointRef(doc.entities, pr);
          if (anchor) {
            newConstraints.push({ id: genId('c'), type: 'fixed', entityIds: [pr.entityId], pointRefs: [pr], anchor });
          }
        }
        if (newConstraints.length > 0) {
          commitDoc(doc.entities, [...doc.constraints, ...newConstraints], '已固定选中点');
        }
        return;
      }

      if (ids.length === 0) return;
      if (type === 'horizontal' || type === 'vertical' || type === 'fixed') {
        for (const id of ids) {
          newConstraints.push({ id: genId('c'), type, entityIds: [id] });
        }
      } else if (ids.length >= 2) {
        for (let i = 1; i < ids.length; i++) {
          newConstraints.push({ id: genId('c'), type, entityIds: [ids[0], ids[i]] });
        }
      }
      if (newConstraints.length > 0) {
        commitDoc(doc.entities, [...doc.constraints, ...newConstraints], '已添加几何约束');
      }
    },
    [selectedIds, selectedPoints, doc.entities, doc.constraints, commitDoc, showToast]
  );

  const handleDeleteConstraint = useCallback(
    (id: string) => {
      const next = doc.constraints.filter((c) => c.id !== id);
      commitDoc(doc.entities, next, '已移除约束');
    },
    [doc.entities, doc.constraints, commitDoc]
  );

  const handleUpdateEntity = useCallback(
    (id: string, patch: Partial<CadEntity>) => {
      const nextEntities = doc.entities.map((e) => (e.id === id ? ({ ...e, ...patch } as CadEntity) : e));
      commitDoc(nextEntities, doc.constraints);
    },
    [doc.entities, doc.constraints, commitDoc]
  );

  const handleBatchUpdateSelected = useCallback(
    (patch: Partial<CadEntity>) => {
      if (selectedIds.size === 0) return;
      const nextEntities = doc.entities.map((e) =>
        selectedIds.has(e.id) ? ({ ...e, ...patch } as CadEntity) : e
      );
      commitDoc(nextEntities, doc.constraints, '已更新选中图元样式');
    },
    [selectedIds, doc.entities, doc.constraints, commitDoc]
  );

  const handleCommitDimEdit = useCallback(() => {
    if (!dimEdit) return;
    const val = parseFloat(dimEdit.inputVal);
    if (!Number.isFinite(val) || val <= 0) {
      setDimEdit(null);
      return;
    }
    const dimId = dimEdit.dim.id;
    const nextEntities = doc.entities.map((e) =>
      e.id === dimId && e.type === 'dimension' ? { ...e, value: val } : e
    );
    const nextConstraints = doc.constraints.map((c) =>
      c.dimensionId === dimId ? { ...c, value: val } : c
    );
    commitDoc(nextEntities, nextConstraints, `已驱动尺寸 = ${val}`);
    setDimEdit(null);
  }, [dimEdit, doc.entities, doc.constraints, commitDoc]);

  const handleCommitTextEdit = useCallback(() => {
    if (!textEdit) return;
    const content = textEdit.text.trim();
    const h = Math.max(1, parseFloat(textEdit.height) || textEdit.txt.height);
    const rot = parseFloat(textEdit.rotation) || 0;
    if (content) {
      handleUpdateEntity(textEdit.txt.id, { text: content, height: h, rotation: rot });
      showToast('已更新文字内容');
    }
    setTextEdit(null);
  }, [textEdit, handleUpdateEntity, showToast]);

  const loadDxfTextRef = useRef(loadDxfText);
  loadDxfTextRef.current = loadDxfText;
  const startupDxfLoadedRef = useRef(false);

  // Check startup DXF/DWG/SolidCAD argument ONCE on app launch
  useEffect(() => {
    if (!isTauri() || startupDxfLoadedRef.current) return;
    startupDxfLoadedRef.current = true;
    tauriInvoke<{ filePath: string; content: string; isBinaryDwg?: boolean } | null>('get_startup_dxf')
      .then((res) => {
        if (res) void loadDxfTextRef.current(res.content, res.filePath, Boolean(res.isBinaryDwg));
      })
      .catch((err) => {
        logError('FILE', `启动打开图纸失败: ${String(err)}`);
        showToast(`打开图纸失败：${String(err)}`);
      });
  }, [showToast]);

  // Register native Tauri drag-drop handler
  useEffect(() => {
    if (!isTauri()) return;
    window.__solidcadDropPaths = async (paths: string[]) => {
      for (const p of paths) {
        const lower = p.toLowerCase();
        if (!lower.endsWith('.dxf') && !lower.endsWith('.dwg') && !lower.endsWith('.solidcad')) continue;
        try {
          const res = await tauriInvoke<{ filePath: string; content: string; isBinaryDwg?: boolean }>('read_cad_file', { filePath: p });
          if (res) await loadDxfTextRef.current(res.content, res.filePath, Boolean(res.isBinaryDwg));
        } catch (err) {
          showToast(`拖入打开失败：${String(err)}`);
        }
      }
    };
    return () => {
      delete window.__solidcadDropPaths;
    };
  }, [showToast]);

  // Electron menu actions
  useEffect(() => {
    const offMenu = window.cadApi?.onMenuAction((action) => {
      if (action === 'file:new') handleNewTab();
      else if (action === 'file:open') handleOpen();
      else if (action === 'file:save') handleSave();
      else if (action === 'file:save-as') handleSaveAs();
      else if (action === 'edit:undo') handleUndo();
      else if (action === 'edit:redo') handleRedo();
      else if (action === 'edit:delete') handleDeleteSelected();
      else if (action === 'edit:select-all') setSelectedIds(new Set(doc.entities.map((e) => e.id)));
      else if (action === 'view:fit') handleFitView();
      else if (action === 'view:toggle-grid') setShowGrid((v) => !v);
      else if (action === 'view:toggle-relations') setShowRelations((v) => !v);
    });
    const offFile = window.cadApi?.onOpenedFile((data) => {
      loadDxfText(data.content, data.filePath);
    });
    return () => {
      offMenu?.();
      offFile?.();
    };
  }, [
    handleNewTab,
    handleOpen,
    handleSave,
    handleSaveAs,
    handleUndo,
    handleRedo,
    handleDeleteSelected,
    handleFitView,
    loadDxfText,
    doc.entities,
  ]);

  // Global keyboard shortcuts (including Ctrl+C / Ctrl+V / Ctrl+N / Ctrl+P)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (ctrl && key === 'z') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+Z 撤销'); handleUndo(); return; }
      if (ctrl && key === 'y') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+Y 重做'); handleRedo(); return; }
      if (ctrl && key === 's') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+S 保存'); handleSave(); flushLogs(); return; }
      if (ctrl && key === 'o') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+O 打开'); handleOpen(); return; }
      if (ctrl && key === 'n') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+N 新建'); handleNewTab(); return; }
      if (ctrl && key === 'p') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+P 打印'); setShowPrintModal(true); return; }
      if (ctrl && key === 'c') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+C 复制'); handleCopyClipboard(); return; }
      if (ctrl && key === 'v') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+V 粘贴'); handlePasteClipboard(); return; }
      if (ctrl && key === 'a') { e.preventDefault(); logAction('SHORTCUT', 'Ctrl+A 全选'); setSelectedIds(new Set(doc.entities.map((x) => x.id))); return; }
      if (e.key === 'Delete') { logAction('SHORTCUT', 'Delete 删除选中'); handleDeleteSelected(); return; }
      if (ctrl || e.altKey || e.defaultPrevented) return;

      if (key === 'l') setActiveTool('line');
      else if (key === 'c') setActiveTool('circle');
      else if (key === 'r') setActiveTool('rect');
      else if (key === 'a') setActiveTool('arc3pt');
      else if (key === 'd') setActiveTool('dimension');
      else if (key === 't') setActiveTool('trim');
      else if (key === 'f') setActiveTool('fillet');
      else if (key === 'o') setActiveTool('offset');
      else if (key === 'm') setActiveTool('mirror');
      else if (key === 'p') setActiveTool('point');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleUndo,
    handleRedo,
    handleSave,
    handleOpen,
    handleNewTab,
    handleCopyClipboard,
    handlePasteClipboard,
    handleDeleteSelected,
    doc.entities,
  ]);

  return (
    <div
      className="app-shell"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        const files = Array.from(e.dataTransfer.files || []);
        for (const f of files) {
          if (f.name.toLowerCase().endsWith('.dxf')) {
            const reader = new FileReader();
            reader.onload = () => loadDxfText(String(reader.result || ''), f.name);
            reader.readAsText(f);
          }
        }
      }}
    >
      {isDragOver && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">松开鼠标即可打开 DXF / DWG 图纸</div>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept=".dxf"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          const reader = new FileReader();
          reader.onload = () => loadDxfText(String(reader.result || ''), f.name);
          reader.readAsText(f);
          e.target.value = '';
        }}
      />

      <Ribbon
        workspaceMode={workspaceMode}
        onChangeMode={setWorkspaceMode}
        featureCount3d={currentTab.features3d.length}
        hasSolid3d={Boolean(mesh3d)}
        onQuick3DAction={(kind) => {
          if (kind === 'revolveBoss') {
            handleAddFeature3D({
              kind,
              plane: selectedFace3d.plane,
              planeOffset: selectedFace3d.planeOffset,
              depth: 20,
              symmetric: false,
              throughAll: false,
              reverseDir: false,
              radius: 2,
            });
            return;
          }
          if (kind === 'extrudeBoss' || kind === 'extrudeCut' || kind === 'threadedHole') {
            setWorkspaceMode('3d');
          }
          if (kind === 'threadedHole') {
            const hasPts = doc.entities.some((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc');
            if (!hasPts) {
              setActiveTool('point');
              showToast('请在 3D 面上点击放置螺纹孔定位点（可用智能尺寸约束孔位到边线距离）');
            }
          }
          setPendingFeat3d({
            kind,
            depth: kind === 'threadedHole' ? '15' : '20',
            radius: '2',
            direction: kind === 'extrudeCut' || kind === 'threadedHole' ? 'reverse' : 'forward',
            throughAll: false,
            threadSpec: 'M6',
            threadNominalDia: '6',
            threadPitch: '1.0',
            threadTapDrill: '5.0',
          });
        }}
        onGenerate3Views={handleGenerate3Views}
        onExportStep={() => handleExport3D('step')}
        onExportStl={() => handleExport3D('stl')}
        onClearSketch={() => {
          updateActiveTab((t) => ({
            ...t,
            history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
            future: [],
            doc: { ...t.doc, entities: [], constraints: [] },
          }));
          setSelectedIds(new Set());
          showToast('已清空当前草图');
        }}
        activeTool={activeTool}
        onSelectTool={setActiveTool}
        onNew={handleNewTab}
        onOpen={handleOpen}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onPrint={() => setShowPrintModal(true)}
        onRegisterAssoc={
          isTauri()
            ? async () => {
                try {
                  const res = await tauriInvoke<{
                    exePath: string;
                    extensions: string[];
                    hasExistingUserChoice: boolean;
                  }>('register_file_associations');
                  logAction('ASSOC', '一键设为默认打开软件成功', res);
                  if (res.hasExistingUserChoice) {
                    window.alert(
                      '已成功注册 .dxf / .dwg / .solidcad 关联到 SolidCAD！\n\n' +
                        '检测到您的系统此前曾将 .dxf/.dwg 绑定过其他软件（Windows 10/11 保护机制不允许静默覆盖）：\n' +
                        '请右键任意 .dxf 文件 →「打开方式」→「选择其他应用」→ 选择「SolidCAD」并勾选「始终使用此应用打开」即可永久生效！'
                    );
                  } else {
                    showToast('已将 .dxf / .dwg / .solidcad 设为默认用 SolidCAD 打开！');
                  }
                } catch (err) {
                  logError('ASSOC', `注册默认文件关联失败: ${String(err)}`);
                  showToast(`设置默认打开失败：${String(err)}`);
                }
              }
            : undefined
        }
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={currentTab.history.length > 0}
        canRedo={currentTab.future.length > 0}
        onFitView={() => handleFitView()}
        showGrid={showGrid}
        onToggleGrid={() => setShowGrid((v) => !v)}
        gridSnap={gridSnap}
        onToggleGridSnap={() => setGridSnap((v) => !v)}
        showRelations={showRelations}
        onToggleRelations={() => setShowRelations((v) => !v)}
        showShadedContours={showShadedContours}
        onToggleShadedContours={() => setShowShadedContours((v) => !v)}
        hasImportedDims={doc.layers.some((l) => l.name === IMPORTED_DIM_LAYER || (l.name !== '尺寸标注' && /dim|标注/i.test(l.name)))}
        showImportedDims={doc.layers.some(
          (l) => (l.name === IMPORTED_DIM_LAYER || (l.name !== '尺寸标注' && /dim|标注/i.test(l.name))) && l.visible
        )}
        onToggleImportedDims={() => {
          const anyVisible = doc.layers.some(
            (l) => (l.name === IMPORTED_DIM_LAYER || (l.name !== '尺寸标注' && /dim|标注/i.test(l.name))) && l.visible
          );
          const nextVis = !anyVisible;
          updateActiveTab((t) => ({
            ...t,
            doc: {
              ...t.doc,
              layers: t.doc.layers.map((l) =>
                l.name === IMPORTED_DIM_LAYER || (l.name !== '尺寸标注' && /dim|标注/i.test(l.name))
                  ? { ...l, visible: nextVis }
                  : l
              ),
            },
          }));
          showToast(nextVis ? '已显示原图尺寸标注' : '已隐藏原图尺寸标注');
        }}
        colorByStatus={colorByStatus}
        onToggleColorByStatus={() => setColorByStatus((v) => !v)}
        fileName={fileName}
        dirty={dirty}
      />

      {/* Multi-Tab Document Strip */}
      <div className="tab-bar">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`doc-tab ${t.id === currentTab.id ? 'active' : ''}`}
            onClick={() => {
              setActiveTabId(t.id);
              setSelectedIds(new Set());
              setSelectedPoints([]);
            }}
          >
            <span className="doc-tab-name">
              {t.label}
              {t.dirty ? ' *' : ''}
            </span>
            <button
              className="doc-tab-close"
              onClick={(e) => {
                e.stopPropagation();
                handleCloseTab(t.id);
              }}
              title="关闭标签页"
            >
              ×
            </button>
          </div>
        ))}
        <button className="tab-add-btn" onClick={handleNewTab} title="新建图纸标签 (Ctrl+N)">
          +
        </button>
      </div>

      <main className="workspace">
        {workspaceMode === '3d' ? (
          <FeaturePanel3D
            features={currentTab.features3d}
            sketchContourCount={sketchContourCount}
            hasSolid={Boolean(mesh3d)}
            stats={stats3d}
            rebuilding={loading3d}
            activeSketchFace={selectedFace3d}
            selectedFacesCount={selectedFaces3d.length}
            onAddFeature={handleAddFeature3D}
            onUpdateFeature={(id, patch) => {
              updateActiveTab((t) => ({
                ...t,
                history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
                future: [],
                dirty: true,
                features3d: t.features3d.map((f) => (f.id === id ? { ...f, ...patch } : f)),
              }));
            }}
            onDeleteFeature={(id) => {
              updateActiveTab((t) => ({
                ...t,
                history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
                future: [],
                dirty: true,
                features3d: t.features3d.filter((f) => f.id !== id),
              }));
              showToast('已删除 3D 特征');
            }}
            onEditFeatureSketch={(feat) => {
              updateActiveTab((t) => ({
                ...t,
                doc: { ...t.doc, entities: JSON.parse(JSON.stringify(feat.entities)), constraints: [] },
                view: computeFitTransform(feat.entities),
              }));
              setWorkspaceMode('2d');
              showToast(`已载入「${feat.name}」的 2D 草图`);
            }}
            onStartNewSketch={() => {
              updateActiveTab((t) => ({
                ...t,
                history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
                future: [],
                doc: { ...t.doc, entities: [], constraints: [] },
              }));
              setSelectedIds(new Set());
              setWorkspaceMode('2d');
              showToast('已清空 2D 草图画布，画完新轮廓切回 3D 点「拉伸凸台/切除」即可');
            }}
            onGenerate3Views={handleGenerate3Views}
            onSaveProject={handleSaveProject}
            onExportStep={() => handleExport3D('step')}
            onExportStl={() => handleExport3D('stl')}
          />
        ) : (
        <PropertyManager
          doc={doc}
          activeTool={activeTool}
          toolParams={toolParams}
          onChangeToolParams={(p) => setToolParams((cur) => ({ ...cur, ...p }))}
          selectedIds={selectedIds}
          selectedPoints={selectedPoints}
          conflictingConstraintIds={conflictingSet}
          onAddConstraint={handleAddConstraint}
          onDeleteConstraint={handleDeleteConstraint}
          onUpdateEntity={handleUpdateEntity}
          onBatchUpdateSelected={handleBatchUpdateSelected}
          onDeleteSelected={handleDeleteSelected}
          onApplyLinearPattern={(cx, sx, cy, sy) => {
            const res = linearPatternEntities(doc.entities, doc.constraints, Array.from(selectedIds), cx, sx, cy, sy);
            if (res.changed) commitDoc(res.entities, res.constraints, res.message);
          }}
          onApplyCircularPattern={(cx, cy, count, deg) => {
            const res = circularPatternEntities(doc.entities, doc.constraints, Array.from(selectedIds), { x: cx, y: cy }, count, deg);
            if (res.changed) commitDoc(res.entities, res.constraints, res.message);
          }}
          onApplyTranslate={(dx, dy, copy) => {
            const res = translateEntities(doc.entities, doc.constraints, Array.from(selectedIds), dx, dy, copy);
            if (res.changed) commitDoc(res.entities, res.constraints, res.message);
          }}
          onApplyRotate={(cx, cy, deg) => {
            const res = rotateSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), { x: cx, y: cy }, deg, false);
            if (res.changed) commitDoc(res.entities, res.constraints, res.message);
          }}
          onApplyScale={(cx, cy, factor) => {
            const res = scaleSelectedEntities(doc.entities, doc.constraints, Array.from(selectedIds), { x: cx, y: cy }, factor, false);
            if (res.changed) commitDoc(res.entities, res.constraints, res.message);
          }}
          onSetActiveLayer={(name) => updateActiveTab((t) => ({ ...t, doc: { ...t.doc, activeLayer: name } }))}
          onAddLayer={(layer: Layer) => {
            updateActiveTab((t) => ({
              ...t,
              dirty: true,
              doc: { ...t.doc, layers: [...t.doc.layers, layer], activeLayer: layer.name },
            }));
          }}
          onUpdateLayer={(name, patch) => {
            updateActiveTab((t) => ({
              ...t,
              dirty: true,
              doc: {
                ...t.doc,
                layers: t.doc.layers.map((l) =>
                  l.name === name ? { ...l, ...patch, aci: patch.color ? hexToAci(patch.color) : l.aci } : l
                ),
              },
            }));
          }}
          onLoadDemo={() => {
            const demoDoc = createDemoDoc();
            updateActiveTab((t) => ({
              ...t,
              label: '示例零件.dxf',
              doc: demoDoc,
              history: [],
              future: [],
              dirty: false,
              view: computeFitTransform(demoDoc.entities),
            }));
            setSelectedIds(new Set());
            showToast('已加载示例参数化零件');
          }}
        />
        )}

        <div className="canvas-stage">
          {workspaceMode === '3d' ? (
            <Viewport3D
              mesh={mesh3d}
              features3d={currentTab.features3d}
              loading={loading3d}
              warnings={warnings3d}
              activeTool={activeTool}
              sketchEntities={doc.entities}
              selectedIds={selectedIds}
              selectedFace={selectedFace3d}
              selectedFaces={selectedFaces3d}
              previewExtrude={previewExtrude3d}
              onSelectFace={(face) => {
                setSelectedFace3d(face);
                showToast(`已切换草图面：${face.label}`);
              }}
              onSelectFacesChange={setSelectedFaces3d}
              onSelectChange={setSelectedIds}
              onAddSketchBundle={(addedEnts, addedCons, msg) => {
                commitDoc([...doc.entities, ...addedEnts], [...doc.constraints, ...addedCons], msg);
              }}
              onEditDimension={(dim, screenPos) =>
                setDimEdit({ dim, screenPos, inputVal: Number(dim.value.toFixed(3)).toString() })
              }
              onMoveThreadedHole={(featureId, holeIndex, newPos) => {
                updateActiveTab((t) => ({
                  ...t,
                  history: [...t.history.slice(-49), { doc: t.doc, features3d: t.features3d }],
                  future: [],
                  dirty: true,
                  features3d: t.features3d.map((f) => {
                    if (f.id !== featureId || !f.holePoints) return f;
                    const nextPts = f.holePoints.map((p, idx) => (idx === holeIndex ? newPos : p));
                    return { ...f, holePoints: nextPts };
                  }),
                }));
                logAction('FEATURE_3D', `智能尺寸调整螺纹孔位置 (${featureId}[${holeIndex}])`, {
                  x: Number(newPos.x.toFixed(2)),
                  y: Number(newPos.y.toFixed(2)),
                });
                showToast('已按智能尺寸重新定位 3D 螺纹孔');
              }}
              onCancelTool={() => setActiveTool('select')}
            />
          ) : (
          <Viewport
            doc={doc}
            activeTool={activeTool}
            toolParams={toolParams}
            selectedIds={selectedIds}
            selectedPoints={selectedPoints}
            entityStates={solveInfo.entityStates}
            conflictingConstraintIds={conflictingSet}
            showGrid={showGrid}
            showRelations={showRelations}
            showShadedContours={showShadedContours}
            colorByStatus={colorByStatus}
            gridSnap={gridSnap}
            view={view}
            onViewChange={setView}
            onSelectChange={setSelectedIds}
            onSelectPointsChange={setSelectedPoints}
            onCommitDoc={commitDoc}
            onLiveDrag={handleLiveDrag}
            onLiveMoveEntityPos={handleLiveMoveEntityPos}
            onEndDrag={handleEndDrag}
            onCursorMove={(p, s) => {
              setCursor(p);
              setSnap(s);
            }}
            onEditDimension={(dim, screenPos) =>
              setDimEdit({ dim, screenPos, inputVal: Number(dim.value.toFixed(3)).toString() })
            }
            onEditText={(txt, screenPos) =>
              setTextEdit({
                txt,
                screenPos,
                text: txt.text,
                height: String(txt.height),
                rotation: String(txt.rotation || 0),
              })
            }
            onFinishPrintWindow={(bounds) => {
              setPrintBounds(bounds);
              setPrintSettings((s) => ({ ...s, scope: 'window' }));
              setActiveTool('select');
              setShowPrintModal(true);
              showToast('已框选打印范围');
            }}
            onMeasureResult={setMeasureInfo}
            onGestureSelectTool={(tool) => {
              setActiveTool(tool);
              const names: Partial<Record<ToolId, string>> = {
                line: '直线',
                circle: '圆',
                rect: '矩形',
                dimension: '智能尺寸',
              };
              showToast(`鼠标笔势 → ${names[tool] || tool}`);
            }}
            onFitView={() => handleFitView()}
            onCancelTool={() => setActiveTool('select')}
          />
          )}

          {/* Unsaved Draft Recovery Banner */}
          {recoveryDraft && (
            <div className="recovery-banner">
              <span>检测到上次未保存草稿（{recoveryDraft.length} 张图纸），是否恢复？</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className="qbtn qbtn-primary"
                  onClick={() => {
                    const restoredTabs: DocTab[] = recoveryDraft.map((item) => ({
                      id: genId('tab'),
                      label: item.label,
                      doc: item.doc,
                      features3d: [],
                      history: [],
                      future: [],
                      dirty: true,
                      view: computeFitTransform(item.doc.entities),
                    }));
                    setTabs(restoredTabs);
                    setActiveTabId(restoredTabs[0].id);
                    setRecoveryDraft(null);
                    showToast('已恢复上次未保存草稿');
                  }}
                >
                  恢复草稿
                </button>
                <button
                  className="qbtn"
                  onClick={() => {
                    localStorage.removeItem('solidcad_autosave_v1');
                    setRecoveryDraft(null);
                  }}
                >
                  忽略
                </button>
              </div>
            </div>
          )}

          {/* Floating Measure Result Card */}
          {measureInfo && (
            <div className="measure-card">
              <div className="measure-card-head">
                <span>{measureInfo.title}</span>
                <button className="icon-btn" onClick={() => setMeasureInfo(null)}>×</button>
              </div>
              {measureInfo.lines.map((line, i) => (
                <div key={i} className="measure-card-line">{line}</div>
              ))}
            </div>
          )}

          {/* SOLIDWORKS-style Floating Smart Dimension Editor */}
          {dimEdit && (
            <div
              className="dim-popover"
              style={{
                left: Math.max(16, Math.min(window.innerWidth - 520, dimEdit.screenPos.x + 12)),
                top: Math.max(16, Math.min(window.innerHeight - 240, dimEdit.screenPos.y - 24)),
              }}
            >
              <div className="dim-popover-title">修改尺寸 (mm / °)</div>
              <div className="dim-popover-row">
                <input
                  autoFocus
                  type="number"
                  step="any"
                  value={dimEdit.inputVal}
                  onChange={(e) => setDimEdit({ ...dimEdit, inputVal: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCommitDimEdit();
                    else if (e.key === 'Escape') setDimEdit(null);
                  }}
                />
                <button className="dim-ok" onClick={handleCommitDimEdit}>✓</button>
                <button className="dim-cancel" onClick={() => setDimEdit(null)}>✕</button>
              </div>
            </div>
          )}

          {/* Inline Floating Text Editor */}
          {textEdit && (
            <div
              className="dim-popover"
              style={{
                left: Math.max(16, Math.min(window.innerWidth - 540, textEdit.screenPos.x + 12)),
                top: Math.max(16, Math.min(window.innerHeight - 280, textEdit.screenPos.y - 24)),
              }}
            >
              <div className="dim-popover-title">编辑文字标注</div>
              <div className="dim-popover-row">
                <input
                  autoFocus
                  type="text"
                  style={{ width: 170 }}
                  value={textEdit.text}
                  onChange={(e) => setTextEdit({ ...textEdit, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCommitTextEdit();
                    else if (e.key === 'Escape') setTextEdit(null);
                  }}
                />
                <button className="dim-ok" onClick={handleCommitTextEdit}>✓</button>
                <button className="dim-cancel" onClick={() => setTextEdit(null)}>✕</button>
              </div>
              <div className="dim-popover-row" style={{ fontSize: 11, color: '#9fb1c8' }}>
                <span>字高</span>
                <input
                  type="number"
                  min={1}
                  style={{ width: 58 }}
                  value={textEdit.height}
                  onChange={(e) => setTextEdit({ ...textEdit, height: e.target.value })}
                />
                <span>角度°</span>
                <input
                  type="number"
                  style={{ width: 58 }}
                  value={textEdit.rotation}
                  onChange={(e) => setTextEdit({ ...textEdit, rotation: e.target.value })}
                />
              </div>
            </div>
          )}
        </div>
      </main>

      <StatusBar
        cursor={cursor}
        snap={snap}
        activeLayer={doc.activeLayer}
        activeTool={activeTool}
        solveStatus={solveInfo.status}
        zoom={view.zoom}
        toast={toast}
      />

      {showPrintModal && (
        <PrintModal
          doc={doc}
          settings={printSettings}
          windowBounds={printBounds}
          onChangeSettings={(patch) => setPrintSettings((s) => ({ ...s, ...patch }))}
          onStartBoxSelect={() => {
            setShowPrintModal(false);
            setActiveTool('printWindow');
            showToast('请在画布上按住左键拖出打印范围框');
          }}
          onClose={() => setShowPrintModal(false)}
        />
      )}

      {/* Non-blocking SOLIDWORKS-style 3D Feature Confirmation Card (orbit 3D view freely to inspect yellow preview!) */}
      {pendingFeat3d && (
        <div className="feat3d-floating-dialog">
          <div className="print-header">
            <div className="print-title">
              {pendingFeat3d.kind === 'extrudeBoss'
                ? '拉伸凸台 — 预览与参数'
                : pendingFeat3d.kind === 'extrudeCut'
                  ? '拉伸切除 — 预览与参数'
                  : pendingFeat3d.kind === 'threadedHole'
                    ? '螺纹孔向导 (GB/ISO 公制螺纹)'
                    : pendingFeat3d.kind === 'shell3d'
                      ? '3D 抽壳 — 设置壁厚'
                      : pendingFeat3d.kind === 'fillet3d'
                        ? '3D 倒圆角 — 设置半径'
                        : '3D 倒斜角 — 设置距离'}
            </div>
            <button className="icon-btn" onClick={() => setPendingFeat3d(null)}>✕</button>
          </div>
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div className="pm-hint">
              当前草图面：<b>{selectedFace3d.label}</b>
              {selectedIds.size > 0 ? ` · 仅选中 ${selectedIds.size} 项` : ''}
            </div>

            {(pendingFeat3d.kind === 'extrudeBoss' || pendingFeat3d.kind === 'extrudeCut') && (
              <>
                <div className="pm-row">
                  <span>方向</span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      className={`qbtn ${pendingFeat3d.direction === 'forward' ? 'qbtn-primary' : ''}`}
                      onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'forward' })}
                    >
                      正向 ↑
                    </button>
                    <button
                      className={`qbtn ${pendingFeat3d.direction === 'reverse' ? 'qbtn-primary' : ''}`}
                      onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'reverse' })}
                    >
                      反向 ↓
                    </button>
                    <button
                      className={`qbtn ${pendingFeat3d.direction === 'symmetric' ? 'qbtn-primary' : ''}`}
                      onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'symmetric' })}
                    >
                      对称 ↕
                    </button>
                  </div>
                </div>

                {pendingFeat3d.kind === 'extrudeCut' && (
                  <label className="pm-check">
                    <input
                      type="checkbox"
                      checked={pendingFeat3d.throughAll}
                      onChange={(e) => setPendingFeat3d({ ...pendingFeat3d, throughAll: e.target.checked })}
                    />
                    <span>完全贯穿切除</span>
                  </label>
                )}

                {!pendingFeat3d.throughAll && (
                  <label className="pm-row">
                    <span>拉伸长度 (mm)</span>
                    <input
                      autoFocus
                      type="number"
                      min={0.1}
                      step={5}
                      value={pendingFeat3d.depth}
                      onChange={(e) => setPendingFeat3d({ ...pendingFeat3d, depth: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const d = Math.max(0.1, parseFloat(pendingFeat3d.depth) || 20);
                          const isSym = pendingFeat3d.direction === 'symmetric';
                          const isRev =
                            pendingFeat3d.direction === 'reverse'
                              ? selectedFace3d.outwardMatchesPositiveDir
                              : !selectedFace3d.outwardMatchesPositiveDir;
                          handleAddFeature3D({
                            kind: pendingFeat3d.kind,
                            plane: selectedFace3d.plane,
                            planeOffset: selectedFace3d.planeOffset,
                            depth: d,
                            symmetric: isSym,
                            throughAll: pendingFeat3d.throughAll,
                            reverseDir: isRev,
                            radius: 2,
                          });
                          setPendingFeat3d(null);
                        } else if (e.key === 'Escape') {
                          setPendingFeat3d(null);
                        }
                      }}
                    />
                  </label>
                )}
              </>
            )}

            {pendingFeat3d.kind === 'threadedHole' && (() => {
              const holeCount = (selectedIds.size > 0
                ? doc.entities.filter((e) => selectedIds.has(e.id))
                : doc.entities
              ).filter((e) => e.type === 'point' || e.type === 'circle' || e.type === 'arc').length;
              const nomVal = parseFloat(pendingFeat3d.threadNominalDia || '6') || 6;
              const pitchVal = parseFloat(pendingFeat3d.threadPitch || '1') || 1;
              const tapVal = parseFloat(pendingFeat3d.threadTapDrill || '5') || Math.max(0.5, nomVal - pitchVal);
              return (
                <>
                  <label className="pm-row">
                    <span>国标快选</span>
                    <select
                      value={pendingFeat3d.threadSpec || 'CUSTOM'}
                      onChange={(e) => {
                        const val = e.target.value;
                        const found = METRIC_THREAD_SPECS.find((s) => s.name === val);
                        if (found) {
                          setPendingFeat3d({
                            ...pendingFeat3d,
                            threadSpec: found.name,
                            threadNominalDia: String(found.nominalDia),
                            threadPitch: String(found.pitch),
                            threadTapDrill: String(found.tapDrillDia),
                          });
                        } else {
                          setPendingFeat3d({ ...pendingFeat3d, threadSpec: 'CUSTOM' });
                        }
                      }}
                    >
                      {METRIC_THREAD_SPECS.map((s) => (
                        <option key={s.name} value={s.name}>
                          {s.name} × {s.pitch} (底孔 Ø{s.tapDrillDia})
                        </option>
                      ))}
                      <option value="CUSTOM">自定义螺纹规格...</option>
                    </select>
                  </label>

                  <div className="pm-row">
                    <span>公称大小 M</span>
                    <input
                      type="number"
                      min={1}
                      step={0.5}
                      value={pendingFeat3d.threadNominalDia ?? '6'}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const d = parseFloat(raw);
                        if (Number.isFinite(d) && d > 0) {
                          const matched = METRIC_THREAD_SPECS.find((s) => Math.abs(s.nominalDia - d) < 0.01);
                          const nextPitch = matched ? matched.pitch : Number(Math.max(0.4, Math.min(3.5, Math.round(d * 0.15 * 4) / 4)).toFixed(2));
                          const nextTap = matched ? matched.tapDrillDia : Number(Math.max(0.5, d - nextPitch).toFixed(2));
                          setPendingFeat3d({
                            ...pendingFeat3d,
                            threadSpec: matched ? matched.name : 'CUSTOM',
                            threadNominalDia: raw,
                            threadPitch: String(nextPitch),
                            threadTapDrill: String(nextTap),
                          });
                        } else {
                          setPendingFeat3d({ ...pendingFeat3d, threadSpec: 'CUSTOM', threadNominalDia: raw });
                        }
                      }}
                    />
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    <label className="pm-row">
                      <span>螺距 P</span>
                      <input
                        type="number"
                        min={0.2}
                        step={0.1}
                        style={{ width: 64 }}
                        value={pendingFeat3d.threadPitch ?? '1.0'}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const p = parseFloat(raw);
                          const d = parseFloat(pendingFeat3d.threadNominalDia || '6') || 6;
                          const nextTap = Number.isFinite(p) && p > 0 ? Number(Math.max(0.5, d - p).toFixed(2)) : tapVal;
                          setPendingFeat3d({
                            ...pendingFeat3d,
                            threadSpec: 'CUSTOM',
                            threadPitch: raw,
                            threadTapDrill: String(nextTap),
                          });
                        }}
                      />
                    </label>
                    <label className="pm-row">
                      <span>底孔 Ø</span>
                      <input
                        type="number"
                        min={0.5}
                        step={0.1}
                        style={{ width: 64 }}
                        value={pendingFeat3d.threadTapDrill ?? '5.0'}
                        onChange={(e) =>
                          setPendingFeat3d({ ...pendingFeat3d, threadSpec: 'CUSTOM', threadTapDrill: e.target.value })
                        }
                      />
                    </label>
                  </div>

                  <div className="pm-row">
                    <span>钻孔方向</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        className={`qbtn ${pendingFeat3d.direction === 'reverse' ? 'qbtn-primary' : ''}`}
                        onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'reverse' })}
                        title="朝当前实体内部钻孔（常用）"
                      >
                        向内 ↓
                      </button>
                      <button
                        className={`qbtn ${pendingFeat3d.direction === 'forward' ? 'qbtn-primary' : ''}`}
                        onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'forward' })}
                        title="反向钻孔"
                      >
                        反向 ↑
                      </button>
                      <button
                        className={`qbtn ${pendingFeat3d.direction === 'symmetric' ? 'qbtn-primary' : ''}`}
                        onClick={() => setPendingFeat3d({ ...pendingFeat3d, direction: 'symmetric' })}
                        title="双向对称钻孔"
                      >
                        双向 ↕
                      </button>
                    </div>
                  </div>

                  <label className="pm-check">
                    <input
                      type="checkbox"
                      checked={pendingFeat3d.throughAll}
                      onChange={(e) => setPendingFeat3d({ ...pendingFeat3d, throughAll: e.target.checked })}
                    />
                    <span>完全贯穿螺纹孔</span>
                  </label>

                  {!pendingFeat3d.throughAll && (
                    <label className="pm-row">
                      <span>孔深 (mm)</span>
                      <input
                        type="number"
                        min={0.5}
                        step={2}
                        value={pendingFeat3d.depth}
                        onChange={(e) => setPendingFeat3d({ ...pendingFeat3d, depth: e.target.value })}
                      />
                    </label>
                  )}

                  <div className="pm-hint" style={{ color: '#fbbf24' }}>
                    M{Number(nomVal.toFixed(2))}×{Number(pitchVal.toFixed(2))} · 底孔 Ø{Number(tapVal.toFixed(2))} mm ·{' '}
                    {pendingFeat3d.throughAll ? '完全贯穿' : `孔深 ${pendingFeat3d.depth} mm`}
                  </div>
                  <div className="pm-hint">
                    {holeCount > 0 ? (
                      <>已识别 <b style={{ color: '#4ade80' }}>{holeCount} 个</b> 孔位（可继续点击 3D 面加点，或点下方按钮用智能尺寸定位）</>
                    ) : (
                      <span style={{ color: '#f87171' }}>请直接在 3D 实体面上点击放置孔位点（已自动开启打点工具）</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className={`qbtn ${activeTool === 'point' ? 'qbtn-primary' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => setActiveTool('point')}
                    >
                      + 面上继续打点
                    </button>
                    <button
                      className={`qbtn ${activeTool === 'dimension' ? 'qbtn-primary' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => setActiveTool('dimension')}
                    >
                      📏 智能尺寸定位
                    </button>
                  </div>
                </>
              );
            })()}

            {(pendingFeat3d.kind === 'fillet3d' || pendingFeat3d.kind === 'chamfer3d' || pendingFeat3d.kind === 'shell3d') && (
              <label className="pm-row">
                <span>
                  {pendingFeat3d.kind === 'shell3d'
                    ? '抽壳壁厚 (mm)'
                    : pendingFeat3d.kind === 'fillet3d'
                      ? '圆角半径 R (mm)'
                      : '倒角距离 C (mm)'}
                </span>
                <input
                  autoFocus
                  type="number"
                  min={0.1}
                  step={0.5}
                  value={pendingFeat3d.radius}
                  onChange={(e) => setPendingFeat3d({ ...pendingFeat3d, radius: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const r = Math.max(0.1, parseFloat(pendingFeat3d.radius) || 2);
                      handleAddFeature3D({
                        kind: pendingFeat3d.kind,
                        plane: selectedFace3d.plane,
                        planeOffset: selectedFace3d.planeOffset,
                        depth: 20,
                        symmetric: false,
                        throughAll: false,
                        reverseDir: false,
                        radius: r,
                      });
                      setPendingFeat3d(null);
                    } else if (e.key === 'Escape') {
                      setPendingFeat3d(null);
                    }
                  }}
                />
              </label>
            )}
          </div>
          <div className="print-footer">
            <span className="pm-hint">可拖动 3D 视图核对半透明预览</span>
            <div className="print-footer-actions">
              <button className="qbtn" onClick={() => setPendingFeat3d(null)}>取消</button>
              <button
                className="qbtn qbtn-primary"
                onClick={() => {
                  const d = Math.max(0.1, parseFloat(pendingFeat3d.depth) || 20);
                  const r = Math.max(0.1, parseFloat(pendingFeat3d.radius) || 2);
                  const isSym = pendingFeat3d.direction === 'symmetric';
                  const isRev =
                    pendingFeat3d.direction === 'reverse'
                      ? selectedFace3d.outwardMatchesPositiveDir
                      : !selectedFace3d.outwardMatchesPositiveDir;
                  handleAddFeature3D({
                    kind: pendingFeat3d.kind,
                    plane: selectedFace3d.plane,
                    planeOffset: selectedFace3d.planeOffset,
                    depth: d,
                    symmetric: isSym,
                    throughAll: pendingFeat3d.throughAll,
                    reverseDir: isRev,
                    radius: r,
                    threadSpec: pendingFeat3d.threadSpec,
                    threadNominalDia: parseFloat(pendingFeat3d.threadNominalDia || '') || undefined,
                    threadPitch: parseFloat(pendingFeat3d.threadPitch || '') || undefined,
                    threadTapDrill: parseFloat(pendingFeat3d.threadTapDrill || '') || undefined,
                  });
                  setPendingFeat3d(null);
                }}
              >
                ✓ 确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
