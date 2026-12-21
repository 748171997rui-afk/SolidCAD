// SolidCAD Unified Operation Logger
// Streams structured operation logs to Tauri backend -> SolidCAD.log (same folder as exe, max 2MB auto-trim).

import { CadEntity } from './types';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

const FLUSH_INTERVAL_MS = 250;
const MAX_BATCH_SIZE = 16;

let pendingQueue: string[] = [];
let flushTimer: number | null = null;
let hooksInstalled = false;

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__);
}

function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const internals = (window as unknown as {
    __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<T> };
  }).__TAURI_INTERNALS__;
  if (!internals) return Promise.resolve(undefined as unknown as T);
  return internals.invoke(cmd, args);
}

export function formatLocalTime(d: Date = new Date()): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function formatLogLine(level: LogLevel, category: string, message: string, detail?: unknown): string {
  const ts = formatLocalTime();
  const cat = category.toUpperCase();
  let extra = '';
  if (detail !== undefined && detail !== null && detail !== '') {
    if (typeof detail === 'string') {
      extra = ` | ${detail}`;
    } else {
      try {
        extra = ` | ${JSON.stringify(detail)}`;
      } catch {
        extra = ` | ${String(detail)}`;
      }
    }
  }
  const cleanMsg = `${message}${extra}`.replace(/[\r\n]+/g, ' \\n ');
  return `[${ts}] [${level}] [${cat}] ${cleanMsg}`;
}

export function flushLogs(): void {
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingQueue.length === 0) return;
  const batch = pendingQueue;
  pendingQueue = [];
  if (isTauriRuntime()) {
    invokeTauri('append_logs', { entries: batch }).catch(() => {
      // Never throw from logger
    });
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  if (typeof window === 'undefined') return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    flushLogs();
  }, FLUSH_INTERVAL_MS);
}

export function writeLog(level: LogLevel, category: string, message: string, detail?: unknown, immediate = false): void {
  const line = formatLogLine(level, category, message, detail);
  pendingQueue.push(line);
  if (immediate || level === 'ERROR' || pendingQueue.length >= MAX_BATCH_SIZE) {
    flushLogs();
  } else {
    scheduleFlush();
  }
}

export function logAction(category: string, message: string, detail?: unknown): void {
  writeLog('INFO', category, message, detail);
}

export function logWarn(category: string, message: string, detail?: unknown): void {
  writeLog('WARN', category, message, detail);
}

export function logError(category: string, message: string, detail?: unknown): void {
  writeLog('ERROR', category, message, detail, true);
}

export async function getLogFilePath(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invokeTauri<string>('get_log_file_path');
  } catch {
    return null;
  }
}

/**
 * Summarize entity additions/removals between previous and next CAD documents
 * so every drawing/edit step records human-readable details without bloating the log.
 */
export function summarizeEntityDiff(prev: CadEntity[], next: CadEntity[]): string {
  const prevMap = new Map(prev.map((e) => [e.id, e]));
  const nextMap = new Map(next.map((e) => [e.id, e]));
  const addedTypes: Record<string, number> = {};
  const removedTypes: Record<string, number> = {};
  let addedCount = 0;
  let removedCount = 0;

  for (const [id, e] of nextMap) {
    if (!prevMap.has(id)) {
      addedCount++;
      addedTypes[e.type] = (addedTypes[e.type] || 0) + 1;
    }
  }
  for (const [id, e] of prevMap) {
    if (!nextMap.has(id)) {
      removedCount++;
      removedTypes[e.type] = (removedTypes[e.type] || 0) + 1;
    }
  }

  const fmtMap = (m: Record<string, number>) =>
    Object.entries(m)
      .map(([k, v]) => `${k}×${v}`)
      .join(',');

  const parts: string[] = [];
  if (addedCount > 0) parts.push(`新增(${fmtMap(addedTypes)})`);
  if (removedCount > 0) parts.push(`删除(${fmtMap(removedTypes)})`);
  if (parts.length === 0) parts.push('修改属性/几何');
  return `${parts.join(' ')} | 总计 ${next.length} 图元`;
}

/**
 * Install global UI click, uncaught error, unhandled rejection, console error/warn,
 * and unload flush hooks so NO user operation or runtime failure goes unlogged.
 */
export function installGlobalLogHooks(): void {
  if (hooksInstalled || typeof window === 'undefined') return;
  hooksInstalled = true;

  logAction('APP', '前端界面初始化完成', {
    ua: navigator.userAgent,
    screen: `${window.innerWidth}x${window.innerHeight}`,
    tauri: isTauriRuntime(),
  });

  // 1. Capture uncaught runtime errors
  window.addEventListener('error', (ev) => {
    logError('RUNTIME', ev.message || 'Uncaught window error', {
      file: ev.filename,
      line: ev.lineno,
      col: ev.colno,
    });
  });

  // 2. Capture unhandled Promise rejections
  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev.reason instanceof Error ? `${ev.reason.name}: ${ev.reason.message}` : String(ev.reason);
    logError('PROMISE', 'Unhandled Promise Rejection', reason);
  });

  // 3. Mirror console.error & console.warn to SolidCAD.log
  const origError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    origError(...args);
    writeLog(
      'ERROR',
      'CONSOLE',
      args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : String(a))).join(' ')
    );
  };
  const origWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    writeLog(
      'WARN',
      'CONSOLE',
      args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')
    );
  };

  // 4. Global capture of button / menu / tab / checkbox clicks across the entire UI
  document.addEventListener(
    'click',
    (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const btn = target.closest('button, [role="button"], .doc-tab, .feat-item') as HTMLElement | null;
      if (!btn) return;
      const label =
        btn.getAttribute('data-log') ||
        btn.getAttribute('title') ||
        btn.textContent?.replace(/\s+/g, ' ').trim().slice(0, 60) ||
        btn.className;
      if (label) {
        logAction('UI_CLICK', label);
      }
    },
    true
  );

  // 5. Global capture of select / input change events (parameters, material, layer, color, etc.)
  document.addEventListener(
    'change',
    (ev) => {
      const el = ev.target as HTMLInputElement | HTMLSelectElement | null;
      if (!el) return;
      if (el.type === 'file') return;
      const name =
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('aria-label') ||
        el.closest('label')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 40) ||
        el.tagName;
      const val = el.type === 'checkbox' ? String((el as HTMLInputElement).checked) : el.value;
      logAction('UI_CHANGE', `${name} = ${val}`);
    },
    true
  );

  // 6. Flush remaining queued logs on window unload
  window.addEventListener('beforeunload', () => {
    logAction('APP', '前端窗口即将关闭');
    flushLogs();
  });
  window.addEventListener('pagehide', () => {
    flushLogs();
  });
}
