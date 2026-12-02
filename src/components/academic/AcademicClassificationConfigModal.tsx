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
  AcademicClassificationConfig,
  AcademicClassificationTier,
  createDefaultAcademicClassificationTiers
} from '../../types/academicEmulation';
import {
  classifyAcademicScore,
  getAcademicClassificationBadgeClass,
  inferClassificationColor,
  normalizeAcademicClassificationTiers,
  validateAcademicClassificationTiers
} from '../../services/academicEmulationService';

interface AcademicClassificationConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  schoolYear: string;
  selectedWeek: number;
  isCurrentWeekLocked: boolean;
  lockedWeeks: number[];
  config: AcademicClassificationConfig;
  canManage: boolean;
  onSaveConfig: (tiers: AcademicClassificationTier[]) => Promise<void>;
  onApplyToLockedWeeks: (
    weekNumbers: number[],
    tiers: AcademicClassificationTier[]
  ) => Promise<{ updatedCount: number; weekNumbers: number[] }>;
}

interface EditableTierRow {
  id: string;
  minScoreText: string;
  maxScoreText: string;
  isUnlimited: boolean;
  label: string;
  color?: AcademicClassificationTier['color'];
}

const PREVIEW_TEST_SCORES = [80, 70, 69, 60, 59, 50, 49];

function tiersToRows(tiers: AcademicClassificationTier[]): EditableTierRow[] {
  const normalized = normalizeAcademicClassificationTiers(tiers);
  return normalized.map(t => ({
    id: t.id,
    minScoreText: String(t.minScore),
    maxScoreText: t.maxScore === null ? '' : String(t.maxScore),
    isUnlimited: t.maxScore === null,
    label: t.label,
    color: t.color
  }));
}

function rowsToTiers(rows: EditableTierRow[]): AcademicClassificationTier[] {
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
      color: inferClassificationColor(cleanLabel)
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

export const AcademicClassificationConfigModal: React.FC<AcademicClassificationConfigModalProps> = ({
  isOpen,
  onClose,
  schoolYear,
  selectedWeek,
  isCurrentWeekLocked,
  lockedWeeks,
  config,
  canManage,
  onSaveConfig,
  onApplyToLockedWeeks
}) => {
  const [rows, setRows] = useState<EditableTierRow[]>(() => tiersToRows(config.tiers));
  const [isSaving, setIsSaving] = useState(false);
  const [isApplyingHistory, setIsApplyingHistory] = useState(false);
  const [selectedLockedWeeks, setSelectedLockedWeeks] = useState<number[]>([]);
  const [showHistoricalConfirm, setShowHistoricalConfirm] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const sortedLockedWeeks = useMemo<number[]>(
    () =>
      Array.from(
        new Set<number>((lockedWeeks || []).map(w => Number(w)).filter(w => Number.isFinite(w) && w > 0))
      ).sort((a, b) => a - b),
    [lockedWeeks]
  );

  useEffect(() => {
    if (isOpen) {
      setRows(tiersToRows(config.tiers));
      setActionError(null);
      setActionNotice(null);
      setShowHistoricalConfirm(false);
      if (isCurrentWeekLocked && sortedLockedWeeks.includes(selectedWeek)) {
        setSelectedLockedWeeks([selectedWeek]);
      } else {
        setSelectedLockedWeeks(sortedLockedWeeks);
      }
    }
  }, [isOpen, config, isCurrentWeekLocked, selectedWeek, sortedLockedWeeks]);

  const parsedTiers = useMemo(() => rowsToTiers(rows), [rows]);
  const validation = useMemo(() => validateAcademicClassificationTiers(parsedTiers), [parsedTiers]);

  const previewTiers = useMemo(
    () => (validation.valid ? normalizeAcademicClassificationTiers(parsedTiers) : config.tiers),
    [validation.valid, parsedTiers, config.tiers]
  );

  if (!isOpen) return null;

  const handleUpdateRow = (id: string, patch: Partial<EditableTierRow>) => {
    if (!canManage) return;
    setActionError(null);
    setActionNotice(null);
    setRows(prev => prev.map(row => (row.id === id ? { ...row, ...patch } : row)));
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
        const suggestedMax = Number.isFinite(baseMin) ? String(baseMin + 10) : '100';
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
        id: `tier_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        minScoreText: String(newMin),
        maxScoreText: String(newMax),
        isUnlimited: false,
        label: 'Mức mới',
        color: 'slate'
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
    setRows(tiersToRows(createDefaultAcademicClassificationTiers()));
    setActionNotice('Đã điền lại cấu hình mặc định (Tốt ≥ 70 • Khá 60–<70 • Đạt 50–<60 • Chưa đạt < 50). Nhấn "Lưu cấu hình" để lưu lên Firestore.');
  };

  const handleSave = async () => {
    if (!canManage) {
      setActionError('Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu mới có quyền lưu cấu hình xếp loại.');
      return;
    }
    if (!validation.valid) {
      setActionError(validation.errors[0] || 'Cấu hình xếp loại chưa hợp lệ.');
      return;
    }

    setIsSaving(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const normalized = normalizeAcademicClassificationTiers(parsedTiers);
      await onSaveConfig(normalized);
      setRows(tiersToRows(normalized));
      setActionNotice(
        isCurrentWeekLocked
          ? `Đã lưu cấu hình lên Firestore! Các tuần chưa khóa và tổng hợp tháng đã cập nhật tự động. Tuần ${selectedWeek} đang khóa nên vẫn giữ nguyên dữ liệu chốt cũ — nếu cần cập nhật tuần lịch sử, hãy dùng mục bên dưới.`
          : 'Đã lưu cấu hình xếp loại lên Firestore và tự động cập nhật cột Xếp loại cho các lớp.'
      );
    } catch (err: any) {
      setActionError(err?.message || 'Không thể lưu cấu hình xếp loại lên Firestore.');
    } finally {
      setIsSaving(false);
    }
  };

  const toggleLockedWeekSelection = (weekNum: number) => {
    setSelectedLockedWeeks(prev =>
      prev.includes(weekNum)
        ? prev.filter(w => w !== weekNum)
        : [...prev, weekNum].sort((a, b) => a - b)
    );
  };

  const handleConfirmApplyHistorical = async () => {
    if (!canManage) return;
    if (!validation.valid) {
      setShowHistoricalConfirm(false);
      setActionError(validation.errors[0] || 'Cấu hình xếp loại chưa hợp lệ.');
      return;
    }
    if (selectedLockedWeeks.length === 0) {
      setShowHistoricalConfirm(false);
      setActionError('Vui lòng chọn ít nhất một tuần đã khóa để áp dụng.');
      return;
    }

    setIsApplyingHistory(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const normalized = normalizeAcademicClassificationTiers(parsedTiers);
      const res = await onApplyToLockedWeeks(selectedLockedWeeks, normalized);
      setRows(tiersToRows(normalized));
      setShowHistoricalConfirm(false);
      setActionNotice(
        res.updatedCount > 0
          ? `Đã cập nhật cột Xếp loại cho ${res.updatedCount} bản ghi lớp thuộc ${res.weekNumbers.map(w => `Tuần ${w}`).join(', ')}. Trạng thái khóa tuần và toàn bộ điểm số đã chốt vẫn được giữ nguyên.`
          : `Các tuần đã chọn (${selectedLockedWeeks.map(w => `Tuần ${w}`).join(', ')}) đã khớp cấu hình xếp loại hiện tại (trạng thái khóa và điểm số không thay đổi).`
      );
    } catch (err: any) {
      setShowHistoricalConfirm(false);
      setActionError(err?.message || 'Không thể áp dụng cấu hình xếp loại cho các tuần lịch sử.');
    } finally {
      setIsApplyingHistory(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1150] bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 no-print">
      <div className="bg-white rounded-[24px] max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200 relative">
        {/* FIXED HEADER */}
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-gradient-to-r from-blue-50/80 via-white to-indigo-50/60 flex items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs shrink-0">
                <Settings size={17} />
              </div>
              <h3 className="font-black text-slate-900 text-base sm:text-lg tracking-tight">
                Cấu Hình Xếp Loại Học Tập
              </h3>
              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200">
                Năm học {schoolYear}
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Quy định ngưỡng điểm xếp loại theo cột <strong>TỔNG ĐIỂM ĐẠT ĐƯỢC</strong> • Lưu đồng bộ trên Firebase Firestore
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
                  Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu mới có quyền chỉnh sửa và lưu cấu hình xếp loại học tập.
                </p>
              </div>
            </div>
          )}

          {/* Formula note */}
          <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl text-blue-950 leading-relaxed">
            <span className="font-black text-blue-900">Nguyên tắc xếp loại tự động: </span>
            Hệ thống lấy trực tiếp <strong>Tổng điểm đạt được</strong> của từng lớp (và điểm bình quân tháng) để đối chiếu theo bảng mức điểm bên dưới: <em>điểm &ge; Mức điểm từ</em> và <em>điểm &lt; Đến dưới</em>. Không làm thay đổi công thức cộng/trừ điểm hay cấu hình điểm hiện có.
          </div>

          {/* Alerts */}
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

          {/* TABLE: STT | Mức điểm từ | Đến dưới | Xếp loại */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h4 className="font-black text-slate-900 text-xs uppercase tracking-wide">
                Bảng quy định mức điểm xếp loại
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
                    <th className="py-2.5 px-3 text-center border-r border-slate-200 min-w-[125px]">
                      Mức điểm từ
                      <div className="text-[10px] font-medium normal-case text-slate-500">(&ge; điểm)</div>
                    </th>
                    <th className="py-2.5 px-3 text-center border-r border-slate-200 min-w-[180px]">
                      Đến dưới
                      <div className="text-[10px] font-medium normal-case text-slate-500">(&lt; điểm)</div>
                    </th>
                    <th className="py-2.5 px-3 text-left border-r border-slate-200 min-w-[175px]">Xếp loại</th>
                    {canManage && <th className="py-2.5 px-2 text-center w-14">Xóa</th>}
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
                              placeholder="70"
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
                                  : 'Đặt thành Không giới hạn (dành cho mức cao nhất)'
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
                            className={`px-2 py-0.5 rounded-full text-[10px] font-black whitespace-nowrap shrink-0 ${getAcademicClassificationBadgeClass(
                              row.label
                            )}`}
                          >
                            {row.label.trim() || '...'}
                          </span>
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

            {/* Validation errors / warnings */}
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
                Kiểm tra nhanh kết quả xếp loại theo bảng trên
              </span>
              <span className="text-[11px] text-slate-500">
                Điểm âm (&lt; mức thấp nhất) tự động xếp vào mức thấp nhất
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {PREVIEW_TEST_SCORES.map(score => {
                const resultLabel = classifyAcademicScore(score, previewTiers);
                return (
                  <div
                    key={score}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white rounded-lg border border-slate-200 shadow-2xs"
                  >
                    <span className="font-black text-slate-800">{score}đ</span>
                    <span className="text-slate-400">→</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-black ${getAcademicClassificationBadgeClass(
                        resultLabel,
                        previewTiers
                      )}`}
                    >
                      {resultLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* HISTORICAL LOCKED WEEKS PROTECTION */}
          <div className="p-4 bg-amber-50/70 border border-amber-300 rounded-2xl space-y-3">
            <div className="flex items-start gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-amber-200 text-amber-900 flex items-center justify-center shrink-0 mt-0.5">
                <Lock size={15} />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-black text-amber-950 text-xs uppercase tracking-wide">
                  Bảo vệ dữ liệu các tuần đã khóa (Lịch sử)
                </h4>
                <p className="text-[11px] text-amber-900 leading-relaxed">
                  Khi nhấn <strong>Lưu cấu hình</strong>, hệ thống chỉ tự động cập nhật cột Xếp loại cho các <strong>tuần chưa khóa</strong> và bảng tổng hợp tháng. Các tuần đã khóa sẽ <strong>không bị tự động mở khóa</strong> và <strong>không bị thay đổi điểm số đã chốt</strong>.
                </p>
              </div>
            </div>

            {sortedLockedWeeks.length === 0 ? (
              <div className="px-3 py-2 bg-white/80 border border-amber-200 rounded-xl text-[11px] text-slate-600 font-medium">
                Hiện chưa có tuần nào bị khóa trong năm học {schoolYear}.
              </div>
            ) : (
              <div className="p-3 bg-white/90 border border-amber-200 rounded-xl space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold text-slate-800 text-[11px]">
                    Chọn tuần lịch sử đã khóa nếu quản trị muốn áp dụng cấu hình xếp loại mới ({sortedLockedWeeks.length} tuần đang khóa):
                  </span>
                  {canManage && (
                    <div className="flex items-center gap-1.5">
                      {isCurrentWeekLocked && (
                        <button
                          type="button"
                          onClick={() => setSelectedLockedWeeks([selectedWeek])}
                          className="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-amber-100 hover:bg-amber-200 text-amber-950 cursor-pointer"
                        >
                          Chỉ Tuần {selectedWeek}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedLockedWeeks(sortedLockedWeeks)}
                        className="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                      >
                        Chọn tất cả
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedLockedWeeks([])}
                        className="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-600 cursor-pointer"
                      >
                        Bỏ chọn
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {sortedLockedWeeks.map(w => {
                    const checked = selectedLockedWeeks.includes(w);
                    return (
                      <button
                        key={w}
                        type="button"
                        disabled={!canManage}
                        onClick={() => toggleLockedWeekSelection(w)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer disabled:cursor-not-allowed flex items-center gap-1 ${
                          checked
                            ? 'bg-amber-600 text-white border-amber-700 shadow-2xs'
                            : 'bg-slate-50 text-slate-600 border-slate-300 hover:border-amber-400'
                        }`}
                      >
                        <Lock size={11} />
                        <span>
                          Tuần {w}
                          {w === selectedWeek ? ' (đang xem)' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {canManage && (
                  <div className="pt-1 flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-slate-500">
                      Chỉ tính lại cột Xếp loại từ tổng điểm đã chốt • Yêu cầu xác nhận trước khi áp dụng
                    </span>
                    <button
                      type="button"
                      disabled={
                        selectedLockedWeeks.length === 0 ||
                        !validation.valid ||
                        isSaving ||
                        isApplyingHistory
                      }
                      onClick={() => setShowHistoricalConfirm(true)}
                      className="px-3.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-xl shadow-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <History size={14} />
                      <span>
                        Áp dụng cho {selectedLockedWeeks.length} tuần đã khóa
                      </span>
                    </button>
                  </div>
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
                disabled={isSaving || isApplyingHistory}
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
                disabled={!validation.valid || isSaving || isApplyingHistory}
                onClick={handleSave}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-black text-xs shadow-md flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                <span>{isSaving ? 'Đang lưu...' : 'Lưu cấu hình'}</span>
              </button>
            )}
          </div>
        </div>

        {/* CONFIRMATION OVERLAY FOR APPLYING TO LOCKED HISTORICAL WEEKS */}
        {showHistoricalConfirm && (
          <div className="fixed inset-0 z-[1200] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-amber-300">
              <div className="shrink-0 px-5 pt-5 pb-3 border-b border-slate-100 flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-100 border border-amber-300 text-amber-700 flex items-center justify-center shrink-0">
                  <AlertTriangle size={20} />
                </div>
                <div>
                  <h4 className="font-black text-slate-900 text-sm">
                    Xác nhận áp dụng cho dữ liệu lịch sử đã khóa
                  </h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Năm học {schoolYear} • {selectedLockedWeeks.length} tuần đã khóa
                  </p>
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-5 py-4 space-y-3 text-xs text-slate-700">
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1.5">
                  <p className="font-bold text-amber-950">
                    Các tuần sẽ được cập nhật lại cột XẾP LOẠI:
                  </p>
                  <p className="font-black text-amber-900">
                    {selectedLockedWeeks.map(w => `Tuần ${w}`).join(', ')}
                  </p>
                </div>

                <div className="space-y-1.5 text-[11px] text-slate-700 leading-relaxed">
                  <p className="font-bold text-slate-900">Hệ thống cam kết bảo toàn dữ liệu lịch sử:</p>
                  <p>• <strong>Không tự động mở khóa tuần</strong> — các tuần trên vẫn giữ nguyên trạng thái đã khóa.</p>
                  <p>• <strong>Không thay đổi bất kỳ điểm số nào đã chốt</strong> — điểm cộng, điểm trừ và tổng điểm đạt được giữ nguyên 100%.</p>
                  <p>• Lưu bảng cấu hình xếp loại hiện tại lên Firestore và chỉ tính lại cột <strong>Xếp loại</strong> tương ứng với tổng điểm đạt được.</p>
                </div>
              </div>

              <div className="shrink-0 px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isApplyingHistory}
                  onClick={() => setShowHistoricalConfirm(false)}
                  className="px-4 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 font-bold rounded-xl text-xs cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="button"
                  disabled={isApplyingHistory}
                  onClick={handleConfirmApplyHistorical}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-black rounded-xl text-xs shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {isApplyingHistory ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                  <span>{isApplyingHistory ? 'Đang áp dụng...' : 'Xác nhận áp dụng'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
