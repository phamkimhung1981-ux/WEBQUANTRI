import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  School,
  UserCheck,
  Users,
  Search,
  Check,
  Save,
  AlertCircle,
  History,
  ShieldCheck,
  ChevronDown,
  ChevronUp
} from 'lucide-react';
import { ClassInfo, HomeroomClassEditLog } from '../../types/homeroom';
import { Teacher } from '../../types';
import { homeroomService } from '../../services/homeroomService';

interface EditClassInfoModalProps {
  isOpen: boolean;
  onClose: () => void;
  targetClass: ClassInfo | null;
  schoolYear: string;
  currentHomeroomTeacherName: string;
  currentDisplayedStudentCount: number;
  rosterStudentCount: number;
  teachers: Teacher[];
  onSave: (payload: {
    classId: string;
    homeroomTeacherId: string;
    homeroomTeacherName: string;
    totalStudents: number;
    note?: string;
  }) => Promise<void>;
}

export default function EditClassInfoModal({
  isOpen,
  onClose,
  targetClass,
  schoolYear,
  currentHomeroomTeacherName,
  currentDisplayedStudentCount,
  rosterStudentCount,
  teachers,
  onSave
}: EditClassInfoModalProps) {
  const [selectedTeacherId, setSelectedTeacherId] = useState('');
  const [selectedTeacherName, setSelectedTeacherName] = useState('');
  const [totalStudentsInput, setTotalStudentsInput] = useState<string>('0');
  const [noteInput, setNoteInput] = useState('');

  const [isTeacherPickerOpen, setIsTeacherPickerOpen] = useState(false);
  const [teacherSearch, setTeacherSearch] = useState('');

  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const [auditLogs, setAuditLogs] = useState<HomeroomClassEditLog[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // Sync form fields whenever modal opens for a class
  useEffect(() => {
    if (!isOpen || !targetClass) return;

    const initialTeacherName =
      currentHomeroomTeacherName && currentHomeroomTeacherName !== 'Chưa phân công'
        ? currentHomeroomTeacherName
        : targetClass.homeroomTeacherName || '';

    let initialTeacherId = targetClass.homeroomTeacherId || '';
    if (!initialTeacherId && initialTeacherName) {
      const matched = teachers.find(
        t => t.name.trim().toLowerCase() === initialTeacherName.trim().toLowerCase()
      );
      if (matched) initialTeacherId = matched.id;
    }

    setSelectedTeacherId(initialTeacherId);
    setSelectedTeacherName(initialTeacherName);
    setTotalStudentsInput(String(currentDisplayedStudentCount));
    setNoteInput('');
    setTeacherSearch('');
    setIsTeacherPickerOpen(false);
    setErrorMsg('');
    setShowHistory(false);

    let cancelled = false;
    setLoadingHistory(true);
    homeroomService
      .getClassEditHistory(targetClass.id)
      .then(logs => {
        if (!cancelled) setAuditLogs(logs);
      })
      .catch(() => {
        if (!cancelled) setAuditLogs([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, targetClass, currentHomeroomTeacherName, currentDisplayedStudentCount, teachers]);

  const sortedTeachers = useMemo(() => {
    return [...teachers]
      .filter(t => t.status !== 'Đã nghỉ việc')
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'vi-VN'));
  }, [teachers]);

  const filteredTeachers = useMemo(() => {
    const q = teacherSearch.trim().toLowerCase();
    if (!q) return sortedTeachers;
    return sortedTeachers.filter(
      t =>
        (t.name || '').toLowerCase().includes(q) ||
        (t.code || '').toLowerCase().includes(q) ||
        (t.subject || '').toLowerCase().includes(q) ||
        (t.departmentName || '').toLowerCase().includes(q)
    );
  }, [sortedTeachers, teacherSearch]);

  if (!isOpen || !targetClass) return null;

  const handleSelectTeacher = (teacher: Teacher) => {
    setSelectedTeacherId(teacher.id);
    setSelectedTeacherName(teacher.name);
    setIsTeacherPickerOpen(false);
    setTeacherSearch('');
  };

  const handleClearTeacher = () => {
    setSelectedTeacherId('');
    setSelectedTeacherName('');
    setIsTeacherPickerOpen(false);
    setTeacherSearch('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const trimmedCount = totalStudentsInput.trim();
    if (trimmedCount === '') {
      setErrorMsg('Vui lòng nhập sĩ số học sinh của lớp.');
      return;
    }

    const parsedCount = Number(trimmedCount);
    if (!Number.isFinite(parsedCount) || parsedCount < 0 || !Number.isInteger(parsedCount)) {
      setErrorMsg('Sĩ số học sinh phải là số nguyên không âm (0 trở lên).');
      return;
    }

    if (parsedCount > 200) {
      setErrorMsg('Sĩ số học sinh vượt quá giới hạn hợp lệ (tối đa 200 học sinh/lớp).');
      return;
    }

    try {
      setIsSaving(true);
      await onSave({
        classId: targetClass.id,
        homeroomTeacherId: selectedTeacherId,
        homeroomTeacherName: selectedTeacherName.trim(),
        totalStudents: parsedCount,
        note: noteInput.trim() || undefined
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Không thể lưu thay đổi thông tin lớp. Vui lòng thử lại.');
    } finally {
      setIsSaving(false);
    }
  };

  const formatTimestamp = (iso: string) => {
    try {
      const d = new Date(iso);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const mo = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${hh}:${mm} ${dd}/${mo}/${yyyy}`;
    } catch {
      return iso;
    }
  };

  return (
    <div
      className="fixed inset-0 z-[1150] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-class-info-modal-title"
    >
      <form
        onSubmit={handleSubmit}
        className="bg-white rounded-3xl max-w-xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150"
      >
        {/* Fixed Header */}
        <div className="shrink-0 px-6 py-4 bg-gradient-to-r from-[#123B78] to-[#1457D9] text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2.5 bg-white/15 rounded-xl border border-white/20 shrink-0">
              <School size={20} className="text-blue-100" />
            </div>
            <div className="min-w-0">
              <h3 id="edit-class-info-modal-title" className="text-sm sm:text-base font-black uppercase tracking-wide truncate">
                SỬA THÔNG TIN LỚP
              </h3>
              <p className="text-[11px] text-blue-100 truncate">
                Lớp {targetClass.name} • Khối {targetClass.grade} • Năm học {targetClass.schoolYear || schoolYear}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="p-1.5 rounded-full hover:bg-white/15 text-blue-100 hover:text-white transition-colors shrink-0 disabled:opacity-50"
            aria-label="Đóng cửa sổ"
          >
            <X size={20} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto custom-scrollbar p-6 space-y-5 text-xs">
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 flex items-start gap-2 font-semibold">
              <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Field 1: Lớp (Read-only) */}
          <div className="space-y-1.5">
            <label className="block font-bold text-slate-700 uppercase tracking-wide text-[11px]">
              Lớp
            </label>
            <div className="px-4 py-2.5 bg-slate-100 border border-slate-200 rounded-xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="px-2.5 py-0.5 bg-blue-600 text-white font-black rounded-lg text-sm">
                  {targetClass.name}
                </span>
                <span className="text-slate-600 font-semibold">
                  Khối {targetClass.grade} • Năm học {targetClass.schoolYear || schoolYear}
                </span>
              </div>
              <span className="text-[11px] font-semibold text-emerald-700 flex items-center gap-1 shrink-0">
                <ShieldCheck size={14} /> Giữ nguyên dữ liệu lớp
              </span>
            </div>
            <p className="text-[11px] text-slate-500">
              Cập nhật trực tiếp trên lớp hiện tại; toàn bộ hồ sơ học sinh, điểm rèn luyện, vi phạm và đánh giá được bảo toàn nguyên vẹn.
            </p>
          </div>

          {/* Field 2: Giáo viên chủ nhiệm (CBGVNV Selector) */}
          <div className="space-y-1.5">
            <label className="block font-bold text-slate-700 uppercase tracking-wide text-[11px]">
              Giáo viên chủ nhiệm
            </label>

            <div className="border border-slate-300 rounded-xl overflow-hidden bg-white focus-within:ring-2 focus-within:ring-blue-500 focus-within:border-blue-500">
              <button
                type="button"
                onClick={() => setIsTeacherPickerOpen(prev => !prev)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <UserCheck size={16} className={selectedTeacherName ? 'text-blue-600 shrink-0' : 'text-slate-400 shrink-0'} />
                  <span className={`font-bold truncate ${selectedTeacherName ? 'text-slate-900 text-sm' : 'text-slate-400'}`}>
                    {selectedTeacherName || 'Chưa phân công giáo viên chủ nhiệm'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {selectedTeacherName && (
                    <span className="text-[10px] px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 font-bold border border-blue-200">
                      CBGVNV
                    </span>
                  )}
                  {isTeacherPickerOpen ? (
                    <ChevronUp size={16} className="text-slate-500" />
                  ) : (
                    <ChevronDown size={16} className="text-slate-500" />
                  )}
                </div>
              </button>

              {isTeacherPickerOpen && (
                <div className="border-t border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
                  <div className="relative">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={teacherSearch}
                      onChange={e => setTeacherSearch(e.target.value)}
                      placeholder="Tìm giáo viên theo họ tên, mã CBGV, môn..."
                      className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs outline-none focus:ring-2 focus:ring-blue-500"
                      autoFocus
                    />
                  </div>

                  <div className="max-h-48 overflow-y-auto custom-scrollbar divide-y divide-slate-100 bg-white rounded-lg border border-slate-200">
                    <button
                      type="button"
                      onClick={handleClearTeacher}
                      className={`w-full px-3 py-2 text-left flex items-center justify-between hover:bg-slate-50 transition-colors cursor-pointer ${
                        !selectedTeacherName ? 'bg-blue-50/60 text-blue-800 font-bold' : 'text-slate-500'
                      }`}
                    >
                      <span>— Chưa phân công GVCN —</span>
                      {!selectedTeacherName && <Check size={14} className="text-blue-600" />}
                    </button>

                    {filteredTeachers.length === 0 ? (
                      <div className="p-3 text-center text-slate-400 italic">
                        Không tìm thấy cán bộ, giáo viên phù hợp
                      </div>
                    ) : (
                      filteredTeachers.map(t => {
                        const isSelected =
                          (selectedTeacherId && t.id === selectedTeacherId) ||
                          (selectedTeacherName && t.name.trim().toLowerCase() === selectedTeacherName.trim().toLowerCase());
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => handleSelectTeacher(t)}
                            className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 hover:bg-blue-50 transition-colors cursor-pointer ${
                              isSelected ? 'bg-blue-50 text-blue-900' : 'text-slate-800'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="font-bold truncate">{t.name}</div>
                              <div className="text-[11px] text-slate-500 truncate">
                                {[t.code, t.subject, t.departmentName].filter(Boolean).join(' • ')}
                              </div>
                            </div>
                            {isSelected && <Check size={15} className="text-blue-600 shrink-0" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Field 3: Sĩ số học sinh */}
          <div className="space-y-1.5">
            <label
              htmlFor="edit-class-total-students"
              className="block font-bold text-slate-700 uppercase tracking-wide text-[11px]"
            >
              Sĩ số học sinh
            </label>
            <div className="relative">
              <Users size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                id="edit-class-total-students"
                type="number"
                min={0}
                max={200}
                step={1}
                value={totalStudentsInput}
                onChange={e => setTotalStudentsInput(e.target.value)}
                className="w-full pl-10 pr-24 py-2.5 bg-white border border-slate-300 rounded-xl font-bold text-slate-900 text-sm outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                placeholder="Nhập sĩ số thực tế..."
                required
              />
              <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-slate-500">
                học sinh
              </span>
            </div>
            <p className="text-[11px] text-slate-500 flex items-center justify-between gap-2">
              <span>Số học sinh hiện có trong danh sách nhập: <strong className="text-slate-700">{rosterStudentCount} học sinh</strong></span>
              {rosterStudentCount > 0 && Number(totalStudentsInput) !== rosterStudentCount && (
                <button
                  type="button"
                  onClick={() => setTotalStudentsInput(String(rosterStudentCount))}
                  className="text-blue-600 hover:text-blue-800 font-bold underline cursor-pointer"
                >
                  Lấy theo danh sách ({rosterStudentCount})
                </button>
              )}
            </p>
          </div>

          {/* Optional Note for Audit Trail */}
          <div className="space-y-1.5">
            <label
              htmlFor="edit-class-note"
              className="block font-bold text-slate-700 uppercase tracking-wide text-[11px]"
            >
              Ghi chú thay đổi (không bắt buộc)
            </label>
            <input
              id="edit-class-note"
              type="text"
              value={noteInput}
              onChange={e => setNoteInput(e.target.value)}
              maxLength={250}
              placeholder="Ví dụ: Điều chỉnh phân công GVCN hoặc cập nhật sĩ số đầu học kỳ..."
              className="w-full px-3.5 py-2 bg-white border border-slate-300 rounded-xl text-slate-800 outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Audit History Section */}
          <div className="border border-slate-200 rounded-2xl overflow-hidden bg-slate-50/60">
            <button
              type="button"
              onClick={() => setShowHistory(prev => !prev)}
              className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-slate-100/70 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 font-bold text-slate-700 text-[11px] uppercase tracking-wide">
                <History size={14} className="text-blue-600" />
                Lịch sử chỉnh sửa thông tin lớp ({auditLogs.length})
              </span>
              {showHistory ? (
                <ChevronUp size={15} className="text-slate-500" />
              ) : (
                <ChevronDown size={15} className="text-slate-500" />
              )}
            </button>

            {showHistory && (
              <div className="border-t border-slate-200 p-3 space-y-2 max-h-44 overflow-y-auto custom-scrollbar bg-white">
                {loadingHistory ? (
                  <p className="text-slate-400 italic text-center py-2">Đang tải lịch sử...</p>
                ) : auditLogs.length === 0 ? (
                  <p className="text-slate-400 italic text-center py-2">Chưa có lịch sử chỉnh sửa nào cho lớp này.</p>
                ) : (
                  auditLogs.map(log => (
                    <div key={log.id} className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-800">{log.performedByName}</span>
                        <span className="text-slate-500">{formatTimestamp(log.timestamp)}</span>
                      </div>
                      <div className="text-slate-600 space-y-0.5">
                        <div>
                          GVCN: <span className="line-through text-slate-400">{log.before.homeroomTeacherName || 'Chưa phân công'}</span> →{' '}
                          <strong className="text-blue-700">{log.after.homeroomTeacherName || 'Chưa phân công'}</strong>
                        </div>
                        <div>
                          Sĩ số: <span className="line-through text-slate-400">{log.before.totalStudents}</span> →{' '}
                          <strong className="text-emerald-700">{log.after.totalStudents} học sinh</strong>
                        </div>
                        {log.note && <div className="italic text-slate-500">Ghi chú: {log.note}</div>}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        {/* Fixed Footer */}
        <div className="shrink-0 px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
          >
            HỦY
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="px-5 py-2 bg-[#1457D9] hover:bg-[#123B78] text-white rounded-xl text-xs font-black shadow-md transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
          >
            <Save size={15} />
            <span>{isSaving ? 'ĐANG LƯU...' : 'LƯU THAY ĐỔI'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
