import React, { useState, useEffect, useMemo } from 'react';
import {
  Settings,
  Plus,
  Trash2,
  RotateCcw,
  Save,
  AlertTriangle,
  CheckCircle2,
  Lock,
  ShieldCheck,
  Loader2,
  X,
  History,
  Infinity as InfinityIcon
} from 'lucide-react';
import {
  CombinedClassificationConfig,
  CombinedClassificationTier,
  createDefaultCombinedClassificationTiers
} from '../../types/combinedEmulation';
import {
  classifyCombinedScore,
  inferCombinedClassificationColor,
  normalizeCombinedClassificationTiers,
  validateCombinedClassificationTiers
} from '../../services/combinedEmulationService';

interface CombinedClassificationConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  schoolYear: string;
  config: CombinedClassificationConfig;
  lockedMonths: number[];
  canManage: boolean;
  onSaveConfig: (
    tiers: CombinedClassificationTier[],
    applyToLockedMonths: number[]
  ) => Promise<void>;
}

interface EditableTierRow {
  id: string;
  minScoreText: string;
  maxScoreText: string;
  isUnlimited: boolean;
  label: string;
  color: string;
  customColorPicked?: boolean;
}

const COLOR_SWATCHES: { hex: string; name: string }[] = [
  { hex: '#10B981', name: 'Xanh lá (Tốt)' },
  { hex: '#2563EB', name: 'Xanh dương (Khá)' },
  { hex: '#D97706', name: 'Vàng / Cam (Đạt)' },
  { hex: '#DC2626', name: 'Đỏ (Chưa đạt)' },
  { hex: '#7C3AED', name: 'Tím (Xuất sắc)' },
  { hex: '#475569', name: 'Xám' }
];

const PREVIEW_TEST_SCORES = [95, 80, 79, 65, 64, 50, 49];

function tiersToRows(tiers: CombinedClassificationTier[]): EditableTierRow[] {
  const normalized = normalizeCombinedClassificationTiers(tiers);
  return normalized.map(t => ({
    id: t.id,
    minScoreText: String(t.minScore),
    maxScoreText: t.maxScore === null ? '' : String(t.maxScore),
    isUnlimited: t.maxScore === null,
    label: t.label,
    color: t.color || inferCombinedClassificationColor(t.label),
    customColorPicked: false
  }));
}

function rowsToTiers(rows: EditableTierRow[]): CombinedClassificationTier[] {
  return rows.map(r => {
    const parsedMin = r.minScoreText.trim() === '' ? NaN : Number(r.minScoreText);
    const parsedMax = r.isUnlimited
      ? null
      : r.maxScoreText.trim() === ''
        ? NaN
        : Number(r.maxScoreText);
    const cleanLabel = r.label.trim();
    return {
      id: r.id,
      minScore: parsedMin,
      maxScore: parsedMax,
      label: cleanLabel,
      color: r.color || inferCombinedClassificationColor(cleanLabel)
    };
  });
}

function formatUpdatedAtVN(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} • ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function getPillInlineStyle(hex: string): React.CSSProperties {
  return {
    backgroundColor: `${hex}18`,
    color: hex,
    borderColor: `${hex}45`
  };
}

export const CombinedClassificationConfigModal: React.FC<CombinedClassificationConfigModalProps> = ({
  isOpen,
  onClose,
  schoolYear,
  config,
  lockedMonths,
  canManage,
  onSaveConfig
}) => {
  const [rows, setRows] = useState<EditableTierRow[]>(() => tiersToRows(config.tiers));
  const [isSaving, setIsSaving] = useState(false);
  const [showSaveConfirm, setShowSaveConfirm] = useState(false);
  const [applyHistoryMode, setApplyHistoryMode] = useState<'preserve' | 'reapply'>('preserve');
  const [selectedLockedMonths, setSelectedLockedMonths] = useState<number[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const sortedLockedMonths = useMemo<number[]>(
    () =>
      Array.from(
        new Set<number>(
          (lockedMonths || []).map(m => Number(m)).filter(m => Number.isFinite(m) && m >= 1 && m <= 12)
        )
      ).sort((a, b) => a - b),
    [lockedMonths]
  );

  useEffect(() => {
    if (isOpen) {
      setRows(tiersToRows(config.tiers));
      setActionError(null);
      setActionNotice(null);
      setShowSaveConfirm(false);
      setApplyHistoryMode('preserve');
      setSelectedLockedMonths(sortedLockedMonths);
    }
  }, [isOpen, config, sortedLockedMonths]);

  const parsedTiers = useMemo(() => rowsToTiers(rows), [rows]);
  const validation = useMemo(() => validateCombinedClassificationTiers(parsedTiers), [parsedTiers]);

  const previewTiers = useMemo(
    () => (validation.valid ? normalizeCombinedClassificationTiers(parsedTiers) : config.tiers),
    [validation.valid, parsedTiers, config.tiers]
  );

  if (!isOpen) return null;

  const handleUpdateRow = (id: string, patch: Partial<EditableTierRow>) => {
    if (!canManage) return;
    setActionError(null);
    setActionNotice(null);
    setRows(prev =>
      prev.map(row => {
        if (row.id !== id) return row;
        const next: EditableTierRow = { ...row, ...patch };
        if (patch.label !== undefined && !row.customColorPicked) {
          next.color = inferCombinedClassificationColor(patch.label);
        }
        return next;
      })
    );
  };

  const handleToggleUnlimited = (id: string, nextUnlimited: boolean) => {
    if (!canManage) return;
    setActionError(null);
    setActionNotice(null);
    setRows(prev =>
      prev.map(row => {
        if (row.id !== id) return row;
        if (nextUnlimited) {
          return { ...row, isUnlimited: true, maxScoreText: '' };
        }
        const baseMin = Number(row.minScoreText);
        const suggestedMax = Number.isFinite(baseMin) ? String(baseMin + 15) : '100';
        return { ...row, isUnlimited: false, maxScoreText: row.maxScoreText || suggestedMax };
      })
    );
  };

  const handleAddTier = () => {
    if (!canManage) return;
    setActionError(null);
    setActionNotice(null);
    const numericMins = rows
      .map(r => Number(r.minScoreText))
      .filter(n => Number.isFinite(n));
    const lowestMin = numericMins.length > 0 ? Math.min(...numericMins) : 50;
    const newMin = Math.max(0, lowestMin - 10);
    const newMax = lowestMin > newMin ? lowestMin : newMin + 10;

    setRows(prev => [
      ...prev,
      {
        id: `combined_tier_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        minScoreText: String(newMin),
        maxScoreText: String(newMax),
        isUnlimited: false,
        label: 'Mức mới',
        color: '#475569',
        customColorPicked: false
      }
    ]);
  };

  const handleDeleteTier = (id: string) => {
    if (!canManage || rows.length <= 1) return;
    setActionError(null);
    setActionNotice(null);
    setRows(prev => prev.filter(r => r.id !== id));
  };

  const handleRestoreDefaults = () => {
    if (!canManage) return;
    setActionError(null);
    setRows(tiersToRows(createDefaultCombinedClassificationTiers()));
    setActionNotice(
      'Đã điền lại cấu hình mặc định (Tốt ≥ 80 • Khá 65–<80 • Đạt 50–<65 • Chưa đạt < 50). Nhấn "Lưu cấu hình" để xác nhận và lưu lên Firestore.'
    );
  };

  const toggleLockedMonth = (monthNum: number) => {
    setSelectedLockedMonths(prev =>
      prev.includes(monthNum)
        ? prev.filter(m => m !== monthNum)
        : [...prev, monthNum].sort((a, b) => a - b)
    );
  };

  const handleRequestSave = (initialMode: 'preserve' | 'reapply' = 'preserve') => {
    if (!canManage) {
      setActionError('Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu mới có quyền lưu cấu hình xếp loại.');
      return;
    }
    if (!validation.valid) {
      setActionError(validation.errors[0] || 'Cấu hình xếp loại chưa hợp lệ.');
      return;
    }
    setActionError(null);
    setApplyHistoryMode(initialMode);
    if (initialMode === 'reapply' && selectedLockedMonths.length === 0) {
      setSelectedLockedMonths(sortedLockedMonths);
    }
    setShowSaveConfirm(true);
  };

  const handleConfirmSave = async () => {
    if (!canManage || !validation.valid) return;
    const monthsToApply =
      sortedLockedMonths.length > 0 && applyHistoryMode === 'reapply'
        ? selectedLockedMonths
        : [];

    if (applyHistoryMode === 'reapply' && sortedLockedMonths.length > 0 && monthsToApply.length === 0) {
      setActionError('Vui lòng chọn ít nhất một tháng đã khóa hoặc chuyển sang tùy chọn giữ nguyên dữ liệu lịch sử.');
      return;
    }

    setIsSaving(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const normalized = normalizeCombinedClassificationTiers(parsedTiers);
      await onSaveConfig(normalized, monthsToApply);
      setRows(tiersToRows(normalized));
      setShowSaveConfirm(false);
    } catch (err: any) {
      setShowSaveConfirm(false);
      setActionError(err?.message || 'Không thể lưu cấu hình xếp loại lên Firestore.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1150] bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 no-print">
      <div className="bg-white rounded-[24px] max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200 relative">
        {/* FIXED HEADER */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-gradient-to-r from-blue-50/90 via-white to-indigo-50/70 flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="w-8 h-8 rounded-xl bg-[#1457D9] text-white flex items-center justify-center shadow-xs shrink-0">
                <Settings size={17} />
              </div>
              <h3 className="font-black text-slate-900 text-base sm:text-lg tracking-tight">
                Cấu Hình Xếp Loại Thi Đua Tổng Hợp
              </h3>
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200">
                Năm học {schoolYear}
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Áp dụng thống nhất cho <strong>Tổng hợp tuần, Tổng hợp tháng, Học kỳ I, Học kỳ II, Cả năm</strong> và báo cáo Word/Excel • Lưu trên Firestore
              {config.updatedAt ? (
                <span className="text-slate-500">
                  {' '}• Cập nhật: <strong>{formatUpdatedAtVN(config.updatedAt)}</strong>
                  {config.updatedByName ? ` (${config.updatedByName})` : ''}
                </span>
              ) : null}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition-colors cursor-pointer shrink-0"
            title="Đóng cửa sổ"
          >
            <X size={16} />
          </button>
        </div>

        {/* INDEPENDENTLY SCROLLABLE BODY */}
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-5 sm:px-6 py-4 space-y-4 text-xs">
          {!canManage && (
            <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl flex items-start gap-2.5 text-amber-950">
              <ShieldCheck size={17} className="text-amber-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Chế độ chỉ xem</p>
                <p className="text-[11px] text-amber-900 mt-0.5">
                  Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu mới có quyền chỉnh sửa và lưu cấu hình xếp loại thi đua tổng hợp.
                </p>
              </div>
            </div>
          )}

          {/* Unified scope & safety notice */}
          <div className="p-3 bg-blue-50/75 border border-blue-200 rounded-xl text-blue-950 leading-relaxed">
            <span className="font-black text-blue-900">Quy tắc áp dụng thống nhất: </span>
            Hệ thống đối chiếu <strong>điểm bình quân / tổng điểm sau cùng</strong> (tỷ trọng 50% Nền nếp + 50% Học tập, kèm điểm thưởng cuối tháng đối với bảng tháng) theo khoảng <em>Điểm từ (&ge;)</em> đến <em>Đến dưới (&lt;)</em>. Các lớp <strong>thiếu điểm nền nếp hoặc thiếu điểm học tập</strong> trong bảng tuần vẫn giữ nguyên trạng thái thiếu dữ liệu và <strong>không tự xếp loại</strong>.
          </div>

          {actionError && (
            <div className="p-3 bg-rose-50 border border-rose-300 rounded-xl flex items-start gap-2 text-rose-900 font-semibold">
              <AlertTriangle size={16} className="text-rose-600 shrink-0 mt-0.5" />
              <span>{actionError}</span>
            </div>
          )}

          {actionNotice && (
            <div className="p-3 bg-emerald-50 border border-emerald-300 rounded-xl flex items-start gap-2 text-emerald-950 font-semibold">
              <CheckCircle2 size={16} className="text-emerald-600 shrink-0 mt-0.5" />
              <span>{actionNotice}</span>
            </div>
          )}

          {/* TABLE: STT | Điểm từ | Đến dưới | Xếp loại | Màu hiển thị | Xóa */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h4 className="font-black text-slate-900 text-xs uppercase tracking-wide">
                Bảng thiết lập mức điểm xếp loại (Điểm tuần &amp; Điểm tháng)
              </h4>
              {canManage && (
                <button
                  type="button"
                  onClick={handleAddTier}
                  className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold rounded-xl border border-blue-200 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Plus size={14} />
                  <span>Thêm mức xếp loại</span>
                </button>
              )}
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-300 bg-white">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-800 font-black uppercase border-b border-slate-300 text-[11px]">
                    <th className="py-2.5 px-2.5 text-center border-r border-slate-200 w-12">STT</th>
                    <th className="py-2.5 px-3 text-center border-r border-slate-200 min-w-[115px]">
                      Điểm từ
                      <div className="text-[10px] font-medium normal-case text-slate-500">(&ge; điểm)</div>
                    </th>
                    <th className="py-2.5 px-3 text-center border-r border-slate-200 min-w-[175px]">
                      Đến dưới
                      <div className="text-[10px] font-medium normal-case text-slate-500">(&lt; điểm)</div>
                    </th>
                    <th className="py-2.5 px-3 text-left border-r border-slate-200 min-w-[170px]">Xếp loại</th>
                    <th className="py-2.5 px-2.5 text-center border-r border-slate-200 min-w-[125px]">Màu hiển thị</th>
                    {canManage && <th className="py-2.5 px-2 text-center w-12">Xóa</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {rows.map((row, idx) => (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-2.5 text-center font-bold text-slate-600 border-r border-slate-200">
                        {idx + 1}
                      </td>
                      <td className="py-2 px-3 border-r border-slate-200">
                        <input
                          type="number"
                          step="any"
                          disabled={!canManage}
                          value={row.minScoreText}
                          onChange={e => handleUpdateRow(row.id, { minScoreText: e.target.value })}
                          className="w-full text-right font-bold text-slate-900 bg-white border border-slate-300 focus:border-blue-500 focus:ring-2 focus:ring-blue-200 rounded-lg px-2.5 py-1.5 outline-none disabled:bg-slate-100 disabled:text-slate-500"
                          placeholder="0"
                        />
                      </td>
                      <td className="py-2 px-3 border-r border-slate-200">
                        <div className="flex items-center gap-1.5">
                          {row.isUnlimited ? (
                            <span className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-bold">
                              <InfinityIcon size={13} />
                              <span>Không giới hạn</span>
                            </span>
                          ) : (
                            <input
                              type="number"
                              step="any"
                              disabled={!canManage}
                              value={row.maxScoreText}
                              onChange={e => handleUpdateRow(row.id, { maxScoreText: e.target.value })}
                              className="flex-1 min-w-0 text-right font-bold text-slate-900 bg-white border border-slate-300 focus:border-blue-500 focus:ring-2 focus:ring-blue-200 rounded-lg px-2.5 py-1.5 outline-none disabled:bg-slate-100 disabled:text-slate-500"
                              placeholder="80"
                            />
                          )}
                          {canManage && (
                            <button
                              type="button"
                              onClick={() => handleToggleUnlimited(row.id, !row.isUnlimited)}
                              className={`px-2 py-1.5 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer shrink-0 ${
                                row.isUnlimited
                                  ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
                                  : 'bg-white hover:bg-emerald-50 text-emerald-700 border-emerald-300'
                              }`}
                              title={
                                row.isUnlimited
                                  ? 'Chuyển sang nhập mốc điểm tối đa'
                                  : 'Đặt thành Không giới hạn (mức cao nhất)'
                              }
                            >
                              {row.isUnlimited ? 'Nhập số' : '∞'}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-3 border-r border-slate-200">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={60}
                            disabled={!canManage}
                            value={row.label}
                            onChange={e => handleUpdateRow(row.id, { label: e.target.value })}
                            className="flex-1 min-w-0 font-bold text-slate-900 bg-white border border-slate-300 focus:border-blue-500 focus:ring-2 focus:ring-blue-200 rounded-lg px-2.5 py-1.5 outline-none disabled:bg-slate-100 disabled:text-slate-500"
                            placeholder="VD: Tốt, Khá, Đạt..."
                          />
                          <span
                            style={getPillInlineStyle(row.color)}
                            className="px-2 py-0.5 rounded-lg border text-[10.5px] font-extrabold whitespace-nowrap shrink-0"
                          >
                            {row.label.trim() || '...'}
                          </span>
                        </div>
                      </td>
                      <td className="py-2 px-2.5 border-r border-slate-200">
                        <div className="flex items-center justify-center gap-1">
                          {COLOR_SWATCHES.map(sw => {
                            const active = row.color.toLowerCase() === sw.hex.toLowerCase();
                            return (
                              <button
                                key={sw.hex}
                                type="button"
                                disabled={!canManage}
                                onClick={() =>
                                  handleUpdateRow(row.id, {
                                    color: sw.hex,
                                    customColorPicked: true
                                  })
                                }
                                title={sw.name}
                                style={{ backgroundColor: sw.hex }}
                                className={`w-4 h-4 rounded-full transition-transform cursor-pointer disabled:cursor-not-allowed ${
                                  active ? 'ring-2 ring-offset-1 ring-slate-900 scale-110' : 'opacity-70 hover:opacity-100'
                                }`}
                              />
                            );
                          })}
                        </div>
                      </td>
                      {canManage && (
                        <td className="py-2 px-2 text-center">
                          <button
                            type="button"
                            disabled={rows.length <= 1}
                            onClick={() => handleDeleteTier(row.id)}
                            className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 disabled:text-slate-300 disabled:hover:bg-transparent cursor-pointer disabled:cursor-not-allowed transition-colors"
                            title={rows.length <= 1 ? 'Phải giữ lại ít nhất 1 mức xếp loại' : 'Xóa mức xếp loại này'}
                          >
                            <Trash2 size={14} />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {validation.errors.length > 0 && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-1 text-rose-800">
                <p className="font-black text-[11px] uppercase flex items-center gap-1.5">
                  <AlertTriangle size={14} className="text-rose-600" />
                  Cần điều chỉnh trước khi lưu:
                </p>
                <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                  {validation.errors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {validation.errors.length === 0 && validation.warnings.length > 0 && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1 text-amber-900">
                <p className="font-bold text-[11px] flex items-center gap-1.5">
                  <AlertTriangle size={14} className="text-amber-600" />
                  Lưu ý khoảng điểm:
                </p>
                <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                  {validation.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* LIVE ACCEPTANCE TEST PREVIEW */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-black text-slate-800 text-[11px] uppercase tracking-wide">
                Kiểm tra nhanh ngưỡng xếp loại (áp dụng đồng nhất Tuần &amp; Tháng)
              </span>
              <span className="text-[11px] text-slate-500">
                Cùng mức điểm ở Tuần và Tháng cho kết quả hoàn toàn giống nhau
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {PREVIEW_TEST_SCORES.map(score => {
                const res = classifyCombinedScore(score, schoolYear, undefined, previewTiers);
                return (
                  <div
                    key={score}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white rounded-lg border border-slate-200 shadow-2xs"
                  >
                    <span className="font-black text-slate-800">{score}đ</span>
                    <span className="text-slate-400">→</span>
                    <span
                      style={getPillInlineStyle(res.color)}
                      className="px-2 py-0.5 rounded-md border text-[10.5px] font-extrabold"
                    >
                      {res.name}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* HISTORICAL LOCKED MONTHS PROTECTION */}
          <div className="p-4 bg-amber-50/75 border border-amber-300 rounded-2xl space-y-2.5">
            <div className="flex items-start gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-amber-200 text-amber-900 flex items-center justify-center shrink-0 mt-0.5">
                <Lock size={15} />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-black text-amber-950 text-xs uppercase tracking-wide">
                  Bảo vệ dữ liệu lịch sử các tháng đã chốt
                </h4>
                <p className="text-[11px] text-amber-900 leading-relaxed">
                  Mặc định khi lưu ngưỡng mới, các <strong>tháng đã khóa chốt điểm</strong> vẫn được giữ nguyên mức xếp loại lịch sử, không tự ý mở khóa và không thay đổi bất kỳ điểm số hay điểm thưởng nào. Nếu muốn áp dụng lại ngưỡng mới cho các tháng đã chốt, quản trị viên/BGH cần xác nhận tường minh.
                </p>
              </div>
            </div>

            {sortedLockedMonths.length === 0 ? (
              <div className="px-3 py-2 bg-white/85 border border-amber-200 rounded-xl text-[11px] text-slate-600 font-medium">
                Hiện chưa có tháng nào bị khóa trong năm học {schoolYear}. Khi lưu cấu hình, toàn bộ các bảng Tuần, Tháng, Học kỳ I, Học kỳ II và Cả năm sẽ tự động cập nhật.
              </div>
            ) : (
              <div className="p-3 bg-white/90 border border-amber-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="space-y-1">
                  <p className="font-bold text-slate-800 text-[11px]">
                    Các tháng đang khóa chốt điểm ({sortedLockedMonths.length} tháng):
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {sortedLockedMonths.map(m => (
                      <span
                        key={m}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-amber-300 font-bold text-[11px]"
                      >
                        <Lock size={10} />
                        Tháng {m}
                      </span>
                    ))}
                  </div>
                </div>
                {canManage && (
                  <button
                    type="button"
                    disabled={!validation.valid || isSaving}
                    onClick={() => handleRequestSave('reapply')}
                    className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl shadow-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    <History size={14} />
                    <span>Lưu &amp; Áp dụng cho tháng đã chốt</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* FIXED FOOTER */}
        <div className="shrink-0 px-5 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap">
          <div>
            {canManage && (
              <button
                type="button"
                disabled={isSaving}
                onClick={handleRestoreDefaults}
                className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RotateCcw size={14} />
                <span>Khôi phục cấu hình mặc định</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 rounded-xl font-bold text-slate-700 text-xs cursor-pointer transition-colors"
            >
              Đóng
            </button>
            {canManage && (
              <button
                type="button"
                disabled={!validation.valid || isSaving}
                onClick={() => handleRequestSave('preserve')}
                className="px-5 py-2 bg-[#1457D9] hover:bg-blue-700 text-white rounded-xl font-black text-xs shadow-md flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                <span>{isSaving ? 'Đang lưu...' : 'Lưu cấu hình'}</span>
              </button>
            )}
          </div>
        </div>

        {/* CONFIRMATION OVERLAY BEFORE SAVING / APPLYING TO LOCKED HISTORICAL MONTHS */}
        {showSaveConfirm && (
          <div className="fixed inset-0 z-[1200] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-blue-200">
              <div className="shrink-0 px-5 pt-5 pb-3 border-b border-slate-100 flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-blue-100 border border-blue-200 text-[#1457D9] flex items-center justify-center shrink-0">
                  <AlertTriangle size={20} />
                </div>
                <div>
                  <h4 className="font-black text-slate-900 text-sm">
                    Xác nhận lưu cấu hình xếp loại thi đua tổng hợp
                  </h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Năm học {schoolYear} • Áp dụng thống nhất cho điểm tuần &amp; điểm tháng
                  </p>
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-5 py-4 space-y-3.5 text-xs text-slate-700">
                <div className="p-3 bg-blue-50/80 border border-blue-200 rounded-xl space-y-1">
                  <p className="font-extrabold text-blue-950">Phạm vi tự động cập nhật ngay sau khi lưu:</p>
                  <p className="text-[11px] text-blue-900 leading-relaxed">
                    • Tổng hợp tuần, Tổng hợp tháng (các tháng đang mở), Học kỳ I (T9–T12), Học kỳ II (T1–T5), Tổng hợp cả năm và toàn bộ file xuất Word/Excel.
                  </p>
                  <p className="text-[11px] text-blue-900 leading-relaxed">
                    • Công thức tính điểm (50% Nền nếp + 50% Học tập) và điểm số gốc của 2 module nguồn được bảo toàn 100%.
                  </p>
                </div>

                {sortedLockedMonths.length > 0 && (
                  <div className="space-y-2.5">
                    <p className="font-black text-slate-900 text-xs">
                      Xử lý dữ liệu các tháng đã khóa chốt điểm ({sortedLockedMonths.length} tháng):
                    </p>

                    <label
                      className={`block p-3 rounded-xl border cursor-pointer transition-colors ${
                        applyHistoryMode === 'preserve'
                          ? 'bg-emerald-50/80 border-emerald-400'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <input
                          type="radio"
                          name="historyMode"
                          checked={applyHistoryMode === 'preserve'}
                          onChange={() => setApplyHistoryMode('preserve')}
                          className="mt-0.5 accent-emerald-600"
                        />
                        <div>
                          <p className="font-extrabold text-slate-900">
                            Giữ nguyên xếp loại của các tháng đã khóa (Khuyến nghị)
                          </p>
                          <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                            Bảo toàn nguyên vẹn kết quả xếp loại đã chốt trước đây của {sortedLockedMonths.map(m => `Tháng ${m}`).join(', ')}. Ngưỡng mới chỉ áp dụng cho tuần hiện tại và các tháng chưa khóa.
                          </p>
                        </div>
                      </div>
                    </label>

                    <label
                      className={`block p-3 rounded-xl border cursor-pointer transition-colors ${
                        applyHistoryMode === 'reapply'
                          ? 'bg-amber-50/80 border-amber-400'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <input
                          type="radio"
                          name="historyMode"
                          checked={applyHistoryMode === 'reapply'}
                          onChange={() => setApplyHistoryMode('reapply')}
                          className="mt-0.5 accent-amber-600"
                        />
                        <div className="flex-1 space-y-2">
                          <div>
                            <p className="font-extrabold text-amber-950">
                              Áp dụng lại ngưỡng xếp loại mới cho các tháng đã khóa được chọn
                            </p>
                            <p className="text-[11px] text-amber-900 mt-0.5 leading-relaxed">
                              Chỉ tính lại cột <strong>Xếp loại</strong> từ tổng điểm đã chốt, <strong>không mở khóa tháng</strong> và <strong>không thay đổi điểm số / điểm thưởng</strong>. Có ghi nhật ký hệ thống.
                            </p>
                          </div>

                          {applyHistoryMode === 'reapply' && (
                            <div className="pt-1 space-y-1.5">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.preventDefault();
                                    setSelectedLockedMonths(sortedLockedMonths);
                                  }}
                                  className="px-2 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 font-bold text-[10px] cursor-pointer"
                                >
                                  Chọn tất cả
                                </button>
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.preventDefault();
                                    setSelectedLockedMonths([]);
                                  }}
                                  className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[10px] cursor-pointer"
                                >
                                  Bỏ chọn
                                </button>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {sortedLockedMonths.map(m => {
                                  const checked = selectedLockedMonths.includes(m);
                                  return (
                                    <button
                                      key={m}
                                      type="button"
                                      onClick={e => {
                                        e.preventDefault();
                                        toggleLockedMonth(m);
                                      }}
                                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer flex items-center gap-1 ${
                                        checked
                                          ? 'bg-amber-600 text-white border-amber-700'
                                          : 'bg-white text-slate-600 border-slate-300 hover:border-amber-400'
                                      }`}
                                    >
                                      <Lock size={10} />
                                      <span>Tháng {m}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </label>
                  </div>
                )}
              </div>

              <div className="shrink-0 px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setShowSaveConfirm(false)}
                  className="px-4 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 font-bold rounded-xl text-xs cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="button"
                  disabled={
                    isSaving ||
                    (sortedLockedMonths.length > 0 &&
                      applyHistoryMode === 'reapply' &&
                      selectedLockedMonths.length === 0)
                  }
                  onClick={() => void handleConfirmSave()}
                  className={`px-4 py-2 text-white font-black rounded-xl text-xs shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                    applyHistoryMode === 'reapply' && sortedLockedMonths.length > 0
                      ? 'bg-amber-600 hover:bg-amber-700'
                      : 'bg-[#1457D9] hover:bg-blue-700'
                  }`}
                >
                  {isSaving ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                  <span>
                    {isSaving
                      ? 'Đang lưu...'
                      : applyHistoryMode === 'reapply' && sortedLockedMonths.length > 0
                        ? `Lưu & Áp dụng (${selectedLockedMonths.length} tháng khóa)`
                        : 'Xác nhận lưu cấu hình'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
