import React, { useMemo } from 'react';
import { Crop, Printer, X } from 'lucide-react';
import { CadDocument } from '../core/types';
import { PrintBounds, PrintSettings, buildPrintSvg, triggerNativePrint } from '../core/print';

interface PrintModalProps {
  doc: CadDocument;
  settings: PrintSettings;
  windowBounds: PrintBounds | null;
  onChangeSettings: (patch: Partial<PrintSettings>) => void;
  onStartBoxSelect: () => void;
  onClose: () => void;
}

export const PrintModal: React.FC<PrintModalProps> = ({
  doc,
  settings,
  windowBounds,
  onChangeSettings,
  onStartBoxSelect,
  onClose,
}) => {
  const { svg, paperW, paperH, appliedScale } = useMemo(
    () => buildPrintSvg(doc, settings, windowBounds),
    [doc, settings, windowBounds]
  );

  const handlePrint = () => {
    triggerNativePrint(svg, settings);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="print-modal" onClick={(e) => e.stopPropagation()}>
        <div className="print-header">
          <div className="print-title">
            <Printer size={16} /> 打印图纸 / 窗口打印预览
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="print-body">
          {/* Left Settings */}
          <div className="print-settings">
            <div className="pm-card">
              <div className="pm-title">打印范围</div>
              <div className="print-radio-row">
                <label className="pm-check">
                  <input
                    type="radio"
                    name="print-scope"
                    checked={settings.scope === 'extents'}
                    onChange={() => onChangeSettings({ scope: 'extents' })}
                  />
                  <span>全部图元</span>
                </label>
                <label className="pm-check">
                  <input
                    type="radio"
                    name="print-scope"
                    checked={settings.scope === 'window'}
                    onChange={() => onChangeSettings({ scope: 'window' })}
                  />
                  <span>框选范围</span>
                </label>
              </div>
              <button className="pm-action-btn print-box-btn" onClick={onStartBoxSelect}>
                <Crop size={14} /> 在画布上框选打印范围
              </button>
              {windowBounds && (
                <div className="pm-hint mono">
                  已框选：{Math.abs(windowBounds.maxX - windowBounds.minX).toFixed(1)} ×{' '}
                  {Math.abs(windowBounds.maxY - windowBounds.minY).toFixed(1)} mm
                </div>
              )}
            </div>

            <div className="pm-card">
              <div className="pm-title">纸张与方向</div>
              <label className="pm-row">
                <span>纸张大小</span>
                <select
                  value={settings.paper}
                  onChange={(e) => onChangeSettings({ paper: e.target.value as 'A4' | 'A3' })}
                >
                  <option value="A4">A4 (210×297 mm)</option>
                  <option value="A3">A3 (297×420 mm)</option>
                </select>
              </label>
              <label className="pm-row">
                <span>方向</span>
                <select
                  value={settings.orientation}
                  onChange={(e) => onChangeSettings({ orientation: e.target.value as 'landscape' | 'portrait' })}
                >
                  <option value="landscape">横向 (Landscape)</option>
                  <option value="portrait">纵向 (Portrait)</option>
                </select>
              </label>
            </div>

            <div className="pm-card">
              <div className="pm-title">打印比例与样式</div>
              <label className="pm-row">
                <span>比例模式</span>
                <select
                  value={settings.scaleMode}
                  onChange={(e) =>
                    onChangeSettings({ scaleMode: e.target.value as 'fit' | '1:1' | 'custom' })
                  }
                >
                  <option value="fit">自适应居中</option>
                  <option value="1:1">1:1 实际尺寸</option>
                  <option value="custom">自定义比例</option>
                </select>
              </label>
              {settings.scaleMode === 'custom' && (
                <label className="pm-row">
                  <span>缩放倍率</span>
                  <input
                    type="number"
                    step={0.1}
                    min={0.01}
                    value={settings.customScale}
                    onChange={(e) =>
                      onChangeSettings({ customScale: Math.max(0.01, Number(e.target.value)) })
                    }
                  />
                </label>
              )}
              <div className="pm-row">
                <span>当前生效比例</span>
                <span className="mono">
                  {appliedScale >= 1
                    ? `${appliedScale.toFixed(2)} : 1`
                    : `1 : ${(1 / appliedScale).toFixed(2)}`}
                </span>
              </div>
              <label className="pm-row">
                <span>颜色模式</span>
                <select
                  value={settings.colorMode}
                  onChange={(e) => onChangeSettings({ colorMode: e.target.value as 'mono' | 'color' })}
                >
                  <option value="mono">工程黑白 (白底黑线)</option>
                  <option value="color">彩色打印</option>
                </select>
              </label>
              <label className="pm-check">
                <input
                  type="checkbox"
                  checked={settings.showBorder}
                  onChange={(e) => onChangeSettings({ showBorder: e.target.checked })}
                />
                <span>打印范围外边框</span>
              </label>
            </div>
          </div>

          {/* Right Live Vector Paper Preview */}
          <div className="print-preview-pane">
            <div className="print-preview-meta">
              {settings.paper} {settings.orientation === 'landscape' ? '横向' : '纵向'} ({paperW}×{paperH} mm) · 矢量预览
            </div>
            <div className="print-sheet-frame">
              <div
                className="print-svg-host"
                style={{ aspectRatio: `${paperW} / ${paperH}` }}
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            </div>
          </div>
        </div>

        <div className="print-footer">
          <div className="pm-hint">提示：在系统打印窗口中选择“Microsoft Print to PDF”可直接输出高清矢量 PDF。</div>
          <div className="print-footer-actions">
            <button className="qbtn" onClick={onClose}>取消</button>
            <button className="qbtn qbtn-primary" onClick={handlePrint}>
              <Printer size={14} /> 打印 / 导出 PDF
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
