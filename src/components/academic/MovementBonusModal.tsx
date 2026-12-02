import React, { useState, useEffect, useMemo } from 'react';
import {
  Award,
  Plus,
  Edit2,
  Trash2,
  Calendar,
  User,
  FileText,
  History,
  Lock,
  Eye,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  X,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import {
  AcademicClassificationConfig,
  AcademicEmulationConfig,
  AcademicEmulationEditorInfo,
  AcademicMovementBonusInput,
  AcademicMovementBonusLog,
  AcademicMovementBonusRecord,
  ClassAcademicEmulationRecord
} from '../../types/academicEmulation';
import {
  academicEmulationService,
  classifyAcademicFirestoreError
} from '../../services/academicEmulationService';

interface MovementBonusModalProps {
  isOpen: boolean;
  onClose: () => void;
  classRecord: ClassAcademicEmulationRecord;
  weekLabel?: string;
  detailedBonuses: AcademicMovementBonusRecord[];
  config: AcademicEmulationConfig;
  classificationConfig?: AcademicClassificationConfig | null;
  editorInfo: AcademicEmulationEditorInfo;
  canManage: boolean;
  isWeekLocked: boolean;
  initialOpenAddForm?: boolean;
  onSynced: (payload: {
    updatedClassRecord: ClassAcademicEmulationRecord;
    updatedClassBonuses: AcademicMovementBonusRecord[];
    toastMessage: string;
  }) => void;
}

const getTodayDateInput = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const formatDateVN = (dateStr?: string): string => {
  if (!dateStr) return '--';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim());
  if (match) {
    return `${match[3]}/${match[2]}/${match[1]}`;
  }
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
};

const formatDateTimeVN = (iso?: string): string => {
  if (!iso) return '--';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} • ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
};

export const MovementBonusModal: React.FC<MovementBonusModalProps> = ({
  isOpen,
  onClose,
  classRecord,
  weekLabel,
  detailedBonuses,
  config,
  classificationConfig,
  editorInfo,
  canManage,
  isWeekLocked,
  initialOpenAddForm = false,
  onSynced
}) => {
  const [modalTab, setModalTab] = useState<'list' | 'history'>('list');
  const [isFormOpen, setIsFormOpen] = useState<boolean>(false);
  const [editingBonus, setEditingBonus] = useState<AcademicMovementBonusRecord | null>(null);
  const [isConvertingLegacy, setIsConvertingLegacy] = useState<boolean>(false);

  // Form fields
  const [activityName, setActivityName] = useState<string>('');
  const [achievementContent, setAchievementContent] = useState<string>('');
  const [pointsStr, setPointsStr] = useState<string>('');
  const [recordedDate, setRecordedDate] = useState<string>(getTodayDateInput());
  const [recordedByName, setRecordedByName] = useState<string>(
    editorInfo.fullName || editorInfo.username || ''
  );
  const [note, setNote] = useState<string>('');
  const [keepLegacyOnAdd, setKeepLegacyOnAdd] = useState<boolean>(true);

  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Audit logs
  const [logs, setLogs] = useState<AcademicMovementBonusLog[]>([]);
  const [logsLoading, setLogsLoading] = useState<boolean>(false);
  const [logsLoaded, setLogsLoaded] = useState<boolean>(false);

  const detailedTotal = useMemo(
    () =>
      detailedBonuses.reduce(
        (sum, b) => sum + Math.max(0, Math.floor(Number(b.points) || 0)),
        0
      ),
    [detailedBonuses]
  );

  const currentTotalPoints = Math.max(0, Math.floor(Number(classRecord.movementBonusPoints) || 0));
  const legacyUnitemizedPoints =
    detailedBonuses.length === 0 && currentTotalPoints > 0 ? currentTotalPoints : 0;

  useEffect(() => {
    if (!isOpen) return;
    setModalTab('list');
    setFormError(null);
    setConfirmDeleteId(null);
    setLogsLoaded(false);
    setLogs([]);

    if (canManage && initialOpenAddForm && detailedBonuses.length === 0 && legacyUnitemizedPoints === 0) {
      setEditingBonus(null);
      setIsConvertingLegacy(false);
      setActivityName('');
      setAchievementContent('');
      setPointsStr('');
      setRecordedDate(getTodayDateInput());
      setRecordedByName(editorInfo.fullName || editorInfo.username || '');
      setNote('');
      setKeepLegacyOnAdd(true);
      setIsFormOpen(true);
    } else {
      setIsFormOpen(false);
      setEditingBonus(null);
      setIsConvertingLegacy(false);
    }
  }, [isOpen, classRecord.classId, classRecord.weekNumber]);

  useEffect(() => {
    if (!isOpen || modalTab !== 'history' || logsLoaded) return;
    let cancelled = false;
    const loadLogs = async () => {
      setLogsLoading(true);
      try {
        const fetched = await academicEmulationService.getMovementBonusLogs(
          classRecord.schoolYear,
          classRecord.weekNumber,
          classRecord.classId
        );
        if (!cancelled) {
          setLogs(fetched);
          setLogsLoaded(true);
        }
      } finally {
        if (!cancelled) setLogsLoading(false);
      }
    };
    loadLogs();
    return () => {
      cancelled = true;
    };
  }, [isOpen, modalTab, logsLoaded, classRecord.schoolYear, classRecord.weekNumber, classRecord.classId]);

  if (!isOpen) return null;

  const openCreateForm = (options?: { convertLegacy?: boolean }) => {
    const convert = Boolean(options?.convertLegacy);
    setEditingBonus(null);
    setIsConvertingLegacy(convert);
    setActivityName('');
    setAchievementContent('');
    setPointsStr(convert && legacyUnitemizedPoints > 0 ? String(legacyUnitemizedPoints) : '');
    setRecordedDate(getTodayDateInput());
    setRecordedByName(editorInfo.fullName || editorInfo.username || '');
    setNote('');
    setKeepLegacyOnAdd(!convert);
    setFormError(null);
    setConfirmDeleteId(null);
    setIsFormOpen(true);
  };

  const openEditForm = (item: AcademicMovementBonusRecord) => {
    setEditingBonus(item);
    setIsConvertingLegacy(false);
    setActivityName(item.activityName || '');
    setAchievementContent(item.achievementContent || '');
    setPointsStr(String(item.points || ''));
    setRecordedDate(item.recordedDate || getTodayDateInput());
    setRecordedByName(item.recordedByName || editorInfo.fullName || editorInfo.username || '');
    setNote(item.note || '');
    setFormError(null);
    setConfirmDeleteId(null);
    setIsFormOpen(true);
  };

  const closeForm = () => {
    setIsFormOpen(false);
    setEditingBonus(null);
    setIsConvertingLegacy(false);
    setFormError(null);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      setFormError('Bạn không có quyền thêm hoặc chỉnh sửa điểm thưởng phong trào.');
      return;
    }

    const cleanActivity = activityName.trim();
    const cleanAchievement = achievementContent.trim();
    const parsedPoints = parseInt(pointsStr.replace(/[^0-9]/g, ''), 10);
    const cleanRecorder = recordedByName.trim() || editorInfo.fullName || editorInfo.username || '';

    if (!cleanActivity) {
      setFormError('Vui lòng nhập tên phong trào hoặc hoạt động.');
      return;
    }
    if (!cleanAchievement) {
      setFormError('Vui lòng nhập nội dung thành tích được thưởng.');
      return;
    }
    if (isNaN(parsedPoints) || parsedPoints <= 0) {
      setFormError('Số điểm thưởng phải là số nguyên dương lớn hơn 0.');
      return;
    }
    if (parsedPoints > 1000) {
      setFormError('Số điểm thưởng mỗi hoạt động không được vượt quá 1000 điểm.');
      return;
    }
    if (!recordedDate) {
      setFormError('Vui lòng chọn ngày tổ chức hoặc ngày ghi nhận.');
      return;
    }
    if (!cleanRecorder) {
      setFormError('Vui lòng nhập tên người ghi nhận.');
      return;
    }

    setSubmitting(true);
    setFormError(null);

    try {
      const input: AcademicMovementBonusInput = {
        id: editingBonus?.id,
        activityName: cleanActivity,
        achievementContent: cleanAchievement,
        points: parsedPoints,
        recordedDate,
        recordedByName: cleanRecorder,
        note: note.trim()
      };

      const shouldPreserveLegacy =
        !editingBonus && !isConvertingLegacy && legacyUnitemizedPoints > 0 && keepLegacyOnAdd;

      const result = await academicEmulationService.saveMovementBonusAndSyncClassRecord({
        baseClassRecord: classRecord,
        existingClassBonuses: detailedBonuses,
        input,
        config,
        classificationConfig,
        editor: editorInfo,
        preserveLegacyPoints: shouldPreserveLegacy ? legacyUnitemizedPoints : 0
      });

      setLogs(prev => [result.log, ...prev]);
      closeForm();
      onSynced({
        updatedClassRecord: result.updatedClassRecord,
        updatedClassBonuses: result.updatedClassBonuses,
        toastMessage: editingBonus
          ? `Đã cập nhật phong trào "${cleanActivity}" cho lớp ${classRecord.className} (Tổng thưởng phong trào: +${result.updatedClassRecord.movementBonusPoints || 0}đ).`
          : `Đã thêm điểm thưởng "${cleanActivity}" (+${parsedPoints}đ) cho lớp ${classRecord.className} (Tổng thưởng phong trào: +${result.updatedClassRecord.movementBonusPoints || 0}đ).`
      });
    } catch (err) {
      const detail = classifyAcademicFirestoreError(err);
      setFormError(err instanceof Error && !detail.isOffline && !detail.isPermissionDenied ? err.message : detail.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async (bonusId: string) => {
    if (!canManage) return;
    setDeletingId(bonusId);
    setFormError(null);
    try {
      const result = await academicEmulationService.deleteMovementBonusAndSyncClassRecord({
        baseClassRecord: classRecord,
        existingClassBonuses: detailedBonuses,
        bonusId,
        config,
        classificationConfig,
        editor: editorInfo
      });

      setLogs(prev => [result.log, ...prev]);
      setConfirmDeleteId(null);
      onSynced({
        updatedClassRecord: result.updatedClassRecord,
        updatedClassBonuses: result.updatedClassBonuses,
        toastMessage: `Đã xóa mục thưởng phong trào của lớp ${classRecord.className}. Tổng điểm phong trào tuần cập nhật còn +${result.updatedClassRecord.movementBonusPoints || 0}đ.`
      });
    } catch (err) {
      const detail = classifyAcademicFirestoreError(err);
      setFormError(detail.message);
    } finally {
      setDeletingId(null);
    }
  };

  const previewNewPoints = parseInt(pointsStr.replace(/[^0-9]/g, ''), 10) || 0;

  return (
    <div className="fixed inset-0 z-[1150] bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 no-print">
      <div className="bg-white rounded-[24px] max-w-4xl w-full shadow-2xl border border-slate-200 max-h-[90vh] flex flex-col overflow-hidden">
        {/* HEADER */}
        <div className="shrink-0 p-5 sm:px-6 border-b border-slate-200 bg-gradient-to-r from-amber-50 via-white to-emerald-50/40 flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-black bg-amber-100 text-amber-900 border border-amber-300">
                <Award size={13} />
                Lớp {classRecord.className}
              </span>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-blue-100 text-blue-800 border border-blue-200">
                Tuần {classRecord.weekNumber} • {classRecord.schoolYear}
              </span>
              {canManage ? (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  <ShieldCheck size={12} />
                  Quyền quản lý
                </span>
              ) : isWeekLocked ? (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                  <Lock size={12} />
                  Tuần đã khóa • Chỉ xem
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 border border-slate-200">
                  <Eye size={12} />
                  Chế độ xem chi tiết
                </span>
              )}
            </div>
            <h3 className="text-base sm:text-lg font-black text-slate-900">
              Chi Tiết Điểm Thưởng Các Phong Trào — Lớp {classRecord.className}
            </h3>
            {weekLabel && (
              <p className="text-xs text-slate-500 font-medium">{weekLabel}</p>
            )}
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="text-right px-3.5 py-2 rounded-2xl bg-amber-100/80 border border-amber-300">
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
                Tổng thưởng tuần
              </div>
              <div className="text-lg font-black text-amber-900 leading-tight">
                +{currentTotalPoints}đ
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-full bg-white hover:bg-slate-100 border border-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center cursor-pointer transition-colors"
              aria-label="Đóng"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* SUB-TABS & ACTION BAR */}
        <div className="shrink-0 px-5 sm:px-6 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setModalTab('list')}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
                modalTab === 'list'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              <Award size={14} />
              <span>Danh sách phong trào ({detailedBonuses.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setModalTab('history')}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
                modalTab === 'history'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              <History size={14} />
              <span>Lịch sử chỉnh sửa</span>
            </button>
          </div>

          {modalTab === 'list' && canManage && !isFormOpen && (
            <button
              type="button"
              onClick={() => openCreateForm()}
              className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-black rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Plus size={15} />
              <span>Thêm phong trào được thưởng</span>
            </button>
          )}
        </div>

        {/* BODY */}
        <div className="p-5 sm:p-6 overflow-y-auto custom-scrollbar space-y-4 flex-1 min-h-0">
          {/* Permission info for read-only users */}
          {!canManage && (
            <div className="p-3 rounded-xl bg-blue-50/80 border border-blue-200 text-xs text-blue-900 flex items-center gap-2">
              {isWeekLocked ? (
                <>
                  <Lock size={15} className="text-amber-600 shrink-0" />
                  <span>
                    Tuần {classRecord.weekNumber} hiện đã được khóa. Chỉ tài khoản có quyền quản trị mở khóa tuần mới có thể chỉnh sửa điểm thưởng phong trào.
                  </span>
                </>
              ) : (
                <>
                  <Eye size={15} className="text-blue-600 shrink-0" />
                  <span>
                    Giáo viên chủ nhiệm được xem đầy đủ tên phong trào, thành tích và điểm thưởng của lớp. Chỉ cán bộ quản lý mới được thêm, sửa hoặc xóa điểm thưởng.
                  </span>
                </>
              )}
            </div>
          )}

          {/* Error banner */}
          {formError && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs text-rose-800 font-semibold flex items-start gap-2">
              <AlertTriangle size={15} className="text-rose-600 shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          )}

          {modalTab === 'list' && (
            <>
              {/* Legacy un-itemized points notice */}
              {legacyUnitemizedPoints > 0 && (
                <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-300 text-xs text-amber-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <Sparkles size={17} className="text-amber-600 shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <p className="font-black text-amber-950">
                        Lớp hiện có +{legacyUnitemizedPoints}đ điểm thưởng phong trào đã ghi nhận trước đó (chưa có tên phong trào chi tiết)
                      </p>
                      <p className="text-amber-900">
                        Dữ liệu cũ vẫn được bảo toàn nguyên vẹn trong tổng điểm tuần.
                        {canManage ? ' Cán bộ quản lý có thể cập nhật tên phong trào cụ thể cho số điểm này hoặc thêm phong trào mới.' : ''}
                      </p>
                    </div>
                  </div>
                  {canManage && !isFormOpen && (
                    <button
                      type="button"
                      onClick={() => openCreateForm({ convertLegacy: true })}
                      className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl text-xs whitespace-nowrap cursor-pointer shrink-0 shadow-xs"
                    >
                      Bổ sung chi tiết cho +{legacyUnitemizedPoints}đ
                    </button>
                  )}
                </div>
              )}

              {/* ADD / EDIT FORM (Managers only) */}
              {canManage && isFormOpen && (
                <form
                  onSubmit={handleSubmitForm}
                  className="p-4 sm:p-5 rounded-2xl bg-amber-50/60 border-2 border-amber-300 space-y-4"
                >
                  <div className="flex items-center justify-between border-b border-amber-200 pb-2.5">
                    <h4 className="font-black text-slate-900 text-sm flex items-center gap-2">
                      {editingBonus ? (
                        <>
                          <Edit2 size={15} className="text-amber-700" />
                          <span>Chỉnh sửa mục điểm thưởng phong trào</span>
                        </>
                      ) : isConvertingLegacy ? (
                        <>
                          <Sparkles size={15} className="text-amber-700" />
                          <span>Bổ sung ghi chú chi tiết cho +{legacyUnitemizedPoints}đ đã nhập</span>
                        </>
                      ) : (
                        <>
                          <Plus size={15} className="text-amber-700" />
                          <span>Thêm phong trào được cộng điểm thưởng — Lớp {classRecord.className}</span>
                        </>
                      )}
                    </h4>
                    <button
                      type="button"
                      onClick={closeForm}
                      className="text-xs font-bold text-slate-500 hover:text-slate-800 px-2 py-1 rounded-lg hover:bg-amber-100 cursor-pointer"
                    >
                      Đóng biểu mẫu
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
                    <div className="sm:col-span-2">
                      <label className="block font-bold text-slate-800 mb-1">
                        Tên phong trào hoặc hoạt động <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="text"
                        maxLength={200}
                        value={activityName}
                        onChange={e => setActivityName(e.target.value)}
                        placeholder="Ví dụ: Hội thi Văn nghệ chào mừng 20/11, Cuộc thi Sáng tạo KHKT, Giải bóng chuyền học sinh..."
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 outline-none"
                        required
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block font-bold text-slate-800 mb-1">
                        Nội dung thành tích được thưởng <span className="text-rose-600">*</span>
                      </label>
                      <textarea
                        rows={2}
                        maxLength={600}
                        value={achievementContent}
                        onChange={e => setAchievementContent(e.target.value)}
                        placeholder="Ví dụ: Đạt giải Nhất toàn đoàn phần thi múa hát tập thể; 100% học sinh lớp tham gia tích cực..."
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs text-slate-900 outline-none resize-y"
                        required
                      />
                    </div>

                    <div>
                      <label className="block font-bold text-slate-800 mb-1">
                        Số điểm thưởng (+điểm) <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={pointsStr}
                        onChange={e => setPointsStr(e.target.value.replace(/[^0-9]/g, ''))}
                        placeholder="Nhập số điểm (VD: 3, 5, 10...)"
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs font-black text-amber-800 outline-none"
                        required
                      />
                    </div>

                    <div>
                      <label className="block font-bold text-slate-800 mb-1">
                        Ngày tổ chức / Ngày ghi nhận <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="date"
                        value={recordedDate}
                        onChange={e => setRecordedDate(e.target.value)}
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 outline-none"
                        required
                      />
                    </div>

                    <div>
                      <label className="block font-bold text-slate-800 mb-1">
                        Người ghi nhận <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="text"
                        maxLength={150}
                        value={recordedByName}
                        onChange={e => setRecordedByName(e.target.value)}
                        placeholder="Họ tên cán bộ quản lý ghi nhận"
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 outline-none"
                        required
                      />
                    </div>

                    <div>
                      <label className="block font-bold text-slate-800 mb-1">
                        Ghi chú bổ sung (nếu có)
                      </label>
                      <input
                        type="text"
                        maxLength={500}
                        value={note}
                        onChange={e => setNote(e.target.value)}
                        placeholder="Số quyết định khen thưởng, ghi chú thêm..."
                        className="w-full bg-white border border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-200 rounded-xl px-3 py-2 text-xs text-slate-900 outline-none"
                      />
                    </div>
                  </div>

                  {/* Option to preserve legacy points when adding a brand new movement */}
                  {!editingBonus && !isConvertingLegacy && legacyUnitemizedPoints > 0 && (
                    <label className="flex items-start gap-2.5 p-3 rounded-xl bg-white border border-amber-300 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={keepLegacyOnAdd}
                        onChange={e => setKeepLegacyOnAdd(e.target.checked)}
                        className="mt-0.5 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                      />
                      <span>
                        <strong>Giữ nguyên +{legacyUnitemizedPoints}đ đã nhập trước đó</strong> thành một bản ghi riêng để bảo toàn dữ liệu cũ
                        {previewNewPoints > 0 ? (
                          <span className="text-amber-800 font-bold">
                            {' '}
                            (Tổng thưởng phong trào tuần mới: +{keepLegacyOnAdd ? legacyUnitemizedPoints + previewNewPoints : previewNewPoints}đ)
                          </span>
                        ) : null}
                        . Bỏ chọn nếu mục này thay thế trực tiếp cho +{legacyUnitemizedPoints}đ cũ.
                      </span>
                    </label>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-amber-200/80">
                    <button
                      type="button"
                      onClick={closeForm}
                      disabled={submitting}
                      className="px-4 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 font-bold rounded-xl text-xs cursor-pointer disabled:opacity-50"
                    >
                      Hủy bỏ
                    </button>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white font-black rounded-xl text-xs shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                    >
                      {submitting ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                      <span>
                        {submitting
                          ? 'Đang lưu lên Firestore...'
                          : editingBonus
                          ? 'Cập nhật điểm thưởng'
                          : 'Lưu điểm thưởng phong trào'}
                      </span>
                    </button>
                  </div>
                </form>
              )}

              {/* MOVEMENT BONUSES TABLE */}
              <div className="rounded-2xl border border-slate-200 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-100 text-slate-800 font-extrabold uppercase text-[11px] border-b border-slate-200">
                        <th className="py-2.5 px-3 text-center w-11">STT</th>
                        <th className="py-2.5 px-3 min-w-[180px]">Tên phong trào / Hoạt động</th>
                        <th className="py-2.5 px-3 min-w-[210px]">Nội dung thành tích</th>
                        <th className="py-2.5 px-3 text-center whitespace-nowrap">Ngày ghi nhận</th>
                        <th className="py-2.5 px-3 min-w-[130px]">Người ghi nhận</th>
                        <th className="py-2.5 px-3 text-center whitespace-nowrap">Điểm thưởng</th>
                        {canManage && (
                          <th className="py-2.5 px-3 text-center w-24">Thao tác</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 bg-white">
                      {detailedBonuses.length === 0 ? (
                        legacyUnitemizedPoints > 0 ? (
                          <tr className="bg-amber-50/40">
                            <td className="py-3 px-3 text-center font-bold text-slate-500">1</td>
                            <td className="py-3 px-3 font-bold text-amber-900">
                              Điểm thưởng phong trào đã ghi nhận trước nâng cấp
                            </td>
                            <td className="py-3 px-3 text-slate-600 italic">
                              Chưa bổ sung tên phong trào và nội dung thành tích chi tiết
                            </td>
                            <td className="py-3 px-3 text-center text-slate-600">
                              {classRecord.updatedAt ? formatDateVN(classRecord.updatedAt) : '--'}
                            </td>
                            <td className="py-3 px-3 text-slate-700 font-medium">
                              {classRecord.updatedByName || classRecord.updatedBy || 'Hệ thống'}
                            </td>
                            <td className="py-3 px-3 text-center font-black text-amber-700 text-sm">
                              +{legacyUnitemizedPoints}đ
                            </td>
                            {canManage && (
                              <td className="py-3 px-3 text-center">
                                <button
                                  type="button"
                                  onClick={() => openCreateForm({ convertLegacy: true })}
                                  className="px-2.5 py-1 bg-amber-100 hover:bg-amber-200 text-amber-900 font-bold rounded-lg text-[11px] cursor-pointer"
                                >
                                  Chi tiết
                                </button>
                              </td>
                            )}
                          </tr>
                        ) : (
                          <tr>
                            <td
                              colSpan={canManage ? 7 : 6}
                              className="py-10 text-center text-slate-400 italic"
                            >
                              Lớp {classRecord.className} chưa có điểm thưởng phong trào nào trong Tuần {classRecord.weekNumber}.
                            </td>
                          </tr>
                        )
                      ) : (
                        detailedBonuses.map((item, idx) => (
                          <tr key={item.id} className="hover:bg-amber-50/30 transition-colors align-top">
                            <td className="py-3 px-3 text-center font-bold text-slate-500">
                              {idx + 1}
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-extrabold text-slate-900 leading-snug">
                                {item.activityName}
                              </div>
                              {item.isLegacyPreserved && (
                                <span className="inline-block mt-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">
                                  Bảo toàn dữ liệu cũ
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-3 text-slate-700 leading-relaxed">
                              <div>{item.achievementContent}</div>
                              {item.note && (
                                <div className="mt-1 text-[11px] text-slate-500 italic flex items-start gap-1">
                                  <FileText size={11} className="shrink-0 mt-0.5 text-slate-400" />
                                  <span>Ghi chú: {item.note}</span>
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 text-center whitespace-nowrap">
                              <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                                <Calendar size={12} className="text-slate-400" />
                                {formatDateVN(item.recordedDate)}
                              </span>
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-semibold text-slate-800 flex items-center gap-1">
                                <User size={12} className="text-slate-400 shrink-0" />
                                <span>{item.recordedByName}</span>
                              </div>
                              {item.updatedAt && (
                                <div className="text-[10px] text-slate-400 mt-0.5">
                                  Cập nhật: {formatDateTimeVN(item.updatedAt)}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 text-center whitespace-nowrap">
                              <span className="inline-block px-2.5 py-1 rounded-lg bg-amber-100 text-amber-900 font-black text-xs border border-amber-300">
                                +{item.points}đ
                              </span>
                            </td>
                            {canManage && (
                              <td className="py-3 px-3 text-center">
                                {confirmDeleteId === item.id ? (
                                  <div className="flex flex-col items-center gap-1">
                                    <button
                                      type="button"
                                      disabled={deletingId === item.id}
                                      onClick={() => handleConfirmDelete(item.id)}
                                      className="px-2 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[10px] font-black cursor-pointer disabled:opacity-50 w-full"
                                    >
                                      {deletingId === item.id ? 'Đang xóa...' : 'Xác nhận xóa'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingId === item.id}
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-[10px] font-bold cursor-pointer w-full"
                                    >
                                      Hủy
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => openEditForm(item)}
                                      className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg border border-blue-200 cursor-pointer transition-colors"
                                      title="Chỉnh sửa mục thưởng"
                                    >
                                      <Edit2 size={13} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(item.id)}
                                      className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg border border-rose-200 cursor-pointer transition-colors"
                                      title="Xóa mục thưởng"
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  </div>
                                )}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                    <tfoot>
                      <tr className="bg-amber-50 border-t-2 border-amber-200 font-black text-slate-900">
                        <td colSpan={5} className="py-3 px-3 text-right uppercase text-xs text-amber-950">
                          Tổng điểm thưởng phong trào của lớp {classRecord.className} trong Tuần {classRecord.weekNumber}
                          {detailedBonuses.length > 0 ? ` (${detailedBonuses.length} hoạt động)` : ''}:
                        </td>
                        <td className="py-3 px-3 text-center text-base text-amber-900">
                          +{detailedBonuses.length > 0 ? detailedTotal : currentTotalPoints}đ
                        </td>
                        {canManage && <td />}
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              {/* Impact summary */}
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-600 flex flex-wrap items-center justify-between gap-2">
                <span>
                  • Tổng điểm cộng hiện tại của lớp {classRecord.className}:{' '}
                  <strong className="text-emerald-700">+{classRecord.bonusPoints || 0}đ</strong> (trong đó Phong trào:{' '}
                  <strong className="text-amber-700">+{currentTotalPoints}đ</strong>) • Tổng điểm tuần:{' '}
                  <strong className="text-blue-900">{classRecord.totalScore ?? 0}đ</strong>
                </span>
                <span className="text-slate-500">Không cộng trùng, không ảnh hưởng điểm trừ</span>
              </div>
            </>
          )}

          {modalTab === 'history' && (
            <div className="space-y-3">
              {logsLoading ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-500 font-semibold">
                  <Loader2 size={16} className="animate-spin text-blue-600" />
                  <span>Đang tải lịch sử chỉnh sửa...</span>
                </div>
              ) : logs.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400 italic bg-slate-50 rounded-2xl border border-slate-200">
                  Chưa có lịch sử cập nhật điểm thưởng phong trào cho lớp {classRecord.className} trong Tuần {classRecord.weekNumber}.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {logs.map(log => (
                    <div
                      key={log.id}
                      className="p-3.5 rounded-xl bg-white border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase ${
                              log.action === 'create'
                                ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                : log.action === 'update'
                                ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                : 'bg-rose-100 text-rose-800 border border-rose-200'
                            }`}
                          >
                            {log.action === 'create'
                              ? 'Thêm mới'
                              : log.action === 'update'
                              ? 'Chỉnh sửa'
                              : 'Xóa'}
                          </span>
                          <span className="font-bold text-slate-900">{log.activityName}</span>
                        </div>
                        <p className="text-slate-600">{log.summary}</p>
                      </div>
                      <div className="text-left sm:text-right shrink-0 text-[11px] text-slate-500">
                        <div className="font-bold text-slate-700">{log.performedByName}</div>
                        <div>{formatDateTimeVN(log.timestamp)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* FOOTER */}
        <div className="shrink-0 px-5 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl text-xs cursor-pointer transition-colors"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
};

export default MovementBonusModal;
