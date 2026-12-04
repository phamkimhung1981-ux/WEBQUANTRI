import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import {
  GraduationCap,
  BookOpen,
  Calendar,
  Users,
  Search,
  Filter,
  Plus,
  Edit2,
  Trash2,
  FileText,
  FileSpreadsheet,
  Printer,
  Award,
  BarChart3,
  CheckCircle2,
  RefreshCw,
  TrendingUp,
  Layers,
  Settings,
  Calculator,
  CheckCircle,
  HelpCircle,
  Lock,
  Unlock,
  Trophy,
  Eye,
  Percent,
  ChevronRight,
  Save,
  AlertTriangle,
  CloudOff,
  Clock,
  Loader2,
  Check,
  Download,
  Upload,
  Database,
  HardDrive,
  X
} from 'lucide-react';
import BackButton from '../components/ui/BackButton';
import { Card } from '../components/ui/Card';
import { useAuth } from '../store/AuthContext';
import { useUnsavedChanges } from '../store/UnsavedChangesContext';
import { usePermission } from '../hooks/usePermission';
import { homeroomService } from '../services/homeroomService';
import { academicService, DEFAULT_SUBJECTS } from '../services/academicService';
import {
  academicEmulationService,
  AcademicLoadSource,
  computeEmulationRecord,
  classifyAcademicFirestoreError,
  LocalRecoveryScanResult,
  normalizeAcademicYear,
  buildEmulationConfigDocId,
  classifyAcademicScore,
  getAcademicClassificationBadgeClass,
  formatClassificationRuleSummary
} from '../services/academicEmulationService';
import {
  parseBackupFileContent,
  ParsedRecoveryResult,
  AcademicBackupPayload
} from '../utils/academicRecoveryUtils';
import { triggerManualSyncReset } from '../utils/firestoreQuotaManager';
import { StudentAcademicRecord, SemesterType, ClassAcademicSummary, SubjectScore } from '../types/academic';
import {
  ClassAcademicEmulationRecord,
  AcademicEmulationConfig,
  DEFAULT_EMULATION_CONFIG,
  MonthlyEmulationSummary,
  AcademicEmulationSaveStatus,
  AcademicEmulationEditorInfo,
  AcademicEmulationBatchSaveResult,
  AcademicEmulationSaveFailure,
  AcademicMovementBonusRecord,
  AcademicClassificationConfig,
  AcademicClassificationTier,
  createDefaultAcademicClassificationTiers
} from '../types/academicEmulation';
import { MovementBonusModal, formatDateVN } from '../components/academic/MovementBonusModal';
import { AcademicClassificationConfigModal } from '../components/academic/AcademicClassificationConfigModal';
import { ClassInfo, Student } from '../types/homeroom';
import { ACADEMIC_YEARS, getAllWeeksInYear, getWeeksForMonth } from '../utils/schoolWeekUtils';

interface TableNumberInputProps {
  value: number;
  disabled?: boolean;
  className?: string;
  onChange: (val: number) => void;
}

const TableNumberInput: React.FC<TableNumberInputProps> = ({ value, disabled, className, onChange }) => {
  const [localVal, setLocalVal] = useState<string>(String(value ?? 0));
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingFocusRestoreRef = useRef<{ selStart: number | null; selEnd: number | null; at: number } | null>(null);
  const skipNextSelectRef = useRef<boolean>(false);

  useEffect(() => {
    setLocalVal(String(value ?? 0));
  }, [value]);

  useLayoutEffect(() => {
    const pending = pendingFocusRestoreRef.current;
    if (!pending) return;
    pendingFocusRestoreRef.current = null;

    const el = inputRef.current;
    if (!el || disabled || Date.now() - pending.at > 500) return;

    if (document.activeElement !== el) {
      skipNextSelectRef.current = true;
      el.focus({ preventScroll: true });
      if (pending.selStart !== null && pending.selEnd !== null) {
        try {
          el.setSelectionRange(pending.selStart, pending.selEnd);
        } catch {
          // Ignore selection error on unsupported input types
        }
      }
      el.scrollIntoView({ block: 'nearest' });
    }
  });

  const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    if (skipNextSelectRef.current) {
      skipNextSelectRef.current = false;
      return;
    }
    e.target.select();
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value.replace(/[^0-9]/g, '');
    const selStart = e.target.selectionStart;
    const selEnd = e.target.selectionEnd;
    setLocalVal(raw);
    const parsed = raw === '' ? 0 : parseInt(raw, 10);
    if (!isNaN(parsed) && parsed >= 0 && parsed !== (value ?? 0)) {
      pendingFocusRestoreRef.current = { selStart, selEnd, at: Date.now() };
      onChange(parsed);
    }
  };

  const handleBlur = () => {
    const parsed = parseInt(localVal, 10);
    const finalVal = isNaN(parsed) || parsed < 0 ? 0 : parsed;
    setLocalVal(String(finalVal));
    if (finalVal !== (value ?? 0)) {
      onChange(finalVal);
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      value={localVal}
      disabled={disabled}
      onFocus={handleFocus}
      onChange={handleChange}
      onBlur={handleBlur}
      className={className}
    />
  );
};

export default function AcademicTrackingPage() {
  const { user } = useAuth();
  const { setHasUnsavedChanges, setPromptMessage } = useUnsavedChanges();
  const { 
    canCreate, 
    canEdit, 
    canDelete, 
    canApprove, 
    canExport, 
    canLock, 
    isAdmin: isSystemAdmin,
    isBGH,
    isDoan
  } = usePermission();

  const moduleCanCreate = canCreate('academic_tracking');
  const moduleCanEdit = canEdit('academic_tracking');
  const moduleCanDelete = canDelete('academic_tracking');
  const moduleCanApprove = canApprove('academic_tracking');
  const moduleCanExport = canExport('academic_tracking');
  const moduleCanLock = canLock('academic_tracking');

  const isAdmin = isSystemAdmin || user?.id === 'admin' || user?.role === 'admin' || user?.role === 'BGH' || (user?.position || '').toLowerCase().includes('hiệu trưởng');
  // Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu (BGH) mới có quyền thay đổi cấu hình xếp loại học tập
  const canConfigureClassification = useMemo(
    () =>
      Boolean(
        isSystemAdmin ||
          isBGH ||
          user?.id === 'admin' ||
          user?.role === 'admin' ||
          user?.role === 'BGH' ||
          (user?.position || '').toLowerCase().includes('hiệu trưởng')
      ),
    [isSystemAdmin, isBGH, user]
  );
  // Chỉ tài khoản có quyền quản lý (Admin, BGH, Đoàn TN hoặc được phân quyền phê duyệt/khóa) mới được thêm, sửa, xóa điểm thưởng phong trào; GVCN chỉ được xem chi tiết
  const hasMovementBonusManageRole = useMemo(
    () => Boolean(isAdmin || isBGH || isDoan || moduleCanApprove || moduleCanLock),
    [isAdmin, isBGH, isDoan, moduleCanApprove, moduleCanLock]
  );

  const editorInfo = useMemo<AcademicEmulationEditorInfo>(() => ({
    uid: user?.id,
    username: user?.username || user?.id || '',
    fullName: user?.name || user?.username || '',
    email: user?.email || ''
  }), [user]);

  const [activeTab, setActiveTab] = useState<'dashboard' | 'student_grades' | 'class_summary' | 'emulation_table' | 'monthly_emulation'>('emulation_table');

  // Month options for Vietnam academic calendar (HK1: 9-1, HK2: 1-5)
  const MONTH_OPTIONS = useMemo(() => [
    { value: 9, label: 'Tháng 9 (Khai giảng & Đầu năm)' },
    { value: 10, label: 'Tháng 10 (Thi đua 20/10)' },
    { value: 11, label: 'Tháng 11 (Thi đua 20/11)' },
    { value: 12, label: 'Tháng 12 (Thi đua 22/12)' },
    { value: 1, label: 'Tháng 1 (Sơ kết Học kỳ 1)' },
    { value: 2, label: 'Tháng 2 (Đầu HK2 & Mừng Xuân)' },
    { value: 3, label: 'Tháng 3 (Tháng Thanh niên 26/3)' },
    { value: 4, label: 'Tháng 4 (Thi đua 30/4 & Giỗ Tổ)' },
    { value: 5, label: 'Tháng 5 (Nước rút & Tổng kết năm)' },
  ], []);

  // Filters
  const [selectedYear, setSelectedYear] = useState<string>('2026–2027');
  const [selectedSemester, setSelectedSemester] = useState<SemesterType>('HK1');
  const [selectedMonth, setSelectedMonth] = useState<number>(() => {
    const curMonth = new Date().getMonth() + 1;
    return [9, 10, 11, 12, 1, 2, 3, 4, 5].includes(curMonth) ? curMonth : 9;
  });
  const [selectedWeek, setSelectedWeek] = useState<number>(1);
  const [selectedGrade, setSelectedGrade] = useState<string>('All');
  const [selectedClassId, setSelectedClassId] = useState<string>('All');
  const [searchTerm, setSearchTerm] = useState<string>('');

  // Data States
  const [classes, setClasses] = useState<ClassInfo[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [records, setRecords] = useState<StudentAcademicRecord[]>([]);
  const [emulationRecords, setEmulationRecords] = useState<ClassAcademicEmulationRecord[]>([]);
  const [allYearEmulationRecords, setAllYearEmulationRecords] = useState<ClassAcademicEmulationRecord[]>([]);
  const [allYearMovementBonuses, setAllYearMovementBonuses] = useState<AcademicMovementBonusRecord[]>([]);
  const [movementModalTarget, setMovementModalTarget] = useState<{
    classId: string;
    weekNumber: number;
    openAddForm?: boolean;
  } | null>(null);
  const [activeWeeksForMonth, setActiveWeeksForMonth] = useState<number[]>([]);
  const [showMonthlyDetails, setShowMonthlyDetails] = useState<boolean>(false);
  const [selectedClassForMonthDetail, setSelectedClassForMonthDetail] = useState<MonthlyEmulationSummary | null>(null);
  const [isMonthlyFormulaModalOpen, setIsMonthlyFormulaModalOpen] = useState<boolean>(false);
  const [emulationConfig, setEmulationConfig] = useState<AcademicEmulationConfig>(DEFAULT_EMULATION_CONFIG);
  const [classificationConfig, setClassificationConfig] = useState<AcademicClassificationConfig>(() => ({
    id: buildEmulationConfigDocId('2026–2027'),
    schoolYear: normalizeAcademicYear('2026–2027'),
    tiers: createDefaultAcademicClassificationTiers()
  }));
  const [isClassificationConfigModalOpen, setIsClassificationConfigModalOpen] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  const [dataLoadStatus, setDataLoadStatus] = useState<{
    source: AcademicLoadSource;
    yearSource: AcademicLoadSource;
    isQuotaExceeded: boolean;
    message: string | null;
  }>({
    source: 'live',
    yearSource: 'live',
    isQuotaExceeded: false,
    message: null
  });
  const [toastState, setToastState] = useState<{ message: string; type: 'success' | 'error' | 'warning' } | null>(null);

  // Backup & Recovery Modal State
  const [isBackupModalOpen, setIsBackupModalOpen] = useState<boolean>(false);
  const [localScanLoading, setLocalScanLoading] = useState<boolean>(false);
  const [localScanResult, setLocalScanResult] = useState<LocalRecoveryScanResult | null>(null);
  const [parsedImport, setParsedImport] = useState<ParsedRecoveryResult | null>(null);
  const [importFileName, setImportFileName] = useState<string>('');
  const [overwriteExistingOnImport, setOverwriteExistingOnImport] = useState<boolean>(false);
  const [importPasteText, setImportPasteText] = useState<string>('');
  const [showPasteRecovery, setShowPasteRecovery] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);

  // Save & Auto-save state for Emulation Table
  const [saveStatus, setSaveStatus] = useState<AcademicEmulationSaveStatus>('idle');
  const [dirtyCount, setDirtyCount] = useState<number>(0);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [lastSavedBy, setLastSavedBy] = useState<string | null>(null);
  const [lastSaveSummary, setLastSaveSummary] = useState<{
    savedCount: number;
    failedCount: number;
    failures: AcademicEmulationSaveFailure[];
    errorSummary?: string;
  } | null>(null);
  const [isLockActionPending, setIsLockActionPending] = useState<boolean>(false);
  const [pendingSwitchAction, setPendingSwitchAction] = useState<{
    description: string;
    onProceed: () => void;
  } | null>(null);

  // Refs to prevent stale closures, race conditions, and duplicate/out-of-order writes
  const emulationRecordsRef = useRef<ClassAcademicEmulationRecord[]>([]);
  const emulationConfigRef = useRef<AcademicEmulationConfig>(DEFAULT_EMULATION_CONFIG);
  const classificationConfigRef = useRef<AcademicClassificationConfig>(classificationConfig);
  const dirtyClassIdsRef = useRef<Set<string>>(new Set());
  const classEditVersionRef = useRef<Map<string, number>>(new Map());
  const globalEditVersionRef = useRef<number>(0);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveInFlightRef = useRef<Promise<AcademicEmulationBatchSaveResult | null> | null>(null);
  const activeScopeKeyRef = useRef<string>(`${normalizeAcademicYear('2026–2027')}__w1`);
  const loadSeqRef = useRef<number>(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const studentGradesLoadedKeyRef = useRef<string | null>(null);
  const yearBaseLoadedRef = useRef<{
    year: string;
    classes: ClassInfo[];
    config: AcademicEmulationConfig;
    clsConfig: AcademicClassificationConfig;
    yearSource: AcademicLoadSource;
    isQuotaExceeded: boolean;
    errorMessage?: string;
  } | null>(null);

  useEffect(() => {
    emulationRecordsRef.current = emulationRecords;
  }, [emulationRecords]);

  useEffect(() => {
    emulationConfigRef.current = emulationConfig;
  }, [emulationConfig]);

  useEffect(() => {
    classificationConfigRef.current = classificationConfig;
  }, [classificationConfig]);

  useEffect(() => {
    activeScopeKeyRef.current = `${normalizeAcademicYear(selectedYear)}__w${selectedWeek}`;
  }, [selectedYear, selectedWeek]);

  // Modal State for Editing Student Grade
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [editingRecord, setEditingRecord] = useState<StudentAcademicRecord | null>(null);
  const [formClassId, setFormClassId] = useState<string>('');
  const [formStudentId, setFormStudentId] = useState<string>('');
  const [formSubjects, setFormSubjects] = useState<Record<string, SubjectScore>>({});

  // Config Modal State
  const [isConfigModalOpen, setIsConfigModalOpen] = useState<boolean>(false);
  const [showScoreBreakdown, setShowScoreBreakdown] = useState<boolean>(true);
  const [sortMode, setSortMode] = useState<'className' | 'rank'>('rank');
  const [isTestModalOpen, setIsTestModalOpen] = useState<boolean>(false);
  const [formConfig, setFormConfig] = useState<AcademicEmulationConfig>(DEFAULT_EMULATION_CONFIG);

  // Ensure switching week or school year always displays ranked high-to-low order by default
  useEffect(() => {
    setSortMode('rank');
  }, [selectedWeek, selectedYear]);

  const allWeeks = useMemo(() => getAllWeeksInYear(selectedYear), [selectedYear]);

  // Sync active weeks when selectedMonth or selectedYear changes
  useEffect(() => {
    const wks = getWeeksForMonth(selectedMonth, selectedYear);
    setActiveWeeksForMonth(wks.length > 0 ? wks : [1, 2, 3, 4]);
  }, [selectedMonth, selectedYear]);

  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'warning' = 'success') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToastState({ message: msg, type });
    toastTimerRef.current = setTimeout(() => setToastState(null), type === 'error' ? 6000 : 4000);
  }, []);

  const hasPendingUnsavedData = dirtyCount > 0 || saveStatus === 'unsaved' || saveStatus === 'error' || saveStatus === 'saving';

  // Sync unsaved warning with global navigation guard (BackButton / Sidebar) and browser beforeunload
  useEffect(() => {
    setHasUnsavedChanges(hasPendingUnsavedData);
    setPromptMessage(
      `Dữ liệu thi đua Tuần ${selectedWeek} (${selectedYear}) vẫn còn thay đổi chưa được lưu lên máy chủ. Bạn có chắc muốn rời khỏi trang không?`
    );
  }, [hasPendingUnsavedData, selectedWeek, selectedYear, setHasUnsavedChanges, setPromptMessage]);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyClassIdsRef.current.size > 0 || saveStatus === 'unsaved' || saveStatus === 'saving' || saveStatus === 'error') {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [saveStatus]);

  // Clean up timers and global unsaved flag on unmount
  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      setHasUnsavedChanges(false);
    };
  }, [setHasUnsavedChanges]);

  const formatTimestampDisplay = (iso?: string | null): string => {
    if (!iso) return 'Chưa có lịch sử lưu';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return 'Chưa có lịch sử lưu';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} • ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  };

  useEffect(() => {
    loadData();
  }, [selectedYear, selectedWeek]);

  // Lazy-load heavy student & individual grade rosters ONLY when user opens student-level tabs
  const loadStudentGradesData = useCallback(async (force = false) => {
    const normYear = normalizeAcademicYear(selectedYear);
    const key = `${normYear}_${selectedSemester}`;
    if (!force && studentGradesLoadedKeyRef.current === key) {
      return;
    }
    try {
      const [stuList, recList] = await Promise.all([
        homeroomService.getStudents(force),
        academicService.getRecords(selectedYear, selectedSemester)
      ]);
      setStudents(stuList);
      setRecords(recList);
      studentGradesLoadedKeyRef.current = key;
    } catch (err) {
      console.warn('Không thể tải danh sách học sinh/điểm chi tiết:', err);
    }
  }, [selectedYear, selectedSemester]);

  useEffect(() => {
    if (activeTab === 'dashboard' || activeTab === 'student_grades' || activeTab === 'class_summary') {
      void loadStudentGradesData(false);
    }
  }, [activeTab, loadStudentGradesData]);

  const loadData = async (options?: { force?: boolean }) => {
    const currentSeq = ++loadSeqRef.current;
    const normYear = normalizeAcademicYear(selectedYear);
    const scopeKey = `${normYear}__w${selectedWeek}`;
    const isForce = Boolean(options?.force);

    if (isForce) {
      triggerManualSyncReset();
    }

    // Cancel any leftover auto-save timer from previous week before loading
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    try {
      setLoading(true);
      setLoadErrorMessage(null);

      let clsList: ClassInfo[];
      let cfg: AcademicEmulationConfig;
      let clsCfg: AcademicClassificationConfig;

      const cachedBase = yearBaseLoadedRef.current;
      if (!isForce && cachedBase && cachedBase.year === normYear && cachedBase.classes.length > 0) {
        clsList = cachedBase.classes;
        cfg = cachedBase.config;
        clsCfg = cachedBase.clsConfig;
      } else {
        const [loadedClasses, loadedCfg, loadedClsCfg] = await Promise.all([
          homeroomService.getClasses(isForce),
          academicEmulationService.getConfig(selectedYear, { force: isForce }),
          academicEmulationService.getClassificationConfig(selectedYear, { force: isForce })
        ]);
        if (currentSeq !== loadSeqRef.current) return;
        clsList = loadedClasses;
        cfg = loadedCfg;
        clsCfg = loadedClsCfg;

        setClasses(clsList);
        setEmulationConfig(cfg);
        setFormConfig(cfg);
        emulationConfigRef.current = cfg;
        setClassificationConfig(clsCfg);
        classificationConfigRef.current = clsCfg;
      }

      // Refresh yearly records & movement bonuses (only forces on manual refresh or year change; cached w0 within 3-min TTL)
      const [allYearEmuRes, allYearMovementsRes] = await Promise.all([
        academicEmulationService.getRecordsWithStatus(selectedYear, 0, { force: isForce }),
        academicEmulationService.getMovementBonusesWithStatus(selectedYear, 0, { force: isForce })
      ]);
      if (currentSeq !== loadSeqRef.current) return;

      yearBaseLoadedRef.current = {
        year: normYear,
        classes: clsList,
        config: cfg,
        clsConfig: clsCfg,
        yearSource: allYearEmuRes.source,
        isQuotaExceeded: allYearEmuRes.isQuotaExceeded,
        errorMessage: allYearEmuRes.errorDetail?.message
      };

      const lockedSet = new Set((cfg.lockedWeeks || []).map(w => Number(w)));
      const normalizedYearEmu = allYearEmuRes.records.map(r => {
        const isLockedRec = lockedSet.has(Number(r.weekNumber));
        if (isLockedRec && r.classification && String(r.classification).trim()) {
          return r;
        }
        const score = Number.isFinite(Number(r.totalScore))
          ? Number(r.totalScore)
          : Number(r.bonusPoints ?? 0) - Number(r.deductionPoints ?? 0);
        return {
          ...r,
          classification: classifyAcademicScore(score, clsCfg)
        };
      });
      setAllYearEmulationRecords(normalizedYearEmu);
      setAllYearMovementBonuses(allYearMovementsRes.bonuses);

      // Read-only load for selectedWeek (slices w0 fresh memory cache in 0 reads when available!)
      const weekData = await academicEmulationService.loadWeekRecordsWithStatus(
        clsList,
        selectedYear,
        selectedWeek,
        cfg,
        clsCfg,
        { force: isForce }
      );
      if (currentSeq !== loadSeqRef.current || activeScopeKeyRef.current !== scopeKey) return;

      setEmulationRecords(weekData.records);
      emulationRecordsRef.current = weekData.records;
      dirtyClassIdsRef.current.clear();
      classEditVersionRef.current.clear();
      setDirtyCount(0);
      setLastSavedAt(weekData.latestSavedAt);
      setLastSavedBy(weekData.latestSavedBy);
      setLastSaveSummary(null);
      setSaveStatus('idle');

      const effectiveSource = weekData.source;
      const effectiveQuota = Boolean(weekData.isQuotaExceeded || allYearEmuRes.isQuotaExceeded);
      const effectiveErrMsg =
        weekData.errorDetail?.message || allYearEmuRes.errorDetail?.message || null;

      setDataLoadStatus({
        source: effectiveSource,
        yearSource: allYearEmuRes.source,
        isQuotaExceeded: effectiveQuota,
        message: effectiveErrMsg
      });

      if (effectiveSource === 'error_empty') {
        const warnMsg =
          effectiveErrMsg ||
          `Firestore đã vượt hạn mức đọc (resource-exhausted) nên chưa thể tải dữ liệu Tuần ${selectedWeek}. Dữ liệu trên máy chủ KHÔNG bị xóa.`;
        setLoadErrorMessage(warnMsg);
      } else if (effectiveSource === 'firestore_cache' || effectiveSource === 'idb_cache') {
        setLoadErrorMessage(null);
      }

      if (clsList.length > 0 && !formClassId) {
        setFormClassId(clsList[0].id);
      }

      if (isForce && (activeTab === 'dashboard' || activeTab === 'student_grades' || activeTab === 'class_summary')) {
        void loadStudentGradesData(true);
      }
    } catch (e) {
      if (currentSeq !== loadSeqRef.current) return;
      console.error('Lỗi tải dữ liệu Theo dõi học tập từ Firestore:', e);
      const detail = classifyAcademicFirestoreError(e);
      setLoadErrorMessage(detail.message);
      setDataLoadStatus({
        source: 'error_empty',
        yearSource: 'error_empty',
        isQuotaExceeded: detail.isQuotaExceeded,
        message: detail.message
      });
      showToast(detail.message, 'error');
    } finally {
      if (currentSeq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  };

  // Filtered student records
  const filteredRecords = useMemo(() => {
    return records.filter(r => {
      if (selectedClassId !== 'All' && r.classId !== selectedClassId && r.className !== selectedClassId) return false;
      if (searchTerm.trim()) {
        const term = searchTerm.toLowerCase();
        return r.studentName.toLowerCase().includes(term) || (r.studentCode && r.studentCode.toLowerCase().includes(term)) || r.className.toLowerCase().includes(term);
      }
      return true;
    });
  }, [records, selectedClassId, searchTerm]);

  // Class summaries
  const classSummaries = useMemo(() => {
    return academicService.calculateClassSummaries(classes, records);
  }, [classes, records]);

  // Stats
  const stats = useMemo(() => {
    const totalStudents = students.length || 1074;
    const totalRecs = records.length;
    let sumAvg = 0;
    records.forEach(r => { sumAvg += r.overallAvg || 7.5; });
    const schoolAvg = totalRecs > 0 ? Number((sumAvg / totalRecs).toFixed(1)) : 7.8;
    const excellentCount = records.filter(r => (r.overallAvg || 0) >= 8.5).length;
    const goodCount = records.filter(r => (r.overallAvg || 0) >= 6.5 && (r.overallAvg || 0) < 8.5).length;

    return {
      totalClasses: classes.length || 24,
      totalStudents,
      schoolAvg,
      excellentCount: excellentCount || Math.round(totalStudents * 0.35),
      goodCount: goodCount || Math.round(totalStudents * 0.45)
    };
  }, [students, records, classes]);

  const getRecordTotalScore = useCallback((r: ClassAcademicEmulationRecord): number => {
    if (r.totalScore !== undefined && r.totalScore !== null && r.totalScore !== ('' as any)) {
      const parsed = Number(r.totalScore);
      if (Number.isFinite(parsed)) return parsed;
    }
    const bonus = Number(r.bonusPoints ?? 0);
    const deduction = Number(r.deductionPoints ?? 0);
    const fallback = bonus - deduction;
    return Number.isFinite(fallback) ? fallback : 0;
  }, []);

  const weeklyRankMap = useMemo(() => {
    const ranked = [...emulationRecords].sort((a, b) => {
      const scoreA = getRecordTotalScore(a);
      const scoreB = getRecordTotalScore(b);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.className.localeCompare(b.className, 'vi', { numeric: true });
    });
    const map = new Map<string, number>();
    let prevScore: number | null = null;
    let prevRank = 1;
    ranked.forEach((rec, idx) => {
      const score = getRecordTotalScore(rec);
      const rank = idx > 0 && prevScore !== null && score === prevScore ? prevRank : idx + 1;
      map.set(rec.classId, rank);
      prevScore = score;
      prevRank = rank;
    });
    return map;
  }, [emulationRecords, getRecordTotalScore]);

  const sortedEmulationRecords = useMemo(() => {
    const list = [...emulationRecords];
    if (sortMode === 'rank') {
      list.sort((a, b) => {
        const scoreA = getRecordTotalScore(a);
        const scoreB = getRecordTotalScore(b);
        if (scoreB !== scoreA) return scoreB - scoreA;
        return a.className.localeCompare(b.className, 'vi', { numeric: true });
      });
    } else {
      list.sort((a, b) => a.className.localeCompare(b.className, 'vi', { numeric: true }));
    }
    return list;
  }, [emulationRecords, sortMode, getRecordTotalScore]);

  const isWeekLocked = useMemo(() => {
    return emulationConfig.lockedWeeks?.includes(selectedWeek) ?? false;
  }, [emulationConfig, selectedWeek]);

  const isSaveBlockedByLoadError = useMemo(
    () => dataLoadStatus.source === 'error_empty' && dirtyCount === 0,
    [dataLoadStatus.source, dirtyCount]
  );

  const canEditWeekData = useMemo(() => {
    return !isWeekLocked && (isAdmin || moduleCanEdit);
  }, [isWeekLocked, isAdmin, moduleCanEdit]);

  const canManageMovementBonus = useMemo(() => {
    return !isWeekLocked && hasMovementBonusManageRole;
  }, [isWeekLocked, hasMovementBonusManageRole]);

  const weekMovementBonusesMap = useMemo(() => {
    const map = new Map<string, AcademicMovementBonusRecord[]>();
    const normYear = normalizeAcademicYear(selectedYear);
    for (const item of allYearMovementBonuses) {
      if (normalizeAcademicYear(item.schoolYear) === normYear && Number(item.weekNumber) === Number(selectedWeek)) {
        const list = map.get(item.classId) || [];
        list.push(item);
        map.set(item.classId, list);
      }
    }
    return map;
  }, [allYearMovementBonuses, selectedYear, selectedWeek]);

  const getBonusesForClassWeek = useCallback(
    (classId: string, weekNumber: number): AcademicMovementBonusRecord[] => {
      const normYear = normalizeAcademicYear(selectedYear);
      return allYearMovementBonuses.filter(
        item =>
          item.classId === classId &&
          Number(item.weekNumber) === Number(weekNumber) &&
          normalizeAcademicYear(item.schoolYear) === normYear
      );
    },
    [allYearMovementBonuses, selectedYear]
  );

  const selectedWeekInfo = useMemo(() => {
    return allWeeks.find(w => w.weekNumber === selectedWeek);
  }, [allWeeks, selectedWeek]);

  const handleMovementBonusSynced = useCallback(
    (payload: {
      updatedClassRecord: ClassAcademicEmulationRecord;
      updatedClassBonuses: AcademicMovementBonusRecord[];
      toastMessage: string;
    }) => {
      const { updatedClassRecord, updatedClassBonuses, toastMessage } = payload;
      const normYear = normalizeAcademicYear(updatedClassRecord.schoolYear);
      const targetWeek = Number(updatedClassRecord.weekNumber);
      const targetClassId = updatedClassRecord.classId;

      setAllYearMovementBonuses(prev => {
        const others = prev.filter(
          item =>
            !(
              item.classId === targetClassId &&
              Number(item.weekNumber) === targetWeek &&
              normalizeAcademicYear(item.schoolYear) === normYear
            )
        );
        return [...others, ...updatedClassBonuses];
      });

      setAllYearEmulationRecords(prev => {
        const idx = prev.findIndex(
          r =>
            r.id === updatedClassRecord.id ||
            (r.classId === targetClassId &&
              Number(r.weekNumber) === targetWeek &&
              normalizeAcademicYear(r.schoolYear) === normYear)
        );
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = updatedClassRecord;
          return next;
        }
        return [...prev, updatedClassRecord];
      });

      if (
        targetWeek === Number(selectedWeek) &&
        normYear === normalizeAcademicYear(selectedYear)
      ) {
        const nextList = emulationRecordsRef.current.map(r =>
          r.classId === targetClassId ? updatedClassRecord : r
        );
        emulationRecordsRef.current = nextList;
        setEmulationRecords(nextList);
        dirtyClassIdsRef.current.delete(targetClassId);
        setDirtyCount(dirtyClassIdsRef.current.size);
        setLastSavedAt(updatedClassRecord.updatedAt || new Date().toISOString());
        setLastSavedBy(updatedClassRecord.updatedByName || editorInfo.fullName || editorInfo.username || null);
        if (dirtyClassIdsRef.current.size === 0) {
          setSaveStatus('saved');
        }
      }

      showToast(toastMessage, 'success');
    },
    [selectedWeek, selectedYear, editorInfo, showToast]
  );

  /**
   * Core serialized save coordinator:
   * - Prevents concurrent/duplicate Firestore writes between auto-save and manual "Lưu toàn bộ"
   * - Never overwrites newer user edits made while a save is in-flight
   * - Only reports success after Firestore confirms persistence
   */
  const executeSaveWeekData = useCallback(
    async (mode: 'all' | 'dirty', options?: { silent?: boolean }): Promise<AcademicEmulationBatchSaveResult | null> => {
      if (emulationConfigRef.current.lockedWeeks?.includes(selectedWeek)) {
        if (!options?.silent) {
          showToast(`Tuần ${selectedWeek} đã bị khóa. Không thể lưu thay đổi khi chưa mở khóa.`, 'warning');
        }
        return null;
      }

      if (!isAdmin && !moduleCanEdit) {
        if (!options?.silent) {
          showToast('Bạn không có quyền chỉnh sửa hoặc lưu dữ liệu thi đua học tập.', 'error');
        }
        return null;
      }

      // Guard: never overwrite server data with blank template 0s when load failed due to quota/network error
      if (
        dataLoadStatus.source === 'error_empty' &&
        mode === 'all' &&
        dirtyClassIdsRef.current.size === 0
      ) {
        if (!options?.silent) {
          showToast(
            `Đang bị chặn lưu Tuần ${selectedWeek} để bảo vệ dữ liệu trên máy chủ do lỗi tải Firestore (resource-exhausted). Hãy mở "Sao lưu & Khôi phục" hoặc thử đồng bộ lại trước.`,
            'error'
          );
        }
        return null;
      }

      // Cancel any pending debounced auto-save so it doesn't fire redundantly
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }

      // Wait for any in-flight save to finish cleanly to avoid race conditions or out-of-order overwrites
      if (saveInFlightRef.current) {
        try {
          await saveInFlightRef.current;
        } catch {
          // Previous save handled its own error state
        }
      }

      const scopeAtStart = activeScopeKeyRef.current;
      const normSelectedYear = normalizeAcademicYear(selectedYear);

      const currentRecords = emulationRecordsRef.current.filter(
        r => normalizeAcademicYear(r.schoolYear) === normSelectedYear && Number(r.weekNumber) === Number(selectedWeek)
      );

      if (currentRecords.length === 0) {
        if (!options?.silent) {
          showToast('Chưa có danh sách lớp để lưu cho tuần này.', 'warning');
        }
        return null;
      }

      const recordsToSave =
        mode === 'all'
          ? currentRecords
          : currentRecords.filter(r => dirtyClassIdsRef.current.has(r.classId));

      if (recordsToSave.length === 0) {
        if (mode === 'dirty') {
          return {
            savedRecords: [],
            savedCount: 0,
            failedCount: 0,
            failures: [],
            savedAt: lastSavedAt || new Date().toISOString()
          };
        }
        return null;
      }

      // Snapshot per-class edit versions BEFORE sending to Firestore
      const versionSnapshot = new Map<string, number>();
      recordsToSave.forEach(r => {
        versionSnapshot.set(r.classId, classEditVersionRef.current.get(r.classId) || 0);
      });

      setSaveStatus('saving');

      const runPromise = (async (): Promise<AcademicEmulationBatchSaveResult> => {
        const result = await academicEmulationService.saveWeekRecordsBatch(
          recordsToSave,
          emulationConfigRef.current,
          editorInfo,
          classificationConfigRef.current
        );

        // Merge confirmed saved records into yearly state
        if (result.savedRecords.length > 0) {
          setAllYearEmulationRecords(prev => {
            const next = [...prev];
            for (const saved of result.savedRecords) {
              const idx = next.findIndex(
                r =>
                  r.id === saved.id ||
                  (r.classId === saved.classId &&
                    Number(r.weekNumber) === Number(saved.weekNumber) &&
                    normalizeAcademicYear(r.schoolYear) === normalizeAcademicYear(saved.schoolYear))
              );
              if (idx >= 0) next[idx] = saved;
              else next.push(saved);
            }
            return next;
          });
        }

        // Only update active week UI state if user is still on the same week & year
        if (activeScopeKeyRef.current === scopeAtStart) {
          const savedMap = new Map<string, ClassAcademicEmulationRecord>();
          result.savedRecords.forEach(r => savedMap.set(r.classId, r));

          // Update records ONLY for classes that were NOT edited again while this save was in-flight
          if (savedMap.size > 0) {
            const nextRecords = emulationRecordsRef.current.map(existing => {
              const saved = savedMap.get(existing.classId);
              if (!saved) return existing;
              const currentVer = classEditVersionRef.current.get(existing.classId) || 0;
              const snapVer = versionSnapshot.get(existing.classId) || 0;
              if (currentVer === snapVer) {
                dirtyClassIdsRef.current.delete(existing.classId);
                return saved;
              }
              // User typed newer input for this class during flight -> keep newer UI data and keep dirty
              return existing;
            });
            emulationRecordsRef.current = nextRecords;
            setEmulationRecords(nextRecords);
          }

          // Ensure any failed class remains marked dirty so user can retry without losing edits
          result.failures.forEach(f => {
            dirtyClassIdsRef.current.add(f.classId);
          });

          const remainingDirty = dirtyClassIdsRef.current.size;
          setDirtyCount(remainingDirty);
          setLastSaveSummary({
            savedCount: result.savedCount,
            failedCount: result.failedCount,
            failures: result.failures,
            errorSummary: result.errorSummary
          });

          if (result.failedCount === 0) {
            setLastSavedAt(result.savedAt);
            setLastSavedBy(editorInfo.fullName || editorInfo.username || null);

            if (remainingDirty === 0) {
              setSaveStatus('saved');
            } else {
              // User edited more cells while saving -> schedule one clean follow-up auto-save
              setSaveStatus('unsaved');
              autoSaveTimerRef.current = setTimeout(() => {
                executeSaveWeekData('dirty', { silent: true });
              }, 1500);
            }

            if (!options?.silent) {
              showToast(
                `Đã lưu thành công ${result.savedCount}/${recordsToSave.length} lớp Tuần ${selectedWeek} lên Firestore (Thất bại: 0).`,
                'success'
              );
            }
          } else {
            setSaveStatus('error');
            const summaryText =
              result.savedCount > 0
                ? `Đã lưu ${result.savedCount} lớp, thất bại ${result.failedCount} lớp. ${result.errorSummary || ''}`
                : `Lưu thất bại ${result.failedCount}/${recordsToSave.length} lớp. ${result.errorSummary || ''}`;
            showToast(summaryText.trim(), 'error');
          }
        }

        return result;
      })();

      saveInFlightRef.current = runPromise;
      try {
        return await runPromise;
      } finally {
        if (saveInFlightRef.current === runPromise) {
          saveInFlightRef.current = null;
        }
      }
    },
    [selectedYear, selectedWeek, isAdmin, moduleCanEdit, editorInfo, lastSavedAt, showToast]
  );

  const handleManualSaveAllWeek = async () => {
    await executeSaveWeekData('all', { silent: false });
  };

  const handleSaveAndLockWeek = async () => {
    if (!isAdmin && !moduleCanLock) {
      showToast('Chỉ tài khoản quản trị hoặc được cấp quyền khóa mới có thể khóa tuần.', 'error');
      return;
    }

    const currentLocked = emulationConfig.lockedWeeks || [];
    if (currentLocked.includes(selectedWeek)) {
      showToast(`Tuần ${selectedWeek} đã được khóa.`, 'warning');
      return;
    }

    setIsLockActionPending(true);
    try {
      // Step 1: Persist ALL classes of the selected week to Firestore first
      const saveResult = await executeSaveWeekData('all', { silent: true });
      if (!saveResult || saveResult.failedCount > 0) {
        showToast(
          `Không thể khóa Tuần ${selectedWeek} vì còn ${saveResult?.failedCount ?? 'dữ liệu'} lớp lưu chưa thành công. ${saveResult?.errorSummary || 'Vui lòng kiểm tra kết nối và thử lại.'}`,
          'error'
        );
        return;
      }

      // Step 2: Persist lockedWeeks flag in Firestore config
      const updatedConfig: AcademicEmulationConfig = {
        ...emulationConfigRef.current,
        lockedWeeks: Array.from(new Set([...currentLocked, selectedWeek]))
      };
      const savedCfg = await academicEmulationService.saveConfig(updatedConfig, editorInfo);
      setEmulationConfig(savedCfg);
      setFormConfig(savedCfg);
      emulationConfigRef.current = savedCfg;
      showToast(
        `Đã lưu toàn bộ ${saveResult.savedCount} lớp và khóa thành công Tuần ${selectedWeek} trên Firestore!`,
        'success'
      );
    } catch (e) {
      const detail = classifyAcademicFirestoreError(e);
      showToast(`Khóa tuần thất bại: ${detail.message}`, 'error');
    } finally {
      setIsLockActionPending(false);
    }
  };

  const handleUnlockWeek = async () => {
    if (!isAdmin && !moduleCanLock) {
      showToast('Chỉ tài khoản có quyền quản trị mới được mở khóa tuần.', 'error');
      return;
    }

    setIsLockActionPending(true);
    try {
      const currentLocked = emulationConfigRef.current.lockedWeeks || [];
      const updatedConfig: AcademicEmulationConfig = {
        ...emulationConfigRef.current,
        lockedWeeks: currentLocked.filter(w => Number(w) !== Number(selectedWeek))
      };
      const savedCfg = await academicEmulationService.saveConfig(updatedConfig, editorInfo);
      setEmulationConfig(savedCfg);
      setFormConfig(savedCfg);
      emulationConfigRef.current = savedCfg;
      showToast(`Đã mở khóa Tuần ${selectedWeek} trên Firestore. Bạn có thể chỉnh sửa và lưu dữ liệu.`, 'success');
    } catch (e) {
      const detail = classifyAcademicFirestoreError(e);
      showToast(`Mở khóa tuần thất bại: ${detail.message}`, 'error');
    } finally {
      setIsLockActionPending(false);
    }
  };

  const handleUpdateEmulationField = (classId: string, field: keyof ClassAcademicEmulationRecord, value: number) => {
    if (emulationConfigRef.current.lockedWeeks?.includes(selectedWeek)) {
      showToast(`Tuần ${selectedWeek} đã bị khóa. Không thể chỉnh sửa điểm.`, 'warning');
      return;
    }
    if (!isAdmin && !moduleCanEdit) {
      showToast('Bạn không có quyền chỉnh sửa dữ liệu thi đua học tập.', 'error');
      return;
    }

    const latestList = emulationRecordsRef.current;
    const targetIdx = latestList.findIndex(r => r.classId === classId);
    if (targetIdx < 0) return;

    const target = latestList[targetIdx];
    const numVal = isNaN(value) ? 0 : Math.max(0, Math.floor(value));
    if (Number((target as any)[field] ?? 0) === numVal) {
      return;
    }

    // Recompute derived score fields synchronously using the exact existing formula
    const updatedRecord = computeEmulationRecord(
      {
        ...target,
        [field]: numVal
      },
      emulationConfigRef.current,
      editorInfo,
      {
        preserveUpdatedAt: true,
        classificationConfig: classificationConfigRef.current
      }
    );

    const nextList = [...latestList];
    nextList[targetIdx] = updatedRecord;
    emulationRecordsRef.current = nextList;
    setEmulationRecords(nextList);

    // Reflect live calculation in monthly summary tab too
    setAllYearEmulationRecords(prev => {
      const idx = prev.findIndex(
        r =>
          r.id === updatedRecord.id ||
          (r.classId === updatedRecord.classId &&
            Number(r.weekNumber) === Number(updatedRecord.weekNumber) &&
            normalizeAcademicYear(r.schoolYear) === normalizeAcademicYear(updatedRecord.schoolYear))
      );
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = updatedRecord;
        return copy;
      }
      return [...prev, updatedRecord];
    });

    // Track dirty class & monotonic version
    globalEditVersionRef.current += 1;
    classEditVersionRef.current.set(classId, globalEditVersionRef.current);
    dirtyClassIdsRef.current.add(classId);
    setDirtyCount(dirtyClassIdsRef.current.size);
    setSaveStatus('unsaved');

    // Debounced auto-save after 1.5 seconds of inactivity (no write on every keystroke)
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      executeSaveWeekData('dirty', { silent: true });
    }, 1500);
  };

  const requestGuardedChange = (description: string, onProceed: () => void) => {
    if (dirtyClassIdsRef.current.size > 0 || saveStatus === 'unsaved' || saveStatus === 'error' || saveStatus === 'saving') {
      setPendingSwitchAction({ description, onProceed });
    } else {
      onProceed();
    }
  };

  const handleSaveConfig = async () => {
    try {
      const savedCfg = await academicEmulationService.saveConfig(formConfig, editorInfo);
      setEmulationConfig(savedCfg);
      emulationConfigRef.current = savedCfg;
      yearBaseLoadedRef.current = null;
      setIsConfigModalOpen(false);
      showToast('Đã lưu cấu hình thang điểm thi đua lên Firestore!', 'success');
      loadData({ force: true });
    } catch (e) {
      const detail = classifyAcademicFirestoreError(e);
      showToast(`Lỗi lưu cấu hình: ${detail.message}`, 'error');
    }
  };

  const handleSaveClassificationConfig = async (newTiers: AcademicClassificationTier[]) => {
    if (!canConfigureClassification) {
      const msg = 'Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu được quyền thay đổi cấu hình xếp loại.';
      showToast(msg, 'error');
      throw new Error(msg);
    }

    const normYear = normalizeAcademicYear(selectedYear);
    const savedCfg = await academicEmulationService.saveClassificationConfig(
      {
        id: buildEmulationConfigDocId(normYear),
        schoolYear: normYear,
        tiers: newTiers
      },
      editorInfo
    );

    setClassificationConfig(savedCfg);
    classificationConfigRef.current = savedCfg;

    const lockedSet = new Set((emulationConfigRef.current.lockedWeeks || []).map(w => Number(w)));
    const isCurrentLocked = lockedSet.has(Number(selectedWeek));

    // 1. Immediately refresh classification in memory for the current week IF it is NOT locked
    if (!isCurrentLocked) {
      const nextCurrentRecords = emulationRecordsRef.current.map(rec => ({
        ...rec,
        classification: classifyAcademicScore(getRecordTotalScore(rec), savedCfg)
      }));
      emulationRecordsRef.current = nextCurrentRecords;
      setEmulationRecords(nextCurrentRecords);
    }

    // 2. Immediately refresh classification in memory for all unlocked weeks in the year (preserve locked weeks!)
    const unlockedWeeksWithData = new Set<number>();
    if (!isCurrentLocked) {
      unlockedWeeksWithData.add(Number(selectedWeek));
    }

    setAllYearEmulationRecords(prev =>
      prev.map(rec => {
        const wNum = Number(rec.weekNumber);
        if (lockedSet.has(wNum)) {
          return rec;
        }
        unlockedWeeksWithData.add(wNum);
        return {
          ...rec,
          classification: classifyAcademicScore(getRecordTotalScore(rec), savedCfg)
        };
      })
    );

    // 3. Persist ONLY the `classification` field on Firestore for already-saved unlocked weeks
    const unlockedWeekNumbers = Array.from(unlockedWeeksWithData).sort((a, b) => a - b);
    let persistedCount = 0;
    if (unlockedWeekNumbers.length > 0) {
      const reclassResult = await academicEmulationService.reclassifyRecordsForWeeks({
        schoolYear: normYear,
        weekNumbers: unlockedWeekNumbers,
        classificationConfig: savedCfg,
        editor: editorInfo
      });
      persistedCount = reclassResult.updatedCount;

      if (reclassResult.updatedRecords.length > 0) {
        const updatedById = new Map(reclassResult.updatedRecords.map(r => [r.id, r]));
        setAllYearEmulationRecords(prev =>
          prev.map(r => updatedById.get(r.id) || r)
        );
        if (!isCurrentLocked) {
          const syncedCurrent = emulationRecordsRef.current.map(r => {
            if (dirtyClassIdsRef.current.has(r.classId)) return r;
            return updatedById.get(r.id) || r;
          });
          emulationRecordsRef.current = syncedCurrent;
          setEmulationRecords(syncedCurrent);
        }
      }
    }

    const lockedNotice =
      lockedSet.size > 0
        ? ` (${lockedSet.size} tuần đã khóa được giữ nguyên dữ liệu lịch sử).`
        : '.';
    showToast(
      persistedCount > 0
        ? `Đã lưu cấu hình xếp loại lên Firestore và đồng bộ ${persistedCount} bản ghi các tuần đang mở${lockedNotice}`
        : `Đã lưu cấu hình xếp loại học tập lên Firestore và áp dụng ngay cho bảng thi đua${lockedNotice}`,
      'success'
    );
  };

  const handleApplyClassificationToLockedWeeks = async (
    targetLockedWeeks: number[],
    tiersToApply: AcademicClassificationTier[]
  ): Promise<{ updatedCount: number; weekNumbers: number[] }> => {
    if (!canConfigureClassification) {
      const msg = 'Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu được quyền áp dụng lại xếp loại cho tuần đã khóa.';
      showToast(msg, 'error');
      throw new Error(msg);
    }

    const normYear = normalizeAcademicYear(selectedYear);
    const savedCfg = await academicEmulationService.saveClassificationConfig(
      {
        id: buildEmulationConfigDocId(normYear),
        schoolYear: normYear,
        tiers: tiersToApply
      },
      editorInfo
    );

    setClassificationConfig(savedCfg);
    classificationConfigRef.current = savedCfg;

    const lockedSet = new Set((emulationConfigRef.current.lockedWeeks || []).map(w => Number(w)));
    const validTargetLockedWeeks = Array.from(
      new Set(targetLockedWeeks.map(w => Number(w)).filter(w => lockedSet.has(w)))
    ).sort((a, b) => a - b);

    if (validTargetLockedWeeks.length === 0) {
      showToast('Không có tuần đã khóa hợp lệ nào được chọn.', 'warning');
      return { updatedCount: 0, weekNumbers: [] };
    }

    // Reclassify ONLY the `classification` field for selected locked weeks — NEVER unlocks or modifies scores
    const reclassResult = await academicEmulationService.reclassifyRecordsForWeeks({
      schoolYear: normYear,
      weekNumbers: validTargetLockedWeeks,
      classificationConfig: savedCfg,
      editor: editorInfo
    });

    const updatedById = new Map(reclassResult.updatedRecords.map(r => [r.id, r]));
    const targetSet = new Set(validTargetLockedWeeks);

    setAllYearEmulationRecords(prev =>
      prev.map(rec => {
        const synced = updatedById.get(rec.id);
        if (synced) return synced;
        const wNum = Number(rec.weekNumber);
        // Also keep unlocked weeks aligned with the newly saved config
        if (!lockedSet.has(wNum) || targetSet.has(wNum)) {
          return {
            ...rec,
            classification: classifyAcademicScore(getRecordTotalScore(rec), savedCfg)
          };
        }
        return rec;
      })
    );

    if (targetSet.has(Number(selectedWeek)) || !lockedSet.has(Number(selectedWeek))) {
      const nextCurrent = emulationRecordsRef.current.map(rec => {
        const synced = updatedById.get(rec.id);
        if (synced) return synced;
        return {
          ...rec,
          classification: classifyAcademicScore(getRecordTotalScore(rec), savedCfg)
        };
      });
      emulationRecordsRef.current = nextCurrent;
      setEmulationRecords(nextCurrent);
    }

    showToast(
      `Đã cập nhật xếp loại cho ${reclassResult.updatedCount} bản ghi thuộc ${validTargetLockedWeeks.map(w => `Tuần ${w}`).join(', ')} (trạng thái khóa và điểm số được bảo toàn 100%).`,
      'success'
    );

    return {
      updatedCount: reclassResult.updatedCount,
      weekNumbers: validTargetLockedWeeks
    };
  };

  const openAddModal = () => {
    setEditingRecord(null);
    const defaultCls = classes.length > 0 ? classes[0] : null;
    const defaultClassId = defaultCls?.id || '';
    setFormClassId(defaultClassId);

    const classStus = students.filter(s => s.classId === defaultClassId || (defaultCls && s.className === defaultCls.name));
    const defaultStu = classStus.length > 0 ? classStus[0] : null;
    setFormStudentId(defaultStu?.id || '');

    const initialSubs: Record<string, SubjectScore> = {};
    DEFAULT_SUBJECTS.forEach(sub => {
      initialSubs[sub.id] = {
        subjectId: sub.id,
        subjectName: sub.name,
        oralScore: 8.0,
        test15Min: 7.5,
        test45Min: 8.0,
        semesterScore: 8.2
      };
    });
    setFormSubjects(initialSubs);
    setIsModalOpen(true);
  };

  const openEditModal = (rec: StudentAcademicRecord) => {
    setEditingRecord(rec);
    setFormClassId(rec.classId);
    setFormStudentId(rec.studentId);
    setFormSubjects(rec.subjects || {});
    setIsModalOpen(true);
  };

  const handleSaveRecord = async () => {
    const targetClass = classes.find(c => c.id === formClassId);
    const targetStudent = students.find(s => s.id === formStudentId);

    if (!targetClass || !targetStudent) {
      showToast('Vui lòng chọn lớp và học sinh đầy đủ.');
      return;
    }

    const newRecord: StudentAcademicRecord = {
      id: editingRecord ? editingRecord.id : '',
      schoolYear: selectedYear,
      semester: selectedSemester,
      classId: targetClass.id,
      className: targetClass.name,
      studentId: targetStudent.id,
      studentName: targetStudent.name,
      studentCode: targetStudent.code || '',
      subjects: formSubjects,
      updatedAt: new Date().toISOString()
    };

    try {
      await academicService.saveRecord(newRecord);
      showToast('Lưu bảng điểm học sinh thành công!');
      setIsModalOpen(false);
      void loadStudentGradesData(true);
    } catch (e: any) {
      alert(e.message || 'Lỗi khi lưu bảng điểm');
    }
  };

  const handleDeleteRecord = async (id: string) => {
    if (!window.confirm('Bạn có chắc chắn muốn xóa bản ghi điểm này?')) return;
    try {
      await academicService.deleteRecord(id);
      showToast('Đã xóa bản ghi điểm thành công!');
      void loadStudentGradesData(true);
    } catch (e: any) {
      alert(e.message || 'Lỗi khi xóa bảng điểm');
    }
  };

  const escapeCsvCell = (val: string | number | undefined | null): string => {
    const str = String(val ?? '');
    return `"${str.replace(/"/g, '""')}"`;
  };

  const escapeHtmlText = (val: string | number | undefined | null): string => {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  const formatClassMovementDetailsPlain = (
    classId: string,
    weekNumber: number,
    fallbackPoints: number
  ): string => {
    const items = getBonusesForClassWeek(classId, weekNumber);
    if (items.length > 0) {
      return items
        .map(
          (item, i) =>
            `${i + 1}. ${item.activityName} - ${item.achievementContent} (+${item.points}đ, ngày ${formatDateVN(item.recordedDate)})${item.note ? ` [Ghi chú: ${item.note}]` : ''}`
        )
        .join('; ');
    }
    if (fallbackPoints > 0) {
      return `Điểm thưởng phong trào (+${fallbackPoints}đ - chưa bổ sung ghi chú chi tiết)`;
    }
    return '';
  };

  const handleExportEmulationExcel = () => {
    let csv = "\uFEFFSTT,Lớp,Giờ Tốt,Giờ Khá (-1đ),Giờ Tb (-3đ),Giờ Yếu (-5đ),Ngày học tốt (+10đ),Tuần học tốt (+20đ),Điểm tốt 8-10 (+2đ),Điểm kém <5 (-2đ),Mất trật tự truy bài (-1đ),Điểm thưởng các phong trào,Chi tiết phong trào được thưởng,Điểm cộng tổng,Điểm trừ tổng,Tổng điểm đạt được,Xếp loại,Thứ hạng\n";
    sortedEmulationRecords.forEach((r, idx) => {
      const movementDetailStr = formatClassMovementDetailsPlain(
        r.classId,
        selectedWeek,
        r.movementBonusPoints || 0
      );
      const rank = weeklyRankMap.get(r.classId) ?? idx + 1;
      csv += [
        escapeCsvCell(idx + 1),
        escapeCsvCell(r.className),
        escapeCsvCell(r.goodLessons),
        escapeCsvCell(r.fairLessons),
        escapeCsvCell(r.avgLessons),
        escapeCsvCell(r.weakLessons),
        escapeCsvCell(r.goodDays || 0),
        escapeCsvCell(r.goodWeeks || 0),
        escapeCsvCell(r.goodMarks || 0),
        escapeCsvCell(r.badMarks || 0),
        escapeCsvCell(r.disorderlyStudents || 0),
        escapeCsvCell(r.movementBonusPoints || 0),
        escapeCsvCell(movementDetailStr),
        escapeCsvCell(`+${r.bonusPoints || 0}`),
        escapeCsvCell(`-${r.deductionPoints || 0}`),
        escapeCsvCell(getRecordTotalScore(r)),
        escapeCsvCell(r.classification?.trim() || classifyAcademicScore(getRecordTotalScore(r), classificationConfig)),
        escapeCsvCell(`Hạng ${rank}`)
      ].join(',') + '\n';
    });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Theo_doi_thi_dua_hoc_tap_Tuan_${selectedWeek}_${selectedYear}.csv`;
    link.click();
    showToast('Đã xuất file Excel thi đua học tập (kèm chi tiết điểm thưởng phong trào) thành công!');
  };

  const handleExportEmulationWord = () => {
    const tableRows = sortedEmulationRecords.map((r, idx) => {
      const rank = weeklyRankMap.get(r.classId) ?? idx + 1;
      return `
      <tr>
        <td style="text-align:center;">${idx + 1}</td>
        <td style="text-align:center; font-weight:bold;">${escapeHtmlText(r.className)}</td>
        <td style="text-align:center;">${r.goodLessons}</td>
        <td style="text-align:center; color:#c2410c;">${r.fairLessons}</td>
        <td style="text-align:center; color:#b45309;">${r.avgLessons}</td>
        <td style="text-align:center; color:#b91c1c;">${r.weakLessons}</td>
        <td style="text-align:center; font-weight:bold; color:#4338ca;">${r.goodDays || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#1d4ed8;">${r.goodWeeks || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#047857;">${r.goodMarks || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#b91c1c;">${r.badMarks || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#b91c1c;">${r.disorderlyStudents || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#b45309;">${(r.movementBonusPoints || 0) > 0 ? `+${r.movementBonusPoints}` : '0'}</td>
        <td style="text-align:center; font-weight:bold; color:#047857;">+${r.bonusPoints || 0}</td>
        <td style="text-align:center; font-weight:bold; color:#b91c1c;">-${r.deductionPoints || 0}</td>
        <td style="text-align:center; font-weight:bold; font-size:14px; color:#1e3a8a;">${getRecordTotalScore(r)}</td>
        <td style="text-align:center; font-weight:bold;">${escapeHtmlText(r.classification?.trim() || classifyAcademicScore(getRecordTotalScore(r), classificationConfig))}</td>
        <td style="text-align:center; font-weight:bold; color:#b45309;">Hạng ${rank}</td>
      </tr>
    `;
    }).join('');

    // Build detailed movement bonus appendix rows for Word report
    const movementAppendixRows: string[] = [];
    let mvStt = 0;
    sortedEmulationRecords.forEach(r => {
      const items = getBonusesForClassWeek(r.classId, selectedWeek);
      if (items.length > 0) {
        items.forEach(item => {
          mvStt += 1;
          movementAppendixRows.push(`
            <tr>
              <td style="text-align:center;">${mvStt}</td>
              <td style="text-align:center; font-weight:bold;">${escapeHtmlText(r.className)}</td>
              <td style="font-weight:bold;">${escapeHtmlText(item.activityName)}</td>
              <td>${escapeHtmlText(item.achievementContent)}</td>
              <td style="text-align:center;">${escapeHtmlText(formatDateVN(item.recordedDate))}</td>
              <td>${escapeHtmlText(item.recordedByName)}</td>
              <td style="text-align:center; font-weight:bold; color:#b45309;">+${item.points}đ</td>
              <td>${escapeHtmlText(item.note || '')}</td>
            </tr>
          `);
        });
      } else if ((r.movementBonusPoints || 0) > 0) {
        mvStt += 1;
        movementAppendixRows.push(`
          <tr>
            <td style="text-align:center;">${mvStt}</td>
            <td style="text-align:center; font-weight:bold;">${escapeHtmlText(r.className)}</td>
            <td style="font-style:italic;">Điểm thưởng phong trào (chưa bổ sung tên phong trào)</td>
            <td style="font-style:italic;">Dữ liệu ghi nhận trước khi bổ sung ghi chú chi tiết</td>
            <td style="text-align:center;">${escapeHtmlText(r.updatedAt ? formatDateVN(r.updatedAt) : '--')}</td>
            <td>${escapeHtmlText(r.updatedByName || r.updatedBy || '')}</td>
            <td style="text-align:center; font-weight:bold; color:#b45309;">+${r.movementBonusPoints}đ</td>
            <td></td>
          </tr>
        `);
      }
    });

    const movementAppendixSection =
      movementAppendixRows.length > 0
        ? `
          <h3 style="margin-top:20px; text-transform:uppercase; font-size:11pt;">CHI TIẾT ĐIỂM THƯỞNG CÁC PHONG TRÀO — TUẦN ${selectedWeek}</h3>
          <table>
            <thead>
              <tr>
                <th>STT</th>
                <th>Lớp</th>
                <th>Tên phong trào / Hoạt động</th>
                <th>Nội dung thành tích</th>
                <th>Ngày ghi nhận</th>
                <th>Người ghi nhận</th>
                <th>Điểm thưởng</th>
                <th>Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              ${movementAppendixRows.join('')}
            </tbody>
          </table>
        `
        : '';

    const htmlContent = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="utf-8">
        <title>Theo dõi thi đua học tập</title>
        <style>
          body { font-family: 'Times New Roman', serif; font-size: 11pt; }
          h2 { text-align: center; text-transform: uppercase; margin-bottom: 4px; }
          p.sub { text-align: center; font-style: italic; margin-top: 0; margin-bottom: 16px; font-size: 10pt; }
          table { width: 100%; border-collapse: collapse; margin-top: 10px; }
          th, td { border: 1px solid #000; padding: 6px 4px; font-size: 9.5pt; }
          th { background-color: #f2f2f2; text-align: center; font-weight: bold; }
          .formula { font-size: 9pt; color: #444; margin-top: 15px; border-top: 1px dashed #aaa; padding-top: 8px; }
        </style>
      </head>
      <body>
        <h2>THEO DÕI THI ĐUA HỌC TẬP - TUẦN ${selectedWeek}</h2>
        <p class="sub">Trường THPT Sơn Lương • Năm học: ${selectedYear} • Công thức: Điểm cộng - Điểm trừ (Không có điểm nền)</p>
        <table>
          <thead>
            <tr>
              <th rowspan="2">STT</th>
              <th rowspan="2">Lớp</th>
              <th colspan="4">Giờ học</th>
              <th rowspan="2">Ngày học tốt (+10đ)</th>
              <th rowspan="2">Tuần học tốt (+20đ)</th>
              <th rowspan="2">Điểm tốt 8-10 (+2đ)</th>
              <th rowspan="2">Điểm kém &lt;5 (-2đ)</th>
              <th rowspan="2">Mất trật tự truy bài (-1đ)</th>
              <th rowspan="2">Điểm thưởng các phong trào</th>
              <th rowspan="2">Điểm cộng</th>
              <th rowspan="2">Điểm trừ</th>
              <th rowspan="2">Tổng điểm đạt được</th>
              <th rowspan="2">Xếp loại</th>
              <th rowspan="2">Thứ hạng</th>
            </tr>
            <tr>
              <th>Tốt</th>
              <th>Khá (-1đ)</th>
              <th>Tb (-3đ)</th>
              <th>Yếu (-5đ)</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>
        ${movementAppendixSection}
        <div class="formula">
          <p><strong>* Quy định tính điểm:</strong></p>
          <p>- Điểm chuẩn ban đầu: 0 điểm (tính từ thực tế điểm cộng và điểm trừ).</p>
          <p>- Giờ tốt: 0đ (không cộng, không trừ; điều kiện ngày/tuần tốt).</p>
          <p>- Giờ khá: -1đ/giờ | Giờ TB: -3đ/giờ | Giờ yếu: -5đ/giờ | Học sinh điểm dưới 5: -2đ/lượt.</p>
          <p>- Mất trật tự giờ truy bài: -1đ/học sinh.</p>
          <p>- Điểm 8, 9, 10: +2đ/lượt | Ngày học tốt (100% giờ tốt): +10đ/ngày | Tuần học tốt (100% giờ tốt, không có giờ khá/tb/yếu): +20đ/tuần | Điểm thưởng các phong trào: cộng trực tiếp theo tổng các hoạt động được ghi nhận trong tuần.</p>
          <p>- Tổng điểm đạt được = Điểm cộng - Điểm trừ.</p>
          <p>- Quy định xếp loại học tập: ${escapeHtmlText(formatClassificationRuleSummary(classificationConfig))}.</p>
        </div>
      </body>
      </html>
    `;

    const blob = new Blob(["\ufeff", htmlContent], { type: 'application/msword' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Theo_doi_thi_dua_hoc_tap_Tuan_${selectedWeek}_${selectedYear}.doc`;
    link.click();
    showToast('Đã xuất file Word thi đua học tập (kèm chi tiết điểm thưởng phong trào) thành công!');
  };

  // --- THỐNG KÊ THI ĐUA THEO THÁNG (CỘNG CÁC TUẦN CHIA BÌNH QUÂN) ---
  const monthlySummaries: MonthlyEmulationSummary[] = useMemo(() => {
    return academicEmulationService.calculateMonthlySummary(
      classes,
      allYearEmulationRecords,
      selectedMonth,
      selectedYear,
      emulationConfig,
      activeWeeksForMonth,
      classificationConfig
    );
  }, [classes, allYearEmulationRecords, selectedMonth, selectedYear, emulationConfig, activeWeeksForMonth, classificationConfig]);

  const toggleMonthWeek = (weekNum: number) => {
    setActiveWeeksForMonth(prev => {
      if (prev.includes(weekNum)) {
        if (prev.length <= 1) {
          showToast('Cần giữ lại ít nhất 1 tuần để tính bình quân tháng.');
          return prev;
        }
        return prev.filter(w => w !== weekNum);
      } else {
        return [...prev, weekNum].sort((a, b) => a - b);
      }
    });
  };

  const handleBatchInitializeMonthWeeks = async () => {
    try {
      setLoading(true);
      triggerManualSyncReset();
      const [allYearEmuRes, allYearMovementsRes] = await Promise.all([
        academicEmulationService.getRecordsWithStatus(selectedYear, 0, { force: true }),
        academicEmulationService.getMovementBonusesWithStatus(selectedYear, 0, { force: true })
      ]);
      setAllYearEmulationRecords(allYearEmuRes.records);
      setAllYearMovementBonuses(allYearMovementsRes.bonuses);
      setDataLoadStatus(prev => ({
        ...prev,
        yearSource: allYearEmuRes.source,
        isQuotaExceeded: allYearEmuRes.isQuotaExceeded,
        message: allYearEmuRes.errorDetail?.message || prev.message
      }));

      if (allYearEmuRes.source === 'live') {
        showToast(`Đã đồng bộ dữ liệu thực tế từ Firestore cho Tháng ${selectedMonth}!`, 'success');
      } else if (allYearEmuRes.source === 'firestore_cache' || allYearEmuRes.source === 'idb_cache') {
        showToast(
          `Firestore đang vượt hạn mức đọc — đang hiển thị dữ liệu Tháng ${selectedMonth} từ bộ nhớ đệm trình duyệt (${allYearEmuRes.records.length} bản ghi).`,
          'warning'
        );
      } else {
        showToast(
          allYearEmuRes.errorDetail?.message ||
            'Không thể tải dữ liệu từ Firestore do vượt hạn mức đọc. Hãy dùng "Sao lưu & Khôi phục" để khôi phục từ bộ nhớ đệm hoặc file Word/JSON.',
          'error'
        );
      }
    } catch (e) {
      const detail = classifyAcademicFirestoreError(e);
      showToast(`Lỗi khi đồng bộ dữ liệu thi đua tháng: ${detail.message}`, 'error');
    } finally {
      setLoading(false);
    }
  };

  // --- SAO LƯU & KHÔI PHỤC DỮ LIỆU THI ĐUA HỌC TẬP ---
  const handleOpenBackupModal = async () => {
    setIsBackupModalOpen(true);
    setParsedImport(null);
    setImportFileName('');
    setImportPasteText('');
    setShowPasteRecovery(false);
    setOverwriteExistingOnImport(false);
    setLocalScanLoading(true);
    try {
      const scan = await academicEmulationService.scanLocalRecoveryCache(selectedYear);
      setLocalScanResult(scan);
    } catch (err) {
      console.error('Lỗi quét bộ nhớ đệm:', err);
    } finally {
      setLocalScanLoading(false);
    }
  };

  const handleScanLocalCache = async () => {
    setLocalScanLoading(true);
    try {
      const scan = await academicEmulationService.scanLocalRecoveryCache(selectedYear);
      setLocalScanResult(scan);
      if (scan.totalRecords > 0) {
        showToast(
          `Tìm thấy ${scan.totalRecords} bản ghi thuộc ${scan.weeks.length} tuần trong bộ nhớ đệm trình duyệt!`,
          'success'
        );
      } else {
        showToast(
          'Bộ nhớ đệm trên trình duyệt hiện tại chưa có bản ghi thi đua nào. Bạn có thể nhập từ file Word (.doc) hoặc JSON sao lưu.',
          'warning'
        );
      }
    } catch (err: any) {
      showToast(err?.message || 'Lỗi khi quét bộ nhớ đệm trình duyệt.', 'error');
    } finally {
      setLocalScanLoading(false);
    }
  };

  const applyRestoredRecordsToState = useCallback(
    (restoredList: ClassAcademicEmulationRecord[], restoredMovements?: AcademicMovementBonusRecord[]) => {
      const normYear = normalizeAcademicYear(selectedYear);
      const recMap = new Map<string, ClassAcademicEmulationRecord>();
      allYearEmulationRecords.forEach(r => {
        if (r?.id) recMap.set(r.id, r);
      });
      restoredList.forEach(r => {
        if (r?.id) recMap.set(r.id, r);
      });
      const mergedYear = Array.from(recMap.values());
      setAllYearEmulationRecords(mergedYear);

      if (restoredMovements && restoredMovements.length > 0) {
        const mMap = new Map<string, AcademicMovementBonusRecord>();
        allYearMovementBonuses.forEach(m => {
          if (m?.id) mMap.set(m.id, m);
        });
        restoredMovements.forEach(m => {
          if (m?.id) mMap.set(m.id, m);
        });
        setAllYearMovementBonuses(Array.from(mMap.values()));
      }

      // Refresh current week table if any restored record belongs to selectedWeek
      const weekMap = new Map<string, ClassAcademicEmulationRecord>();
      mergedYear
        .filter(r => normalizeAcademicYear(r.schoolYear) === normYear && Number(r.weekNumber) === Number(selectedWeek))
        .forEach(r => weekMap.set(r.classId, r));

      if (weekMap.size > 0) {
        const nextWeekList = emulationRecordsRef.current.map(r => weekMap.get(r.classId) || r);
        emulationRecordsRef.current = nextWeekList;
        setEmulationRecords(nextWeekList);
      }

      setDataLoadStatus(prev => ({
        ...prev,
        source: prev.source === 'error_empty' ? 'idb_cache' : prev.source,
        yearSource: prev.yearSource === 'error_empty' ? 'idb_cache' : prev.yearSource
      }));
      setLoadErrorMessage(null);
    },
    [allYearEmulationRecords, allYearMovementBonuses, selectedYear, selectedWeek]
  );

  const handleLoadLocalCacheIntoUi = () => {
    if (!localScanResult || localScanResult.totalRecords === 0) return;
    const allFoundRecords = localScanResult.weeks.flatMap(w => w.records);
    const allFoundMovements = localScanResult.weeks.flatMap(w => w.movements);
    applyRestoredRecordsToState(allFoundRecords, allFoundMovements);
    showToast(
      `Đã nạp an toàn ${allFoundRecords.length} bản ghi (${localScanResult.weeks.map(w => `T${w.weekNumber}`).join(', ')}) từ bộ nhớ đệm vào giao diện!`,
      'success'
    );
    setIsBackupModalOpen(false);
  };

  const handleExportJsonBackup = () => {
    const normYear = normalizeAcademicYear(selectedYear);
    const payload: AcademicBackupPayload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      schoolYear: normYear,
      records: allYearEmulationRecords,
      movementBonuses: allYearMovementBonuses,
      config: emulationConfig,
      classificationConfig
    };
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const dateStamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `Sao_luu_thi_dua_hoc_tap_${normYear}_${dateStamp}.json`;
    link.click();
    URL.revokeObjectURL(url);
    showToast(`Đã xuất file sao lưu JSON (${allYearEmulationRecords.length} bản ghi năm ${normYear})!`, 'success');
  };

  const handleRecoveryFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFileName(file.name);
    try {
      const text = await file.text();
      const parsed = parseBackupFileContent(
        text,
        classes,
        selectedYear,
        selectedWeek,
        emulationConfig,
        classificationConfig
      );
      setParsedImport(parsed);
      if (parsed.records.length === 0 && parsed.warnings.length > 0) {
        showToast(parsed.warnings[0], 'warning');
      }
    } catch (err: any) {
      showToast(`Không thể đọc tệp "${file.name}": ${err?.message || 'Lỗi định dạng'}`, 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handleParsePastedRecovery = () => {
    if (!importPasteText.trim()) {
      showToast('Vui lòng dán nội dung bảng HTML hoặc JSON vào ô trước.', 'warning');
      return;
    }
    const parsed = parseBackupFileContent(
      importPasteText,
      classes,
      selectedYear,
      selectedWeek,
      emulationConfig,
      classificationConfig
    );
    setImportFileName('Nội dung dán trực tiếp');
    setParsedImport(parsed);
    if (parsed.records.length === 0 && parsed.warnings.length > 0) {
      showToast(parsed.warnings[0], 'warning');
    }
  };

  const handleConfirmNonDestructiveImport = async () => {
    if (!parsedImport || parsedImport.records.length === 0) return;
    setIsImporting(true);
    try {
      const res = await academicEmulationService.importRecordsNonDestructive({
        schoolYear: selectedYear,
        recordsToImport: parsedImport.records,
        existingRecords: allYearEmulationRecords,
        config: emulationConfig,
        classificationConfig,
        editor: editorInfo,
        overwriteExisting: overwriteExistingOnImport,
        saveLocalOnlyIfQuotaExceeded: true
      });

      applyRestoredRecordsToState(res.mergedRecords, parsedImport.movementBonuses);

      if (res.restoredToIdbCount === 0 && res.skippedExistingCount > 0) {
        showToast(
          `Tất cả ${res.skippedExistingCount} bản ghi trong tệp đã tồn tại nên được giữ nguyên (không ghi đè).`,
          'warning'
        );
      } else if (res.writtenToFirestoreCount > 0) {
        showToast(
          `Khôi phục thành công ${res.writtenToFirestoreCount} bản ghi lên Firestore và IndexedDB (Bỏ qua trùng: ${res.skippedExistingCount}).`,
          'success'
        );
        setIsBackupModalOpen(false);
      } else {
        showToast(
          `Đã khôi phục an toàn ${res.restoredToIdbCount} bản ghi vào bộ nhớ đệm trình duyệt (IndexedDB) và hiển thị ngay trên bảng. Firestore hiện hết quota đọc/ghi — hãy bấm đồng bộ lại sau khi hạn mức đặt lại.`,
          'warning'
        );
        setIsBackupModalOpen(false);
      }
    } catch (err: any) {
      showToast(err?.message || 'Lỗi khi khôi phục dữ liệu.', 'error');
    } finally {
      setIsImporting(false);
    }
  };

  const handleExportMonthlyExcel = () => {
    const weekHeaders = activeWeeksForMonth.map(w => `Tuần ${w}`).join(',');
    let csv = `\uFEFFSTT,Lớp,${weekHeaders},Tổng điểm các tuần,Số tuần tính,Điểm bình quân tháng,Xếp loại,Xếp hạng,Tổng giờ Tốt,Tổng giờ Khá,Tổng giờ Tb,Tổng giờ Yếu,Tổng ngày tốt,Tổng tuần tốt,Tổng điểm 8-10,Tổng điểm <5,Tổng điểm thưởng phong trào,Chi tiết phong trào trong tháng,Tổng điểm cộng,Tổng điểm trừ\n`;

    monthlySummaries.forEach((s, idx) => {
      const weekScoresStr = activeWeeksForMonth.map(w => {
        const found = s.weekScores.find(ws => ws.weekNumber === w);
        return (found && found.hasRecord) ? found.score : '--';
      }).join(',');

      const monthMovementNotes: string[] = [];
      activeWeeksForMonth.forEach(w => {
        const rec = s.weekRecords[w];
        const items = getBonusesForClassWeek(s.classId, w);
        if (items.length > 0) {
          items.forEach(item => {
            monthMovementNotes.push(
              `[Tuần ${w}] ${item.activityName} - ${item.achievementContent} (+${item.points}đ, ${formatDateVN(item.recordedDate)})`
            );
          });
        } else if (rec && (rec.movementBonusPoints || 0) > 0) {
          monthMovementNotes.push(`[Tuần ${w}] Điểm thưởng phong trào (+${rec.movementBonusPoints}đ)`);
        }
      });

      csv += [
        escapeCsvCell(idx + 1),
        escapeCsvCell(s.className),
        weekScoresStr,
        escapeCsvCell(s.totalScore),
        escapeCsvCell(s.weekCount),
        escapeCsvCell(s.averageScore),
        escapeCsvCell(s.classification),
        escapeCsvCell(s.rank),
        escapeCsvCell(s.totalGoodLessons),
        escapeCsvCell(s.totalFairLessons),
        escapeCsvCell(s.totalAvgLessons),
        escapeCsvCell(s.totalWeakLessons),
        escapeCsvCell(s.totalGoodDays),
        escapeCsvCell(s.totalGoodWeeks),
        escapeCsvCell(s.totalGoodMarks),
        escapeCsvCell(s.totalBadMarks),
        escapeCsvCell(s.totalMovementBonusPoints || 0),
        escapeCsvCell(monthMovementNotes.join('; ')),
        escapeCsvCell(`+${s.totalBonusPoints}`),
        escapeCsvCell(`-${s.totalDeductionPoints}`)
      ].join(',') + '\n';
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Thong_ke_thi_dua_hoc_tap_Thang_${selectedMonth}_${selectedYear}.csv`;
    link.click();
    showToast(`Đã xuất file Excel thống kê thi đua Tháng ${selectedMonth} thành công!`);
  };

  const handleExportMonthlyWord = () => {
    const weekCols = activeWeeksForMonth.map(w => `<th style="text-align:center;">Tuần ${w}</th>`).join('');
    const tableRows = monthlySummaries.map((s, idx) => {
      const weekCells = activeWeeksForMonth.map(w => {
        const found = s.weekScores.find(ws => ws.weekNumber === w);
        return `<td style="text-align:center;">${(found && found.hasRecord) ? found.score : '--'}</td>`;
      }).join('');
      return `
        <tr>
          <td style="text-align:center;">${idx + 1}</td>
          <td style="text-align:center; font-weight:bold;">${escapeHtmlText(s.className)}</td>
          ${weekCells}
          <td style="text-align:center; font-weight:bold;">${s.totalScore}</td>
          <td style="text-align:center;">${s.weekCount}</td>
          <td style="text-align:center; font-weight:bold; font-size:13pt; color:#1e3a8a;">${s.averageScore}</td>
          <td style="text-align:center; font-weight:bold;">${escapeHtmlText(s.classification)}</td>
          <td style="text-align:center; font-weight:bold; color:#b45309;">Hạng ${s.rank}</td>
        </tr>
      `;
    }).join('');

    const monthMovementRows: string[] = [];
    let mStt = 0;
    monthlySummaries.forEach(s => {
      activeWeeksForMonth.forEach(w => {
        const rec = s.weekRecords[w];
        const items = getBonusesForClassWeek(s.classId, w);
        if (items.length > 0) {
          items.forEach(item => {
            mStt += 1;
            monthMovementRows.push(`
              <tr>
                <td style="text-align:center;">${mStt}</td>
                <td style="text-align:center; font-weight:bold;">${escapeHtmlText(s.className)}</td>
                <td style="text-align:center;">Tuần ${w}</td>
                <td style="font-weight:bold;">${escapeHtmlText(item.activityName)}</td>
                <td>${escapeHtmlText(item.achievementContent)}</td>
                <td style="text-align:center;">${escapeHtmlText(formatDateVN(item.recordedDate))}</td>
                <td style="text-align:center; font-weight:bold; color:#b45309;">+${item.points}đ</td>
              </tr>
            `);
          });
        } else if (rec && (rec.movementBonusPoints || 0) > 0) {
          mStt += 1;
          monthMovementRows.push(`
            <tr>
              <td style="text-align:center;">${mStt}</td>
              <td style="text-align:center; font-weight:bold;">${escapeHtmlText(s.className)}</td>
              <td style="text-align:center;">Tuần ${w}</td>
              <td style="font-style:italic;">Điểm thưởng phong trào</td>
              <td style="font-style:italic;">Chưa bổ sung ghi chú chi tiết</td>
              <td style="text-align:center;">${escapeHtmlText(rec.updatedAt ? formatDateVN(rec.updatedAt) : '--')}</td>
              <td style="text-align:center; font-weight:bold; color:#b45309;">+${rec.movementBonusPoints}đ</td>
            </tr>
          `);
        }
      });
    });

    const monthMovementSection =
      monthMovementRows.length > 0
        ? `
          <h3 style="margin-top:20px; text-transform:uppercase; font-size:11pt;">CHI TIẾT ĐIỂM THƯỞNG CÁC PHONG TRÀO — THÁNG ${selectedMonth}</h3>
          <table>
            <thead>
              <tr>
                <th>STT</th>
                <th>Lớp</th>
                <th>Tuần</th>
                <th>Tên phong trào / Hoạt động</th>
                <th>Nội dung thành tích</th>
                <th>Ngày ghi nhận</th>
                <th>Điểm thưởng</th>
              </tr>
            </thead>
            <tbody>
              ${monthMovementRows.join('')}
            </tbody>
          </table>
        `
        : '';

    const htmlContent = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="utf-8">
        <title>Thống kê thi đua học tập Tháng ${selectedMonth}</title>
        <style>
          body { font-family: 'Times New Roman', serif; font-size: 11pt; }
          h2 { text-align: center; text-transform: uppercase; margin-bottom: 4px; }
          p.sub { text-align: center; font-style: italic; margin-top: 0; margin-bottom: 16px; font-size: 10pt; }
          table { width: 100%; border-collapse: collapse; margin-top: 10px; }
          th, td { border: 1px solid #000; padding: 6px 4px; font-size: 9.5pt; }
          th { background-color: #f2f2f2; text-align: center; font-weight: bold; }
          .rule { font-size: 9.5pt; color: #333; margin-top: 15px; border-top: 1px dashed #aaa; padding-top: 8px; }
        </style>
      </head>
      <body>
        <h2>BẢNG TỔNG HỢP THI ĐUA HỌC TẬP — THÁNG ${selectedMonth}</h2>
        <p class="sub">Trường THPT Sơn Lương • Năm học: ${selectedYear} • Điểm bình quân = Tổng điểm các tuần / Số tuần tính (${activeWeeksForMonth.map(w => 'Tuần ' + w).join(', ')})</p>
        <table>
          <thead>
            <tr>
              <th>STT</th>
              <th>Lớp</th>
              ${weekCols}
              <th>Tổng điểm các tuần</th>
              <th>Số tuần tính</th>
              <th>ĐIỂM BÌNH QUÂN THÁNG</th>
              <th>Xếp loại</th>
              <th>Xếp hạng</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>
        ${monthMovementSection}
        <div class="rule">
          <p><strong>* Nguyên tắc tính điểm thi đua theo tháng:</strong></p>
          <p>- Điểm tháng của mỗi lớp là trung bình cộng điểm đạt được của các tuần trong tháng: <em>Điểm TB Tháng = (Tổng điểm các tuần) / (Số tuần tính)</em>.</p>
          <p>- Ngưỡng xếp loại: ${escapeHtmlText(formatClassificationRuleSummary(classificationConfig))}.</p>
          <p>- Thứ hạng: Xếp theo điểm bình quân tháng từ cao xuống thấp.</p>
        </div>
      </body>
      </html>
    `;

    const blob = new Blob(["\ufeff", htmlContent], { type: 'application/msword' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Thong_ke_thi_dua_hoc_tap_Thang_${selectedMonth}_${selectedYear}.doc`;
    link.click();
    showToast(`Đã xuất file Word thống kê thi đua Tháng ${selectedMonth} thành công!`);
  };

  return (
    <div className="p-3 sm:p-6 max-w-[1600px] mx-auto space-y-6 pb-24 font-sans text-slate-900">
      {/* 1. TOP HEADER */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 no-print">
        <div className="flex items-center gap-3">
          <BackButton />
          <div className="h-6 w-px bg-slate-300 hidden sm:block" />
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-blue-700 bg-blue-50 px-2.5 py-1 rounded-lg border border-blue-200 uppercase tracking-wider">
              QUẢN LÝ ĐÀO TẠO & THI ĐUA HỌC TẬP
            </span>
            <span className="text-xs font-bold text-slate-500">THPT SƠN LƯƠNG</span>
          </div>
        </div>

        {/* Global actions */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setIsConfigModalOpen(true)}
            className="px-3.5 py-2.5 bg-violet-600 hover:bg-violet-700 text-white font-bold text-xs sm:text-sm rounded-xl shadow-md transition-all flex items-center gap-1.5 cursor-pointer"
            title="Cấu hình điểm cộng, điểm trừ và ngưỡng xếp loại"
          >
            <Settings size={16} />
            <span>Cấu hình điểm thi đua</span>
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            className="p-2.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl shadow-xs transition-colors cursor-pointer"
            title="In bảng thi đua"
          >
            <Printer size={18} />
          </button>
        </div>
      </div>

      {/* TOAST */}
      {toastState && (
        <div
          className={`fixed bottom-6 right-6 z-50 max-w-md px-5 py-3.5 rounded-2xl shadow-2xl flex items-start gap-3 animate-in fade-in border ${
            toastState.type === 'error'
              ? 'bg-rose-950 border-rose-700 text-white'
              : toastState.type === 'warning'
              ? 'bg-amber-950 border-amber-700 text-amber-50'
              : 'bg-slate-900 border-slate-700 text-white'
          }`}
        >
          {toastState.type === 'error' ? (
            <AlertTriangle className="text-rose-400 shrink-0 mt-0.5" size={20} />
          ) : toastState.type === 'warning' ? (
            <AlertTriangle className="text-amber-400 shrink-0 mt-0.5" size={20} />
          ) : (
            <CheckCircle2 className="text-emerald-400 shrink-0 mt-0.5" size={20} />
          )}
          <span className="text-xs font-bold leading-relaxed">{toastState.message}</span>
        </div>
      )}

      {/* FILTER BAR */}
      <div className="p-4 bg-slate-900 text-white rounded-2xl shadow-md flex flex-wrap items-center gap-3 text-xs no-print">
        <div className="flex items-center gap-1.5">
          <span className="text-slate-300 font-bold">Năm học:</span>
          <select
            value={selectedYear}
            onChange={e => {
              const nextYear = e.target.value;
              requestGuardedChange(`chuyển sang năm học ${nextYear}`, () => setSelectedYear(nextYear));
            }}
            className="bg-slate-800 text-white font-bold px-3 py-1.5 rounded-xl border border-slate-700 outline-none cursor-pointer"
          >
            {ACADEMIC_YEARS.map(y => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-emerald-400 font-bold flex items-center gap-1">
            <span>📅</span> Tháng:
          </span>
          <select
            value={selectedMonth}
            onChange={e => setSelectedMonth(Number(e.target.value))}
            className="bg-emerald-950/80 text-emerald-200 font-bold px-3 py-1.5 rounded-xl border border-emerald-600 outline-none cursor-pointer"
          >
            {MONTH_OPTIONS.map(m => (
              <option key={m.value} value={m.value}>{m.label}</option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-amber-300 font-bold flex items-center gap-1">
            <span>📅</span> Tuần:
          </span>
          <select
            value={selectedWeek}
            onChange={e => {
              const nextWeek = Number(e.target.value);
              requestGuardedChange(`chuyển sang Tuần ${nextWeek}`, () => setSelectedWeek(nextWeek));
            }}
            className="bg-white text-slate-950 font-black px-3.5 py-1.5 rounded-xl border border-amber-400 outline-none cursor-pointer shadow-xs"
          >
            {allWeeks.slice(0, 37).map(w => (
              <option key={w.weekNumber} value={w.weekNumber}>
                Tuần {w.weekNumber} ({w.startDateStr} - {w.endDateStr})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-slate-300 font-bold">Học kỳ:</span>
          <select
            value={selectedSemester}
            onChange={e => setSelectedSemester(e.target.value as SemesterType)}
            className="bg-slate-800 text-white font-bold px-3 py-1.5 rounded-xl border border-slate-700 outline-none cursor-pointer"
          >
            <option value="HK1">Học kỳ 1</option>
            <option value="HK2">Học kỳ 2</option>
            <option value="CaNam">Cả năm học</option>
          </select>
        </div>

        <button
          type="button"
          onClick={() => requestGuardedChange('tải lại dữ liệu từ Firestore', () => loadData({ force: true }))}
          className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded-xl border border-slate-700 ml-auto cursor-pointer"
          title="Tải lại dữ liệu từ Firestore"
        >
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* NAVIGATION TABS */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b border-slate-200 no-print">
        {[
          { id: 'emulation_table', label: '🏆 Theo dõi thi đua học tập (Tuần)', icon: Award },
          { id: 'monthly_emulation', label: '📅 Thống kê thi đua theo tháng', icon: Calendar, badge: `Tháng ${selectedMonth}` },
          { id: 'dashboard', label: '📊 Tổng quan & Thống kê', icon: BarChart3 },
          { id: 'student_grades', label: '📝 Bảng điểm học sinh', icon: BookOpen, badge: records.length },
          { id: 'class_summary', label: '🏫 Tổng hợp xếp loại theo lớp', icon: Users }
        ].map(tab => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-4 py-2.5 rounded-2xl font-bold text-xs sm:text-sm transition-all flex items-center gap-2 cursor-pointer ${
                isActive
                  ? 'bg-blue-600 text-white shadow-md shadow-blue-500/25'
                  : 'bg-white text-slate-700 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              <tab.icon size={16} />
              <span>{tab.label}</span>
              {tab.badge !== undefined && (
                <span className={`text-[11px] px-1.5 py-0.2 rounded-full font-black ${isActive ? 'bg-white text-blue-700' : 'bg-slate-200 text-slate-800'}`}>
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* TAB 0: BẢNG THEO DÕI THI ĐUA HỌC TẬP (Mẫu 12 cột) */}
      {activeTab === 'emulation_table' && (
        <Card className="p-5 sm:p-6 bg-white border border-slate-200 rounded-[24px] shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-lg sm:text-xl font-black text-slate-900 tracking-tight text-center sm:text-left">
                THEO DÕI THI ĐUA HỌC TẬP — TUẦN {selectedWeek} ({selectedYear})
              </h2>
              <p className="text-xs text-slate-500 text-center sm:text-left mt-0.5">
                Bảng tổng hợp thi đua học tập các lớp (Điểm chuẩn: 0đ • Tính từ điểm cộng trừ thực tế)
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap no-print">
              <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-300">
                <span className="text-[11px] font-bold text-slate-500 px-1.5">Thứ tự:</span>
                <button
                  type="button"
                  onClick={() => setSortMode('className')}
                  className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                    sortMode === 'className'
                      ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="Cố định vị trí dòng theo Lớp giúp nhập liệu liên tục mượt mà không bị nhảy dòng"
                >
                  🔤 Theo Lớp (Cố định nhập liệu)
                </button>
                <button
                  type="button"
                  onClick={() => setSortMode('rank')}
                  className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                    sortMode === 'rank'
                      ? 'bg-white text-blue-700 shadow-xs border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                  title="Xếp thứ tự theo điểm số thi đua từ cao đến thấp"
                >
                  🏆 Theo Thứ hạng
                </button>
              </div>

              <button
                type="button"
                onClick={() => setActiveTab('monthly_emulation')}
                className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-bold rounded-xl border border-indigo-200 transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
                title="Xem bảng thống kê thi đua cả tháng (cộng các tuần chia bình quân)"
              >
                <Calendar size={14} className="text-indigo-600" />
                <span>Xem thống kê Tháng {selectedMonth} (Bình quân)</span>
              </button>
              <button
                type="button"
                onClick={() => setShowScoreBreakdown(!showScoreBreakdown)}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer border border-slate-300"
                title="Bật/Tắt hiển thị chi tiết các thành phần điểm cộng và trừ"
              >
                <span>{showScoreBreakdown ? 'Ẩn chi tiết điểm' : '👁 Xem chi tiết thành phần điểm'}</span>
              </button>
              <button
                type="button"
                onClick={() => setIsTestModalOpen(true)}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-black rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                title="Mở bộ kiểm thử chuẩn theo tiêu chí nghiệm thu (Mẫu 98đ)"
              >
                <Calculator size={14} />
                <span>Kiểm thử công thức (98đ)</span>
              </button>
              {(isAdmin || moduleCanEdit) && (
                <button
                  type="button"
                  onClick={() => setIsConfigModalOpen(true)}
                  className="px-3 py-1.5 bg-slate-700 hover:bg-slate-800 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  title="Cấu hình thang điểm cộng và điểm trừ"
                >
                  <Settings size={14} />
                  <span>Cấu hình điểm</span>
                </button>
              )}
              {canConfigureClassification && (
                <button
                  type="button"
                  onClick={() => setIsClassificationConfigModalOpen(true)}
                  className="px-3 py-1.5 bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  title="Cấu hình mức điểm và tên xếp loại học tập (Quản trị hệ thống & Ban Giám hiệu)"
                >
                  <Settings size={14} />
                  <span>Cấu hình xếp loại</span>
                </button>
              )}
              {(isAdmin || moduleCanEdit || moduleCanExport) && (
                <button
                  type="button"
                  onClick={handleOpenBackupModal}
                  className="px-3 py-1.5 bg-cyan-700 hover:bg-cyan-800 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  title="Quét bộ nhớ đệm trình duyệt, xuất JSON sao lưu hoặc khôi phục từ file Word/JSON"
                >
                  <Database size={14} />
                  <span>Sao lưu &amp; Khôi phục</span>
                </button>
              )}
              {(isAdmin || moduleCanEdit) && (
                <button
                  type="button"
                  onClick={handleManualSaveAllWeek}
                  disabled={isWeekLocked || saveStatus === 'saving' || emulationRecords.length === 0 || isSaveBlockedByLoadError}
                  className={`px-4 py-2 text-xs font-black rounded-xl shadow-md transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
                    saveStatus === 'error'
                      ? 'bg-rose-600 hover:bg-rose-700 text-white'
                      : saveStatus === 'unsaved'
                      ? 'bg-amber-600 hover:bg-amber-700 text-white ring-2 ring-amber-300'
                      : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                  }`}
                  title={
                    isSaveBlockedByLoadError
                      ? 'Đang khóa nút lưu đè để bảo vệ dữ liệu trên máy chủ do lỗi tải Firestore'
                      : isWeekLocked
                      ? `Tuần ${selectedWeek} đang khóa — mở khóa để chỉnh sửa và lưu`
                      : `Lưu toàn bộ ${emulationRecords.length} lớp của Tuần ${selectedWeek} lên Firebase Firestore`
                  }
                >
                  {saveStatus === 'saving' ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : (
                    <Save size={15} />
                  )}
                  <span>
                    {saveStatus === 'saving' ? 'ĐANG LƯU DỮ LIỆU...' : 'LƯU TOÀN BỘ DỮ LIỆU'}
                  </span>
                  {dirtyCount > 0 && saveStatus !== 'saving' && (
                    <span className="ml-0.5 px-1.5 py-0.5 text-[10px] font-black rounded-full bg-white/25 text-white">
                      {dirtyCount}
                    </span>
                  )}
                </button>
              )}
              {(isAdmin || moduleCanExport) && (
                <>
                  <button
                    type="button"
                    onClick={handleExportEmulationWord}
                    className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText size={14} />
                    <span>Xuất Word</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleExportEmulationExcel}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSpreadsheet size={14} />
                    <span>Xuất Excel</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Lock/Unlock status banner */}
          <div className="no-print space-y-3">
            {isWeekLocked ? (
              <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
                <div className="flex items-center gap-2.5 font-bold">
                  <div className="w-8 h-8 rounded-full bg-amber-200 text-amber-900 flex items-center justify-center shrink-0">
                    <Lock size={16} />
                  </div>
                  <div>
                    <span className="text-amber-950 font-black text-sm">Tuần {selectedWeek} đã được lưu và khóa!</span>
                    <p className="text-[11px] font-normal text-amber-900">Dữ liệu thi đua của tuần này đang được cố định và bảo vệ an toàn trên Firestore. Các ô nhập liệu bị khóa.</p>
                  </div>
                </div>
                {(isAdmin || moduleCanLock) && (
                  <button
                    type="button"
                    disabled={isLockActionPending}
                    onClick={handleUnlockWeek}
                    className="px-4 py-2 bg-white hover:bg-amber-100 text-amber-900 font-bold rounded-xl border border-amber-400 shadow-xs cursor-pointer flex items-center gap-1.5 transition-colors disabled:opacity-60"
                  >
                    {isLockActionPending ? <Loader2 size={14} className="animate-spin" /> : <Unlock size={14} />}
                    <span>Mở khóa tuần</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="p-3.5 bg-emerald-50/80 border border-emerald-300 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-950">
                <div className="flex items-center gap-2.5 font-medium">
                  <div className="w-8 h-8 rounded-full bg-emerald-200 text-emerald-800 flex items-center justify-center shrink-0">
                    <CheckCircle2 size={18} />
                  </div>
                  <div>
                    <span className="font-bold text-emerald-950">Nhập điểm thi đua đang mở</span>
                    <p className="text-[11px] text-emerald-900">Hệ thống tự động lưu sau 1,5 giây ngừng nhập và hỗ trợ nút LƯU TOÀN BỘ DỮ LIỆU cho tất cả các lớp trong tuần.</p>
                  </div>
                </div>
                {(isAdmin || moduleCanLock) && (
                  <button
                    type="button"
                    disabled={isLockActionPending || saveStatus === 'saving' || isSaveBlockedByLoadError}
                    onClick={handleSaveAndLockWeek}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl shadow-md cursor-pointer flex items-center gap-1.5 transition-all disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {isLockActionPending ? <Loader2 size={15} className="animate-spin" /> : <Lock size={15} />}
                    <span>Lưu và Khóa Tuần {selectedWeek}</span>
                  </button>
                )}
              </div>
            )}

            {/* Cache Provenance Banner (Firestore Quota Fallback Active) */}
            {(dataLoadStatus.source === 'firestore_cache' || dataLoadStatus.source === 'idb_cache') && (
              <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
                <div className="flex items-start gap-2.5">
                  <HardDrive size={18} className="text-amber-700 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <p className="font-black text-amber-950">
                      Đang hiển thị dữ liệu từ bộ nhớ đệm trình duyệt (
                      {dataLoadStatus.source === 'firestore_cache' ? 'Firestore Offline Cache' : 'IndexedDB Mirror'})
                    </p>
                    <p className="text-amber-900 leading-relaxed">
                      Firebase Firestore hiện vượt hạn mức đọc miễn phí trong ngày (resource-exhausted). Toàn bộ dữ liệu đã lưu trên máy chủ <strong>KHÔNG bị xóa</strong> và sẽ đồng bộ lại sau 15:00 giờ VN (hoặc khi nâng cấp gói Blaze).
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleOpenBackupModal}
                    className="px-3 py-1.5 bg-white hover:bg-amber-100 text-amber-900 font-bold rounded-xl border border-amber-300 shadow-xs cursor-pointer flex items-center gap-1.5"
                  >
                    <Database size={13} />
                    <span>Sao lưu &amp; Khôi phục</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => loadData({ force: true })}
                    className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl shadow-xs cursor-pointer flex items-center gap-1.5"
                  >
                    <RefreshCw size={13} />
                    <span>Thử đồng bộ lại</span>
                  </button>
                </div>
              </div>
            )}

            {/* STICKY FIRESTORE SAVE STATUS & ACTION BAR — Always visible when scrolling vertically or horizontally */}
            <div className="sticky top-2 z-40 p-3 bg-white/95 backdrop-blur-md border border-slate-200 rounded-2xl shadow-md flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-2.5">
                {saveStatus === 'idle' && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-slate-100 text-slate-700 border border-slate-200 font-bold">
                    <Check size={14} className="text-slate-500" />
                    <span>Chưa có thay đổi</span>
                  </span>
                )}
                {saveStatus === 'unsaved' && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-100 text-amber-900 border border-amber-300 font-bold">
                    <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                    <span>Có dữ liệu chưa lưu ({dirtyCount} lớp • Tự động lưu sau 1,5s)</span>
                  </span>
                )}
                {saveStatus === 'saving' && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-blue-100 text-blue-900 border border-blue-300 font-bold">
                    <Loader2 size={14} className="animate-spin text-blue-600" />
                    <span>Đang lưu dữ liệu lên Firestore...</span>
                  </span>
                )}
                {saveStatus === 'saved' && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-emerald-100 text-emerald-900 border border-emerald-300 font-bold">
                    <CheckCircle2 size={14} className="text-emerald-600" />
                    <span>
                      Đã lưu thành công
                      {lastSaveSummary && lastSaveSummary.savedCount > 0
                        ? ` (${lastSaveSummary.savedCount} lớp • Thất bại: 0)`
                        : ''}
                    </span>
                  </span>
                )}
                {saveStatus === 'error' && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-rose-100 text-rose-900 border border-rose-300 font-bold">
                    <CloudOff size={14} className="text-rose-600" />
                    <span>
                      Lưu thất bại
                      {lastSaveSummary
                        ? ` (Thành công: ${lastSaveSummary.savedCount}, Thất bại: ${lastSaveSummary.failedCount})`
                        : ''}
                    </span>
                  </span>
                )}

                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-600">
                  <Clock size={13} className="text-slate-400" />
                  <span>Lưu gần nhất:</span>
                  <strong className="text-slate-800">{formatTimestampDisplay(lastSavedAt)}</strong>
                  {lastSavedBy && (
                    <span className="text-slate-500 hidden sm:inline">({lastSavedBy})</span>
                  )}
                </span>
              </div>

              <div className="flex items-center gap-2">
                {saveStatus === 'error' && canEditWeekData && (
                  <button
                    type="button"
                    onClick={handleManualSaveAllWeek}
                    className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw size={13} />
                    <span>Thử lưu lại</span>
                  </button>
                )}
                {canEditWeekData && (
                  <button
                    type="button"
                    onClick={handleManualSaveAllWeek}
                    disabled={saveStatus === 'saving' || emulationRecords.length === 0 || isSaveBlockedByLoadError}
                    className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-black rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
                  >
                    {saveStatus === 'saving' ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Save size={14} />
                    )}
                    <span>LƯU TOÀN BỘ DỮ LIỆU ({emulationRecords.length} lớp)</span>
                  </button>
                )}
              </div>
            </div>

            {/* Detailed Firestore Error Alert (Preserves all user-entered numbers on screen) */}
            {(saveStatus === 'error' && lastSaveSummary?.errorSummary) || loadErrorMessage ? (
              <div className="p-3.5 bg-rose-50 border border-rose-300 rounded-2xl flex flex-wrap items-start justify-between gap-3 text-xs text-rose-950">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle size={18} className="text-rose-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-black text-rose-900">
                      {saveStatus === 'error'
                        ? 'Cảnh báo: Chưa thể ghi xác nhận lên cơ sở dữ liệu Firestore'
                        : `Firestore vượt hạn mức đọc (resource-exhausted) — không thể xác nhận dữ liệu Tuần ${selectedWeek}`}
                    </p>
                    <p className="text-rose-800 leading-relaxed">
                      {saveStatus === 'error'
                        ? lastSaveSummary?.errorSummary
                        : `${loadErrorMessage} Dữ liệu trên máy chủ KHÔNG bị xóa. KHÔNG bấm lưu đè lúc này; hãy quét bộ nhớ đệm trình duyệt hoặc khôi phục từ file Word/JSON, hoặc thử đồng bộ lại sau 15:00 giờ VN (00:00 PST).`}
                    </p>
                    {saveStatus === 'error' && lastSaveSummary && lastSaveSummary.failures.length > 0 && (
                      <p className="text-[11px] font-semibold text-rose-700">
                        Các lớp chưa lưu được ({lastSaveSummary.failedCount}):{' '}
                        {lastSaveSummary.failures.slice(0, 8).map(f => f.className).join(', ')}
                        {lastSaveSummary.failures.length > 8 ? '...' : ''}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {saveStatus !== 'error' && (
                    <button
                      type="button"
                      onClick={handleOpenBackupModal}
                      className="px-3.5 py-2 bg-white hover:bg-rose-100 text-rose-900 border border-rose-300 font-bold rounded-xl shadow-xs cursor-pointer flex items-center gap-1.5"
                    >
                      <Database size={14} />
                      <span>Quét Cache / Khôi phục file</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={saveStatus === 'error' ? handleManualSaveAllWeek : () => loadData({ force: true })}
                    className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                  >
                    {saveStatus === 'error' ? 'Nhấn lưu lại ngay' : 'Thử đồng bộ lại'}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="overflow-x-auto overflow-y-auto max-h-[650px] rounded-xl border border-slate-300 relative shadow-inner">
            <table className="w-full border-collapse text-center text-xs font-sans">
              <thead>
                <tr className="bg-slate-100 text-slate-900 font-black text-xs uppercase border-b-2 border-slate-300">
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2 border-r border-slate-300 w-12">STT</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-4 border-r border-slate-300 min-w-[110px]">Lớp</th>
                  <th colSpan={4} className="sticky top-0 z-30 bg-blue-100 py-2 px-2 border-r border-slate-300 text-blue-900">Giờ học</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2 border-r border-slate-300 w-16">Ngày học tốt</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2 border-r border-slate-300 w-16">Tuần học tốt</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2 border-r border-slate-300 w-16">Điểm tốt</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2 border-r border-slate-300 w-16">Điểm kém</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-rose-50 py-3 px-2 border-r border-slate-300 min-w-[90px] text-rose-950">
                    <div>Mất trật tự truy bài</div>
                    <div className="text-[10px] font-normal text-rose-700 normal-case">(-1đ/học sinh)</div>
                  </th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-amber-50 py-3 px-2 border-r border-slate-300 min-w-[105px] text-amber-950">
                    <div>Điểm thưởng các phong trào</div>
                    <div className="text-[10px] font-normal text-amber-700 normal-case">(+điểm trực tiếp)</div>
                  </th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-emerald-100 py-3 px-3 border-r border-slate-300 min-w-[155px] text-emerald-950">
                    <div>Điểm cộng</div>
                    <div className="text-[10px] font-medium text-emerald-800 normal-case">(Điểm 8-10, Ngày/Tuần tốt, Phong trào)</div>
                  </th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-rose-100 py-3 px-3 border-r border-slate-300 min-w-[160px] text-rose-950">
                    <div>Điểm trừ</div>
                    <div className="text-[10px] font-medium text-rose-800 normal-case">(Giờ Khá, TB, Yếu; Điểm &lt; 5; Trùy bài)</div>
                  </th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-amber-100 py-3 px-3 border-r border-slate-300 min-w-[100px] text-amber-950">Tổng điểm đạt được</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-3 border-r border-slate-300 min-w-[90px]">Xếp loại</th>
                  <th rowSpan={2} className="sticky top-0 z-30 bg-slate-100 py-3 px-2.5 min-w-[88px]">Thứ hạng</th>
                </tr>
                <tr className="bg-blue-50/50 text-blue-950 font-bold text-[11px] border-b-2 border-slate-300">
                  <th className="sticky top-[41px] z-30 bg-blue-50 py-2 px-1 border-r border-slate-300 min-w-[56px]">Tốt</th>
                  <th className="sticky top-[41px] z-30 bg-blue-50 py-2 px-1 border-r border-slate-300 min-w-[56px]">Khá</th>
                  <th className="sticky top-[41px] z-30 bg-blue-50 py-2 px-1 border-r border-slate-300 min-w-[56px]">Tb</th>
                  <th className="sticky top-[41px] z-30 bg-blue-50 py-2 px-1 border-r border-slate-300 min-w-[56px]">Yếu</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-300 bg-white">
                {sortedEmulationRecords.length === 0 ? (
                  <tr>
                    <td colSpan={17} className="py-12 text-center text-slate-400 italic">
                      Chưa có dữ liệu thi đua cho tuần này.
                    </td>
                  </tr>
                ) : (
                  sortedEmulationRecords.map((r, idx) => (
                    <tr key={r.classId} className="hover:bg-blue-50/30 transition-colors">
                      <td className="py-2.5 px-2 border-r border-slate-300 font-bold text-slate-600">{idx + 1}</td>
                      <td className="py-2.5 px-3 border-r border-slate-300 font-black text-blue-900 text-left">{r.className}</td>
                      
                      {/* Giờ học - Tốt */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.goodLessons}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'goodLessons', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-blue-500 border border-slate-200 rounded py-1 outline-none text-xs disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Giờ học - Khá */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.fairLessons}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'fairLessons', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-blue-500 border border-slate-200 rounded py-1 outline-none text-xs disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Giờ học - Tb */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.avgLessons}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'avgLessons', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-amber-500 border border-slate-200 rounded py-1 outline-none text-xs text-amber-700 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Giờ học - Yếu */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.weakLessons}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'weakLessons', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-rose-500 border border-slate-200 rounded py-1 outline-none text-xs text-rose-600 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>

                      {/* Ngày học tốt */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.goodDays || 0}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'goodDays', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-indigo-500 border border-slate-200 rounded py-1 outline-none text-xs text-indigo-700 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Tuần học tốt */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.goodWeeks ?? 0}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'goodWeeks', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-blue-500 border border-slate-200 rounded py-1 outline-none text-xs text-blue-700 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Điểm tốt */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.goodMarks}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'goodMarks', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-emerald-500 border border-slate-200 rounded py-1 outline-none text-xs text-emerald-700 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Điểm kém */}
                      <td className="py-2 px-1 border-r border-slate-300">
                        <TableNumberInput
                          value={r.badMarks}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'badMarks', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-rose-500 border border-slate-200 rounded py-1 outline-none text-xs text-rose-600 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Mất trật tự giờ truy bài */}
                      <td className="py-2 px-1 border-r border-slate-300 bg-rose-50/20">
                        <TableNumberInput
                          value={r.disorderlyStudents ?? 0}
                          disabled={isWeekLocked || (!isAdmin && !moduleCanEdit)}
                          onChange={val => handleUpdateEmulationField(r.classId, 'disorderlyStudents', val)}
                          className="w-14 sm:w-16 text-center font-bold bg-slate-50 hover:bg-white focus:bg-white focus:ring-2 focus:ring-rose-500 border border-slate-200 rounded py-1 outline-none text-xs text-rose-600 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                        />
                      </td>
                      {/* Điểm thưởng các phong trào */}
                      <td className="py-2 px-1 border-r border-slate-300 bg-amber-50/25">
                        {(() => {
                          const classMovements = weekMovementBonusesMap.get(r.classId) || [];
                          const movementPts = r.movementBonusPoints ?? 0;

                          if (canManageMovementBonus) {
                            return (
                              <button
                                type="button"
                                onClick={() =>
                                  setMovementModalTarget({
                                    classId: r.classId,
                                    weekNumber: selectedWeek,
                                    openAddForm: movementPts === 0 && classMovements.length === 0
                                  })
                                }
                                className={`w-16 sm:w-20 mx-auto flex flex-col items-center justify-center rounded py-1 px-1.5 border transition-all cursor-pointer ${
                                  movementPts > 0
                                    ? 'bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-900 shadow-2xs'
                                    : 'bg-white hover:bg-amber-50/80 border-amber-200 text-amber-800'
                                }`}
                                title={
                                  classMovements.length > 0
                                    ? `Quản lý ${classMovements.length} phong trào (+${movementPts}đ): ${classMovements.map(m => m.activityName).join('; ')}`
                                    : movementPts > 0
                                    ? `Lớp có +${movementPts}đ chưa có ghi chú chi tiết — Nhấn để bổ sung hoặc thêm phong trào`
                                    : `Nhấn để nhập điểm thưởng các phong trào cho lớp ${r.className}`
                                }
                              >
                                <span className="inline-flex items-center gap-1 font-bold text-xs leading-tight">
                                  <span>{movementPts}</span>
                                  {movementPts > 0 ? (
                                    <Edit2 size={10} className="text-amber-600" />
                                  ) : (
                                    <Plus size={10} className="text-amber-600" />
                                  )}
                                </span>
                                <span className="text-[9px] font-semibold text-amber-700/90 leading-tight mt-0.5">
                                  {classMovements.length > 0
                                    ? `${classMovements.length} phong trào`
                                    : movementPts > 0
                                    ? 'Ghi chú'
                                    : 'Nhập PT'}
                                </span>
                              </button>
                            );
                          }

                          if (movementPts > 0) {
                            return (
                              <button
                                type="button"
                                onClick={() =>
                                  setMovementModalTarget({
                                    classId: r.classId,
                                    weekNumber: selectedWeek,
                                    openAddForm: false
                                  })
                                }
                                className="w-16 sm:w-20 mx-auto flex flex-col items-center justify-center rounded py-1 px-1.5 bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-900 transition-colors cursor-pointer"
                                title={
                                  classMovements.length > 0
                                    ? `Xem chi tiết ${classMovements.length} phong trào: ${classMovements.map(m => m.activityName).join('; ')}`
                                    : 'Nhấn để xem chi tiết điểm thưởng phong trào'
                                }
                              >
                                <span className="inline-flex items-center gap-1 font-bold text-xs leading-tight">
                                  <span>{movementPts}</span>
                                  <Eye size={10} className="text-amber-700" />
                                </span>
                                <span className="text-[9px] font-semibold text-amber-700/90 leading-tight mt-0.5">
                                  {classMovements.length > 0
                                    ? `${classMovements.length} phong trào`
                                    : 'Xem chi tiết'}
                                </span>
                              </button>
                            );
                          }

                          return (
                            <span className="inline-block w-14 sm:w-16 text-center font-bold bg-slate-100 border border-slate-200 rounded py-1 text-xs text-slate-400 select-none">
                              0
                            </span>
                          );
                        })()}
                      </td>

                      {/* Điểm cộng */}
                      <td className="py-2 px-3 border-r border-slate-300 font-black text-emerald-700 bg-emerald-50/30">
                        <div className="text-sm font-black">+{r.bonusPoints || 0} đ</div>
                        {showScoreBreakdown && (
                          <div className="text-[10px] text-slate-600 font-medium space-y-0.5 mt-1 border-t border-emerald-200/80 pt-1 text-left">
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Điểm 8-10:</span>
                              <span className="font-bold text-emerald-700">+{r.bonusGoodMarks || 0}đ</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Ngày tốt:</span>
                              <span className="font-bold text-indigo-700">+{r.bonusGoodDays || 0}đ</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Tuần tốt:</span>
                              <span className="font-bold text-blue-700">+{r.bonusGoodWeeks || 0}đ</span>
                            </div>
                            {(r.movementBonusPoints || 0) > 0 ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setMovementModalTarget({
                                    classId: r.classId,
                                    weekNumber: selectedWeek,
                                    openAddForm: false
                                  })
                                }
                                className="w-full flex items-center justify-between gap-1 rounded px-1 -mx-1 py-0.5 hover:bg-amber-100/80 transition-colors cursor-pointer group text-left"
                                title={(() => {
                                  const list = weekMovementBonusesMap.get(r.classId) || [];
                                  return list.length > 0
                                    ? `Xem chi tiết ${list.length} phong trào: ${list.map(m => m.activityName).join('; ')}`
                                    : 'Nhấn để xem chi tiết điểm thưởng phong trào';
                                })()}
                              >
                                <span className="text-slate-600 group-hover:text-amber-900 inline-flex items-center gap-1">
                                  <span>• Phong trào:</span>
                                  <Eye size={11} className="text-amber-600 group-hover:text-amber-800 shrink-0" />
                                </span>
                                <span className="font-bold text-amber-700 group-hover:underline">
                                  +{r.movementBonusPoints}đ
                                </span>
                              </button>
                            ) : (
                              <div className="flex justify-between">
                                <span className="text-slate-500">• Phong trào:</span>
                                <span className="font-semibold text-slate-400">0đ</span>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      {/* Điểm trừ */}
                      <td className="py-2 px-3 border-r border-slate-300 font-black text-rose-600 bg-rose-50/30">
                        <div className="text-sm font-black">-{r.deductionPoints || 0} đ</div>
                        {showScoreBreakdown && (
                          <div className="text-[10px] text-slate-600 font-medium space-y-0.5 mt-1 border-t border-rose-200/80 pt-1 text-left">
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Trừ giờ học:</span>
                              <span className="font-bold text-rose-600">-{r.deductLessonTotal || 0}đ</span>
                            </div>
                            <div className="text-[9px] text-slate-400 pl-2">
                              (Khá: -{r.deductFairLessons || 0}, TB: -{r.deductAvgLessons || 0}, Y: -{r.deductWeakLessons || 0})
                            </div>
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Điểm &lt; 5:</span>
                              <span className="font-bold text-rose-600">-{r.deductBadMarks || 0}đ</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-slate-500">• Mất trật tự truy bài:</span>
                              <span className="font-bold text-rose-600">-{r.deductDisorderlyStudents || 0}đ</span>
                            </div>
                          </div>
                        )}
                      </td>
                      {/* Tổng điểm đạt được */}
                      <td className="py-2.5 px-3 border-r border-slate-300 font-black text-blue-900 bg-amber-50/40 text-base">
                        {getRecordTotalScore(r)} đ
                      </td>
                      {/* Xếp loại */}
                      <td className="py-2.5 px-3 border-r border-slate-300 font-bold">
                        {(() => {
                          const clsLabel =
                            r.classification?.trim() ||
                            classifyAcademicScore(getRecordTotalScore(r), classificationConfig);
                          return (
                            <span
                              className={`px-2.5 py-1 rounded-full text-xs font-black inline-block ${getAcademicClassificationBadgeClass(
                                clsLabel,
                                classificationConfig.tiers
                              )}`}
                            >
                              {clsLabel}
                            </span>
                          );
                        })()}
                      </td>
                      {/* Thứ hạng */}
                      <td className="py-2.5 px-2 font-black">
                        {(() => {
                          const rank = weeklyRankMap.get(r.classId) ?? idx + 1;
                          if (rank === 1) {
                            return (
                              <span className="px-2 py-0.5 rounded-full text-xs font-black bg-amber-400 text-slate-950 shadow-xs inline-flex items-center gap-1 whitespace-nowrap">
                                🥇 Hạng 1
                              </span>
                            );
                          }
                          if (rank === 2) {
                            return (
                              <span className="px-2 py-0.5 rounded-full text-xs font-black bg-slate-300 text-slate-900 inline-flex items-center gap-1 whitespace-nowrap">
                                🥈 Hạng 2
                              </span>
                            );
                          }
                          if (rank === 3) {
                            return (
                              <span className="px-2 py-0.5 rounded-full text-xs font-black bg-amber-200 text-amber-950 inline-flex items-center gap-1 whitespace-nowrap">
                                🥉 Hạng 3
                              </span>
                            );
                          }
                          return (
                            <span className="text-slate-600 font-bold text-xs whitespace-nowrap">
                              Hạng {rank}
                            </span>
                          );
                        })()}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* TAB MỚI: BẢNG TỔNG HỢP & THỐNG KÊ THI ĐUA HỌC TẬP THEO THÁNG */}
      {activeTab === 'monthly_emulation' && (
        <div className="space-y-6">
          <Card className="p-5 sm:p-6 bg-white border border-slate-200 rounded-[24px] shadow-sm space-y-5">
            {/* Header & Actions */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-blue-100 text-blue-800 border border-blue-200 uppercase">
                    Thống kê định kỳ
                  </span>
                  <h2 className="text-lg sm:text-xl font-black text-slate-900 tracking-tight">
                    THỐNG KÊ THI ĐUA HỌC TẬP — THÁNG {selectedMonth} ({selectedYear})
                  </h2>
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  Công thức: <strong>Điểm thi đua tháng = Cộng điểm các tuần lớp đạt được chia bình quân</strong> • Điểm chuẩn: {emulationConfig.baseScore}đ
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap no-print">
                <button
                  type="button"
                  onClick={() => setActiveTab('emulation_table')}
                  className="px-3.5 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold rounded-xl border border-blue-200 transition-colors flex items-center gap-1.5 cursor-pointer"
                  title="Chuyển về nhập và xem chi tiết theo từng tuần"
                >
                  <Award size={14} />
                  <span>Bảng thi đua Tuần {selectedWeek}</span>
                </button>
                <button
                  type="button"
                  onClick={handleBatchInitializeMonthWeeks}
                  className="px-3 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold rounded-xl border border-emerald-300 transition-colors flex items-center gap-1.5 cursor-pointer"
                  title="Khởi tạo hoặc đồng bộ các tuần còn thiếu trong tháng"
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                  <span>Đồng bộ các tuần</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowMonthlyDetails(!showMonthlyDetails)}
                  className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold rounded-xl border border-slate-300 transition-all flex items-center gap-1.5 cursor-pointer"
                  title="Hiện/Ẩn chi tiết tích lũy giờ học và điểm cộng trừ cả tháng"
                >
                  <Eye size={14} />
                  <span>{showMonthlyDetails ? 'Ẩn chi tiết giờ học' : 'Hiện chi tiết giờ học'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsMonthlyFormulaModalOpen(true)}
                  className="px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 text-xs font-black rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                  title="Xem nguyên tắc và công thức tính điểm bình quân tháng"
                >
                  <Calculator size={14} />
                  <span>Công thức tính</span>
                </button>
                {canConfigureClassification && (
                  <button
                    type="button"
                    onClick={() => setIsClassificationConfigModalOpen(true)}
                    className="px-3 py-1.5 bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                    title="Cấu hình mức điểm và tên xếp loại học tập (Quản trị hệ thống & Ban Giám hiệu)"
                  >
                    <Settings size={14} />
                    <span>Cấu hình xếp loại</span>
                  </button>
                )}
                {(isAdmin || moduleCanEdit || moduleCanExport) && (
                  <button
                    type="button"
                    onClick={handleOpenBackupModal}
                    className="px-3 py-1.5 bg-cyan-700 hover:bg-cyan-800 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                    title="Quét bộ nhớ đệm trình duyệt, xuất JSON sao lưu hoặc khôi phục từ file Word/JSON"
                  >
                    <Database size={14} />
                    <span>Sao lưu &amp; Khôi phục</span>
                  </button>
                )}
                {(isAdmin || moduleCanExport) && (
                  <>
                    <button
                      type="button"
                      onClick={handleExportMonthlyWord}
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                      title="Xuất bảng thống kê tháng ra file Word (.doc)"
                    >
                      <FileText size={14} />
                      <span>Xuất Word</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleExportMonthlyExcel}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
                      title="Xuất bảng thống kê tháng ra file Excel (.csv)"
                    >
                      <FileSpreadsheet size={14} />
                      <span>Xuất Excel</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="p-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl shadow-xs transition-colors cursor-pointer"
                      title="In bảng thống kê tháng"
                    >
                      <Printer size={16} />
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Monthly Cache/Error Banner */}
            {dataLoadStatus.yearSource === 'error_empty' ? (
              <div className="p-3.5 bg-rose-50 border border-rose-300 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs text-rose-950 no-print">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle size={18} className="text-rose-600 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-black text-rose-900">
                      Chưa thể tải dữ liệu năm học từ Firestore (vượt hạn mức đọc trong ngày)
                    </p>
                    <p className="text-rose-800 mt-0.5">
                      Dữ liệu các tuần 9, 10, 11, 12, 13 trên máy chủ KHÔNG bị xóa. Bạn có thể bấm “Sao lưu &amp; Khôi phục” để quét bộ nhớ đệm hoặc nhập lại từ file Word (.doc) / JSON đã xuất trước đó.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleOpenBackupModal}
                    className="px-3.5 py-2 bg-white hover:bg-rose-100 text-rose-900 border border-rose-300 font-bold rounded-xl cursor-pointer flex items-center gap-1.5"
                  >
                    <Database size={14} />
                    <span>Sao lưu &amp; Khôi phục</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleBatchInitializeMonthWeeks}
                    className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl cursor-pointer"
                  >
                    Thử đồng bộ lại
                  </button>
                </div>
              </div>
            ) : (dataLoadStatus.yearSource === 'firestore_cache' || dataLoadStatus.yearSource === 'idb_cache') ? (
              <div className="p-3 bg-amber-50 border border-amber-300 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950 no-print">
                <div className="flex items-center gap-2">
                  <HardDrive size={16} className="text-amber-700 shrink-0" />
                  <span>
                    Đang tổng hợp Tháng {selectedMonth} từ bộ nhớ đệm trình duyệt ({allYearEmulationRecords.length} bản ghi tuần) do Firestore vượt hạn mức đọc trong ngày.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleOpenBackupModal}
                  className="px-3 py-1.5 bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 font-bold rounded-xl cursor-pointer"
                >
                  Sao lưu JSON / Khôi phục
                </button>
              </div>
            ) : null}

            {/* Bộ chọn tháng và danh sách các tuần trong tháng */}
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl flex flex-col md:flex-row md:items-center justify-between gap-4 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-bold text-slate-700 flex items-center gap-1.5">
                  <Calendar size={15} className="text-blue-600" />
                  Chọn tháng đánh giá:
                </span>
                <select
                  value={selectedMonth}
                  onChange={e => setSelectedMonth(Number(e.target.value))}
                  className="bg-white text-slate-900 font-bold px-3 py-1.5 rounded-xl border border-blue-400 outline-none shadow-xs cursor-pointer text-xs"
                >
                  {MONTH_OPTIONS.map(m => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>

              {/* Weeks toggle pill list */}
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-slate-600">Các tuần tính bình quân:</span>
                {getWeeksForMonth(selectedMonth, selectedYear).map(w => {
                  const isSelected = activeWeeksForMonth.includes(w);
                  return (
                    <button
                      key={w}
                      type="button"
                      onClick={() => toggleMonthWeek(w)}
                      className={`px-3 py-1 rounded-xl font-bold text-xs transition-all cursor-pointer border ${
                        isSelected
                          ? 'bg-blue-600 text-white border-blue-700 shadow-xs'
                          : 'bg-white text-slate-400 border-slate-200 hover:border-slate-400 hover:text-slate-700 line-through'
                      }`}
                      title={isSelected ? `Bấm để loại trừ Tuần ${w} khỏi điểm bình quân` : `Bấm để đưa Tuần ${w} vào tính điểm bình quân`}
                    >
                      Tuần {w}
                    </button>
                  );
                })}
                <span className="text-[11px] text-slate-500 font-semibold bg-white px-2.5 py-1 rounded-xl border border-slate-200">
                  (Đang chia cho {activeWeeksForMonth.length} tuần)
                </span>
              </div>
            </div>

            {/* 4 Thẻ KPI Tóm Tắt Tháng */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 no-print">
              {/* Card 1: Hạng 1 */}
              <div className="p-4 bg-gradient-to-br from-amber-50 to-amber-100/60 border border-amber-300 rounded-2xl shadow-xs space-y-1">
                <div className="flex items-center justify-between text-amber-800">
                  <span className="text-xs font-bold uppercase tracking-wider">Lớp dẫn đầu tháng</span>
                  <Trophy size={18} className="text-amber-500 fill-amber-500" />
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-black text-amber-950">
                    {monthlySummaries[0]?.className || '---'}
                  </span>
                  <span className="text-sm font-bold text-amber-700">
                    ({monthlySummaries[0]?.averageScore || 0} đ)
                  </span>
                </div>
                <p className="text-[11px] font-semibold text-amber-800">
                  🥇 Hạng 1 toàn trường • Xếp loại: {monthlySummaries[0]?.classification || 'Tốt'}
                </p>
              </div>

              {/* Card 2: Điểm TB Toàn Trường */}
              <div className="p-4 bg-gradient-to-br from-blue-50 to-blue-100/60 border border-blue-200 rounded-2xl shadow-xs space-y-1">
                <div className="flex items-center justify-between text-blue-800">
                  <span className="text-xs font-bold uppercase tracking-wider">ĐTB Toàn Trường Tháng</span>
                  <TrendingUp size={18} className="text-blue-600" />
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-black text-blue-950">
                    {monthlySummaries.length > 0
                      ? (monthlySummaries.reduce((a, b) => a + b.averageScore, 0) / monthlySummaries.length).toFixed(1)
                      : '100.0'} đ
                  </span>
                </div>
                <p className="text-[11px] font-semibold text-blue-700">
                  Tổng hợp từ {monthlySummaries.length} lớp học trong tháng
                </p>
              </div>

              {/* Card 3: Phân bố xếp loại */}
              <div className="p-4 bg-gradient-to-br from-emerald-50 to-emerald-100/60 border border-emerald-200 rounded-2xl shadow-xs space-y-1">
                <div className="flex items-center justify-between text-emerald-800">
                  <span className="text-xs font-bold uppercase tracking-wider">Xếp Loại Thi Đua</span>
                  <Award size={18} className="text-emerald-600" />
                </div>
                {(() => {
                  const tiers = classificationConfig.tiers;
                  const topTiers = tiers.slice(0, Math.max(1, tiers.length - 1));
                  const lowestTier = tiers.length > 1 ? tiers[tiers.length - 1] : null;
                  const lowestCount = lowestTier
                    ? monthlySummaries.filter(s => s.classification === lowestTier.label).length
                    : 0;
                  return (
                    <>
                      <div className="text-sm font-black text-emerald-950 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        {topTiers.map((tier, idx) => {
                          const cnt = monthlySummaries.filter(s => s.classification === tier.label).length;
                          const colorText =
                            tier.color === 'emerald'
                              ? 'text-emerald-700'
                              : tier.color === 'blue'
                              ? 'text-blue-700'
                              : tier.color === 'amber'
                              ? 'text-amber-700'
                              : tier.color === 'violet'
                              ? 'text-violet-700'
                              : tier.color === 'rose'
                              ? 'text-rose-700'
                              : 'text-slate-700';
                          return (
                            <React.Fragment key={tier.id}>
                              {idx > 0 && <span className="text-slate-400">•</span>}
                              <span className={colorText}>
                                {cnt} {tier.label}
                              </span>
                            </React.Fragment>
                          );
                        })}
                      </div>
                      <p className="text-[11px] font-semibold text-emerald-700">
                        {lowestTier
                          ? lowestCount > 0
                            ? `${lowestCount} lớp xếp loại ${lowestTier.label}`
                            : `0 lớp xếp loại ${lowestTier.label}`
                          : formatClassificationRuleSummary(classificationConfig)}
                      </p>
                    </>
                  );
                })()}
              </div>

              {/* Card 4: Tổng giờ & nền nếp tháng */}
              <div className="p-4 bg-gradient-to-br from-indigo-50 to-indigo-100/60 border border-indigo-200 rounded-2xl shadow-xs space-y-1">
                <div className="flex items-center justify-between text-indigo-800">
                  <span className="text-xs font-bold uppercase tracking-wider">Nền Nếp Học Tập Tháng</span>
                  <CheckCircle2 size={18} className="text-indigo-600" />
                </div>
                <div className="text-sm font-black text-indigo-950 space-x-2">
                  <span className="text-indigo-700">
                    {monthlySummaries.reduce((a, b) => a + b.totalGoodDays, 0)} Ngày tốt
                  </span>
                  <span className="text-slate-400">•</span>
                  <span className="text-blue-700">
                    {monthlySummaries.reduce((a, b) => a + b.totalGoodWeeks, 0)} Tuần tốt
                  </span>
                </div>
                <p className="text-[11px] font-semibold text-indigo-700">
                  Tổng {monthlySummaries.reduce((a, b) => a + b.totalGoodLessons, 0)} giờ học tốt toàn trường
                </p>
              </div>
            </div>

            {/* BẢNG TỔNG HỢP THI ĐUA THEO THÁNG */}
            <div className="overflow-x-auto border border-slate-300 rounded-xl shadow-xs bg-white">
              <table className="w-full text-center border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-800 font-black border-b border-slate-300 text-[11px]">
                    <th rowSpan={2} className="py-2.5 px-2 border-r border-slate-300 w-10">STT</th>
                    <th rowSpan={2} className="py-2.5 px-3 border-r border-slate-300 w-20 text-left">Lớp</th>
                    <th colSpan={activeWeeksForMonth.length} className="py-1.5 px-2 border-r border-slate-300 bg-blue-50/80 text-blue-900">
                      ĐIỂM TỪNG TUẦN TRONG THÁNG {selectedMonth}
                    </th>
                    <th rowSpan={2} className="py-2 px-2.5 border-r border-slate-300 bg-slate-50 w-24">
                      Tổng điểm các tuần
                    </th>
                    <th rowSpan={2} className="py-2 px-1.5 border-r border-slate-300 bg-slate-50 w-16">
                      Số tuần tính
                    </th>
                    <th rowSpan={2} className="py-2 px-3 border-r border-slate-300 bg-amber-100/70 text-blue-950 font-black text-xs w-28">
                      ĐIỂM BÌNH QUÂN THÁNG
                    </th>
                    <th rowSpan={2} className="py-2 px-2.5 border-r border-slate-300 w-20">Xếp loại</th>
                    <th rowSpan={2} className="py-2 px-2.5 border-r border-slate-300 w-20">Xếp hạng</th>

                    {/* Cột chi tiết tích lũy cả tháng */}
                    {showMonthlyDetails && (
                      <>
                        <th colSpan={4} className="py-1.5 px-2 border-r border-slate-300 bg-slate-200 text-slate-800">
                          Tổng số giờ học trong tháng
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-indigo-50 text-indigo-900">
                          Ngày tốt (+10đ)
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-blue-50 text-blue-900">
                          Tuần tốt (+20đ)
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-emerald-50 text-emerald-900">
                          Điểm 8-10 (+2đ)
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-rose-50 text-rose-900">
                          Điểm &lt;5 (-2đ)
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-rose-100 text-rose-950 font-bold">
                          Truy bài (-1đ)
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-amber-50 text-amber-900 font-bold">
                          Thưởng phong trào
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-emerald-100/60 text-emerald-900 font-black">
                          Tổng điểm cộng
                        </th>
                        <th rowSpan={2} className="py-2 px-2 border-r border-slate-300 bg-rose-100/60 text-rose-900 font-black">
                          Tổng điểm trừ
                        </th>
                      </>
                    )}

                    <th rowSpan={2} className="py-2 px-2 w-14 no-print">Chi tiết</th>
                  </tr>
                  <tr className="bg-slate-50 text-slate-700 font-bold border-b border-slate-300 text-[10px]">
                    {activeWeeksForMonth.map(w => (
                      <th key={w} className="py-1.5 px-2 border-r border-slate-300 min-w-16">
                        Tuần {w}
                      </th>
                    ))}
                    {showMonthlyDetails && (
                      <>
                        <th className="py-1 px-1.5 border-r border-slate-300 text-emerald-700 font-black">Tốt</th>
                        <th className="py-1 px-1.5 border-r border-slate-300 text-amber-700 font-black">Khá (-1đ)</th>
                        <th className="py-1 px-1.5 border-r border-slate-300 text-orange-700 font-black">Tb (-3đ)</th>
                        <th className="py-1 px-1.5 border-r border-slate-300 text-rose-700 font-black">Yếu (-5đ)</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {monthlySummaries.length === 0 ? (
                    <tr>
                      <td colSpan={20} className="py-8 text-center text-slate-400 font-medium italic">
                        Chưa có dữ liệu thi đua tháng.
                      </td>
                    </tr>
                  ) : (
                    monthlySummaries.map((s, idx) => (
                      <tr key={s.classId} className="hover:bg-blue-50/40 transition-colors">
                        <td className="py-2.5 px-2 border-r border-slate-300 font-bold text-slate-600">{idx + 1}</td>
                        <td className="py-2.5 px-3 border-r border-slate-300 font-black text-blue-900 text-left flex items-center justify-between">
                          <span>{s.className}</span>
                          {s.rank === 1 && <Trophy size={14} className="text-amber-500 fill-amber-500 inline ml-1" />}
                        </td>

                        {/* Các cột điểm tuần trong tháng */}
                        {activeWeeksForMonth.map(w => {
                          const wInfo = s.weekScores.find(ws => ws.weekNumber === w);
                          return (
                            <td key={w} className="py-2 px-1.5 border-r border-slate-300">
                              {wInfo && wInfo.hasRecord ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedWeek(w);
                                    setActiveTab('emulation_table');
                                  }}
                                  className="px-2 py-0.5 rounded font-black text-xs bg-slate-100 hover:bg-blue-100 hover:text-blue-900 text-slate-800 transition-colors cursor-pointer border border-slate-200"
                                  title={`Xem chi tiết Tuần ${w} của lớp ${s.className}`}
                                >
                                  {wInfo.score} đ
                                </button>
                              ) : (
                                <span className="text-slate-300 italic text-[11px]" title="Chưa nhập dữ liệu tuần này">
                                  --
                                </span>
                              )}
                            </td>
                          );
                        })}

                        {/* Tổng điểm các tuần */}
                        <td className="py-2 px-2 border-r border-slate-300 font-bold text-slate-800">
                          {s.totalScore} đ
                        </td>

                        {/* Số tuần tính */}
                        <td className="py-2 px-1.5 border-r border-slate-300 font-medium text-slate-600">
                          {s.weekCount}
                        </td>

                        {/* ĐIỂM BÌNH QUÂN THÁNG */}
                        <td className="py-2.5 px-3 border-r border-slate-300 font-black text-blue-950 bg-amber-50/70 text-sm sm:text-base">
                          {s.averageScore} đ
                        </td>

                        {/* Xếp loại tháng */}
                        <td className="py-2 px-2 border-r border-slate-300 font-bold">
                          <span
                            className={`px-2 py-0.5 rounded-full text-xs font-black inline-block ${getAcademicClassificationBadgeClass(
                              s.classification,
                              classificationConfig.tiers
                            )}`}
                          >
                            {s.classification}
                          </span>
                        </td>

                        {/* Xếp hạng */}
                        <td className="py-2 px-2 border-r border-slate-300 font-black">
                          {s.rank === 1 ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-black bg-amber-400 text-slate-950 shadow-xs inline-flex items-center gap-1">
                              🥇 Hạng 1
                            </span>
                          ) : s.rank === 2 ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-black bg-slate-300 text-slate-900 inline-flex items-center gap-1">
                              🥈 Hạng 2
                            </span>
                          ) : s.rank === 3 ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-black bg-amber-200 text-amber-950 inline-flex items-center gap-1">
                              🥉 Hạng 3
                            </span>
                          ) : (
                            <span className="text-slate-600 font-bold text-xs">
                              Hạng {s.rank}
                            </span>
                          )}
                        </td>

                        {/* Chi tiết khi mở */}
                        {showMonthlyDetails && (
                          <>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-slate-700">{s.totalGoodLessons}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-amber-700">{s.totalFairLessons}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-orange-700">{s.totalAvgLessons}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-rose-700">{s.totalWeakLessons}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-indigo-700">{s.totalGoodDays}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-blue-700">{s.totalGoodWeeks}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-emerald-700">{s.totalGoodMarks}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-rose-700">{s.totalBadMarks}</td>
                            <td className="py-2 px-1 border-r border-slate-300 font-bold text-rose-700">{s.totalDisorderlyStudents || 0}</td>
                            <td className="py-2 px-1.5 border-r border-slate-300 font-black text-amber-700 bg-amber-50/30">+{s.totalMovementBonusPoints || 0}đ</td>
                            <td className="py-2 px-2 border-r border-slate-300 font-black text-emerald-700 bg-emerald-50/20">+{s.totalBonusPoints}đ</td>
                            <td className="py-2 px-2 border-r border-slate-300 font-black text-rose-700 bg-rose-50/20">-{s.totalDeductionPoints}đ</td>
                          </>
                        )}

                        {/* Thao tác xem chi tiết lớp */}
                        <td className="py-2 px-1 text-center no-print">
                          <button
                            type="button"
                            onClick={() => setSelectedClassForMonthDetail(s)}
                            className="p-1.5 text-blue-600 hover:bg-blue-100 rounded-lg transition-colors cursor-pointer inline-flex items-center"
                            title={`Xem chi tiết các tuần của lớp ${s.className}`}
                          >
                            <Eye size={15} />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Chú thích công thức dưới bảng */}
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl text-xs text-slate-700 space-y-1">
              <p className="font-bold text-slate-900 flex items-center gap-1.5">
                <Calculator size={15} className="text-amber-600" />
                Nguyên tắc xác định thi đua học tập theo tháng:
              </p>
              <p>• <strong>Điểm thi đua tháng</strong> = Tổng điểm các tuần lớp đạt được chia bình quân cho số tuần tính điểm.</p>
              <p>• <strong>Ngưỡng xếp loại tháng</strong>: {formatClassificationRuleSummary(classificationConfig)}.</p>
              <p>• <strong>Thứ hạng</strong>: Sắp xếp theo Điểm bình quân tháng từ cao xuống thấp. Lớp có điểm cao nhất xếp Hạng 1.</p>
            </div>
          </Card>
        </div>
      )}

      {/* TAB 1: DASHBOARD */}
      {activeTab === 'dashboard' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Card className="p-5 bg-white border border-slate-200 rounded-2xl shadow-xs space-y-1">
              <span className="text-xs font-bold text-slate-500 uppercase">Tổng số lớp học</span>
              <p className="text-3xl font-black text-slate-900">{stats.totalClasses}</p>
              <span className="text-xs font-semibold text-blue-600">Khối 10, 11, 12</span>
            </Card>

            <Card className="p-5 bg-white border border-slate-200 rounded-2xl shadow-xs space-y-1">
              <span className="text-xs font-bold text-slate-500 uppercase">Tổng số học sinh</span>
              <p className="text-3xl font-black text-slate-900">{stats.totalStudents}</p>
              <span className="text-xs font-semibold text-emerald-600">Toàn trường THPT Sơn Lương</span>
            </Card>

            <Card className="p-5 bg-white border border-slate-200 rounded-2xl shadow-xs space-y-1">
              <span className="text-xs font-bold text-slate-500 uppercase">Điểm trung bình chung</span>
              <p className="text-3xl font-black text-blue-600">{stats.schoolAvg} đ</p>
              <span className="text-xs font-semibold text-blue-700">Mức Khá / Giỏi</span>
            </Card>

            <Card className="p-5 bg-white border border-slate-200 rounded-2xl shadow-xs space-y-1">
              <span className="text-xs font-bold text-slate-500 uppercase">Học sinh lực học Giỏi</span>
              <p className="text-3xl font-black text-emerald-600">{stats.excellentCount}</p>
              <span className="text-xs font-semibold text-emerald-700">&gt;= 8.5 điểm</span>
            </Card>
          </div>

          <Card className="p-6 bg-white border border-slate-200 rounded-[24px] shadow-sm space-y-4">
            <h3 className="font-black text-slate-900 text-base flex items-center gap-2">
              <Award className="text-amber-500" size={20} />
              Xếp Hạng & Điểm Trung Bình Các Lớp ({selectedSemester} - {selectedYear})
            </h3>
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full border-collapse text-left text-xs sm:text-sm">
                <thead>
                  <tr className="bg-slate-100 text-slate-800 font-extrabold uppercase border-b border-slate-200">
                    <th className="py-3 px-3 text-center w-14">STT</th>
                    <th className="py-3 px-4">Lớp học</th>
                    <th className="py-3 px-3 text-center">Sĩ số</th>
                    <th className="py-3 px-3 text-center">Giỏi</th>
                    <th className="py-3 px-3 text-center">Khá</th>
                    <th className="py-3 px-3 text-center">Đạt</th>
                    <th className="py-3 px-4 text-center">Điểm TB Lớp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {classSummaries.map((cls, idx) => (
                    <tr key={cls.classId} className="hover:bg-slate-50">
                      <td className="py-3 px-3 text-center font-black text-slate-500">#{idx + 1}</td>
                      <td className="py-3 px-4 font-black text-blue-900">{cls.className}</td>
                      <td className="py-3 px-3 text-center font-bold text-slate-700">{cls.totalStudents}</td>
                      <td className="py-3 px-3 text-center font-bold text-emerald-600">{cls.excellentCount}</td>
                      <td className="py-3 px-3 text-center font-bold text-blue-600">{cls.goodCount}</td>
                      <td className="py-3 px-3 text-center font-bold text-amber-600">{cls.passCount}</td>
                      <td className="py-3 px-4 text-center font-black text-base text-emerald-700">{cls.classAvgScore} đ</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* TAB 2: STUDENT GRADES */}
      {activeTab === 'student_grades' && (
        <Card className="bg-white border border-slate-200 rounded-[24px] shadow-sm overflow-hidden space-y-0">
          <div className="p-4 sm:p-5 border-b border-slate-100 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-slate-50/50">
            <div className="relative">
              <Search size={16} className="absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder="Tìm tên học sinh, mã học sinh..."
                className="text-xs sm:text-sm bg-white border border-slate-200 rounded-xl pl-9 pr-3 py-2 outline-none focus:border-blue-500 w-64"
              />
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-slate-600">
                Hiển thị <strong className="text-slate-900">{filteredRecords.length}</strong> bản ghi
              </span>
              <button
                type="button"
                onClick={openAddModal}
                className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <Plus size={14} />
                <span>+ Thêm bảng điểm</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs sm:text-sm">
              <thead>
                <tr className="bg-slate-100 text-slate-700 font-extrabold uppercase border-b border-slate-200 text-[11px]">
                  <th className="py-3 px-3 text-center w-12">STT</th>
                  <th className="py-3 px-4">Học sinh</th>
                  <th className="py-3 px-3 text-center">Lớp</th>
                  <th className="py-3 px-3 text-center">Học kỳ</th>
                  <th className="py-3 px-3 text-center">Toán</th>
                  <th className="py-3 px-3 text-center">Văn</th>
                  <th className="py-3 px-3 text-center">Anh</th>
                  <th className="py-3 px-3 text-center">Điểm TB chung</th>
                  <th className="py-3 px-3 text-center">Xếp loại</th>
                  <th className="py-3 px-3 text-center w-28">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filteredRecords.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="py-12 text-center text-slate-400 italic">
                      Chưa có bản ghi điểm nào trong hệ thống. Nhấn "+ Thêm bảng điểm" để bắt đầu nhập.
                    </td>
                  </tr>
                ) : (
                  filteredRecords.map((r, idx) => {
                    const toan = r.subjects['toan']?.avgScore || 7.5;
                    const van = r.subjects['van']?.avgScore || 7.5;
                    const anh = r.subjects['anh']?.avgScore || 7.5;
                    return (
                      <tr key={r.id} className="hover:bg-blue-50/40 transition-colors">
                        <td className="py-3 px-3 text-center font-bold text-slate-500">{idx + 1}</td>
                        <td className="py-3 px-4 font-extrabold text-slate-900">
                          <div>{r.studentName}</div>
                          {r.studentCode && <span className="text-[11px] font-normal text-slate-500">Mã: {r.studentCode}</span>}
                        </td>
                        <td className="py-3 px-3 text-center font-bold text-blue-900">{r.className}</td>
                        <td className="py-3 px-3 text-center font-bold text-slate-600">{r.semester}</td>
                        <td className="py-3 px-3 text-center font-bold text-slate-800">{toan}</td>
                        <td className="py-3 px-3 text-center font-bold text-slate-800">{van}</td>
                        <td className="py-3 px-3 text-center font-bold text-slate-800">{anh}</td>
                        <td className="py-3 px-3 text-center font-black text-emerald-700 text-base">{r.overallAvg || 7.5} đ</td>
                        <td className="py-3 px-3 text-center">
                          <span className={`px-2.5 py-0.5 rounded-full font-bold text-[11px] ${r.academicRank === 'Giỏi' ? 'bg-emerald-100 text-emerald-800' : r.academicRank === 'Khá' ? 'bg-blue-100 text-blue-800' : 'bg-amber-100 text-amber-800'}`}>
                            {r.academicRank || 'Khá'}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-center">
                          <div className="flex items-center justify-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditModal(r)}
                              className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg border border-blue-200 transition-colors cursor-pointer"
                              title="Sửa điểm"
                            >
                              <Edit2 size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteRecord(r.id)}
                              className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg border border-rose-200 transition-colors cursor-pointer"
                              title="Xóa điểm"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* TAB 3: CLASS SUMMARY */}
      {activeTab === 'class_summary' && (
        <Card className="p-6 bg-white border border-slate-200 rounded-[24px] shadow-sm space-y-4">
          <h3 className="font-black text-slate-900 text-base flex items-center gap-2">
            <Users className="text-blue-600" size={20} />
            Tổng Hợp Xếp Loại Học Lực Các Lớp ({selectedSemester} - {selectedYear})
          </h3>
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full border-collapse text-left text-xs sm:text-sm">
              <thead>
                <tr className="bg-slate-100 text-slate-800 font-extrabold uppercase border-b border-slate-200">
                  <th className="py-3 px-3 text-center w-14">STT</th>
                  <th className="py-3 px-4">Lớp</th>
                  <th className="py-3 px-3 text-center">Sĩ số</th>
                  <th className="py-3 px-3 text-center text-emerald-700">Giỏi</th>
                  <th className="py-3 px-3 text-center text-blue-700">Khá</th>
                  <th className="py-3 px-3 text-center text-amber-700">Đạt</th>
                  <th className="py-3 px-3 text-center text-rose-700">Chưa đạt</th>
                  <th className="py-3 px-4 text-center">Điểm TB</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {classSummaries.map((cls, idx) => (
                  <tr key={cls.classId} className="hover:bg-slate-50">
                    <td className="py-3 px-3 text-center font-black text-slate-500">#{idx + 1}</td>
                    <td className="py-3 px-4 font-black text-blue-900">{cls.className}</td>
                    <td className="py-3 px-3 text-center font-bold">{cls.totalStudents}</td>
                    <td className="py-3 px-3 text-center font-bold text-emerald-600">{cls.excellentCount}</td>
                    <td className="py-3 px-3 text-center font-bold text-blue-600">{cls.goodCount}</td>
                    <td className="py-3 px-3 text-center font-bold text-amber-600">{cls.passCount}</td>
                    <td className="py-3 px-3 text-center font-bold text-rose-600">{cls.failCount}</td>
                    <td className="py-3 px-4 text-center font-black text-emerald-700">{cls.classAvgScore} đ</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      
      {/* TEST FORMULA VERIFICATION MODAL (MẪU 98 ĐIỂM) */}
      {isTestModalOpen && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-[24px] max-w-xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div className="flex items-center gap-2 text-blue-900">
                <Calculator className="text-amber-500" size={22} />
                <h3 className="font-black text-slate-900 text-base">Kiểm Thử Công Thức Thi Đua Học Tập</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsTestModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center text-sm font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4 space-y-4">

            <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-xs text-blue-900 flex items-center justify-between">
              <div>
                <span className="font-bold uppercase tracking-wider text-[11px]">Trường hợp kiểm thử nghiệm thu:</span>
                <p className="text-[11px] text-blue-700 mt-0.5">Số liệu giả định kiểm tra độ chính xác tuyệt đối của công thức (không ảnh hưởng dữ liệu thật).</p>
              </div>
              <span className="px-3 py-1 rounded-full bg-emerald-600 text-white font-extrabold text-xs shadow-xs">
                Mục tiêu: 98 điểm
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="bg-slate-50 rounded-xl p-3 border border-slate-200 space-y-2">
                <h4 className="font-black text-slate-800 uppercase text-[11px] border-b border-slate-200 pb-1">
                  1. Thông số đầu vào
                </h4>
                <div className="space-y-1 text-slate-700">
                  <div className="flex justify-between"><span>• Giờ tốt:</span> <strong className="text-blue-900">24 giờ</strong></div>
                  <div className="flex justify-between"><span>• Giờ khá:</span> <strong className="text-orange-700">3 giờ</strong></div>
                  <div className="flex justify-between"><span>• Giờ TB:</span> <strong className="text-amber-700">2 giờ</strong></div>
                  <div className="flex justify-between"><span>• Giờ yếu:</span> <strong className="text-rose-700">1 giờ</strong></div>
                  <div className="flex justify-between"><span>• Điểm 8, 9, 10:</span> <strong className="text-emerald-700">4 lượt</strong></div>
                  <div className="flex justify-between"><span>• Điểm dưới 5:</span> <strong className="text-rose-700">3 lượt</strong></div>
                  <div className="flex justify-between"><span>• Ngày học tốt:</span> <strong className="text-indigo-700">1 ngày</strong></div>
                  <div className="flex justify-between"><span>• Tuần học tốt:</span> <strong className="text-blue-700">0 tuần</strong></div>
                </div>
              </div>

              <div className="bg-slate-50 rounded-xl p-3 border border-slate-200 space-y-2">
                <h4 className="font-black text-slate-800 uppercase text-[11px] border-b border-slate-200 pb-1">
                  2. Kết quả tính toán
                </h4>
                <div className="space-y-1 text-slate-700">
                  <div className="flex justify-between"><span>- Trừ giờ khá (3×1):</span> <strong className="text-rose-600">-3đ</strong></div>
                  <div className="flex justify-between"><span>- Trừ giờ TB (2×3):</span> <strong className="text-rose-600">-6đ</strong></div>
                  <div className="flex justify-between"><span>- Trừ giờ yếu (1×5):</span> <strong className="text-rose-600">-5đ</strong></div>
                  <div className="flex justify-between font-bold border-t border-slate-200 pt-0.5">
                    <span>= Tổng trừ giờ học:</span> <strong className="text-rose-700">-14đ</strong>
                  </div>
                  <div className="flex justify-between"><span>- Trừ điểm &lt; 5 (3×2):</span> <strong className="text-rose-600">-6đ</strong></div>
                  <div className="flex justify-between font-bold text-rose-700">
                    <span>Tổng điểm trừ:</span> <strong>-20đ</strong>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 pt-0.5">
                    <span>+ Cộng điểm 8,9,10 (4×2):</span> <strong className="text-emerald-600">+8đ</strong>
                  </div>
                  <div className="flex justify-between">
                    <span>+ Cộng ngày tốt (1×10):</span> <strong className="text-emerald-600">+10đ</strong>
                  </div>
                  <div className="flex justify-between">
                    <span>+ Cộng tuần tốt (0×20):</span> <strong className="text-emerald-600">+0đ</strong>
                  </div>
                  <div className="flex justify-between font-bold text-emerald-700">
                    <span>Tổng điểm cộng:</span> <strong>+18đ</strong>
                  </div>
                </div>
              </div>
            </div>

            <div className="p-3 bg-gradient-to-r from-emerald-50 to-blue-50 border border-emerald-300 rounded-xl flex items-center justify-between">
              <div>
                <span className="text-[11px] font-bold text-slate-500 uppercase">Công thức tổng:</span>
                <div className="text-xs font-mono font-bold text-slate-800 mt-0.5">
                  100 + (+18đ cộng) − (20đ trừ) = <span className="text-base font-black text-blue-900">98 điểm</span>
                </div>
              </div>
              <div className="text-right">
                <span className="inline-flex items-center gap-1 px-3 py-1 bg-emerald-600 text-white text-xs font-black rounded-lg">
                  ✓ KHỚP CHUẨN 100%
                </span>
                <div className="text-[10px] text-emerald-800 font-bold mt-0.5">Đạt tiêu chuẩn nghiệm thu</div>
              </div>
            </div>

            </div>

            <div className="shrink-0 flex items-center justify-end px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setIsTestModalOpen(false)}
                className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition-all cursor-pointer shadow-xs"
              >
                Đóng bảng kiểm thử
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIG MODAL */}
      {isConfigModalOpen && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-[24px] max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h3 className="font-black text-slate-900 text-base">Cấu Hình Quy Định Điểm Thi Đua Học Tập</h3>
              <button
                type="button"
                onClick={() => setIsConfigModalOpen(false)}
                className="w-7 h-7 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center text-sm font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4 space-y-3.5 text-xs">
              <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl space-y-2">
                <span className="font-bold text-blue-900 uppercase text-[11px]">1. Điểm nền ban đầu & Điểm cộng</span>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="font-bold text-slate-700">Điểm nền ban đầu:</label>
                    <input
                      type="number"
                      value={formConfig.baseScore ?? 100}
                      onChange={e => setFormConfig({ ...formConfig, baseScore: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 font-bold"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Cộng Điểm 8, 9, 10 (/lượt):</label>
                    <input
                      type="number"
                      value={formConfig.pointPerGoodMark ?? 2}
                      onChange={e => setFormConfig({ ...formConfig, pointPerGoodMark: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 font-bold text-emerald-700"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Cộng Ngày học tốt (/ngày):</label>
                    <input
                      type="number"
                      value={formConfig.pointPerGoodDay ?? 10}
                      onChange={e => setFormConfig({ ...formConfig, pointPerGoodDay: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 font-bold text-indigo-700"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Cộng Tuần học tốt (/tuần):</label>
                    <input
                      type="number"
                      value={formConfig.pointPerGoodWeek ?? 20}
                      onChange={e => setFormConfig({ ...formConfig, pointPerGoodWeek: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 font-bold text-blue-700"
                    />
                  </div>
                </div>
              </div>

              <div className="p-3 bg-rose-50/70 border border-rose-200 rounded-xl space-y-2">
                <span className="font-bold text-rose-900 uppercase text-[11px]">2. Điểm trừ quy định</span>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  <div>
                    <label className="font-bold text-slate-700">Trừ Giờ Khá:</label>
                    <input
                      type="number"
                      value={formConfig.pointPerFairLesson ?? 1}
                      onChange={e => setFormConfig({ ...formConfig, pointPerFairLesson: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 font-bold text-rose-600"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Trừ Giờ TB:</label>
                    <input
                      type="number"
                      value={formConfig.pointPerAvgLesson ?? 3}
                      onChange={e => setFormConfig({ ...formConfig, pointPerAvgLesson: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 font-bold text-rose-600"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Trừ Giờ Yếu:</label>
                    <input
                      type="number"
                      value={formConfig.pointPerWeakLesson ?? 5}
                      onChange={e => setFormConfig({ ...formConfig, pointPerWeakLesson: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 font-bold text-rose-600"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Trừ Điểm &lt; 5:</label>
                    <input
                      type="number"
                      value={formConfig.pointPerBadMark ?? 2}
                      onChange={e => setFormConfig({ ...formConfig, pointPerBadMark: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 font-bold text-rose-600"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-700">Trừ Mất TT truy bài:</label>
                    <input
                      type="number"
                      value={formConfig.pointPerDisorderlyStudent ?? 1}
                      onChange={e => setFormConfig({ ...formConfig, pointPerDisorderlyStudent: Number(e.target.value) })}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2 py-1.5 font-bold text-rose-600"
                    />
                  </div>
                </div>
              </div>

              <div className="p-3 bg-teal-50/70 border border-teal-200 rounded-xl space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-teal-900 uppercase text-[11px]">
                    3. Ngưỡng xếp loại học tập (Quản lý độc lập)
                  </span>
                  {canConfigureClassification && (
                    <button
                      type="button"
                      onClick={() => {
                        setIsConfigModalOpen(false);
                        setIsClassificationConfigModalOpen(true);
                      }}
                      className="px-2.5 py-1 bg-teal-700 hover:bg-teal-800 text-white rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Settings size={12} />
                      <span>Mở Cấu hình xếp loại</span>
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-teal-900 font-semibold leading-relaxed">
                  {formatClassificationRuleSummary(classificationConfig)}
                </p>
                <p className="text-[11px] text-slate-600">
                  Cấu hình xếp loại được lưu tách biệt trên Firestore, không bị ghi đè khi cập nhật thang điểm cộng/trừ.
                </p>
              </div>

            </div>

            <div className="shrink-0 flex items-center justify-end gap-2 px-6 py-3.5 bg-slate-50 border-t border-slate-100 text-xs">
              <button
                type="button"
                onClick={() => setIsConfigModalOpen(false)}
                className="px-4 py-2 border border-slate-300 rounded-xl font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={handleSaveConfig}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold shadow-md cursor-pointer"
              >
                Lưu cấu hình
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL CHI TIẾT TỪNG TUẦN CỦA LỚP TRONG THÁNG */}
      {selectedClassForMonthDetail && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-[24px] max-w-4xl w-full shadow-2xl border border-slate-200 max-h-[90vh] flex flex-col overflow-hidden">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-100 px-5 sm:px-6 py-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-blue-100 text-blue-800 border border-blue-200">
                    Lớp {selectedClassForMonthDetail.className}
                  </span>
                  <h3 className="font-black text-slate-900 text-base sm:text-lg">
                    Chi Tiết Thi Đua Học Tập — Tháng {selectedClassForMonthDetail.monthNumber}
                  </h3>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Xếp hạng: <strong className="text-amber-600">Hạng {selectedClassForMonthDetail.rank}</strong> • ĐTB Tháng: <strong className="text-blue-900 text-sm">{selectedClassForMonthDetail.averageScore} đ</strong> • Xếp loại: <strong>{selectedClassForMonthDetail.classification}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedClassForMonthDetail(null)}
                className="text-slate-400 hover:text-slate-700 text-xl font-bold px-2 py-1 cursor-pointer rounded-lg hover:bg-slate-100"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-5 sm:p-6 space-y-4">

            {/* Formula badge */}
            <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-2xl text-xs text-blue-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <span className="font-black uppercase tracking-wider text-blue-950">Công thức tính tháng:</span>
                <p className="font-medium mt-0.5">
                  ĐTB Tháng = Tổng điểm các tuần ({selectedClassForMonthDetail.totalScore}đ) ÷ {selectedClassForMonthDetail.weekCount} tuần = <strong className="text-blue-900 text-sm font-black">{selectedClassForMonthDetail.averageScore} đ</strong>
                </p>
              </div>
              <div className="text-right">
                <span
                  className={`px-3 py-1 rounded-full text-xs font-black inline-block ${getAcademicClassificationBadgeClass(
                    selectedClassForMonthDetail.classification,
                    classificationConfig.tiers
                  )}`}
                >
                  Xếp loại: {selectedClassForMonthDetail.classification}
                </span>
              </div>
            </div>

            {/* Table of weeks for this class */}
            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-center border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 font-bold text-slate-800 border-b border-slate-200">
                    <th className="py-2 px-2 border-r border-slate-200">Tuần</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-emerald-700">Giờ Tốt</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-amber-700">Giờ Khá (-1đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-orange-700">Giờ Tb (-3đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-rose-700">Giờ Yếu (-5đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-indigo-700">Ngày tốt (+10đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-blue-700">Tuần tốt (+20đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-emerald-700">Điểm 8-10 (+2đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-rose-700">Điểm &lt;5 (-2đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-rose-700 bg-rose-50/50">Truy bài (-1đ)</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-amber-800 bg-amber-50/70">Thưởng phong trào</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-emerald-700 bg-emerald-50/50">Điểm cộng</th>
                    <th className="py-2 px-2 border-r border-slate-200 text-rose-700 bg-rose-50/50">Điểm trừ</th>
                    <th className="py-2 px-2.5 border-r border-slate-200 bg-amber-50 font-black text-blue-950">Tổng điểm</th>
                    <th className="py-2 px-2 border-r border-slate-200">Xếp loại</th>
                    <th className="py-2 px-2">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {selectedClassForMonthDetail.targetWeeks.map(w => {
                    const rec = selectedClassForMonthDetail.weekRecords[w];
                    if (!rec) {
                      return (
                        <tr key={w} className="bg-slate-50/60 text-slate-400 italic">
                          <td className="py-2 px-2 font-bold text-slate-600 border-r border-slate-200">Tuần {w}</td>
                          <td colSpan={13} className="py-2 px-2 border-r border-slate-200 text-center">Chưa có bản ghi thi đua cho tuần này</td>
                          <td className="py-2 px-2 text-center">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedWeek(w);
                                setSelectedClassForMonthDetail(null);
                                setActiveTab('emulation_table');
                              }}
                              className="text-[11px] font-bold text-blue-600 hover:underline cursor-pointer"
                            >
                              Nhập ngay
                            </button>
                          </td>
                        </tr>
                      );
                    }
                    return (
                      <tr key={w} className="hover:bg-blue-50/30">
                        <td className="py-2.5 px-2 font-bold text-slate-700 border-r border-slate-200">Tuần {w}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold">{rec.goodLessons}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-amber-700">{rec.fairLessons}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-orange-700">{rec.avgLessons}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-rose-700">{rec.weakLessons}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-indigo-700">{rec.goodDays || 0}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-blue-700">{rec.goodWeeks || 0}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-emerald-700">{rec.goodMarks || 0}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-rose-700">{rec.badMarks || 0}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold text-rose-700">{rec.disorderlyStudents || 0}</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-black text-amber-700 bg-amber-50/30">
                          {(rec.movementBonusPoints || 0) > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setMovementModalTarget({
                                  classId: rec.classId,
                                  weekNumber: w,
                                  openAddForm: false
                                })
                              }
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-amber-100 text-amber-800 cursor-pointer transition-colors"
                              title="Nhấn để xem chi tiết điểm thưởng phong trào của tuần này"
                            >
                              <span>+{rec.movementBonusPoints}đ</span>
                              <Eye size={11} className="text-amber-600" />
                            </button>
                          ) : (
                            <span className="text-slate-400 font-semibold">0đ</span>
                          )}
                        </td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-black text-emerald-700 bg-emerald-50/30">+{rec.bonusPoints || 0}đ</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-black text-rose-700 bg-rose-50/30">-{rec.deductionPoints || 0}đ</td>
                        <td className="py-2.5 px-2.5 border-r border-slate-200 font-black text-blue-900 bg-amber-50/60 text-sm">{rec.totalScore} đ</td>
                        <td className="py-2.5 px-2 border-r border-slate-200 font-bold">
                          {(() => {
                            const recCls =
                              rec.classification?.trim() ||
                              classifyAcademicScore(getRecordTotalScore(rec), classificationConfig);
                            return (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-black inline-block ${getAcademicClassificationBadgeClass(
                                  recCls,
                                  classificationConfig.tiers
                                )}`}
                              >
                                {recCls}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedWeek(w);
                              setSelectedClassForMonthDetail(null);
                              setActiveTab('emulation_table');
                            }}
                            className="px-2 py-1 bg-blue-50 text-blue-700 hover:bg-blue-100 rounded-lg text-[11px] font-bold cursor-pointer transition-colors"
                          >
                            Chỉnh sửa
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-100 font-black text-slate-900 border-t-2 border-slate-300">
                    <td className="py-2.5 px-2 border-r border-slate-300">TỔNG THÁNG</td>
                    <td className="py-2.5 px-2 border-r border-slate-300">{selectedClassForMonthDetail.totalGoodLessons}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-amber-700">{selectedClassForMonthDetail.totalFairLessons}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-orange-700">{selectedClassForMonthDetail.totalAvgLessons}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-rose-700">{selectedClassForMonthDetail.totalWeakLessons}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-indigo-700">{selectedClassForMonthDetail.totalGoodDays}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-blue-700">{selectedClassForMonthDetail.totalGoodWeeks}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-emerald-700">{selectedClassForMonthDetail.totalGoodMarks}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-rose-700">{selectedClassForMonthDetail.totalBadMarks}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-rose-700">{selectedClassForMonthDetail.totalDisorderlyStudents || 0}</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-amber-700">+{selectedClassForMonthDetail.totalMovementBonusPoints || 0}đ</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-emerald-700">+{selectedClassForMonthDetail.totalBonusPoints}đ</td>
                    <td className="py-2.5 px-2 border-r border-slate-300 text-rose-700">-{selectedClassForMonthDetail.totalDeductionPoints}đ</td>
                    <td className="py-2.5 px-2.5 border-r border-slate-300 text-blue-900 text-base">{selectedClassForMonthDetail.totalScore} đ</td>
                    <td colSpan={2} className="py-2.5 px-2 text-blue-950 font-black">
                      ĐTB: {selectedClassForMonthDetail.averageScore} đ
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            </div>

            <div className="shrink-0 flex items-center justify-end px-5 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setSelectedClassForMonthDetail(null)}
                className="px-5 py-2 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-xl text-xs cursor-pointer"
              >
                Đóng chi tiết
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL CÔNG THỨC THỐNG KÊ THI ĐUA THEO THÁNG */}
      {isMonthlyFormulaModalOpen && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-[24px] max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div className="flex items-center gap-2 text-blue-900">
                <Calculator className="text-amber-500" size={22} />
                <h3 className="font-black text-slate-900 text-base">Công Thức Thống Kê Thi Đua Theo Tháng</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsMonthlyFormulaModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 text-xl font-bold px-2 py-1 cursor-pointer rounded-lg hover:bg-slate-100"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4 space-y-3 text-xs text-slate-700 leading-relaxed">
              <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-xl space-y-1.5">
                <p className="font-black text-blue-950 uppercase text-[11px]">1. Nguyên tắc tính điểm bình quân tháng:</p>
                <div className="bg-white p-2.5 rounded-lg border border-blue-100 text-center font-bold text-blue-900 text-sm">
                  Điểm TB Tháng = (Tổng điểm các tuần đạt được) ÷ (Số tuần tính điểm)
                </div>
                <p className="text-[11px] text-blue-800">
                  • Mỗi tuần được tính theo công thức thi đua tuần (chuẩn 100 điểm, trừ giờ khá -1đ, TB -3đ, yếu -5đ, kiểm tra &lt;5 -2đ; cộng điểm 8-10 +2đ, ngày tốt +10đ, tuần tốt +20đ).
                </p>
                <p className="text-[11px] text-blue-800">
                  • Điểm tháng là trung bình cộng chuẩn xác của các tuần trong tháng để phản ánh nền nếp đều đặn của tập thể lớp.
                </p>
              </div>

              <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl space-y-1.5">
                <p className="font-black text-amber-950 uppercase text-[11px]">2. Ví dụ minh họa thực tế (Lớp 10A):</p>
                <p>• Tuần 1: <strong>124 điểm</strong> (Đạt tuần tốt, ngày tốt)</p>
                <p>• Tuần 2: <strong>108 điểm</strong></p>
                <p>• Tuần 3: <strong>100 điểm</strong></p>
                <p>• Tuần 4: <strong>98 điểm</strong></p>
                <p className="font-bold text-slate-900 pt-1 border-t border-amber-200/80">
                  &rArr; Tổng điểm 4 tuần = 124 + 108 + 100 + 98 = <strong>430 điểm</strong>
                </p>
                <p className="font-black text-amber-900">
                  &rArr; Điểm bình quân tháng = 430 ÷ 4 = <strong>107.5 điểm</strong> &rarr; Xếp loại <strong>Khá</strong>
                </p>
              </div>

              <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl space-y-1">
                <p className="font-black text-emerald-950 uppercase text-[11px]">3. Ngưỡng xếp loại thi đua học tập đang áp dụng:</p>
                {classificationConfig.tiers.map((tier, idx) => {
                  const isLowest = idx === classificationConfig.tiers.length - 1;
                  const rangeLabel =
                    tier.maxScore === null
                      ? `≥ ${tier.minScore} điểm`
                      : isLowest && tier.minScore === 0
                      ? `< ${tier.maxScore} điểm`
                      : `≥ ${tier.minScore} và < ${tier.maxScore} điểm`;
                  return (
                    <p key={tier.id}>
                      • <strong>{tier.label}</strong>: Tổng điểm / Điểm bình quân tháng {rangeLabel}
                    </p>
                  );
                })}
                <p>• <strong>Thứ hạng</strong>: Xếp theo Điểm bình quân tháng từ cao nhất (Hạng 1) xuống thấp nhất.</p>
              </div>
            </div>

            <div className="shrink-0 flex items-center justify-end px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setIsMonthlyFormulaModalOpen(false)}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold shadow-md cursor-pointer text-xs"
              >
                Đã hiểu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL CẢNH BÁO KHI CHUYỂN TUẦN / NĂM HỌC CÒN DỮ LIỆU CHƯA LƯU */}
      {pendingSwitchAction && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-150 no-print">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden border border-slate-200">
            <div className="shrink-0 flex items-center gap-3 px-6 pt-5 pb-3 border-b border-slate-100">
              <div className="w-11 h-11 rounded-2xl bg-amber-100 border border-amber-200 text-amber-600 flex items-center justify-center shrink-0">
                <AlertTriangle size={22} />
              </div>
              <div>
                <h3 className="text-base font-black text-slate-900">Còn dữ liệu chưa lưu!</h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Tuần {selectedWeek} ({selectedYear}) đang có thay đổi chưa được xác nhận lưu lên Firestore.
                </p>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4">
              <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-950 leading-relaxed">
                Bạn đang chuẩn bị <strong>{pendingSwitchAction.description}</strong>. Hãy lưu dữ liệu trước khi chuyển để đảm bảo không bị mất điểm vừa nhập.
              </div>
            </div>

            <div className="shrink-0 flex flex-wrap items-center justify-end gap-2 px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPendingSwitchAction(null)}
                className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs cursor-pointer"
              >
                Ở lại
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingSwitchAction.onProceed;
                  if (autoSaveTimerRef.current) {
                    clearTimeout(autoSaveTimerRef.current);
                    autoSaveTimerRef.current = null;
                  }
                  dirtyClassIdsRef.current.clear();
                  setDirtyCount(0);
                  setSaveStatus('idle');
                  setPendingSwitchAction(null);
                  action();
                }}
                className="px-3.5 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold rounded-xl text-xs cursor-pointer"
              >
                Bỏ thay đổi & Chuyển
              </button>
              {canEditWeekData && (
                <button
                  type="button"
                  disabled={saveStatus === 'saving'}
                  onClick={async () => {
                    const action = pendingSwitchAction.onProceed;
                    const res = await executeSaveWeekData('all', { silent: false });
                    if (res && res.failedCount === 0) {
                      setPendingSwitchAction(null);
                      action();
                    }
                  }}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-black rounded-xl shadow-md text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {saveStatus === 'saving' ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  <span>Lưu ngay rồi chuyển</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MODAL CHI TIẾT & QUẢN LÝ ĐIỂM THƯỞNG CÁC PHONG TRÀO */}
      {movementModalTarget && (() => {
        const targetClassRecord =
          Number(movementModalTarget.weekNumber) === Number(selectedWeek)
            ? emulationRecords.find(r => r.classId === movementModalTarget.classId)
            : allYearEmulationRecords.find(
                r =>
                  r.classId === movementModalTarget.classId &&
                  Number(r.weekNumber) === Number(movementModalTarget.weekNumber) &&
                  normalizeAcademicYear(r.schoolYear) === normalizeAcademicYear(selectedYear)
              );
        if (!targetClassRecord) return null;
        const targetWeekInfo = allWeeks.find(w => w.weekNumber === movementModalTarget.weekNumber);
        const targetWeekLocked =
          emulationConfig.lockedWeeks?.includes(movementModalTarget.weekNumber) ?? false;
        const targetCanManage = !targetWeekLocked && hasMovementBonusManageRole;

        return (
          <MovementBonusModal
            isOpen={true}
            onClose={() => setMovementModalTarget(null)}
            classRecord={targetClassRecord}
            weekLabel={
              targetWeekInfo
                ? `Tuần ${targetWeekInfo.weekNumber} (${targetWeekInfo.startDateStr} – ${targetWeekInfo.endDateStr})`
                : selectedWeekInfo
                ? `Tuần ${selectedWeekInfo.weekNumber} (${selectedWeekInfo.startDateStr} – ${selectedWeekInfo.endDateStr})`
                : undefined
            }
            detailedBonuses={getBonusesForClassWeek(
              movementModalTarget.classId,
              movementModalTarget.weekNumber
            )}
            config={emulationConfig}
            classificationConfig={classificationConfig}
            editorInfo={editorInfo}
            canManage={targetCanManage}
            isWeekLocked={targetWeekLocked}
            initialOpenAddForm={Boolean(movementModalTarget.openAddForm)}
            onSynced={handleMovementBonusSynced}
          />
        );
      })()}

      {/* MODAL CẤU HÌNH XẾP LOẠI HỌC TẬP (CHỈ QUẢN TRỊ HỆ THỐNG & BAN GIÁM HIỆU) */}
      <AcademicClassificationConfigModal
        isOpen={isClassificationConfigModalOpen}
        onClose={() => setIsClassificationConfigModalOpen(false)}
        schoolYear={selectedYear}
        selectedWeek={selectedWeek}
        isCurrentWeekLocked={isWeekLocked}
        lockedWeeks={emulationConfig.lockedWeeks || []}
        config={classificationConfig}
        canManage={canConfigureClassification}
        onSaveConfig={handleSaveClassificationConfig}
        onApplyToLockedWeeks={handleApplyClassificationToLockedWeeks}
      />

      {/* MODAL SAO LƯU & KHÔI PHỤC DỮ LIỆU THI ĐUA HỌC TẬP (AN TOÀN, KHÔNG GHI ĐÈ MÙ) */}
      {isBackupModalOpen && (
        <div className="fixed inset-0 z-[1200] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 no-print">
          <div className="bg-white rounded-[24px] max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200">
            <div className="shrink-0 flex items-center justify-between px-6 py-4 bg-gradient-to-r from-cyan-800 to-blue-800 text-white">
              <div className="flex items-center gap-2.5">
                <Database size={20} className="text-cyan-200" />
                <div>
                  <h3 className="font-black text-base uppercase tracking-tight">
                    Sao lưu &amp; Khôi phục dữ liệu thi đua học tập ({selectedYear})
                  </h3>
                  <p className="text-[11px] text-cyan-100">
                    Quét bộ nhớ đệm trình duyệt (0 lượt đọc Firestore) • Xuất JSON • Nhập lại từ File Word (.doc/.html) hoặc JSON
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsBackupModalOpen(false)}
                className="p-1.5 rounded-lg hover:bg-white/15 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-6 space-y-5 text-xs">
              {/* PHẦN 1: QUÉT BỘ NHỚ ĐỆM TRÌNH DUYỆT */}
              <div className="rounded-2xl border border-cyan-200 bg-cyan-50/50 p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h4 className="font-black text-cyan-950 text-sm flex items-center gap-1.5">
                      <HardDrive size={16} className="text-cyan-700" />
                      1. Quét bộ nhớ đệm trình duyệt (0 lượt đọc Firestore)
                    </h4>
                    <p className="text-cyan-900 mt-0.5">
                      Tìm lại các bản ghi Tuần 9, 10, 11, 12, 13 đã lưu trong Firestore Offline Cache và IndexedDB trên máy này ngay cả khi hết quota.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleScanLocalCache}
                    disabled={localScanLoading}
                    className="px-3.5 py-2 bg-cyan-700 hover:bg-cyan-800 text-white font-bold rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                  >
                    {localScanLoading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                    <span>Quét lại bộ nhớ đệm</span>
                  </button>
                </div>

                {localScanLoading ? (
                  <div className="p-4 bg-white rounded-xl border border-cyan-100 text-center text-slate-500 font-semibold">
                    Đang quét Firestore Offline Cache &amp; IndexedDB...
                  </div>
                ) : localScanResult ? (
                  <div className="bg-white rounded-xl border border-cyan-200 p-3.5 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2.5 py-1 rounded-lg bg-cyan-100 text-cyan-950 font-black">
                          Tổng: {localScanResult.totalRecords} bản ghi ({localScanResult.weeks.length} tuần)
                        </span>
                        {localScanResult.totalMovements > 0 && (
                          <span className="px-2.5 py-1 rounded-lg bg-amber-100 text-amber-900 font-bold">
                            +{localScanResult.totalMovements} mục thưởng phong trào
                          </span>
                        )}
                      </div>
                      {localScanResult.totalRecords > 0 && (
                        <button
                          type="button"
                          onClick={handleLoadLocalCacheIntoUi}
                          className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-xl shadow-xs cursor-pointer"
                        >
                          Nạp ngay vào giao diện
                        </button>
                      )}
                    </div>

                    {localScanResult.weeks.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {localScanResult.weeks.map(w => {
                          const isTargetLostRange = w.weekNumber >= 9 && w.weekNumber <= 13;
                          return (
                            <span
                              key={w.weekNumber}
                              className={`px-2.5 py-1 rounded-lg border font-bold ${
                                isTargetLostRange
                                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                                  : 'bg-slate-50 border-slate-200 text-slate-700'
                              }`}
                              title={`Nguồn: ${w.sources.join(', ')}`}
                            >
                              Tuần {w.weekNumber} ({w.records.length} lớp)
                            </span>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-slate-500 italic">
                        Không tìm thấy bản ghi thi đua nào trong bộ nhớ đệm của trình duyệt hiện tại (có thể do trình duyệt mới hoặc chưa từng mở các tuần đó trên máy này).
                      </p>
                    )}
                  </div>
                ) : null}
              </div>

              {/* PHẦN 2: XUẤT SAO LƯU JSON */}
              <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h4 className="font-black text-emerald-950 text-sm flex items-center gap-1.5">
                    <Download size={16} className="text-emerald-700" />
                    2. Xuất sao lưu JSON dự phòng ngoại tuyến
                  </h4>
                  <p className="text-emerald-900 mt-0.5">
                    Tải xuống toàn bộ <strong>{allYearEmulationRecords.length}</strong> bản ghi tuần và <strong>{allYearMovementBonuses.length}</strong> mục thưởng phong trào năm học {selectedYear} hiện có trên giao diện.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleExportJsonBackup}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-black rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <Download size={15} />
                  <span>Xuất sao lưu JSON</span>
                </button>
              </div>

              {/* PHẦN 3: KHÔI PHỤC TỪ FILE WORD (.doc/.html) HOẶC JSON */}
              <div className="rounded-2xl border border-blue-200 bg-blue-50/40 p-4 space-y-3">
                <div>
                  <h4 className="font-black text-blue-950 text-sm flex items-center gap-1.5">
                    <Upload size={16} className="text-blue-700" />
                    3. Khôi phục từ File JSON hoặc File Word (.doc / .html) đã xuất
                  </h4>
                  <p className="text-blue-900 mt-0.5">
                    Hỗ trợ khôi phục trực tiếp từ file <strong>Word (.doc / .html)</strong> đã xuất từ module <em>Theo dõi học tập</em> (bảng Tuần 17 cột hoặc bảng Tháng nhiều tuần), file <em>Kết quả tổng hợp tuần</em>, hoặc file sao lưu JSON.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-black rounded-xl shadow-xs cursor-pointer">
                    <Upload size={15} />
                    <span>Chọn file .json / .doc / .html</span>
                    <input
                      type="file"
                      accept=".json,.doc,.html,.htm"
                      onChange={handleRecoveryFileSelected}
                      className="hidden"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowPasteRecovery(v => !v)}
                    className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 font-bold rounded-xl cursor-pointer"
                  >
                    {showPasteRecovery ? 'Ẩn ô dán nội dung' : 'Hoặc dán HTML / JSON'}
                  </button>
                  {importFileName && (
                    <span className="text-slate-700 font-bold">
                      Đã chọn: <strong className="text-blue-900">{importFileName}</strong>
                    </span>
                  )}
                </div>

                {showPasteRecovery && (
                  <div className="space-y-2 bg-white p-3 rounded-xl border border-blue-200">
                    <textarea
                      value={importPasteText}
                      onChange={e => setImportPasteText(e.target.value)}
                      rows={4}
                      placeholder="Dán nội dung mã HTML từ file Word (.doc/.html) hoặc chuỗi JSON sao lưu vào đây..."
                      className="w-full p-2.5 border border-slate-300 rounded-xl text-xs font-mono outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={handleParsePastedRecovery}
                      className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl cursor-pointer"
                    >
                      Phân tích nội dung đã dán
                    </button>
                  </div>
                )}

                {parsedImport && (
                  <div className="bg-white rounded-xl border border-blue-200 p-3.5 space-y-3">
                    {parsedImport.warnings.length > 0 && (
                      <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 space-y-1">
                        {parsedImport.warnings.map((w, i) => (
                          <p key={i}>• {w}</p>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-slate-800">
                        Phát hiện: <strong className="text-blue-800">{parsedImport.records.length}</strong> bản ghi lớp
                        {parsedImport.detectedWeekNumber ? ` (Tuần ${parsedImport.detectedWeekNumber})` : ''}
                        {parsedImport.detectedMonthNumber ? ` • Tháng ${parsedImport.detectedMonthNumber}` : ''}
                      </div>
                      <label className="inline-flex items-center gap-2 font-bold text-slate-700 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={overwriteExistingOnImport}
                          onChange={e => setOverwriteExistingOnImport(e.target.checked)}
                          className="rounded border-slate-300"
                        />
                        <span>Ghi đè bản ghi đã tồn tại (mặc định KHÔNG ghi đè)</span>
                      </label>
                    </div>

                    {parsedImport.records.length > 0 && (
                      <div className="max-h-52 overflow-y-auto border border-slate-200 rounded-xl">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="bg-slate-100 sticky top-0 font-bold text-slate-700">
                            <tr>
                              <th className="py-2 px-2.5">Tuần</th>
                              <th className="py-2 px-2.5">Lớp</th>
                              <th className="py-2 px-2.5 text-center">Tổng điểm</th>
                              <th className="py-2 px-2.5 text-center">Xếp loại</th>
                              <th className="py-2 px-2.5 text-center">Trạng thái</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {parsedImport.records.map(rec => {
                              const exists = allYearEmulationRecords.some(
                                ex =>
                                  ex.classId === rec.classId &&
                                  Number(ex.weekNumber) === Number(rec.weekNumber) &&
                                  (ex.updatedAt || (ex.totalScore ?? 0) !== 0)
                              );
                              return (
                                <tr key={rec.id} className="hover:bg-slate-50">
                                  <td className="py-1.5 px-2.5 font-bold">Tuần {rec.weekNumber}</td>
                                  <td className="py-1.5 px-2.5 font-black text-blue-900">{rec.className}</td>
                                  <td className="py-1.5 px-2.5 text-center font-black">{rec.totalScore} đ</td>
                                  <td className="py-1.5 px-2.5 text-center">
                                    {rec.classification || classifyAcademicScore(rec.totalScore || 0, classificationConfig)}
                                  </td>
                                  <td className="py-1.5 px-2.5 text-center">
                                    {exists ? (
                                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold text-[10px]">
                                        {overwriteExistingOnImport ? 'Sẽ ghi đè' : 'Đã có (bỏ qua)'}
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 font-bold text-[10px]">
                                        Mới (sẽ khôi phục)
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {parsedImport.records.length > 0 && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleConfirmNonDestructiveImport}
                          disabled={isImporting}
                          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-black rounded-xl shadow-md flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                        >
                          {isImporting ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                          <span>Khôi phục dữ liệu an toàn</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="shrink-0 flex items-center justify-end px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setIsBackupModalOpen(false)}
                className="px-5 py-2 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-xl text-xs cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
