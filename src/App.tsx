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
  rotateSelectedEntities,
  scaleSelectedEntities,
  translateEntities,
} from './core/modify';
import { exportDxf, hexToAci, parseDxf } from './core/dxf';
import { PrintBounds, PrintSettings } from './core/print';
import { createDemoPartBundle } from './core/sketchHelpers';
import { ViewTransform } from './canvas/renderer';
import { MeasureInfo, ToolParams, Viewport } from './canvas/Viewport';
import { Ribbon } from './ui/Ribbon';
import { PropertyManager } from './ui/PropertyManager';
import { StatusBar } from './ui/StatusBar';
import { PrintModal } from './ui/PrintModal';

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

interface DocTab {
  id: string;
  label: string;
  doc: CadDocument;
  history: CadDocument[];
  future: CadDocument[];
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
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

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
      updateActiveTab((t) => ({
        ...t,
        history: [...t.history.slice(-49), t.doc],
        future: [],
        dirty: true,
        doc: { ...t.doc, entities: solved.entities, constraints: pruned.constraints },
      }));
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
      updateActiveTab((t) => ({
        ...t,
        history: [...t.history.slice(-49), snapDoc],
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
        doc: prev,
        history: t.history.slice(0, -1),
        future: [t.doc, ...t.future.slice(0, 49)],
      };
    });
    setSelectedIds(new Set());
    setSelectedPoints([]);
    showToast('已撤销');
  }, [currentTab.history.length, updateActiveTab, showToast]);

  const handleRedo = useCallback(() => {
    if (currentTab.future.length === 0) return;
    updateActiveTab((t) => {
      if (t.future.length === 0) return t;
      const next = t.future[0];
      return {
        ...t,
        doc: next,
        history: [...t.history.slice(-49), t.doc],
        future: t.future.slice(1),
      };
    });
    setSelectedIds(new Set());
    setSelectedPoints([]);
    showToast('已重做');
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
    (content: string, filePath?: string) => {
      const parsed = parseDxf(content);
      parsed.filePath = filePath;
      const label = extractBaseName(filePath);
      const fitView = computeFitTransform(parsed.entities);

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
      showToast(`已打开 ${label}（${parsed.entities.length} 个图元）`);
    },
    [currentTab, updateActiveTab, showToast]
  );

  const handleOpen = useCallback(async () => {
    try {
      if (isTauri()) {
        const res = await tauriInvoke<{ filePath: string; content: string } | null>('open_dxf_file');
        if (res) loadDxfText(res.content, res.filePath);
      } else if (window.cadApi?.isElectron) {
        const res = await window.cadApi.openDxf();
        if (res) loadDxfText(res.content, res.filePath);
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
    if (picked.length === 0) return;
    setClipboard({ sourceTabId: currentTab.id, entities: JSON.parse(JSON.stringify(picked)) });
    showToast(`已复制 ${picked.length} 个图元（可按 Ctrl+V 粘贴到当前或其它标签页）`);
  }, [doc.entities, selectedIds, currentTab.id, showToast]);

  const handlePasteClipboard = useCallback(() => {
    if (!clipboard || clipboard.entities.length === 0) return;
    const sameTab = clipboard.sourceTabId === currentTab.id;
    const offset = sameTab ? 15 : 0;
    const pasted: CadEntity[] = clipboard.entities.map((e) => {
      const id = genId(e.type.slice(0, 2));
      if (e.type === 'line') {
        return { ...e, id, fixed: false, x1: e.x1 + offset, y1: e.y1 + offset, x2: e.x2 + offset, y2: e.y2 + offset };
      }
      if (e.type === 'circle' || e.type === 'arc') {
        return { ...e, id, fixed: false, cx: e.cx + offset, cy: e.cy + offset };
      }
      if (e.type === 'spline') {
        return { ...e, id, fixed: false, points: e.points.map((p) => ({ x: p.x + offset, y: p.y + offset })) };
      }
      if (e.type === 'point') {
        return { ...e, id, fixed: false, x: e.x + offset, y: e.y + offset };
      }
      if (e.type === 'text') {
        return { ...e, id, x: e.x + offset, y: e.y + offset };
      }
      return { ...e, id };
    });
    commitDoc([...doc.entities, ...pasted], doc.constraints, `已粘贴 ${pasted.length} 个图元`);
    setSelectedIds(new Set(pasted.map((p) => p.id)));
  }, [clipboard, currentTab.id, doc.entities, doc.constraints, commitDoc]);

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

  // Check startup DXF/DWG argument & register native Tauri drag-drop handler
  useEffect(() => {
    if (!isTauri()) return;
    tauriInvoke<{ filePath: string; content: string } | null>('get_startup_dxf')
      .then((res) => {
        if (res) loadDxfText(res.content, res.filePath);
      })
      .catch(() => {});

    window.__solidcadDropPaths = async (paths: string[]) => {
      for (const p of paths) {
        const lower = p.toLowerCase();
        if (!lower.endsWith('.dxf') && !lower.endsWith('.dwg')) continue;
        try {
          const res = await tauriInvoke<{ filePath: string; content: string }>('read_cad_file', { filePath: p });
          if (res) loadDxfText(res.content, res.filePath);
        } catch (err) {
          showToast(`拖入打开失败：${String(err)}`);
        }
      }
    };
    return () => {
      delete window.__solidcadDropPaths;
    };
  }, [loadDxfText, showToast]);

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
      if (ctrl && key === 'z') { e.preventDefault(); handleUndo(); return; }
      if (ctrl && key === 'y') { e.preventDefault(); handleRedo(); return; }
      if (ctrl && key === 's') { e.preventDefault(); handleSave(); return; }
      if (ctrl && key === 'o') { e.preventDefault(); handleOpen(); return; }
      if (ctrl && key === 'n') { e.preventDefault(); handleNewTab(); return; }
      if (ctrl && key === 'p') { e.preventDefault(); setShowPrintModal(true); return; }
      if (ctrl && key === 'c') { e.preventDefault(); handleCopyClipboard(); return; }
      if (ctrl && key === 'v') { e.preventDefault(); handlePasteClipboard(); return; }
      if (ctrl && key === 'a') { e.preventDefault(); setSelectedIds(new Set(doc.entities.map((x) => x.id))); return; }
      if (e.key === 'Delete') { handleDeleteSelected(); return; }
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
        activeTool={activeTool}
        onSelectTool={setActiveTool}
        onNew={handleNewTab}
        onOpen={handleOpen}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onPrint={() => setShowPrintModal(true)}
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

        <div className="canvas-stage">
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
    </div>
  );
};
