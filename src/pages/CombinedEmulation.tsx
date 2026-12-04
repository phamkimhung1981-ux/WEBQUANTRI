import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Award,
  BookOpen,
  Calendar,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloudOff,
  Database,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  FileText,
  Filter,
  Gift,
  HardDrive,
  History,
  Info,
  Layers,
  Lock,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trophy,
  Unlock,
  UserCheck,
  X
} from 'lucide-react';
import { useAuth } from '../store/AuthContext';
import { usePermission } from '../hooks/usePermission';
import { homeroomService } from '../services/homeroomService';
import { youthDisciplineService, YouthLoadSource } from '../services/youthDisciplineService';
import { academicEmulationService, AcademicLoadSource } from '../services/academicEmulationService';
import { triggerManualSyncReset } from '../utils/firestoreQuotaManager';
import { classificationService } from '../services/classificationService';
import {
  buildCombinedClassificationDocId,
  combinedEmulationService,
  classifyCombinedScore,
  formatCombinedClassificationRuleSummary,
  formatScoreDisplay,
  inferCombinedClassificationColor,
  roundScore2
} from '../services/combinedEmulationService';
import {
  exportBonusHistoryToExcel,
  exportMonthlyCombinedToExcel,
  exportMonthlyCombinedToWord,
  exportPeriodCombinedToExcel,
  exportPeriodCombinedToWord,
  exportWeeklyCombinedToExcel,
  exportWeeklyCombinedToWord
} from '../utils/combinedEmulationExport';
import {
  ACADEMIC_YEARS,
  getAllWeeksInYear,
  getCurrentSchoolWeekInfo,
  getWeeksForMonth
} from '../utils/schoolWeekUtils';
import { ClassInfo, Student } from '../types/homeroom';
import {
  YouthClassificationConfig,
  YouthDisciplineCriterion,
  YouthDisciplineSettings,
  YouthViolationRecord,
  YouthWeeklyLockRecord
} from '../types/youthDiscipline';
import {
  AcademicEmulationConfig,
  ClassAcademicEmulationRecord,
  DEFAULT_EMULATION_CONFIG
} from '../types/academicEmulation';
import {
  CombinedClassificationConfig,
  CombinedClassificationTier,
  CombinedEmulationActor,
  createDefaultCombinedClassificationTiers,
  MonthlyCombinedRow,
  MonthlyEmulationBonus,
  MonthlyEmulationBonusLog,
  MonthlyEmulationLock,
  PeriodCombinedRow,
  SCHOOL_YEAR_MONTHS,
  SEMESTER_1_MONTHS,
  SEMESTER_2_MONTHS,
  WeeklyCombinedRow
} from '../types/combinedEmulation';
import { CombinedClassificationConfigModal } from '../components/combined/CombinedClassificationConfigModal';

type ActiveTab = 'week' | 'month' | 'semester_1' | 'semester_2' | 'full_year' | 'bonus_history';

const BONUS_REASON_PRESETS = [
  'Đạt giải phong trào thi đua cấp trường / cấp tỉnh',
  'Tập thể lớp có thành tích xuất sắc trong hoạt động Đoàn',
  'Lớp tiêu biểu về vệ sinh, cảnh quan và xây dựng trường học xanh – sạch – đẹp',
  'Đạt thành tích tốt trong đợt thi đua cao điểm chào mừng ngày lễ',
  'Biểu dương tinh thần đoàn kết, hỗ trợ bạn vượt khó',
  'Hoàn thành xuất sắc nhiệm vụ đột xuất do Ban Giám hiệu giao'
];

function getDefaultSchoolMonth(): number {
  const m = new Date().getMonth() + 1;
  if ((SCHOOL_YEAR_MONTHS as readonly number[]).includes(m)) return m;
  return 10;
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())} · ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function getRankBadgeStyle(rank: number): string {
  if (rank === 1) return 'bg-amber-400 text-amber-950 ring-2 ring-amber-200 shadow-xs';
  if (rank === 2) return 'bg-slate-200 text-slate-800 ring-2 ring-slate-100';
  if (rank === 3) return 'bg-orange-200 text-orange-900 ring-2 ring-orange-100';
  return 'bg-slate-100 text-slate-600';
}

function getClassificationPillStyle(name: string, color?: string): React.CSSProperties {
  const hex = color || inferCombinedClassificationColor(name);
  return {
    backgroundColor: `${hex}18`,
    color: hex,
    borderColor: `${hex}40`
  };
}

function readCachedStudentsSnapshot(): Student[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem('homeroom_cached_students');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Student[]) : [];
  } catch {
    return [];
  }
}

interface CombinedSourceStatus {
  academicSource: AcademicLoadSource;
  academicQuota: boolean;
  academicError: string | null;
  disciplineSource: YouthLoadSource;
  disciplineQuota: boolean;
  disciplineError: string | null;
}

export default function CombinedEmulation() {
  const { user } = useAuth();
  const { isAdmin, isBGH, canCreate, canEdit, canLock, canExport } = usePermission();

  // Quyền thao tác theo đúng yêu cầu BGH phân quyền & Quản trị mở khóa
  const canEnterBonus = isAdmin || isBGH || canEdit('combined_emulation') || canCreate('combined_emulation');
  const canLockMonth = isAdmin || isBGH || canLock('combined_emulation');
  const canUnlockMonth = isAdmin; // CHỈ tài khoản Quản trị được mở khóa
  const canExportData = isAdmin || isBGH || canExport('combined_emulation');
  // Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu được quyền chỉnh sửa cấu hình xếp loại
  const canConfigureClassification = Boolean(
    isAdmin ||
      isBGH ||
      user?.id === 'admin' ||
      user?.role === 'admin' ||
      user?.role === 'BGH' ||
      (user?.position || '').toLowerCase().includes('hiệu trưởng')
  );

  const actor: CombinedEmulationActor = useMemo(() => ({
    uid: user?.id || 'unknown',
    fullName: user?.fullName || user?.name || user?.username || 'Cán bộ',
    username: user?.username,
    role: user?.roleGroup || user?.role
  }), [user]);

  // Bộ lọc chính
  const [selectedYear, setSelectedYear] = useState<string>(ACADEMIC_YEARS[0] || '2026–2027');
  const [activeTab, setActiveTab] = useState<ActiveTab>('week');
  const [selectedWeek, setSelectedWeek] = useState<number>(() =>
    getCurrentSchoolWeekInfo(new Date(), ACADEMIC_YEARS[0] || '2026–2027').weekNumber
  );
  const [selectedMonth, setSelectedMonth] = useState<number>(getDefaultSchoolMonth);
  const [selectedGrade, setSelectedGrade] = useState<'ALL' | 10 | 11 | 12>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'rank' | 'className'>('rank');

  // Dữ liệu chỉ đọc từ 2 module nguồn + dữ liệu điểm thưởng & khóa tháng tách biệt
  const [classes, setClasses] = useState<ClassInfo[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [violations, setViolations] = useState<YouthViolationRecord[]>([]);
  const [disciplineWeeklyLocks, setDisciplineWeeklyLocks] = useState<Record<number, YouthWeeklyLockRecord>>({});
  const [criteria, setCriteria] = useState<YouthDisciplineCriterion[]>([]);
  const [disciplineSettings, setDisciplineSettings] = useState<YouthDisciplineSettings>({
    id: 'default',
    schoolYear: ACADEMIC_YEARS[0] || '2026–2027',
    baseScore: 100,
    maxScore: 100,
    minScore: 0,
    classificationRules: [],
    updatedAt: ''
  });
  const [academicRecords, setAcademicRecords] = useState<ClassAcademicEmulationRecord[]>([]);
  const [academicConfig, setAcademicConfig] = useState<AcademicEmulationConfig>({
    ...DEFAULT_EMULATION_CONFIG,
    id: 'default',
    schoolYear: ACADEMIC_YEARS[0] || '2026–2027'
  });
  const [classifications, setClassifications] = useState<YouthClassificationConfig[]>([]);
  const [combinedClassificationConfig, setCombinedClassificationConfig] =
    useState<CombinedClassificationConfig>(() => ({
      id: buildCombinedClassificationDocId(ACADEMIC_YEARS[0] || '2026–2027'),
      schoolYear: ACADEMIC_YEARS[0] || '2026–2027',
      tiers: createDefaultCombinedClassificationTiers()
    }));
  const [showClassificationModal, setShowClassificationModal] = useState<boolean>(false);

  const [bonuses, setBonuses] = useState<MonthlyEmulationBonus[]>([]);
  const [locksByMonth, setLocksByMonth] = useState<Record<number, MonthlyEmulationLock>>({});
  const [bonusLogs, setBonusLogs] = useState<MonthlyEmulationBonusLog[]>([]);

  // Trạng thái UI
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [sourceStatus, setSourceStatus] = useState<CombinedSourceStatus>({
    academicSource: 'firestore_server',
    academicQuota: false,
    academicError: null,
    disciplineSource: 'server',
    disciplineQuota: false,
    disciplineError: null
  });

  // Chọn tháng tính trong kỳ HK1 / HK2 / Cả năm (mặc định tự nhận các tháng có dữ liệu)
  const [customHk1Months, setCustomHk1Months] = useState<number[] | null>(null);
  const [customHk2Months, setCustomHk2Months] = useState<number[] | null>(null);
  const [customYearMonths, setCustomYearMonths] = useState<number[] | null>(null);
  const [expandedPeriodClassId, setExpandedPeriodClassId] = useState<string | null>(null);

  // Modal nhập/sửa điểm thưởng 1 lớp
  const [editingRow, setEditingRow] = useState<MonthlyCombinedRow | null>(null);
  const [bonusInput, setBonusInput] = useState<string>('0');
  const [reasonInput, setReasonInput] = useState<string>('');
  const [noteInput, setNoteInput] = useState<string>('');

  // Modal chi tiết điểm thưởng / phân rã điểm của 1 lớp (tháng & tuần)
  const [detailRow, setDetailRow] = useState<MonthlyCombinedRow | null>(null);
  const [weeklyDetailRow, setWeeklyDetailRow] = useState<WeeklyCombinedRow | null>(null);

  // Modal nhập điểm thưởng hàng loạt theo tháng
  const [showBatchModal, setShowBatchModal] = useState<boolean>(false);
  const [batchDrafts, setBatchDrafts] = useState<
    Record<string, { bonusPoints: string; reason: string; note: string }>
  >({});

  // Modal khóa / mở khóa tháng
  const [showLockConfirm, setShowLockConfirm] = useState<boolean>(false);
  const [showUnlockModal, setShowUnlockModal] = useState<boolean>(false);
  const [unlockReason, setUnlockReason] = useState<string>('');

  // Tab Lịch sử: lọc nhật ký & xem chi tiết ô ma trận
  const [historyMonthFilter, setHistoryMonthFilter] = useState<string>('ALL');
  const [historyClassFilter, setHistoryClassFilter] = useState<string>('ALL');
  const [historyActionFilter, setHistoryActionFilter] = useState<string>('ALL');
  const [selectedHistoryBonus, setSelectedHistoryBonus] = useState<MonthlyEmulationBonus | null>(null);

  const showToast = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    setToast({ type, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  const loadAllData = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      triggerManualSyncReset();
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    try {
      const [
        loadedClasses,
        loadedStudents,
        loadedClassifs,
        loadedCombinedClassifConfig,
        loadedCriteria,
        loadedDiscSettings,
        discResult,
        loadedDiscWeeklyLocks,
        loadedAcadConfig,
        acadResult,
        loadedBonuses,
        loadedLocks,
        loadedLogs
      ] = await Promise.all([
        homeroomService.getClasses(forceRefresh),
        // Đọc danh sách học sinh từ cache trình duyệt để tránh quét ~1.236 docs không cần thiết mỗi lần mở trang
        Promise.resolve(readCachedStudentsSnapshot()),
        classificationService.getClassifications(selectedYear, false),
        combinedEmulationService.getClassificationConfig(selectedYear, forceRefresh),
        youthDisciplineService.getCriteria(forceRefresh),
        youthDisciplineService.getSettings(selectedYear),
        youthDisciplineService.getViolationsWithStatus({ schoolYear: selectedYear, forceRefresh }),
        youthDisciplineService.getAllWeeklyLocks(selectedYear, forceRefresh),
        academicEmulationService.getConfig(selectedYear, { force: forceRefresh }),
        academicEmulationService.getRecordsWithStatus(selectedYear, 0, { force: forceRefresh }),
        combinedEmulationService.getBonusesForYear(selectedYear, forceRefresh),
        combinedEmulationService.getLocksForYear(selectedYear, forceRefresh),
        combinedEmulationService.getBonusLogsForYear(selectedYear, forceRefresh)
      ]);

      setClasses(loadedClasses || []);
      setStudents(loadedStudents || []);
      setClassifications(loadedClassifs || []);
      if (loadedCombinedClassifConfig) {
        setCombinedClassificationConfig(loadedCombinedClassifConfig);
      }
      setCriteria(loadedCriteria || []);
      if (loadedDiscSettings) setDisciplineSettings(loadedDiscSettings);
      setViolations(discResult.violations || []);
      setDisciplineWeeklyLocks(loadedDiscWeeklyLocks || {});
      if (loadedAcadConfig) setAcademicConfig(loadedAcadConfig);
      setAcademicRecords(acadResult.records || []);
      setBonuses(loadedBonuses || []);
      setLocksByMonth(loadedLocks || {});
      setBonusLogs(loadedLogs || []);

      const nextStatus: CombinedSourceStatus = {
        academicSource: acadResult.source,
        academicQuota: acadResult.isQuotaExceeded,
        academicError: acadResult.errorDetail?.message || null,
        disciplineSource: discResult.status.source,
        disciplineQuota: discResult.status.isQuotaExceeded,
        disciplineError: discResult.status.errorMessage || null
      };
      setSourceStatus(nextStatus);

      if (nextStatus.academicSource === 'error_empty' || nextStatus.disciplineSource === 'error_empty') {
        showToast(
          'error',
          'Firestore đang vượt hạn mức đọc miễn phí (resource-exhausted). Không thể tải dữ liệu mới từ máy chủ.'
        );
      }
    } catch (err: any) {
      console.error('Error loading combined emulation data:', err);
      showToast('error', err?.message || 'Không thể tải dữ liệu thi đua tổng hợp. Vui lòng thử lại.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [selectedYear, showToast]);

  useEffect(() => {
    setCustomHk1Months(null);
    setCustomHk2Months(null);
    setCustomYearMonths(null);
    setExpandedPeriodClassId(null);
    setWeeklyDetailRow(null);
    setSelectedWeek(getCurrentSchoolWeekInfo(new Date(), selectedYear).weekNumber);
    void loadAllData(false);
  }, [loadAllData, selectedYear]);

  // =========================================================================
  // TỔNG HỢP THEO TUẦN (tính hoàn toàn trong bộ nhớ từ dữ liệu đã tải — 0 lượt đọc thêm)
  // =========================================================================
  const currentSchoolWeekNumber = useMemo(
    () => getCurrentSchoolWeekInfo(new Date(), selectedYear).weekNumber,
    [selectedYear]
  );

  const allWeeksWithRange = useMemo(() => {
    return getAllWeeksInYear(selectedYear).map(w =>
      combinedEmulationService.getWeeklyDisplayRange(w.weekNumber, selectedYear)
    );
  }, [selectedYear]);

  const weekDataAvailability = useMemo(
    () =>
      combinedEmulationService.getWeekDataAvailabilityMap({
        violations,
        disciplineWeeklyLocks,
        academicRecords,
        schoolYear: selectedYear
      }),
    [violations, disciplineWeeklyLocks, academicRecords, selectedYear]
  );

  const lockedMonthNumbers = useMemo<number[]>(
    () =>
      (Object.values(locksByMonth) as MonthlyEmulationLock[])
        .filter(l => l && l.isLocked)
        .map(l => Number(l.monthNumber))
        .filter(m => Number.isFinite(m) && m >= 1 && m <= 12)
        .sort((a, b) => a - b),
    [locksByMonth]
  );

  const classificationRuleSummary = useMemo(
    () => formatCombinedClassificationRuleSummary(combinedClassificationConfig),
    [combinedClassificationConfig]
  );

  const weeklyResult = useMemo(() => {
    return combinedEmulationService.calculateWeeklyCombinedResults({
      classes,
      violations,
      disciplineSettings,
      disciplineWeeklyLocks,
      criteria,
      students,
      academicRecords,
      academicConfig,
      classifications,
      classificationConfig: combinedClassificationConfig,
      weekNumber: selectedWeek,
      schoolYear: selectedYear
    });
  }, [
    classes,
    violations,
    disciplineSettings,
    disciplineWeeklyLocks,
    criteria,
    students,
    academicRecords,
    academicConfig,
    classifications,
    combinedClassificationConfig,
    selectedWeek,
    selectedYear
  ]);

  const filteredWeeklyRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = weeklyResult.rows.filter(row => {
      if (selectedGrade !== 'ALL' && row.grade !== selectedGrade) return false;
      if (q) {
        const inClass = row.className.toLowerCase().includes(q);
        const inTeacher = (row.homeroomTeacherName || '').toLowerCase().includes(q);
        if (!inClass && !inTeacher) return false;
      }
      return true;
    });

    if (sortBy === 'className') {
      return [...list].sort((a, b) => a.className.localeCompare(b.className, 'vi', { numeric: true }));
    }
    return list;
  }, [weeklyResult.rows, selectedGrade, searchQuery, sortBy]);

  const weeksInSelectedMonth = useMemo(
    () => getWeeksForMonth(selectedMonth, selectedYear),
    [selectedMonth, selectedYear]
  );

  // Tính kết quả cho cả 9 tháng trong năm học 1 lần duy nhất (đảm bảo không tính trùng giữa tháng / HK / cả năm)
  const monthlyResultsByMonth = useMemo(() => {
    if (classes.length === 0) return {} as Record<number, MonthlyCombinedRow[]>;
    return combinedEmulationService.calculateAllMonthsResults({
      classes,
      violations,
      disciplineSettings,
      criteria,
      students,
      academicRecords,
      academicConfig,
      bonuses,
      classifications,
      classificationConfig: combinedClassificationConfig,
      locksByMonth,
      schoolYear: selectedYear
    });
  }, [
    classes,
    violations,
    disciplineSettings,
    criteria,
    students,
    academicRecords,
    academicConfig,
    bonuses,
    classifications,
    combinedClassificationConfig,
    locksByMonth,
    selectedYear
  ]);

  // Phát hiện các tháng thực sự có dữ liệu (vi phạm, học tập, điểm thưởng, hoặc đã khóa)
  const activeMonthsSet = useMemo(() => {
    const active = new Set<number>();
    for (const m of SCHOOL_YEAR_MONTHS) {
      const rows = monthlyResultsByMonth[m] || [];
      const hasAny =
        Boolean(locksByMonth[m]?.isLocked) ||
        rows.some(r => r.hasAcademicData || r.hasDisciplineData || r.bonusPoints !== 0);
      if (hasAny) active.add(m);
    }
    return active;
  }, [monthlyResultsByMonth, locksByMonth]);

  // Số lớp có điểm thưởng trong từng tháng
  const bonusCountByMonth = useMemo(() => {
    const counts: Record<number, number> = {};
    bonuses.forEach(b => {
      if (Number(b.bonusPoints) !== 0) {
        counts[b.monthNumber] = (counts[b.monthNumber] || 0) + 1;
      }
    });
    return counts;
  }, [bonuses]);

  // Danh sách tháng mặc định cho HK1, HK2, Cả năm
  const defaultHk1Months = useMemo(() => {
    const detected = SEMESTER_1_MONTHS.filter(m => activeMonthsSet.has(m));
    return detected.length > 0 ? [...detected] : [...SEMESTER_1_MONTHS];
  }, [activeMonthsSet]);

  const defaultHk2Months = useMemo(() => {
    const detected = SEMESTER_2_MONTHS.filter(m => activeMonthsSet.has(m));
    return detected.length > 0 ? [...detected] : [...SEMESTER_2_MONTHS];
  }, [activeMonthsSet]);

  const defaultYearMonths = useMemo(() => {
    const detected = SCHOOL_YEAR_MONTHS.filter(m => activeMonthsSet.has(m));
    return detected.length > 0 ? [...detected] : [...SCHOOL_YEAR_MONTHS];
  }, [activeMonthsSet]);

  const effectiveHk1Months = customHk1Months ?? defaultHk1Months;
  const effectiveHk2Months = customHk2Months ?? defaultHk2Months;
  const effectiveYearMonths = customYearMonths ?? defaultYearMonths;

  // Dữ liệu tháng đang chọn
  const currentMonthLock = locksByMonth[selectedMonth] || null;
  const isCurrentMonthLocked = Boolean(currentMonthLock?.isLocked);
  const currentMonthRows = useMemo(
    () => monthlyResultsByMonth[selectedMonth] || [],
    [monthlyResultsByMonth, selectedMonth]
  );

  // Lọc & sắp xếp bảng tháng
  const filteredMonthRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = currentMonthRows.filter(row => {
      if (selectedGrade !== 'ALL' && row.grade !== selectedGrade) return false;
      if (q) {
        const inClass = row.className.toLowerCase().includes(q);
        const inTeacher = (row.homeroomTeacherName || '').toLowerCase().includes(q);
        const inReason = (row.bonusRecord?.reason || '').toLowerCase().includes(q);
        if (!inClass && !inTeacher && !inReason) return false;
      }
      return true;
    });

    if (sortBy === 'className') {
      return [...list].sort((a, b) => a.className.localeCompare(b.className, 'vi', { numeric: true }));
    }
    return list;
  }, [currentMonthRows, selectedGrade, searchQuery, sortBy]);

  // Ngưỡng xếp loại thực tế áp dụng cho tháng đang xem (ưu tiên snapshot lịch sử nếu tháng đã chốt)
  const currentMonthClassificationSummary = useMemo(() => {
    if (
      currentMonthLock?.isLocked &&
      Array.isArray(currentMonthLock.classificationSnapshot) &&
      currentMonthLock.classificationSnapshot.length > 0
    ) {
      return formatCombinedClassificationRuleSummary(currentMonthLock.classificationSnapshot);
    }
    return classificationRuleSummary;
  }, [currentMonthLock, classificationRuleSummary]);

  // KPI tổng quan cho tháng đang chọn
  const monthStats = useMemo(() => {
    const totalClasses = currentMonthRows.length;
    const effectiveTiers =
      currentMonthLock?.isLocked &&
      Array.isArray(currentMonthLock.classificationSnapshot) &&
      currentMonthLock.classificationSnapshot.length > 0
        ? currentMonthLock.classificationSnapshot
        : combinedClassificationConfig.tiers;
    const topTierLabel = effectiveTiers[0]?.label || 'Tốt';
    const goodCount = currentMonthRows.filter(r => r.classification === topTierLabel).length;
    const rewardedRows = currentMonthRows.filter(r => r.bonusPoints !== 0);
    const totalBonusSum = roundScore2(rewardedRows.reduce((s, r) => s + r.bonusPoints, 0));
    const topClass = currentMonthRows[0] || null;
    return {
      totalClasses,
      topTierLabel,
      goodCount,
      rewardedCount: rewardedRows.length,
      totalBonusSum,
      topClass
    };
  }, [currentMonthRows, currentMonthLock, combinedClassificationConfig]);

  // Tính kết quả cho HK1 / HK2 / Cả năm
  const activePeriodMode: 'semester_1' | 'semester_2' | 'full_year' =
    activeTab === 'semester_1'
      ? 'semester_1'
      : activeTab === 'semester_2'
        ? 'semester_2'
        : 'full_year';

  const activePeriodIncludedMonths =
    activeTab === 'semester_1'
      ? effectiveHk1Months
      : activeTab === 'semester_2'
        ? effectiveHk2Months
        : effectiveYearMonths;

  const periodRows: PeriodCombinedRow[] = useMemo(() => {
    if (classes.length === 0) return [];
    return combinedEmulationService.calculatePeriodCombinedResults({
      classes,
      periodMode: activePeriodMode,
      includedMonths: activePeriodIncludedMonths,
      monthlyResultsByMonth,
      classifications,
      classificationConfig: combinedClassificationConfig,
      schoolYear: selectedYear
    });
  }, [
    classes,
    activePeriodMode,
    activePeriodIncludedMonths,
    monthlyResultsByMonth,
    classifications,
    combinedClassificationConfig,
    selectedYear
  ]);

  const filteredPeriodRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = periodRows.filter(row => {
      if (selectedGrade !== 'ALL' && row.grade !== selectedGrade) return false;
      if (q) {
        const inClass = row.className.toLowerCase().includes(q);
        const inTeacher = (row.homeroomTeacherName || '').toLowerCase().includes(q);
        if (!inClass && !inTeacher) return false;
      }
      return true;
    });
    if (sortBy === 'className') {
      return [...list].sort((a, b) => a.className.localeCompare(b.className, 'vi', { numeric: true }));
    }
    return list;
  }, [periodRows, selectedGrade, searchQuery, sortBy]);

  // Ma trận lịch sử điểm thưởng theo từng lớp x 9 tháng
  const bonusLookupByClassMonth = useMemo(() => {
    const map = new Map<string, MonthlyEmulationBonus>();
    bonuses.forEach(b => {
      map.set(`${b.classId}_${b.monthNumber}`, b);
    });
    return map;
  }, [bonuses]);

  const sortedClassesForHistory = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return [...classes]
      .filter(c => {
        const grade = c.grade || (c.name.startsWith('10') ? 10 : c.name.startsWith('11') ? 11 : 12);
        if (selectedGrade !== 'ALL' && grade !== selectedGrade) return false;
        if (q && !c.name.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }));
  }, [classes, selectedGrade, searchQuery]);

  const filteredLogs = useMemo(() => {
    return bonusLogs.filter(log => {
      if (historyMonthFilter !== 'ALL' && String(log.monthNumber) !== historyMonthFilter) return false;
      if (historyClassFilter !== 'ALL' && log.classId !== historyClassFilter) return false;
      if (historyActionFilter !== 'ALL' && log.action !== historyActionFilter) return false;
      return true;
    });
  }, [bonusLogs, historyMonthFilter, historyClassFilter, historyActionFilter]);

  // --- Handlers: mở modal chỉnh sửa 1 lớp ---
  const handleOpenEditBonus = (row: MonthlyCombinedRow) => {
    if (isCurrentMonthLocked) {
      if (canUnlockMonth) {
        setShowUnlockModal(true);
        showToast(
          'info',
          `Tháng ${selectedMonth} đang bị khóa. Tài khoản Quản trị vui lòng mở khóa tháng trước khi điều chỉnh điểm thưởng.`
        );
      } else {
        showToast(
          'error',
          `Kết quả Tháng ${selectedMonth} đã khóa. Chỉ tài khoản Quản trị mới được phép mở khóa và điều chỉnh.`
        );
      }
      return;
    }
    if (!canEnterBonus) {
      showToast('error', 'Tài khoản của bạn chưa được Ban Giám hiệu phân quyền nhập điểm thưởng.');
      return;
    }
    setEditingRow(row);
    setBonusInput(String(row.bonusPoints || 0));
    setReasonInput(row.bonusRecord?.reason || '');
    setNoteInput(row.bonusRecord?.note || '');
  };

  const handleSaveSingleBonus = async (clearToZero = false) => {
    if (!editingRow) return;
    const parsedBonus = clearToZero ? 0 : parseFloat(bonusInput.replace(',', '.'));
    if (isNaN(parsedBonus) || parsedBonus < -50 || parsedBonus > 50) {
      showToast('error', 'Điểm thưởng phải là số hợp lệ trong khoảng từ -50 đến +50 điểm.');
      return;
    }
    const finalReason = clearToZero ? '' : reasonInput.trim();
    const finalNote = clearToZero ? '' : noteInput.trim();

    if (!clearToZero && parsedBonus !== 0 && !finalReason) {
      showToast('error', 'Vui lòng nhập Lý do thưởng trước khi lưu điểm thưởng cho lớp.');
      return;
    }

    setSaving(true);
    try {
      await combinedEmulationService.saveClassMonthlyBonus({
        schoolYear: selectedYear,
        monthNumber: selectedMonth,
        classId: editingRow.classId,
        className: editingRow.className,
        bonusPoints: parsedBonus,
        reason: finalReason,
        note: finalNote,
        actor,
        isAdmin,
        existingBonus: editingRow.bonusRecord
      });

      const [nextBonuses, nextLogs] = await Promise.all([
        combinedEmulationService.getBonusesForYear(selectedYear, true),
        combinedEmulationService.getBonusLogsForYear(selectedYear, true)
      ]);
      setBonuses(nextBonuses);
      setBonusLogs(nextLogs);
      setEditingRow(null);
      showToast(
        'success',
        clearToZero
          ? `Đã đặt lại điểm thưởng Tháng ${selectedMonth} của lớp ${editingRow.className} về 0.`
          : `Đã lưu điểm thưởng (${parsedBonus >= 0 ? '+' : ''}${formatScoreDisplay(parsedBonus)} đ) cho lớp ${editingRow.className} – Tháng ${selectedMonth}.`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể lưu điểm thưởng.');
    } finally {
      setSaving(false);
    }
  };

  // --- Handlers: nhập điểm thưởng hàng loạt ---
  const handleOpenBatchModal = () => {
    if (isCurrentMonthLocked) {
      if (canUnlockMonth) {
        setShowUnlockModal(true);
      } else {
        showToast(
          'error',
          `Tháng ${selectedMonth} đã khóa. Chỉ tài khoản Quản trị mới được phép mở khóa và điều chỉnh.`
        );
      }
      return;
    }
    if (!canEnterBonus) {
      showToast('error', 'Bạn chưa được Ban Giám hiệu phân quyền nhập điểm thưởng.');
      return;
    }

    const drafts: Record<string, { bonusPoints: string; reason: string; note: string }> = {};
    currentMonthRows.forEach(r => {
      drafts[r.classId] = {
        bonusPoints: String(r.bonusPoints || 0),
        reason: r.bonusRecord?.reason || '',
        note: r.bonusRecord?.note || ''
      };
    });
    setBatchDrafts(drafts);
    setShowBatchModal(true);
  };

  const handleSaveBatchBonuses = async () => {
    const entries: {
      classId: string;
      className: string;
      bonusPoints: number;
      reason: string;
      note: string;
      existingBonus?: MonthlyEmulationBonus | null;
    }[] = [];

    for (const row of currentMonthRows) {
      const draft = batchDrafts[row.classId];
      if (!draft) continue;
      const num = parseFloat((draft.bonusPoints || '0').replace(',', '.'));
      if (isNaN(num) || num < -50 || num > 50) {
        showToast('error', `Điểm thưởng của lớp ${row.className} không hợp lệ (từ -50 đến +50).`);
        return;
      }
      if (num !== 0 && !draft.reason.trim()) {
        showToast('error', `Vui lòng nhập Lý do thưởng cho lớp ${row.className}.`);
        return;
      }
      entries.push({
        classId: row.classId,
        className: row.className,
        bonusPoints: num,
        reason: draft.reason.trim(),
        note: draft.note.trim(),
        existingBonus: row.bonusRecord
      });
    }

    setSaving(true);
    try {
      const saved = await combinedEmulationService.saveBatchMonthlyBonuses({
        schoolYear: selectedYear,
        monthNumber: selectedMonth,
        entries,
        actor,
        isAdmin
      });

      if (saved.length === 0) {
        showToast('info', 'Không có thay đổi điểm thưởng nào cần lưu.');
        setShowBatchModal(false);
        return;
      }

      const [nextBonuses, nextLogs] = await Promise.all([
        combinedEmulationService.getBonusesForYear(selectedYear, true),
        combinedEmulationService.getBonusLogsForYear(selectedYear, true)
      ]);
      setBonuses(nextBonuses);
      setBonusLogs(nextLogs);
      setShowBatchModal(false);
      showToast(
        'success',
        `Đã cập nhật điểm thưởng Tháng ${selectedMonth} cho ${saved.length} lớp thành công.`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể lưu bảng điểm thưởng hàng loạt.');
    } finally {
      setSaving(false);
    }
  };

  // --- Handlers: Khóa / Mở khóa kết quả tháng ---
  const handleConfirmLockMonth = async () => {
    if (!canLockMonth) return;
    setSaving(true);
    try {
      await combinedEmulationService.lockMonth({
        schoolYear: selectedYear,
        monthNumber: selectedMonth,
        actor,
        classificationSnapshot: combinedClassificationConfig.tiers
      });
      const [nextLocks, nextLogs] = await Promise.all([
        combinedEmulationService.getLocksForYear(selectedYear, true),
        combinedEmulationService.getBonusLogsForYear(selectedYear, true)
      ]);
      setLocksByMonth(nextLocks);
      setBonusLogs(nextLogs);
      setShowLockConfirm(false);
      showToast('success', `Đã khóa kết quả thi đua tổng hợp Tháng ${selectedMonth}.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể khóa kết quả tháng.');
    } finally {
      setSaving(false);
    }
  };

  // --- Handler: Lưu cấu hình xếp loại thống nhất (Tuần / Tháng / HK1 / HK2 / Cả năm) ---
  const handleSaveClassificationConfig = async (
    newTiers: CombinedClassificationTier[],
    applyToLockedMonths: number[]
  ) => {
    if (!canConfigureClassification) {
      throw new Error('Chỉ tài khoản Quản trị hệ thống và Ban Giám hiệu mới được chỉnh sửa cấu hình xếp loại.');
    }

    const previousTiers = combinedClassificationConfig.tiers;
    const savedConfig = await combinedEmulationService.saveClassificationConfig(
      {
        id: buildCombinedClassificationDocId(selectedYear),
        schoolYear: selectedYear,
        tiers: newTiers
      },
      actor
    );

    const hasLockedMonths = lockedMonthNumbers.length > 0;
    const selectedSet = new Set<number>(applyToLockedMonths);

    if (hasLockedMonths) {
      // Bảo toàn snapshot lịch sử cho những tháng đã khóa KHÔNG được chọn áp dụng lại
      const unselectedLocks: Record<number, MonthlyEmulationLock> = {};
      (Object.entries(locksByMonth) as [string, MonthlyEmulationLock][]).forEach(([k, lockRec]) => {
        if (lockRec?.isLocked && !selectedSet.has(Number(lockRec.monthNumber))) {
          unselectedLocks[Number(k)] = lockRec;
        }
      });

      if (Object.keys(unselectedLocks).length > 0) {
        await combinedEmulationService.preserveLockedMonthsSnapshot({
          schoolYear: selectedYear,
          existingLocks: unselectedLocks,
          previousTiers,
          actor
        });
      }

      if (applyToLockedMonths.length > 0) {
        await combinedEmulationService.applyClassificationToLockedMonths({
          schoolYear: selectedYear,
          monthNumbers: applyToLockedMonths,
          tiers: savedConfig.tiers,
          actor
        });
      }

      const [nextLocks, nextLogs] = await Promise.all([
        combinedEmulationService.getLocksForYear(selectedYear, true),
        combinedEmulationService.getBonusLogsForYear(selectedYear, true)
      ]);
      setLocksByMonth(nextLocks);
      setBonusLogs(nextLogs);
    }

    setCombinedClassificationConfig(savedConfig);
    setShowClassificationModal(false);

    if (applyToLockedMonths.length > 0) {
      showToast(
        'success',
        `Đã lưu cấu hình xếp loại lên Firestore và áp dụng đồng bộ (kể cả ${applyToLockedMonths.map(m => `Tháng ${m}`).join(', ')} đã chốt; giữ nguyên khóa và điểm số).`
      );
    } else if (hasLockedMonths) {
      showToast(
        'success',
        'Đã lưu cấu hình xếp loại lên Firestore! Bảng tuần, các tháng đang mở, HK1, HK2 và Cả năm đã cập nhật; các tháng đã chốt vẫn giữ nguyên kết quả lịch sử.'
      );
    } else {
      showToast(
        'success',
        'Đã lưu cấu hình xếp loại lên Firestore và tự động cập nhật đồng bộ cho Tuần, Tháng, Học kỳ I, Học kỳ II và Cả năm.'
      );
    }
  };

  const handleConfirmUnlockMonth = async () => {
    if (!canUnlockMonth) {
      showToast('error', 'Chỉ tài khoản Quản trị mới được phép mở khóa kết quả tháng.');
      return;
    }
    if (!unlockReason.trim()) {
      showToast('error', 'Vui lòng nhập lý do mở khóa kết quả tháng.');
      return;
    }

    setSaving(true);
    try {
      await combinedEmulationService.unlockMonth({
        schoolYear: selectedYear,
        monthNumber: selectedMonth,
        reason: unlockReason.trim(),
        actor,
        isAdmin: true
      });
      const [nextLocks, nextLogs] = await Promise.all([
        combinedEmulationService.getLocksForYear(selectedYear, true),
        combinedEmulationService.getBonusLogsForYear(selectedYear, true)
      ]);
      setLocksByMonth(nextLocks);
      setBonusLogs(nextLogs);
      setShowUnlockModal(false);
      setUnlockReason('');
      showToast('success', `Đã mở khóa kết quả Tháng ${selectedMonth} để điều chỉnh.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể mở khóa kết quả tháng.');
    } finally {
      setSaving(false);
    }
  };

  // Toggle tháng trong HK1 / HK2 / Cả năm
  const togglePeriodMonth = (
    period: 'semester_1' | 'semester_2' | 'full_year',
    month: number
  ) => {
    const current =
      period === 'semester_1'
        ? effectiveHk1Months
        : period === 'semester_2'
          ? effectiveHk2Months
          : effectiveYearMonths;
    const exists = current.includes(month);
    if (exists && current.length <= 1) {
      showToast('info', 'Kỳ tổng hợp phải bao gồm ít nhất 1 tháng.');
      return;
    }
    const baseOrder: readonly number[] =
      period === 'semester_1'
        ? SEMESTER_1_MONTHS
        : period === 'semester_2'
          ? SEMESTER_2_MONTHS
          : SCHOOL_YEAR_MONTHS;
    const next = exists
      ? current.filter(m => m !== month)
      : baseOrder.filter(m => current.includes(m) || m === month);

    if (period === 'semester_1') setCustomHk1Months(next);
    else if (period === 'semester_2') setCustomHk2Months(next);
    else setCustomYearMonths(next);
  };

  // Xem trước điểm trong modal chỉnh sửa 1 lớp
  const editPreview = useMemo(() => {
    if (!editingRow) return null;
    const num = parseFloat((bonusInput || '0').replace(',', '.'));
    const validBonus = isNaN(num) ? 0 : roundScore2(num);
    const total = roundScore2(editingRow.averageBaseScore + validBonus);
    const classif = classifyCombinedScore(
      total,
      selectedYear,
      classifications,
      combinedClassificationConfig
    );
    return { bonus: validBonus, total, classif };
  }, [editingRow, bonusInput, selectedYear, classifications, combinedClassificationConfig]);

  const periodTitleLabel =
    activeTab === 'semester_1'
      ? 'Học kỳ I (Tháng 9 – Tháng 12)'
      : activeTab === 'semester_2'
        ? 'Học kỳ II (Tháng 1 – Tháng 5)'
        : 'Cả năm học (Tháng 9 – Tháng 5)';

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-5 space-y-5 font-sans">
      {/* TOAST NOTIFICATION */}
      {toast && (
        <div
          role="status"
          className={`fixed top-5 right-5 z-[100] max-w-md rounded-xl border px-4 py-3 shadow-xl flex items-start gap-2.5 animate-in fade-in slide-in-from-top-2 duration-200 ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : toast.type === 'error'
                ? 'bg-rose-50 border-rose-300 text-rose-950'
                : 'bg-blue-50 border-blue-300 text-blue-950'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 size={18} className="text-emerald-600 shrink-0 mt-0.5" />
          ) : toast.type === 'error' ? (
            <ShieldAlert size={18} className="text-rose-600 shrink-0 mt-0.5" />
          ) : (
            <Info size={18} className="text-blue-600 shrink-0 mt-0.5" />
          )}
          <p className="text-xs sm:text-sm font-semibold leading-snug flex-1">{toast.message}</p>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-0.5 rounded hover:bg-black/5 cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* HEADER CARD */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-700 text-white flex items-center justify-center shadow-md shadow-blue-600/25 shrink-0">
              <Trophy size={24} strokeWidth={2.2} />
            </div>
            <div>
              <h1 className="text-lg sm:text-xl font-black text-[#123B78] uppercase tracking-tight leading-snug">
                KẾT QUẢ XẾP LOẠI THI ĐUA TỔNG HỢP CÁC LỚP
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 font-medium mt-0.5">
                Tổng hợp từ <span className="font-bold text-blue-700">Theo dõi lớp (Nền nếp)</span> và{' '}
                <span className="font-bold text-violet-700">Theo dõi học tập</span> kết hợp{' '}
                <span className="font-bold text-amber-700">Điểm thưởng cuối tháng</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Năm học */}
            <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
              <Calendar size={15} className="text-blue-600" />
              <span className="text-xs font-bold text-slate-500">Năm học:</span>
              <select
                value={selectedYear}
                onChange={e => setSelectedYear(e.target.value)}
                className="bg-transparent text-xs sm:text-sm font-extrabold text-[#123B78] focus:outline-none cursor-pointer"
              >
                {ACADEMIC_YEARS.map(yr => (
                  <option key={yr} value={yr}>
                    {yr}
                  </option>
                ))}
              </select>
            </div>

            {/* Làm mới dữ liệu */}
            <button
              type="button"
              onClick={() => void loadAllData(true)}
              disabled={refreshing || loading}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
              Đồng bộ nguồn
            </button>

            {/* Cấu hình xếp loại (Quản trị hệ thống & Ban Giám hiệu) */}
            {canConfigureClassification && (
              <button
                type="button"
                onClick={() => setShowClassificationModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                title="Cấu hình ngưỡng xếp loại áp dụng thống nhất cho Tuần, Tháng, Học kỳ I, Học kỳ II và Cả năm"
              >
                <Settings size={14} />
                Cấu hình xếp loại
              </button>
            )}

            {/* Xuất báo cáo theo tab đang xem */}
            {canExportData && activeTab === 'week' && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    void exportWeeklyCombinedToWord(
                      filteredWeeklyRows,
                      weeklyResult.weekRange,
                      selectedYear,
                      'BAN GIÁM HIỆU',
                      classificationRuleSummary
                    )
                  }
                  disabled={filteredWeeklyRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FileText size={14} />
                  Xuất Word
                </button>
                <button
                  type="button"
                  onClick={() =>
                    exportWeeklyCombinedToExcel(
                      filteredWeeklyRows,
                      weeklyResult.weekRange,
                      selectedYear,
                      weeklyResult.stats,
                      classificationRuleSummary
                    )
                  }
                  disabled={filteredWeeklyRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FileSpreadsheet size={14} />
                  Xuất Excel
                </button>
              </>
            )}

            {canExportData && activeTab === 'month' && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    void exportMonthlyCombinedToWord(
                      filteredMonthRows,
                      selectedMonth,
                      selectedYear,
                      'BAN GIÁM HIỆU',
                      currentMonthClassificationSummary
                    )
                  }
                  disabled={filteredMonthRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FileText size={14} />
                  Xuất Word
                </button>
                <button
                  type="button"
                  onClick={() =>
                    exportMonthlyCombinedToExcel(
                      filteredMonthRows,
                      selectedMonth,
                      selectedYear,
                      currentMonthLock,
                      currentMonthClassificationSummary
                    )
                  }
                  disabled={filteredMonthRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FileSpreadsheet size={14} />
                  Xuất Excel
                </button>
              </>
            )}

            {canExportData &&
              (activeTab === 'semester_1' ||
                activeTab === 'semester_2' ||
                activeTab === 'full_year') && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void exportPeriodCombinedToWord(
                        filteredPeriodRows,
                        periodTitleLabel,
                        activePeriodIncludedMonths,
                        selectedYear,
                        'BAN GIÁM HIỆU',
                        classificationRuleSummary
                      )
                    }
                    disabled={filteredPeriodRows.length === 0}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <FileText size={14} />
                    Xuất Word {activeTab === 'semester_1' ? 'HK1' : activeTab === 'semester_2' ? 'HK2' : 'Cả năm'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      exportPeriodCombinedToExcel(
                        filteredPeriodRows,
                        periodTitleLabel,
                        activePeriodIncludedMonths,
                        selectedYear,
                        classificationRuleSummary
                      )
                    }
                    disabled={filteredPeriodRows.length === 0}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Download size={14} />
                    Xuất Excel {activeTab === 'semester_1' ? 'HK1' : activeTab === 'semester_2' ? 'HK2' : 'Cả năm'}
                  </button>
                </>
              )}

            {canExportData && activeTab === 'bonus_history' && (
              <button
                type="button"
                onClick={() =>
                  exportBonusHistoryToExcel(classes, bonuses, bonusLogs, selectedYear)
                }
                disabled={classes.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                <Download size={14} />
                Xuất Excel Lịch sử
              </button>
            )}
          </div>
        </div>

        {/* Công thức & cam kết bảo toàn dữ liệu nguồn */}
        <div className="mt-4 grid grid-cols-1 lg:grid-cols-12 gap-3">
          <div className="lg:col-span-7 rounded-xl bg-blue-50/80 border border-blue-200/80 px-3.5 py-2.5 flex items-start gap-2.5">
            <Sparkles size={16} className="text-blue-600 shrink-0 mt-0.5" />
            <div className="text-xs text-blue-950 leading-relaxed space-y-0.5">
              <div>
                {activeTab === 'week' ? (
                  <>
                    <span className="font-extrabold">Công thức tuần: </span>
                    <span className="font-semibold">
                      Điểm tổng hợp tuần = (Điểm nền nếp tuần + Điểm học tập tuần) / 2
                    </span>
                    <span className="text-blue-800/80">
                      {' '}
                      (50% Nền nếp + 50% Học tập · không cộng điểm thưởng cuối tháng)
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-extrabold">Công thức tháng: </span>
                    <span className="font-semibold">
                      Tổng điểm tháng = (Điểm nền nếp tháng + Điểm học tập tháng) / 2 + Điểm thưởng cuối tháng
                    </span>
                  </>
                )}
              </div>
              <div className="text-[11px] text-blue-900/90">
                <span className="font-extrabold">Ngưỡng xếp loại áp dụng: </span>
                <span className="font-semibold">
                  {activeTab === 'month' ? currentMonthClassificationSummary : classificationRuleSummary}
                </span>
              </div>
            </div>
          </div>
          <div className="lg:col-span-5 rounded-xl bg-emerald-50/80 border border-emerald-200/80 px-3.5 py-2.5 flex items-center gap-2.5">
            <ShieldCheck size={16} className="text-emerald-600 shrink-0" />
            <div className="text-xs text-emerald-950 leading-relaxed">
              <span className="font-extrabold">Bảo toàn dữ liệu nguồn: </span>
              {activeTab === 'week'
                ? 'Chỉ đọc dữ liệu thực tế từ Đoàn TN – Nền nếp HS và Theo dõi học tập, không tự quy đổi hay sửa dữ liệu gốc.'
                : 'Điểm thưởng lưu tách biệt, tuyệt đối không làm thay đổi hay cộng vào 2 module Theo dõi lớp & Theo dõi học tập.'}
            </div>
          </div>
        </div>
      </div>

      {/* MAIN TABS — ĐẶT TAB TỔNG HỢP TUẦN Ở VỊ TRÍ ĐẦU TIÊN */}
      <div className="flex flex-wrap items-center gap-2 bg-white p-2 rounded-2xl border border-slate-200/90 shadow-xs">
        {(
          [
            { id: 'week', label: 'Tổng hợp tuần', icon: CalendarRange },
            { id: 'month', label: 'Tổng hợp tháng', icon: Trophy },
            { id: 'semester_1', label: 'Học kỳ I (T9–T12)', icon: Layers },
            { id: 'semester_2', label: 'Học kỳ II (T1–T5)', icon: Layers },
            { id: 'full_year', label: 'Tổng hợp cả năm', icon: Award },
            { id: 'bonus_history', label: 'Lịch sử điểm thưởng', icon: History }
          ] as { id: ActiveTab; label: string; icon: any }[]
        ).map(tab => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold transition-all cursor-pointer ${
                active
                  ? 'bg-[#1457D9] text-white shadow-md shadow-blue-600/20'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-[#123B78]'
              }`}
            >
              <Icon size={16} />
              <span>{tab.label}</span>
              {tab.id === 'bonus_history' && bonuses.filter(b => b.bonusPoints !== 0).length > 0 && (
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-black ${
                    active ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {bonuses.filter(b => b.bonusPoints !== 0).length}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* BANNER TRẠNG THÁI ĐỒNG BỘ FIRESTORE / BỘ NHỚ ĐỆM */}
      {!loading &&
        (sourceStatus.academicSource === 'error_empty' ||
          sourceStatus.disciplineSource === 'error_empty') && (
          <div className="rounded-2xl border-2 border-rose-300 bg-rose-50 px-4 py-3.5 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                <CloudOff size={18} />
              </div>
              <div className="text-xs text-rose-950 space-y-1 leading-relaxed">
                <p className="font-black text-rose-900 text-sm">
                  Cảnh báo đồng bộ Firestore (resource-exhausted) — Dữ liệu trên máy chủ KHÔNG bị xóa
                </p>
                <p>
                  {sourceStatus.academicSource === 'error_empty' && (
                    <span className="block">
                      • <strong>Nguồn Học tập:</strong> Không đọc được dữ liệu từ Firestore và chưa có bản lưu trên trình duyệt này.{' '}
                      {sourceStatus.academicError || ''}
                    </span>
                  )}
                  {sourceStatus.disciplineSource === 'error_empty' && (
                    <span className="block">
                      • <strong>Nguồn Đoàn TN – Nền nếp:</strong> Không đọc được dữ liệu từ Firestore và chưa có bản lưu trên trình duyệt này.{' '}
                      {sourceStatus.disciplineError || ''}
                    </span>
                  )}
                  <span className="block font-semibold text-rose-900 mt-1">
                    Trạng thái &ldquo;Lỗi đồng bộ&rdquo; bên dưới là do hết hạn mức đọc Firebase Spark (reset lúc 15:00 giờ VN), KHÔNG phải lớp chưa nhập điểm. Để khôi phục ngay dữ liệu học tập Tuần 9–13 từ file Word (.doc) hoặc bộ nhớ đệm, vui lòng mở module <strong>Theo dõi học tập → Sao lưu &amp; Khôi phục</strong>.
                  </span>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadAllData(true)}
              disabled={refreshing}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer shrink-0 disabled:opacity-60"
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
              Thử đồng bộ lại
            </button>
          </div>
        )}

      {!loading &&
        sourceStatus.academicSource !== 'error_empty' &&
        sourceStatus.disciplineSource !== 'error_empty' &&
        (sourceStatus.academicSource !== 'firestore_server' ||
          sourceStatus.disciplineSource !== 'server') && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-start gap-2.5 text-xs text-amber-950">
              <HardDrive size={16} className="text-amber-700 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span className="font-extrabold">Đang hiển thị dữ liệu từ bộ nhớ đệm trình duyệt (Cache / IndexedDB)</span>{' '}
                do máy chủ Firestore đang tạm giới hạn lượt đọc
                {sourceStatus.academicQuota || sourceStatus.disciplineQuota ? ' (hết quota miễn phí trong ngày)' : ''}.{' '}
                Số liệu đã lưu trước đó vẫn được bảo toàn nguyên vẹn.
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadAllData(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer shrink-0 disabled:opacity-60"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
              Đồng bộ máy chủ
            </button>
          </div>
        )}

      {/* LOADING STATE */}
      {loading ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-14 flex flex-col items-center justify-center text-center">
          <div className="w-10 h-10 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mb-3" />
          <p className="text-sm font-bold text-slate-700">
            Đang tổng hợp dữ liệu nền nếp, học tập và điểm thưởng năm học {selectedYear}...
          </p>
        </div>
      ) : (
        <>
          {/* ============================================================== */}
          {/* TAB 1: TỔNG HỢP TUẦN (50% NỀN NẾP + 50% HỌC TẬP)              */}
          {/* ============================================================== */}
          {activeTab === 'week' && (
            <div className="space-y-4">
              {/* THANH CHỌN TUẦN HỌC */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-4 space-y-3.5">
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedWeek(prev => Math.max(1, prev - 1))}
                      disabled={selectedWeek <= 1}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-300 text-slate-700 hover:text-blue-700 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <ChevronLeft size={15} />
                      Tuần trước
                    </button>

                    <div className="relative flex items-center">
                      <CalendarRange
                        size={15}
                        className="absolute left-3 text-blue-600 pointer-events-none"
                      />
                      <select
                        value={selectedWeek}
                        onChange={e => setSelectedWeek(Number(e.target.value))}
                        className="pl-9 pr-8 py-2 rounded-xl border-2 border-blue-200 bg-blue-50/50 text-xs sm:text-sm font-extrabold text-[#123B78] focus:outline-none focus:border-blue-500 cursor-pointer min-w-[270px]"
                      >
                        {allWeeksWithRange.map(w => {
                          const avail = weekDataAvailability[w.weekNumber];
                          const tag =
                            avail?.hasDiscipline && avail?.hasAcademic
                              ? ' · Đủ 2 nguồn'
                              : avail?.hasDiscipline
                                ? ' · Có nền nếp'
                                : avail?.hasAcademic
                                  ? ' · Có học tập'
                                  : '';
                          return (
                            <option key={w.weekNumber} value={w.weekNumber}>
                              {w.weekLabel} ({w.shortRangeText}){tag}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    <button
                      type="button"
                      onClick={() => setSelectedWeek(prev => Math.min(45, prev + 1))}
                      disabled={selectedWeek >= 45}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-300 text-slate-700 hover:text-blue-700 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Tuần tiếp theo
                      <ChevronRight size={15} />
                    </button>

                    {selectedWeek !== currentSchoolWeekNumber && (
                      <button
                        type="button"
                        onClick={() => setSelectedWeek(currentSchoolWeekNumber)}
                        className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-bold transition-colors cursor-pointer"
                      >
                        <Clock size={13} />
                        Về tuần hiện tại (Tuần {String(currentSchoolWeekNumber).padStart(2, '0')})
                      </button>
                    )}
                  </div>

                  {/* Đối chiếu sang tháng tương ứng */}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedMonth(weeklyResult.weekRange.monthNumber);
                        setActiveTab('month');
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 hover:border-blue-200 text-xs font-extrabold transition-colors cursor-pointer"
                      title="Mở bảng Tổng hợp tháng tương ứng để đối chiếu"
                    >
                      <span>Đối chiếu Tháng {weeklyResult.weekRange.monthNumber}</span>
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                </div>

                {/* Thông tin thời gian cụ thể Thứ Hai – Chủ nhật + tình trạng 2 nguồn dữ liệu */}
                <div className="rounded-xl bg-slate-50 border border-slate-200/80 px-4 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="px-2.5 py-1 rounded-lg bg-[#1457D9] text-white font-black uppercase tracking-wide">
                      {weeklyResult.weekRange.weekLabel}
                    </span>
                    <span className="font-extrabold text-[#123B78]">
                      {weeklyResult.weekRange.fullRangeText}
                    </span>
                    <span className="text-slate-400">•</span>
                    <span className="font-semibold text-slate-600">
                      Năm học {selectedYear} (thuộc Tháng {weeklyResult.weekRange.monthNumber})
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold">
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
                        weeklyResult.stats.hasDisciplineWeekData
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : sourceStatus.disciplineSource === 'error_empty'
                            ? 'bg-rose-50 text-rose-800 border-rose-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {weeklyResult.stats.hasDisciplineWeekData ? (
                        <CheckCircle2 size={13} className="text-emerald-600" />
                      ) : sourceStatus.disciplineSource === 'error_empty' ? (
                        <AlertTriangle size={13} className="text-rose-600" />
                      ) : (
                        <AlertCircle size={13} className="text-amber-600" />
                      )}
                      Nền nếp:{' '}
                      {weeklyResult.stats.isDisciplineWeekLocked
                        ? 'Đã chốt tuần'
                        : weeklyResult.stats.hasDisciplineWeekData
                          ? 'Đã có dữ liệu'
                          : sourceStatus.disciplineSource === 'error_empty'
                            ? 'Lỗi đồng bộ (hết quota)'
                            : 'Chưa có dữ liệu'}
                    </span>

                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border ${
                        weeklyResult.stats.missingAcademicCount === 0 && weeklyResult.stats.totalClasses > 0
                          ? 'bg-violet-50 text-violet-800 border-violet-200'
                          : weeklyResult.stats.hasAcademicWeekData
                            ? 'bg-blue-50 text-blue-800 border-blue-200'
                            : sourceStatus.academicSource === 'error_empty'
                              ? 'bg-rose-50 text-rose-800 border-rose-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {weeklyResult.stats.hasAcademicWeekData ? (
                        <CheckCircle2 size={13} className="text-violet-600" />
                      ) : sourceStatus.academicSource === 'error_empty' ? (
                        <AlertTriangle size={13} className="text-rose-600" />
                      ) : (
                        <AlertCircle size={13} className="text-amber-600" />
                      )}
                      Học tập:{' '}
                      {!weeklyResult.stats.hasAcademicWeekData && sourceStatus.academicSource === 'error_empty'
                        ? 'Lỗi đồng bộ (hết quota)'
                        : `${weeklyResult.stats.totalClasses - weeklyResult.stats.missingAcademicCount}/${weeklyResult.stats.totalClasses} lớp${
                            weeklyResult.stats.isAcademicWeekLocked ? ' (Đã khóa)' : ''
                          }`}
                    </span>
                  </div>
                </div>
              </div>

              {/* 5 THẺ THỐNG KÊ TỔNG QUAN TUẦN */}
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">Tổng số lớp</p>
                  <p className="text-2xl font-black text-[#123B78] mt-1">
                    {weeklyResult.stats.totalClasses}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {weeklyResult.weekRange.weekLabel} · {selectedYear}
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">
                    Số lớp đã có đủ dữ liệu
                  </p>
                  <p className="text-2xl font-black text-emerald-600 mt-1">
                    {weeklyResult.stats.completeCount}
                    <span className="text-xs font-bold text-slate-400 ml-1">
                      / {weeklyResult.stats.totalClasses}
                    </span>
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Đủ cả Nền nếp &amp; Học tập
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">Lớp dẫn đầu tuần</p>
                  <p
                    className="text-xl sm:text-2xl font-black text-blue-700 mt-1 truncate"
                    title={
                      weeklyResult.stats.leadingClasses.length > 0
                        ? weeklyResult.stats.leadingClasses.map(c => `Lớp ${c.className}`).join(', ')
                        : 'Chưa có lớp đủ dữ liệu'
                    }
                  >
                    {weeklyResult.stats.leadingClasses.length === 0
                      ? 'Chưa có'
                      : weeklyResult.stats.leadingClasses.length === 1
                        ? `Lớp ${weeklyResult.stats.leadingClasses[0].className}`
                        : weeklyResult.stats.leadingClasses.map(c => c.className).join(', ')}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {weeklyResult.stats.leadingClasses.length > 1
                      ? `Đồng hạng 1 (${weeklyResult.stats.leadingClasses.length} lớp)`
                      : weeklyResult.stats.leadingClasses.length === 1
                        ? `Xếp loại: ${weeklyResult.stats.leadingClasses[0].classification}`
                        : 'Chờ đủ dữ liệu 2 nguồn'}
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">
                    Điểm tổng hợp cao nhất
                  </p>
                  <p className="text-2xl font-black text-indigo-700 mt-1">
                    {weeklyResult.stats.highestScore !== null
                      ? `${formatScoreDisplay(weeklyResult.stats.highestScore)} đ`
                      : '—'}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Bình quân 50% Nền nếp + 50% Học tập
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs col-span-2 md:col-span-1">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">
                    Số lớp chưa có dữ liệu
                  </p>
                  <p
                    className={`text-2xl font-black mt-1 ${
                      weeklyResult.stats.missingCount > 0 ? 'text-amber-600' : 'text-slate-400'
                    }`}
                  >
                    {weeklyResult.stats.missingCount}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {weeklyResult.stats.missingCount === 0
                      ? 'Đã đủ dữ liệu toàn trường'
                      : `Thiếu HT: ${weeklyResult.stats.missingAcademicCount} · Thiếu NN: ${weeklyResult.stats.missingDisciplineCount}`}
                  </p>
                </div>
              </div>

              {/* BỘ LỌC & BẢNG KẾT QUẢ TỔNG HỢP TUẦN (8 CỘT CHUẨN) */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      {(['ALL', 10, 11, 12] as const).map(g => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setSelectedGrade(g)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition-colors cursor-pointer ${
                            selectedGrade === g
                              ? 'bg-white text-[#1457D9] shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {g === 'ALL' ? 'Tất cả khối' : `Khối ${g}`}
                        </button>
                      ))}
                    </div>

                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      <button
                        type="button"
                        onClick={() => setSortBy('rank')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                          sortBy === 'rank' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                        }`}
                      >
                        Theo thứ hạng
                      </button>
                      <button
                        type="button"
                        onClick={() => setSortBy('className')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                          sortBy === 'className' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                        }`}
                      >
                        Theo tên lớp
                      </button>
                    </div>
                  </div>

                  <div className="relative w-full sm:w-64">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      placeholder="Tìm theo tên lớp, GVCN..."
                      className="w-full pl-9 pr-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-400"
                    />
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-[920px]">
                    <thead>
                      <tr className="bg-slate-50/90 border-b border-slate-200 text-[11px] font-extrabold text-slate-600 uppercase tracking-wider">
                        <th className="py-3.5 px-3 text-center w-14">STT</th>
                        <th className="py-3.5 px-3">Lớp</th>
                        <th className="py-3.5 px-3 text-center">Điểm nền nếp tuần</th>
                        <th className="py-3.5 px-3 text-center">Điểm học tập tuần</th>
                        <th className="py-3.5 px-3 text-center">Điểm bình quân</th>
                        <th className="py-3.5 px-3 text-center w-24">Thứ hạng</th>
                        <th className="py-3.5 px-3 text-center w-36">Xếp loại</th>
                        <th className="py-3.5 px-3 text-center w-36">Chi tiết kết quả</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {filteredWeeklyRows.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-12 text-center text-slate-400 text-sm font-medium">
                            Không tìm thấy dữ liệu lớp phù hợp.
                          </td>
                        </tr>
                      ) : (
                        filteredWeeklyRows.map((row, idx) => (
                          <tr
                            key={row.classId}
                            className={`transition-colors group ${
                              row.hasCompleteData
                                ? 'hover:bg-blue-50/40'
                                : 'bg-slate-50/40 hover:bg-amber-50/30'
                            }`}
                          >
                            {/* 1. STT */}
                            <td className="py-3 px-3 text-center text-xs font-bold text-slate-500">
                              {idx + 1}
                            </td>

                            {/* 2. Lớp */}
                            <td className="py-3 px-3">
                              <div className="font-black text-[#123B78] flex items-center gap-1.5">
                                <span>{row.className}</span>
                              </div>
                              {row.homeroomTeacherName && (
                                <div className="text-[11px] font-medium text-slate-500 truncate max-w-[180px]">
                                  GVCN: {row.homeroomTeacherName}
                                </div>
                              )}
                            </td>

                            {/* 3. Điểm nền nếp tuần */}
                            <td className="py-3 px-3 text-center">
                              {row.disciplineScore !== null ? (
                                <>
                                  <span className="font-extrabold text-emerald-700">
                                    {formatScoreDisplay(row.disciplineScore)}
                                  </span>
                                  <div className="text-[10.5px] font-semibold text-slate-500">
                                    {row.disciplineMinusPoints > 0 ? (
                                      <span className="text-rose-500">
                                        -{formatScoreDisplay(row.disciplineMinusPoints)}đ · {row.disciplineViolationCount} lỗi
                                      </span>
                                    ) : (
                                      <span className="text-emerald-600/80">Không vi phạm</span>
                                    )}
                                  </div>
                                </>
                              ) : sourceStatus.disciplineSource === 'error_empty' ? (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold">
                                  Lỗi đồng bộ
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-500 text-[11px] font-semibold italic">
                                  Chưa có dữ liệu
                                </span>
                              )}
                            </td>

                            {/* 4. Điểm học tập tuần */}
                            <td className="py-3 px-3 text-center">
                              {row.academicScore !== null ? (
                                <>
                                  <span className="font-extrabold text-violet-700">
                                    {formatScoreDisplay(row.academicScore)}
                                  </span>
                                  {row.academicRecord && (
                                    <div className="text-[10.5px] font-medium text-slate-500">
                                      <span className="text-emerald-600">
                                        +{row.academicRecord.bonusPoints || 0}
                                      </span>
                                      {' / '}
                                      <span className="text-rose-500">
                                        -{row.academicRecord.deductionPoints || 0}
                                      </span>
                                    </div>
                                  )}
                                </>
                              ) : sourceStatus.academicSource === 'error_empty' ? (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold">
                                  Lỗi đồng bộ
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-500 text-[11px] font-semibold italic">
                                  Chưa có dữ liệu
                                </span>
                              )}
                            </td>

                            {/* 5. Điểm bình quân */}
                            <td className="py-3 px-3 text-center">
                              {row.averageScore !== null ? (
                                <span className="inline-flex items-center justify-center px-3 py-1 rounded-lg bg-blue-50 border border-blue-200/80 text-base font-black text-[#1457D9]">
                                  {formatScoreDisplay(row.averageScore)}
                                </span>
                              ) : (
                                <span className="text-xs font-semibold text-slate-400 italic">
                                  {sourceStatus.academicSource === 'error_empty' ||
                                  sourceStatus.disciplineSource === 'error_empty'
                                    ? 'Chưa đồng bộ xong'
                                    : 'Chưa đủ dữ liệu'}
                                </span>
                              )}
                            </td>

                            {/* 6. Thứ hạng */}
                            <td className="py-3 px-3 text-center">
                              {row.rank !== null ? (
                                <span
                                  className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-xs font-black ${getRankBadgeStyle(row.rank)}`}
                                >
                                  {row.rank}
                                </span>
                              ) : (
                                <span className="text-slate-300 font-bold">—</span>
                              )}
                            </td>

                            {/* 7. Xếp loại */}
                            <td className="py-3 px-3 text-center">
                              {row.classification ? (
                                <span
                                  style={getClassificationPillStyle(
                                    row.classification,
                                    row.classificationColor || undefined
                                  )}
                                  className="inline-flex items-center justify-center px-3 py-1 rounded-lg border text-xs font-extrabold"
                                >
                                  {row.classification}
                                </span>
                              ) : (
                                <span
                                  className={`inline-flex items-center justify-center px-2.5 py-1 rounded-lg border text-[11px] font-bold ${
                                    sourceStatus.academicSource === 'error_empty' ||
                                    sourceStatus.disciplineSource === 'error_empty'
                                      ? 'border-rose-200 bg-rose-50 text-rose-800'
                                      : 'border-amber-200 bg-amber-50 text-amber-800'
                                  }`}
                                >
                                  {sourceStatus.academicSource === 'error_empty' ||
                                  sourceStatus.disciplineSource === 'error_empty'
                                    ? 'Lỗi đồng bộ nguồn'
                                    : row.dataStatus === 'missing_academic'
                                      ? 'Thiếu học tập'
                                      : row.dataStatus === 'missing_discipline'
                                        ? 'Thiếu nền nếp'
                                        : 'Chưa có dữ liệu'}
                                </span>
                              )}
                            </td>

                            {/* 8. Chi tiết kết quả */}
                            <td className="py-3 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => setWeeklyDetailRow(row)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-blue-600 text-slate-700 hover:text-white text-xs font-bold transition-colors cursor-pointer"
                              >
                                <Eye size={13} />
                                <span>Xem chi tiết</span>
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* TAB 2: TỔNG HỢP THÁNG & QUẢN LÝ ĐIỂM THƯỞNG CUỐI THÁNG         */}
          {/* ============================================================== */}
          {activeTab === 'month' && (
            <div className="space-y-4">
              {/* Chọn tháng + trạng thái khóa */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-4 space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider mr-1">
                    Chọn tháng:
                  </span>
                  {SCHOOL_YEAR_MONTHS.map(m => {
                    const isSel = selectedMonth === m;
                    const locked = Boolean(locksByMonth[m]?.isLocked);
                    const bCount = bonusCountByMonth[m] || 0;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setSelectedMonth(m)}
                        className={`relative inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold border transition-all cursor-pointer ${
                          isSel
                            ? 'bg-[#1457D9] text-white border-[#1457D9] shadow-sm'
                            : 'bg-slate-50 hover:bg-blue-50 text-slate-700 border-slate-200'
                        }`}
                      >
                        <span>Tháng {m}</span>
                        {locked && (
                          <Lock
                            size={12}
                            className={isSel ? 'text-amber-300' : 'text-rose-500'}
                          />
                        )}
                        {bCount > 0 && (
                          <span
                            className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                              isSel
                                ? 'bg-amber-400 text-amber-950'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                            title={`${bCount} lớp có điểm thưởng trong Tháng ${m}`}
                          >
                            +{bCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Thanh trạng thái khóa tháng & hành động điểm thưởng */}
                <div
                  className={`rounded-xl border px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3 ${
                    isCurrentMonthLocked
                      ? 'bg-rose-50/80 border-rose-200 text-rose-950'
                      : 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    {isCurrentMonthLocked ? (
                      <Lock size={18} className="text-rose-600 shrink-0 mt-0.5" />
                    ) : (
                      <Unlock size={18} className="text-emerald-600 shrink-0 mt-0.5" />
                    )}
                    <div className="text-xs leading-relaxed">
                      {isCurrentMonthLocked ? (
                        <>
                          <p className="font-extrabold text-rose-900">
                            Kết quả Tháng {selectedMonth} đã được KHÓA chốt điểm
                          </p>
                          <p className="text-rose-800 mt-0.5">
                            Người khóa: <strong>{currentMonthLock?.lockedByName || '—'}</strong> · Lúc:{' '}
                            <strong>{formatDateTime(currentMonthLock?.lockedAt)}</strong>. Khi đã khóa,{' '}
                            <strong>chỉ tài khoản Quản trị hệ thống</strong> được phép mở khóa và điều chỉnh điểm thưởng.
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="font-extrabold text-emerald-900">
                            Tháng {selectedMonth} đang MỞ nhập &amp; chỉnh sửa điểm thưởng cuối tháng
                          </p>
                          <p className="text-emerald-800 mt-0.5">
                            {canEnterBonus
                              ? 'Tài khoản của bạn có quyền nhập/điều chỉnh điểm thưởng riêng cho từng lớp, kèm lý do thưởng và ghi chú.'
                              : 'Bạn đang xem ở chế độ chỉ đọc. Chỉ tài khoản được Ban Giám hiệu phân quyền mới được nhập điểm thưởng.'}
                            {currentMonthLock?.unlockedAt && (
                              <span className="ml-1.5 text-amber-800 font-semibold">
                                • Mở khóa gần nhất bởi {currentMonthLock.unlockedByName} ({formatDateTime(currentMonthLock.unlockedAt)}): “{currentMonthLock.unlockReason}”
                              </span>
                            )}
                          </p>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!isCurrentMonthLocked && canEnterBonus && (
                      <button
                        type="button"
                        onClick={handleOpenBatchModal}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer"
                      >
                        <Gift size={14} />
                        Nhập điểm thưởng hàng loạt
                      </button>
                    )}

                    {!isCurrentMonthLocked && canLockMonth && (
                      <button
                        type="button"
                        onClick={() => setShowLockConfirm(true)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer"
                      >
                        <Lock size={14} />
                        Khóa kết quả Tháng {selectedMonth}
                      </button>
                    )}

                    {isCurrentMonthLocked && canUnlockMonth && (
                      <button
                        type="button"
                        onClick={() => setShowUnlockModal(true)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer"
                      >
                        <Unlock size={14} />
                        Mở khóa Tháng {selectedMonth} (Quản trị)
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* KPI SUMMARY CARDS */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">Tổng số lớp</p>
                  <p className="text-2xl font-black text-[#123B78] mt-1">{monthStats.totalClasses}</p>
                  <p className="text-[11px] text-slate-500 mt-0.5">Tháng {selectedMonth} · {selectedYear}</p>
                </div>
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">
                    Lớp xếp loại {monthStats.topTierLabel}
                  </p>
                  <p className="text-2xl font-black text-emerald-600 mt-1">
                    {monthStats.goodCount}
                    <span className="text-xs font-bold text-slate-400 ml-1">
                      / {monthStats.totalClasses}
                    </span>
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">Tính theo tổng điểm tháng</p>
                </div>
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">Lớp có điểm thưởng</p>
                  <p className="text-2xl font-black text-amber-600 mt-1">
                    {monthStats.rewardedCount}
                    <span className="text-xs font-bold text-amber-700 ml-2">
                      ({monthStats.totalBonusSum >= 0 ? '+' : ''}{formatScoreDisplay(monthStats.totalBonusSum)} đ)
                    </span>
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">Ghi nhận riêng trong tháng</p>
                </div>
                <div className="bg-white rounded-2xl border border-slate-200/90 p-4 shadow-xs">
                  <p className="text-[11px] font-bold text-slate-500 uppercase">Dẫn đầu Tháng {selectedMonth}</p>
                  <p className="text-2xl font-black text-blue-700 mt-1">
                    {monthStats.topClass ? `Lớp ${monthStats.topClass.className}` : '—'}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {monthStats.topClass
                      ? `Tổng điểm: ${formatScoreDisplay(monthStats.topClass.totalMonthScore)} đ (${monthStats.topClass.classification})`
                      : 'Chưa có dữ liệu'}
                  </p>
                </div>
              </div>

              {/* FILTER BAR */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      {(['ALL', 10, 11, 12] as const).map(g => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setSelectedGrade(g)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition-colors cursor-pointer ${
                            selectedGrade === g
                              ? 'bg-white text-[#1457D9] shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {g === 'ALL' ? 'Tất cả khối' : `Khối ${g}`}
                        </button>
                      ))}
                    </div>

                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      <button
                        type="button"
                        onClick={() => setSortBy('rank')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                          sortBy === 'rank' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                        }`}
                      >
                        Theo thứ hạng
                      </button>
                      <button
                        type="button"
                        onClick={() => setSortBy('className')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                          sortBy === 'className' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                        }`}
                      >
                        Theo tên lớp
                      </button>
                    </div>
                  </div>

                  <div className="relative w-full sm:w-64">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      placeholder="Tìm lớp, GVCN, lý do thưởng..."
                      className="w-full pl-9 pr-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-400"
                    />
                  </div>
                </div>

                {/* BẢNG TỔNG HỢP THÁNG — ĐÚNG 9 CỘT YÊU CẦU */}
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-[960px]">
                    <thead>
                      <tr className="bg-slate-50/90 border-b border-slate-200 text-[11px] font-extrabold text-slate-600 uppercase tracking-wider">
                        <th className="py-3.5 px-3 text-center w-14">STT</th>
                        <th className="py-3.5 px-3">Lớp</th>
                        <th className="py-3.5 px-3 text-center">Điểm nền nếp</th>
                        <th className="py-3.5 px-3 text-center">Điểm học tập</th>
                        <th className="py-3.5 px-3 text-center">Điểm bình quân</th>
                        <th className="py-3.5 px-3 text-center min-w-[190px]">Điểm thưởng</th>
                        <th className="py-3.5 px-3 text-center">Tổng điểm tháng</th>
                        <th className="py-3.5 px-3 text-center w-24">Thứ hạng</th>
                        <th className="py-3.5 px-3 text-center w-28">Xếp loại</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {filteredMonthRows.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="py-12 text-center text-slate-400 text-sm font-medium">
                            Không tìm thấy dữ liệu lớp phù hợp.
                          </td>
                        </tr>
                      ) : (
                        filteredMonthRows.map((row, idx) => (
                          <tr
                            key={row.classId}
                            className="hover:bg-blue-50/40 transition-colors group"
                          >
                            {/* 1. STT */}
                            <td className="py-3 px-3 text-center text-xs font-bold text-slate-500">
                              {idx + 1}
                            </td>

                            {/* 2. Lớp */}
                            <td className="py-3 px-3">
                              <button
                                type="button"
                                onClick={() => setDetailRow(row)}
                                className="text-left group/cls cursor-pointer"
                                title="Xem chi tiết cấu thành điểm và thông tin điểm thưởng"
                              >
                                <div className="font-black text-[#123B78] group-hover/cls:text-blue-600 transition-colors flex items-center gap-1.5">
                                  <span>{row.className}</span>
                                  <Info size={13} className="text-slate-300 group-hover/cls:text-blue-500" />
                                </div>
                                {row.homeroomTeacherName && (
                                  <div className="text-[11px] font-medium text-slate-500 truncate max-w-[170px]">
                                    GVCN: {row.homeroomTeacherName}
                                  </div>
                                )}
                              </button>
                            </td>

                            {/* 3. Điểm nền nếp */}
                            <td className="py-3 px-3 text-center">
                              <span className="font-extrabold text-emerald-700">
                                {formatScoreDisplay(row.disciplineScore)}
                              </span>
                              {row.disciplineMinusPoints > 0 && (
                                <div className="text-[10px] font-semibold text-rose-500">
                                  (-{formatScoreDisplay(row.disciplineMinusPoints)}đ · {row.disciplineViolationCount} lỗi)
                                </div>
                              )}
                            </td>

                            {/* 4. Điểm học tập */}
                            <td className="py-3 px-3 text-center">
                              <span className="font-extrabold text-violet-700">
                                {formatScoreDisplay(row.academicScore)}
                              </span>
                              <div className="text-[10px] font-medium text-slate-400">
                                {row.academicRecordedWeeks > 0 ? (
                                  `TB ${row.academicRecordedWeeks} tuần`
                                ) : sourceStatus.academicSource === 'error_empty' ? (
                                  <span className="text-rose-600 font-bold">Lỗi đồng bộ (hết quota)</span>
                                ) : (
                                  'Chưa nhập tuần'
                                )}
                              </div>
                            </td>

                            {/* 5. Điểm bình quân */}
                            <td className="py-3 px-3 text-center">
                              <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg bg-slate-100 font-extrabold text-slate-800 text-xs">
                                {formatScoreDisplay(row.averageBaseScore)}
                              </span>
                            </td>

                            {/* 6. Điểm thưởng */}
                            <td className="py-3 px-3 text-center">
                              <div className="flex flex-col items-center gap-1">
                                <div className="flex items-center justify-center gap-1.5">
                                  <span
                                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black border ${
                                      row.bonusPoints > 0
                                        ? 'bg-amber-50 text-amber-800 border-amber-300'
                                        : row.bonusPoints < 0
                                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                                          : 'bg-slate-50 text-slate-400 border-slate-200'
                                    }`}
                                  >
                                    {row.bonusPoints > 0
                                      ? `+${formatScoreDisplay(row.bonusPoints)} đ`
                                      : `${formatScoreDisplay(row.bonusPoints)} đ`}
                                  </span>

                                  {canEnterBonus && !isCurrentMonthLocked && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenEditBonus(row)}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-[11px] font-bold transition-colors cursor-pointer"
                                      title="Nhập hoặc chỉnh sửa điểm thưởng cuối tháng"
                                    >
                                      <Edit3 size={12} />
                                      <span>{row.bonusPoints !== 0 ? 'Sửa' : 'Nhập'}</span>
                                    </button>
                                  )}

                                  {isCurrentMonthLocked && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenEditBonus(row)}
                                      className="p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                                      title={
                                        canUnlockMonth
                                          ? 'Tháng đã khóa — Bấm để mở khóa bằng quyền Quản trị'
                                          : 'Tháng đã khóa — Chỉ Quản trị viên được mở khóa'
                                      }
                                    >
                                      <Lock size={13} />
                                    </button>
                                  )}
                                </div>

                                {row.bonusRecord && (row.bonusRecord.reason || row.bonusRecord.enteredByName) && (
                                  <button
                                    type="button"
                                    onClick={() => setDetailRow(row)}
                                    className="max-w-[200px] truncate text-[10.5px] font-medium text-slate-500 hover:text-blue-600 cursor-pointer"
                                    title={`${row.bonusRecord.reason}${row.bonusRecord.note ? ` — ${row.bonusRecord.note}` : ''} (${row.bonusRecord.enteredByName} · ${formatDateTime(row.bonusRecord.updatedAt)})`}
                                  >
                                    {row.bonusRecord.reason || row.bonusRecord.note}
                                  </button>
                                )}
                              </div>
                            </td>

                            {/* 7. Tổng điểm tháng */}
                            <td className="py-3 px-3 text-center">
                              <span className="text-base font-black text-[#1457D9]">
                                {formatScoreDisplay(row.totalMonthScore)}
                              </span>
                            </td>

                            {/* 8. Thứ hạng */}
                            <td className="py-3 px-3 text-center">
                              <span
                                className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-xs font-black ${getRankBadgeStyle(row.rank)}`}
                              >
                                {row.rank}
                              </span>
                            </td>

                            {/* 9. Xếp loại */}
                            <td className="py-3 px-3 text-center">
                              <span
                                style={getClassificationPillStyle(row.classification, row.classificationColor)}
                                className="inline-flex items-center justify-center px-3 py-1 rounded-lg border text-xs font-extrabold"
                              >
                                {row.classification}
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* TAB 2, 3, 4: TỔNG HỢP HỌC KỲ I / HỌC KỲ II / CẢ NĂM            */}
          {/* ============================================================== */}
          {(activeTab === 'semester_1' ||
            activeTab === 'semester_2' ||
            activeTab === 'full_year') && (
            <div className="space-y-4">
              {/* Thanh chọn các tháng thuộc kỳ */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs p-4 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm sm:text-base font-black text-[#123B78] uppercase">
                      BẢNG TỔNG HỢP THI ĐUA – {periodTitleLabel}
                    </h2>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Tổng điểm kỳ = Trung bình cộng <strong>Tổng điểm tháng</strong> của các tháng được chọn (đã bao gồm điểm thưởng từng tháng, tuyệt đối không tính trùng).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (activeTab === 'semester_1') setCustomHk1Months(null);
                      else if (activeTab === 'semester_2') setCustomHk2Months(null);
                      else setCustomYearMonths(null);
                    }}
                    className="self-start md:self-center text-xs font-bold text-blue-600 hover:underline cursor-pointer"
                  >
                    Tự động chọn tháng có dữ liệu
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="text-xs font-bold text-slate-500">Các tháng tính trong kỳ:</span>
                  {(activeTab === 'semester_1'
                    ? SEMESTER_1_MONTHS
                    : activeTab === 'semester_2'
                      ? SEMESTER_2_MONTHS
                      : SCHOOL_YEAR_MONTHS
                  ).map(m => {
                    const included = activePeriodIncludedMonths.includes(m);
                    const hasData = activeMonthsSet.has(m);
                    const bCount = bonusCountByMonth[m] || 0;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => togglePeriodMonth(activePeriodMode, m)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                          included
                            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                            : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        <span>Tháng {m}</span>
                        {!hasData && (
                          <span className={`text-[10px] ${included ? 'text-blue-200' : 'text-slate-400'}`}>
                            (trống)
                          </span>
                        )}
                        {bCount > 0 && (
                          <span
                            className={`px-1.5 rounded-full text-[10px] font-black ${
                              included ? 'bg-amber-400 text-amber-950' : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            +{bCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Bộ lọc & bảng tổng hợp kỳ */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      {(['ALL', 10, 11, 12] as const).map(g => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setSelectedGrade(g)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition-colors cursor-pointer ${
                            selectedGrade === g
                              ? 'bg-white text-[#1457D9] shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {g === 'ALL' ? 'Tất cả khối' : `Khối ${g}`}
                        </button>
                      ))}
                    </div>
                    <span className="text-xs font-semibold text-slate-500">
                      Bấm vào dòng lớp để xem chi tiết từng tháng trong kỳ
                    </span>
                  </div>

                  <div className="relative w-full sm:w-64">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={e => setSearchQuery(e.target.value)}
                      placeholder="Tìm lớp, GVCN..."
                      className="w-full pl-9 pr-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    />
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-[980px]">
                    <thead>
                      <tr className="bg-slate-50/90 border-b border-slate-200 text-[11px] font-extrabold text-slate-600 uppercase tracking-wider">
                        <th className="py-3.5 px-3 text-center w-14">STT</th>
                        <th className="py-3.5 px-3">Lớp</th>
                        <th className="py-3.5 px-3 text-center">Điểm nền nếp (TB)</th>
                        <th className="py-3.5 px-3 text-center">Điểm học tập (TB)</th>
                        <th className="py-3.5 px-3 text-center">Điểm bình quân</th>
                        <th className="py-3.5 px-3 text-center">Điểm thưởng kỳ (Tổng / TB tháng)</th>
                        <th className="py-3.5 px-3 text-center">Tổng điểm kỳ</th>
                        <th className="py-3.5 px-3 text-center w-24">Thứ hạng</th>
                        <th className="py-3.5 px-3 text-center w-28">Xếp loại</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {filteredPeriodRows.map((row, idx) => {
                        const isExpanded = expandedPeriodClassId === row.classId;
                        return (
                          <React.Fragment key={row.classId}>
                            <tr
                              onClick={() =>
                                setExpandedPeriodClassId(isExpanded ? null : row.classId)
                              }
                              className="hover:bg-blue-50/40 transition-colors cursor-pointer"
                            >
                              <td className="py-3 px-3 text-center text-xs font-bold text-slate-500">
                                {idx + 1}
                              </td>
                              <td className="py-3 px-3">
                                <div className="flex items-center gap-1.5 font-black text-[#123B78]">
                                  {isExpanded ? (
                                    <ChevronDown size={15} className="text-blue-600" />
                                  ) : (
                                    <ChevronRight size={15} className="text-slate-400" />
                                  )}
                                  <span>{row.className}</span>
                                </div>
                                {row.homeroomTeacherName && (
                                  <div className="text-[11px] text-slate-500 pl-5">
                                    GVCN: {row.homeroomTeacherName}
                                  </div>
                                )}
                              </td>
                              <td className="py-3 px-3 text-center font-extrabold text-emerald-700">
                                {formatScoreDisplay(row.avgDisciplineScore)}
                              </td>
                              <td className="py-3 px-3 text-center font-extrabold text-violet-700">
                                {formatScoreDisplay(row.avgAcademicScore)}
                              </td>
                              <td className="py-3 px-3 text-center">
                                <span className="inline-flex px-2.5 py-1 rounded-lg bg-slate-100 font-extrabold text-slate-800 text-xs">
                                  {formatScoreDisplay(row.avgBaseScore)}
                                </span>
                              </td>
                              <td className="py-3 px-3 text-center">
                                <span
                                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-black border ${
                                    row.totalBonusPoints > 0
                                      ? 'bg-amber-50 text-amber-800 border-amber-300'
                                      : row.totalBonusPoints < 0
                                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                                        : 'bg-slate-50 text-slate-400 border-slate-200'
                                  }`}
                                >
                                  {row.totalBonusPoints > 0 ? '+' : ''}
                                  {formatScoreDisplay(row.totalBonusPoints)} đ
                                </span>
                                <div className="text-[10.5px] font-semibold text-slate-500 mt-0.5">
                                  TB: {row.avgBonusPointsPerMonth > 0 ? '+' : ''}
                                  {formatScoreDisplay(row.avgBonusPointsPerMonth)} đ/tháng
                                </div>
                              </td>
                              <td className="py-3 px-3 text-center text-base font-black text-[#1457D9]">
                                {formatScoreDisplay(row.totalPeriodScore)}
                              </td>
                              <td className="py-3 px-3 text-center">
                                <span
                                  className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-xs font-black ${getRankBadgeStyle(row.rank)}`}
                                >
                                  {row.rank}
                                </span>
                              </td>
                              <td className="py-3 px-3 text-center">
                                <span
                                  style={getClassificationPillStyle(
                                    row.classification,
                                    row.classificationColor
                                  )}
                                  className="inline-flex items-center justify-center px-3 py-1 rounded-lg border text-xs font-extrabold"
                                >
                                  {row.classification}
                                </span>
                              </td>
                            </tr>

                            {/* Hàng chi tiết từng tháng trong kỳ (đối chiếu chống tính trùng) */}
                            {isExpanded && (
                              <tr className="bg-slate-50/90">
                                <td colSpan={9} className="p-4">
                                  <div className="bg-white rounded-xl border border-blue-200/80 p-3.5 shadow-2xs">
                                    <p className="text-xs font-extrabold text-[#123B78] mb-2.5 flex items-center gap-1.5">
                                      <BookOpen size={14} className="text-blue-600" />
                                      Chi tiết từng tháng của lớp {row.className} ({row.includedMonths.length} tháng trong kỳ — mỗi điểm thưởng tháng chỉ cộng 1 lần)
                                    </p>
                                    <div className="overflow-x-auto">
                                      <table className="w-full text-xs border-collapse">
                                        <thead>
                                          <tr className="bg-blue-50/70 text-slate-600 font-bold border-b border-blue-100">
                                            <th className="py-2 px-3 text-left">Tháng</th>
                                            <th className="py-2 px-3 text-center">Điểm nền nếp</th>
                                            <th className="py-2 px-3 text-center">Điểm học tập</th>
                                            <th className="py-2 px-3 text-center">Điểm bình quân</th>
                                            <th className="py-2 px-3 text-center">Điểm thưởng</th>
                                            <th className="py-2 px-3 text-center">Tổng điểm tháng</th>
                                            <th className="py-2 px-3 text-left">Lý do &amp; Người nhập thưởng</th>
                                          </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100">
                                          {row.monthlyDetails.map(md => (
                                            <tr key={md.monthNumber}>
                                              <td className="py-2 px-3 font-extrabold text-slate-800">
                                                Tháng {md.monthNumber}
                                              </td>
                                              <td className="py-2 px-3 text-center font-bold text-emerald-700">
                                                {formatScoreDisplay(md.disciplineScore)}
                                              </td>
                                              <td className="py-2 px-3 text-center font-bold text-violet-700">
                                                {formatScoreDisplay(md.academicScore)}
                                              </td>
                                              <td className="py-2 px-3 text-center font-bold text-slate-700">
                                                {formatScoreDisplay(md.averageBaseScore)}
                                              </td>
                                              <td className="py-2 px-3 text-center font-black text-amber-700">
                                                {md.bonusPoints > 0
                                                  ? `+${formatScoreDisplay(md.bonusPoints)}`
                                                  : formatScoreDisplay(md.bonusPoints)}
                                              </td>
                                              <td className="py-2 px-3 text-center font-black text-blue-700">
                                                {formatScoreDisplay(md.totalMonthScore)}
                                              </td>
                                              <td className="py-2 px-3 text-slate-600">
                                                {md.reason ? (
                                                  <div>
                                                    <span className="font-semibold text-slate-800">{md.reason}</span>
                                                    {md.note && <span className="text-slate-500"> · {md.note}</span>}
                                                    {md.enteredByName && (
                                                      <span className="block text-[10.5px] text-slate-400">
                                                        {md.enteredByName} ({formatDateTime(md.updatedAt)})
                                                      </span>
                                                    )}
                                                  </div>
                                                ) : (
                                                  <span className="text-slate-400">—</span>
                                                )}
                                              </td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================== */}
          {/* TAB 5: LỊCH SỬ ĐIỂM THƯỞNG TỪNG THÁNG CỦA TỪNG LỚP + NHẬT KÝ  */}
          {/* ============================================================== */}
          {activeTab === 'bonus_history' && (
            <div className="space-y-5">
              {/* Bảng A: Ma trận chi tiết điểm thưởng từng tháng của từng lớp */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm sm:text-base font-black text-[#123B78] uppercase flex items-center gap-2">
                      <Gift size={18} className="text-amber-600" />
                      Bảng chi tiết điểm thưởng từng tháng của từng lớp ({selectedYear})
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Nhấn vào bất kỳ ô có điểm thưởng để xem chi tiết lý do thưởng, ghi chú, người nhập và thời gian cập nhật.
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
                      {(['ALL', 10, 11, 12] as const).map(g => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => setSelectedGrade(g)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-extrabold cursor-pointer ${
                            selectedGrade === g
                              ? 'bg-white text-[#1457D9] shadow-xs'
                              : 'text-slate-600'
                          }`}
                        >
                          {g === 'ALL' ? 'Tất cả' : `K${g}`}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-center border-collapse min-w-[1040px] text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 font-extrabold text-slate-600 uppercase">
                        <th className="py-3 px-2 w-10">STT</th>
                        <th className="py-3 px-3 text-left">Lớp</th>
                        {SEMESTER_1_MONTHS.map(m => (
                          <th key={m} className="py-3 px-2">T{m}</th>
                        ))}
                        <th className="py-3 px-2 bg-blue-50/80 text-blue-800">Tổng HK1</th>
                        {SEMESTER_2_MONTHS.map(m => (
                          <th key={m} className="py-3 px-2">T{m}</th>
                        ))}
                        <th className="py-3 px-2 bg-indigo-50/80 text-indigo-800">Tổng HK2</th>
                        <th className="py-3 px-2.5 bg-amber-50 text-amber-900">Tổng Cả năm</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {sortedClassesForHistory.map((cls, idx) => {
                        const hk1Sum = roundScore2(
                          SEMESTER_1_MONTHS.reduce(
                            (s, m) => s + (bonusLookupByClassMonth.get(`${cls.id}_${m}`)?.bonusPoints || 0),
                            0
                          )
                        );
                        const hk2Sum = roundScore2(
                          SEMESTER_2_MONTHS.reduce(
                            (s, m) => s + (bonusLookupByClassMonth.get(`${cls.id}_${m}`)?.bonusPoints || 0),
                            0
                          )
                        );
                        const totalYear = roundScore2(hk1Sum + hk2Sum);

                        return (
                          <tr key={cls.id} className="hover:bg-blue-50/30">
                            <td className="py-2.5 px-2 font-bold text-slate-500">{idx + 1}</td>
                            <td className="py-2.5 px-3 text-left font-black text-[#123B78]">{cls.name}</td>
                            {SEMESTER_1_MONTHS.map(m => {
                              const rec = bonusLookupByClassMonth.get(`${cls.id}_${m}`);
                              const pts = rec?.bonusPoints || 0;
                              return (
                                <td key={m} className="py-2.5 px-1.5">
                                  {rec && (pts !== 0 || rec.reason) ? (
                                    <button
                                      type="button"
                                      onClick={() => setSelectedHistoryBonus(rec)}
                                      className={`px-2 py-1 rounded-lg font-black transition-transform hover:scale-105 cursor-pointer ${
                                        pts > 0
                                          ? 'bg-amber-100 text-amber-900 border border-amber-300'
                                          : pts < 0
                                            ? 'bg-rose-100 text-rose-800 border border-rose-200'
                                            : 'bg-slate-100 text-slate-600'
                                      }`}
                                      title={`${rec.reason} — ${rec.enteredByName}`}
                                    >
                                      {pts > 0 ? `+${formatScoreDisplay(pts)}` : formatScoreDisplay(pts)}
                                    </button>
                                  ) : (
                                    <span className="text-slate-300">0</span>
                                  )}
                                </td>
                              );
                            })}
                            <td className="py-2.5 px-2 font-black bg-blue-50/50 text-blue-800">
                              {hk1Sum > 0 ? `+${formatScoreDisplay(hk1Sum)}` : formatScoreDisplay(hk1Sum)}
                            </td>
                            {SEMESTER_2_MONTHS.map(m => {
                              const rec = bonusLookupByClassMonth.get(`${cls.id}_${m}`);
                              const pts = rec?.bonusPoints || 0;
                              return (
                                <td key={m} className="py-2.5 px-1.5">
                                  {rec && (pts !== 0 || rec.reason) ? (
                                    <button
                                      type="button"
                                      onClick={() => setSelectedHistoryBonus(rec)}
                                      className={`px-2 py-1 rounded-lg font-black transition-transform hover:scale-105 cursor-pointer ${
                                        pts > 0
                                          ? 'bg-amber-100 text-amber-900 border border-amber-300'
                                          : pts < 0
                                            ? 'bg-rose-100 text-rose-800 border border-rose-200'
                                            : 'bg-slate-100 text-slate-600'
                                      }`}
                                      title={`${rec.reason} — ${rec.enteredByName}`}
                                    >
                                      {pts > 0 ? `+${formatScoreDisplay(pts)}` : formatScoreDisplay(pts)}
                                    </button>
                                  ) : (
                                    <span className="text-slate-300">0</span>
                                  )}
                                </td>
                              );
                            })}
                            <td className="py-2.5 px-2 font-black bg-indigo-50/50 text-indigo-800">
                              {hk2Sum > 0 ? `+${formatScoreDisplay(hk2Sum)}` : formatScoreDisplay(hk2Sum)}
                            </td>
                            <td className="py-2.5 px-2.5 font-black bg-amber-50/70 text-amber-900">
                              {totalYear > 0
                                ? `+${formatScoreDisplay(totalYear)}`
                                : formatScoreDisplay(totalYear)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Bảng B: Nhật ký cập nhật điểm thưởng & khóa/mở khóa tháng */}
              <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm sm:text-base font-black text-[#123B78] uppercase flex items-center gap-2">
                      <History size={18} className="text-blue-600" />
                      Nhật ký nhập / điều chỉnh điểm thưởng &amp; khóa tháng
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Lưu đầy đủ người nhập, thời gian cập nhật, lý do thưởng, ghi chú và lịch sử mở khóa của Quản trị viên.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Filter size={14} className="text-slate-400" />
                    <select
                      value={historyMonthFilter}
                      onChange={e => setHistoryMonthFilter(e.target.value)}
                      className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700"
                    >
                      <option value="ALL">Tất cả tháng</option>
                      {SCHOOL_YEAR_MONTHS.map(m => (
                        <option key={m} value={String(m)}>
                          Tháng {m}
                        </option>
                      ))}
                    </select>

                    <select
                      value={historyClassFilter}
                      onChange={e => setHistoryClassFilter(e.target.value)}
                      className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700"
                    >
                      <option value="ALL">Tất cả lớp</option>
                      {classes
                        .slice()
                        .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }))
                        .map(c => (
                          <option key={c.id} value={c.id}>
                            Lớp {c.name}
                          </option>
                        ))}
                    </select>

                    <select
                      value={historyActionFilter}
                      onChange={e => setHistoryActionFilter(e.target.value)}
                      className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700"
                    >
                      <option value="ALL">Tất cả thao tác</option>
                      <option value="SET_BONUS">Nhập điểm thưởng</option>
                      <option value="UPDATE_BONUS">Điều chỉnh điểm thưởng</option>
                      <option value="CLEAR_BONUS">Đặt lại về 0</option>
                      <option value="LOCK_MONTH">Khóa kết quả tháng</option>
                      <option value="UNLOCK_MONTH">Mở khóa (Quản trị)</option>
                      <option value="RECLASSIFY_LOCKED_MONTH">Áp dụng ngưỡng xếp loại</option>
                    </select>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-[860px] text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 font-extrabold text-slate-600 uppercase">
                        <th className="py-3 px-3">Thời gian</th>
                        <th className="py-3 px-3 text-center">Tháng</th>
                        <th className="py-3 px-3 text-center">Lớp</th>
                        <th className="py-3 px-3">Thao tác</th>
                        <th className="py-3 px-3 text-center">Thay đổi điểm</th>
                        <th className="py-3 px-3">Lý do &amp; Ghi chú</th>
                        <th className="py-3 px-3">Người thực hiện</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredLogs.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-10 text-center text-slate-400 font-medium">
                            Chưa có bản ghi lịch sử nào phù hợp bộ lọc.
                          </td>
                        </tr>
                      ) : (
                        filteredLogs.map(log => {
                          const badgeMap: Record<string, { label: string; cls: string }> = {
                            SET_BONUS: { label: 'Nhập điểm thưởng', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
                            UPDATE_BONUS: { label: 'Điều chỉnh thưởng', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
                            CLEAR_BONUS: { label: 'Xóa điểm thưởng', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
                            LOCK_MONTH: { label: 'Khóa kết quả tháng', cls: 'bg-slate-800 text-white border-slate-800' },
                            UNLOCK_MONTH: { label: 'Mở khóa (Quản trị)', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
                            RECLASSIFY_LOCKED_MONTH: { label: 'Áp dụng ngưỡng xếp loại', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' }
                          };
                          const b = badgeMap[log.action] || { label: log.action, cls: 'bg-slate-100 text-slate-700' };
                          return (
                            <tr key={log.id} className="hover:bg-slate-50/70">
                              <td className="py-2.5 px-3 text-slate-600 font-medium whitespace-nowrap">
                                {formatDateTime(log.timestamp)}
                              </td>
                              <td className="py-2.5 px-3 text-center font-extrabold text-blue-700">
                                Tháng {log.monthNumber}
                              </td>
                              <td className="py-2.5 px-3 text-center font-black text-[#123B78]">
                                {log.className || 'Toàn trường'}
                              </td>
                              <td className="py-2.5 px-3">
                                <span className={`inline-flex px-2 py-0.5 rounded-md border font-bold text-[11px] ${b.cls}`}>
                                  {b.label}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-center font-bold whitespace-nowrap">
                                {log.action === 'LOCK_MONTH' ||
                                log.action === 'UNLOCK_MONTH' ||
                                log.action === 'RECLASSIFY_LOCKED_MONTH' ? (
                                  <span className="text-slate-400">—</span>
                                ) : (
                                  <span>
                                    <span className="text-slate-400">
                                      {formatScoreDisplay(log.previousBonusPoints || 0)}
                                    </span>
                                    <span className="mx-1 text-slate-400">→</span>
                                    <span className="text-amber-700 font-black">
                                      {(log.newBonusPoints || 0) > 0 ? '+' : ''}
                                      {formatScoreDisplay(log.newBonusPoints || 0)} đ
                                    </span>
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 max-w-[300px]">
                                {log.reason && <p className="font-semibold text-slate-800">{log.reason}</p>}
                                {log.note && <p className="text-slate-500 mt-0.5">{log.note}</p>}
                                {!log.reason && !log.note && <span className="text-slate-400">—</span>}
                              </td>
                              <td className="py-2.5 px-3 font-bold text-slate-700 whitespace-nowrap">
                                {log.performedByName}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ================================================================== */}
      {/* MODAL 1: NHẬP / CHỈNH SỬA ĐIỂM THƯỞNG CUỐI THÁNG CHO 1 LỚP         */}
      {/* ================================================================== */}
      {editingRow && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="shrink-0 px-5 py-4 bg-gradient-to-r from-[#123B78] to-[#1457D9] text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Gift size={20} className="text-amber-300" />
                <div>
                  <h3 className="text-sm sm:text-base font-black uppercase">
                    Điểm thưởng cuối tháng – Lớp {editingRow.className}
                  </h3>
                  <p className="text-[11px] text-blue-100">
                    Tháng {selectedMonth} · Năm học {selectedYear}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingRow(null)}
                className="p-1.5 rounded-lg hover:bg-white/15 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto custom-scrollbar">
              {/* Xem trước công thức tính điểm */}
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 grid grid-cols-4 gap-2 text-center">
                <div>
                  <p className="text-[10px] font-bold text-slate-500 uppercase">Nền nếp</p>
                  <p className="text-sm font-black text-emerald-700">
                    {formatScoreDisplay(editingRow.disciplineScore)}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-bold text-slate-500 uppercase">Học tập</p>
                  <p className="text-sm font-black text-violet-700">
                    {formatScoreDisplay(editingRow.academicScore)}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-bold text-slate-500 uppercase">Bình quân</p>
                  <p className="text-sm font-black text-slate-800">
                    {formatScoreDisplay(editingRow.averageBaseScore)}
                  </p>
                </div>
                <div className="bg-blue-50 rounded-lg py-0.5">
                  <p className="text-[10px] font-bold text-blue-600 uppercase">Tổng mới</p>
                  <p className="text-sm font-black text-[#1457D9]">
                    {editPreview ? formatScoreDisplay(editPreview.total) : '—'}
                  </p>
                </div>
              </div>

              {/* Nhập điểm thưởng */}
              <div>
                <label className="block text-xs font-extrabold text-slate-700 mb-1.5">
                  Điểm thưởng cuối tháng <span className="text-rose-500">*</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    step="0.5"
                    min="-50"
                    max="50"
                    value={bonusInput}
                    onChange={e => setBonusInput(e.target.value)}
                    className="w-36 px-3.5 py-2.5 rounded-xl border border-slate-300 text-base font-black text-amber-700 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {[1, 2, 3, 5, 10].map(val => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => setBonusInput(String(val))}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-xs font-extrabold text-amber-800 cursor-pointer"
                      >
                        +{val}đ
                      </button>
                    ))}
                  </div>
                </div>
                {editPreview && (
                  <p className="text-[11px] text-slate-500 mt-1.5">
                    Dự kiến xếp loại:{' '}
                    <span
                      style={{ color: editPreview.classif.color }}
                      className="font-extrabold"
                    >
                      {editPreview.classif.name}
                    </span>{' '}
                    (Không thay đổi dữ liệu gốc của Theo dõi lớp và Theo dõi học tập)
                  </p>
                )}
              </div>

              {/* Lý do thưởng */}
              <div>
                <label className="block text-xs font-extrabold text-slate-700 mb-1.5">
                  Lý do thưởng <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  value={reasonInput}
                  onChange={e => setReasonInput(e.target.value)}
                  placeholder="VD: Đạt giải Nhất hội diễn văn nghệ 20/11..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {BONUS_REASON_PRESETS.slice(0, 3).map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setReasonInput(preset)}
                      className="text-[10.5px] px-2 py-1 rounded-lg bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-600 font-semibold transition-colors cursor-pointer text-left"
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Ghi chú */}
              <div>
                <label className="block text-xs font-extrabold text-slate-700 mb-1.5">
                  Ghi chú chi tiết
                </label>
                <textarea
                  rows={3}
                  value={noteInput}
                  onChange={e => setNoteInput(e.target.value)}
                  placeholder="Ghi chú minh chứng, quyết định khen thưởng hoặc nội dung bổ sung..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                />
              </div>

              {/* Thông tin người nhập gần nhất */}
              {editingRow.bonusRecord && (
                <div className="rounded-xl bg-blue-50/70 border border-blue-200/70 px-3.5 py-2.5 text-[11px] text-blue-900 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <UserCheck size={14} className="text-blue-600" />
                    Người nhập trước: <strong>{editingRow.bonusRecord.enteredByName}</strong>
                  </span>
                  <span className="flex items-center gap-1 text-blue-700">
                    <Clock size={13} />
                    {formatDateTime(editingRow.bonusRecord.updatedAt)}
                  </span>
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2">
              {editingRow.bonusPoints !== 0 ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveSingleBonus(true)}
                  className="px-3 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-extrabold cursor-pointer disabled:opacity-50"
                >
                  Đặt về 0 đ
                </button>
              ) : (
                <div />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingRow(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveSingleBonus(false)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#1457D9] hover:bg-blue-700 text-white text-xs font-extrabold shadow-xs cursor-pointer disabled:opacity-60"
                >
                  <Save size={14} />
                  {saving ? 'Đang lưu...' : 'Lưu điểm thưởng'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 2: XEM CHI TIẾT ĐIỂM & LÝ DO THƯỞNG CỦA 1 LỚP                */}
      {/* ================================================================== */}
      {detailRow && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="shrink-0 px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-sm sm:text-base font-black uppercase">
                  Chi tiết kết quả thi đua – Lớp {detailRow.className}
                </h3>
                <p className="text-[11px] text-slate-300">
                  Tháng {selectedMonth} · Năm học {selectedYear}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailRow(null)}
                className="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto custom-scrollbar text-xs sm:text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 p-3">
                  <p className="text-[11px] font-bold text-emerald-700">1. Điểm nền nếp (Nguồn)</p>
                  <p className="text-xl font-black text-emerald-800 mt-0.5">
                    {formatScoreDisplay(detailRow.disciplineScore)} đ
                  </p>
                  <p className="text-[11px] text-emerald-700/80 mt-0.5">
                    Vi phạm: {detailRow.disciplineViolationCount} · Trừ: -{formatScoreDisplay(detailRow.disciplineMinusPoints)} đ
                  </p>
                </div>
                <div className="rounded-xl bg-violet-50/70 border border-violet-200 p-3">
                  <p className="text-[11px] font-bold text-violet-700">2. Điểm học tập (Nguồn)</p>
                  <p className="text-xl font-black text-violet-800 mt-0.5">
                    {formatScoreDisplay(detailRow.academicScore)} đ
                  </p>
                  <p className="text-[11px] text-violet-700/80 mt-0.5">
                    Số tuần có điểm: {detailRow.academicRecordedWeeks} tuần
                  </p>
                </div>
              </div>

              <div className="rounded-xl bg-blue-50/80 border border-blue-200 p-3.5 space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span className="text-slate-600 font-semibold">Điểm bình quân = (Nền nếp + Học tập) / 2:</span>
                  <span className="font-black text-slate-900">{formatScoreDisplay(detailRow.averageBaseScore)} đ</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-slate-600 font-semibold">Điểm thưởng cuối tháng (ghi nhận riêng):</span>
                  <span className="font-black text-amber-700">
                    {detailRow.bonusPoints > 0 ? '+' : ''}{formatScoreDisplay(detailRow.bonusPoints)} đ
                  </span>
                </div>
                <div className="h-px bg-blue-200 my-1" />
                <div className="flex justify-between items-center">
                  <span className="font-extrabold text-[#123B78]">Tổng điểm tháng (Hạng #{detailRow.rank}):</span>
                  <span className="text-lg font-black text-[#1457D9]">
                    {formatScoreDisplay(detailRow.totalMonthScore)} đ · {detailRow.classification}
                  </span>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                <p className="text-xs font-extrabold text-slate-700 uppercase">Thông tin điểm thưởng cuối tháng</p>
                {detailRow.bonusRecord ? (
                  <div className="space-y-1.5 text-xs">
                    <p>
                      <span className="text-slate-500 font-semibold">Lý do thưởng: </span>
                      <span className="font-bold text-slate-800">{detailRow.bonusRecord.reason || '—'}</span>
                    </p>
                    <p>
                      <span className="text-slate-500 font-semibold">Ghi chú: </span>
                      <span className="text-slate-700">{detailRow.bonusRecord.note || '—'}</span>
                    </p>
                    <p>
                      <span className="text-slate-500 font-semibold">Người nhập: </span>
                      <span className="font-bold text-blue-700">{detailRow.bonusRecord.enteredByName}</span>
                    </p>
                    <p>
                      <span className="text-slate-500 font-semibold">Thời gian cập nhật: </span>
                      <span className="font-semibold text-slate-700">
                        {formatDateTime(detailRow.bonusRecord.updatedAt)}
                      </span>
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-slate-400 italic">
                    Lớp {detailRow.className} chưa có điểm thưởng cuối tháng trong Tháng {selectedMonth}.
                  </p>
                )}
              </div>

              {weeksInSelectedMonth.length > 0 && (
                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2">
                  <p className="text-[11px] font-extrabold text-slate-600 uppercase">
                    Đối chiếu kết quả từng tuần thuộc Tháng {selectedMonth}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {weeksInSelectedMonth.map(wNum => (
                      <button
                        key={wNum}
                        type="button"
                        onClick={() => {
                          setDetailRow(null);
                          setSelectedWeek(wNum);
                          setActiveTab('week');
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-blue-50 border border-slate-200 hover:border-blue-300 text-xs font-bold text-blue-700 transition-colors cursor-pointer"
                      >
                        <span>Tuần {String(wNum).padStart(2, '0')}</span>
                        <ArrowUpRight size={12} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              {canEnterBonus && !isCurrentMonthLocked && (
                <button
                  type="button"
                  onClick={() => {
                    const target = detailRow;
                    setDetailRow(null);
                    handleOpenEditBonus(target);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold cursor-pointer"
                >
                  <Edit3 size={14} />
                  Chỉnh sửa điểm thưởng
                </button>
              )}
              <button
                type="button"
                onClick={() => setDetailRow(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 3: NHẬP ĐIỂM THƯỞNG HÀNG LOẠT CHO TẤT CẢ CÁC LỚP TRONG THÁNG */}
      {/* ================================================================== */}
      {showBatchModal && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-5xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 bg-gradient-to-r from-amber-500 to-orange-600 text-white flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <Gift size={20} />
                <div>
                  <h3 className="text-sm sm:text-base font-black uppercase">
                    Nhập điểm thưởng cuối tháng hàng loạt – Tháng {selectedMonth} ({selectedYear})
                  </h3>
                  <p className="text-[11px] text-amber-100">
                    Có thể nhập điểm thưởng khác nhau cho từng lớp. Chỉ các lớp có thay đổi mới được ghi vào cơ sở dữ liệu và nhật ký.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowBatchModal(false)}
                className="p-1.5 rounded-lg hover:bg-white/15 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="overflow-auto custom-scrollbar flex-1 min-h-0">
              <table className="w-full text-left border-collapse min-w-[820px] text-xs">
                <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 z-10">
                  <tr className="font-extrabold text-slate-600 uppercase">
                    <th className="py-3 px-3 w-20">Lớp</th>
                    <th className="py-3 px-2 text-center w-20">Bình quân</th>
                    <th className="py-3 px-2 text-center w-28">Điểm thưởng</th>
                    <th className="py-3 px-2">Lý do thưởng</th>
                    <th className="py-3 px-2">Ghi chú</th>
                    <th className="py-3 px-3 text-center w-24">Tổng mới</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {[...currentMonthRows]
                    .sort((a, b) => a.className.localeCompare(b.className, 'vi', { numeric: true }))
                    .map(row => {
                      const d = batchDrafts[row.classId] || { bonusPoints: '0', reason: '', note: '' };
                      const parsed = parseFloat((d.bonusPoints || '0').replace(',', '.'));
                      const previewTotal = roundScore2(row.averageBaseScore + (isNaN(parsed) ? 0 : parsed));
                      return (
                        <tr key={row.classId} className="hover:bg-amber-50/30">
                          <td className="py-2 px-3 font-black text-[#123B78]">{row.className}</td>
                          <td className="py-2 px-2 text-center font-bold text-slate-600">
                            {formatScoreDisplay(row.averageBaseScore)}
                          </td>
                          <td className="py-2 px-2 text-center">
                            <input
                              type="number"
                              step="0.5"
                              min="-50"
                              max="50"
                              value={d.bonusPoints}
                              onChange={e =>
                                setBatchDrafts(prev => ({
                                  ...prev,
                                  [row.classId]: { ...d, bonusPoints: e.target.value }
                                }))
                              }
                              className="w-20 px-2 py-1.5 text-center rounded-lg border border-slate-300 font-black text-amber-700 focus:outline-none focus:border-blue-500"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              value={d.reason}
                              onChange={e =>
                                setBatchDrafts(prev => ({
                                  ...prev,
                                  [row.classId]: { ...d, reason: e.target.value }
                                }))
                              }
                              placeholder="Nhập lý do thưởng..."
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 focus:outline-none focus:border-blue-500"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              value={d.note}
                              onChange={e =>
                                setBatchDrafts(prev => ({
                                  ...prev,
                                  [row.classId]: { ...d, note: e.target.value }
                                }))
                              }
                              placeholder="Ghi chú (tùy chọn)..."
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 focus:outline-none focus:border-blue-500"
                            />
                          </td>
                          <td className="py-2 px-3 text-center font-black text-[#1457D9]">
                            {formatScoreDisplay(previewTotal)}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
              <p className="text-[11px] text-slate-500 font-medium">
                Người cập nhật: <strong>{actor.fullName}</strong>
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBatchModal(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveBatchBonuses()}
                  className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold shadow-xs cursor-pointer disabled:opacity-60"
                >
                  <Save size={14} />
                  {saving ? 'Đang lưu...' : 'Lưu tất cả thay đổi'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 4: XÁC NHẬN KHÓA KẾT QUẢ THÁNG                               */}
      {/* ================================================================== */}
      {showLockConfirm && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="shrink-0 flex items-start gap-3 px-6 pt-5 pb-3 border-b border-slate-100">
              <div className="w-11 h-11 rounded-xl bg-slate-100 text-slate-800 flex items-center justify-center shrink-0">
                <Lock size={22} />
              </div>
              <div>
                <h3 className="text-base font-black text-slate-900">
                  Khóa kết quả thi đua Tháng {selectedMonth}?
                </h3>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4">
              <p className="text-xs text-slate-600 leading-relaxed">
                Sau khi khóa, toàn bộ điểm thưởng Tháng {selectedMonth} sẽ được chốt cố định. Các tài khoản thông thường sẽ không thể chỉnh sửa; <strong>chỉ tài khoản Quản trị hệ thống</strong> mới có quyền mở khóa lại.
              </p>
            </div>
            <div className="shrink-0 flex justify-end gap-2 px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowLockConfirm(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleConfirmLockMonth()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-extrabold cursor-pointer disabled:opacity-60"
              >
                <Lock size={14} />
                {saving ? 'Đang khóa...' : `Xác nhận khóa Tháng ${selectedMonth}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 5: MỞ KHÓA THÁNG (CHỈ QUẢN TRỊ VIÊN)                         */}
      {/* ================================================================== */}
      {showUnlockModal && canUnlockMonth && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-rose-200 shadow-2xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="shrink-0 flex items-start gap-3 px-6 pt-5 pb-3 border-b border-rose-100">
              <div className="w-11 h-11 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0 border border-rose-200">
                <Unlock size={22} />
              </div>
              <div>
                <h3 className="text-base font-black text-rose-800">
                  Mở khóa kết quả Tháng {selectedMonth} (Quản trị)
                </h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  Thao tác mở khóa sẽ được ghi nhận vào nhật ký hệ thống kèm tên Quản trị viên và lý do mở khóa.
                </p>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-4">
              <label className="block text-xs font-extrabold text-slate-700 mb-1.5">
                Lý do mở khóa điều chỉnh <span className="text-rose-500">*</span>
              </label>
              <textarea
                rows={3}
                value={unlockReason}
                onChange={e => setUnlockReason(e.target.value)}
                placeholder="VD: Bổ sung điểm thưởng hội thi cấp tỉnh theo quyết định của Ban Giám hiệu..."
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-rose-500/30 focus:border-rose-400"
              />
            </div>

            <div className="shrink-0 flex justify-end gap-2 px-6 py-3.5 bg-slate-50 border-t border-slate-100">
              <button
                type="button"
                onClick={() => {
                  setShowUnlockModal(false);
                  setUnlockReason('');
                }}
                className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleConfirmUnlockMonth()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer disabled:opacity-60"
              >
                <Unlock size={14} />
                {saving ? 'Đang mở khóa...' : 'Xác nhận mở khóa'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 6: CHI TIẾT 1 BẢN GHI ĐIỂM THƯỞNG TỪ MA TRẬN LỊCH SỬ         */}
      {/* ================================================================== */}
      {selectedHistoryBonus && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="shrink-0 flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div>
                <h3 className="text-sm font-black text-[#123B78] uppercase">
                  Điểm thưởng Lớp {selectedHistoryBonus.className} – Tháng {selectedHistoryBonus.monthNumber}
                </h3>
                <p className="text-[11px] text-slate-500">Năm học {selectedYear}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedHistoryBonus(null)}
                className="p-1 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-5 space-y-2 text-xs">
              <div className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5">
                <span className="font-bold text-amber-900">Điểm thưởng ghi nhận:</span>
                <span className="text-lg font-black text-amber-800">
                  {selectedHistoryBonus.bonusPoints > 0 ? '+' : ''}
                  {formatScoreDisplay(selectedHistoryBonus.bonusPoints)} đ
                </span>
              </div>
              <p>
                <span className="font-bold text-slate-500">Lý do thưởng: </span>
                <span className="font-semibold text-slate-900">{selectedHistoryBonus.reason || '—'}</span>
              </p>
              <p>
                <span className="font-bold text-slate-500">Ghi chú: </span>
                <span className="text-slate-700">{selectedHistoryBonus.note || '—'}</span>
              </p>
              <p>
                <span className="font-bold text-slate-500">Người nhập: </span>
                <span className="font-bold text-blue-700">{selectedHistoryBonus.enteredByName}</span>
              </p>
              <p>
                <span className="font-bold text-slate-500">Thời gian cập nhật: </span>
                <span className="font-semibold text-slate-700">
                  {formatDateTime(selectedHistoryBonus.updatedAt)}
                </span>
              </p>
            </div>

            <div className="shrink-0 px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedHistoryBonus(null)}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 7: CHI TIẾT KẾT QUẢ THI ĐUA TUẦN CỦA 1 LỚP                   */}
      {/* ================================================================== */}
      {weeklyDetailRow && (
        <div className="fixed inset-0 z-[1100] bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="px-5 py-4 bg-gradient-to-r from-[#123B78] to-[#1457D9] text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm sm:text-base font-black uppercase">
                  Chi tiết kết quả thi đua {weeklyResult.weekRange.weekLabel} – Lớp {weeklyDetailRow.className}
                </h3>
                <p className="text-[11px] text-blue-100 mt-0.5">
                  {weeklyResult.weekRange.fullRangeText} · Năm học {selectedYear}
                  {weeklyDetailRow.homeroomTeacherName
                    ? ` · GVCN: ${weeklyDetailRow.homeroomTeacherName}`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setWeeklyDetailRow(null)}
                className="p-1.5 rounded-lg hover:bg-white/15 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar flex-1 min-h-0 text-xs sm:text-sm">
              {/* Tổng quan công thức 50/50 */}
              <div className="rounded-xl bg-blue-50/80 border border-blue-200 p-4 space-y-2">
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="bg-white rounded-xl border border-emerald-200/80 p-2.5">
                    <p className="text-[10.5px] font-bold text-emerald-700 uppercase">Nền nếp (50%)</p>
                    <p className="text-lg font-black text-emerald-800 mt-0.5">
                      {weeklyDetailRow.disciplineScore !== null
                        ? `${formatScoreDisplay(weeklyDetailRow.disciplineScore)} đ`
                        : 'Chưa có'}
                    </p>
                  </div>
                  <div className="bg-white rounded-xl border border-violet-200/80 p-2.5">
                    <p className="text-[10.5px] font-bold text-violet-700 uppercase">Học tập (50%)</p>
                    <p className="text-lg font-black text-violet-800 mt-0.5">
                      {weeklyDetailRow.academicScore !== null
                        ? `${formatScoreDisplay(weeklyDetailRow.academicScore)} đ`
                        : 'Chưa có'}
                    </p>
                  </div>
                  <div className="bg-white rounded-xl border border-blue-300 p-2.5">
                    <p className="text-[10.5px] font-bold text-blue-700 uppercase">Điểm bình quân</p>
                    <p className="text-lg font-black text-[#1457D9] mt-0.5">
                      {weeklyDetailRow.averageScore !== null
                        ? `${formatScoreDisplay(weeklyDetailRow.averageScore)} đ`
                        : 'Chưa đủ DL'}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                  <span className="text-slate-600 font-semibold">
                    {weeklyDetailRow.hasCompleteData &&
                    weeklyDetailRow.disciplineScore !== null &&
                    weeklyDetailRow.academicScore !== null &&
                    weeklyDetailRow.averageScore !== null
                      ? `(${formatScoreDisplay(weeklyDetailRow.disciplineScore)} + ${formatScoreDisplay(weeklyDetailRow.academicScore)}) / 2 = ${formatScoreDisplay(weeklyDetailRow.averageScore)} đ`
                      : 'Chưa thể tính điểm bình quân vì thiếu dữ liệu nguồn.'}
                  </span>
                  <div className="flex items-center gap-2">
                    {weeklyDetailRow.rank !== null && (
                      <span className="px-2.5 py-0.5 rounded-lg bg-white border border-blue-200 font-extrabold text-[#123B78]">
                        Hạng #{weeklyDetailRow.rank}
                      </span>
                    )}
                    {weeklyDetailRow.classification ? (
                      <span
                        style={getClassificationPillStyle(
                          weeklyDetailRow.classification,
                          weeklyDetailRow.classificationColor || undefined
                        )}
                        className="px-2.5 py-0.5 rounded-lg border font-extrabold"
                      >
                        {weeklyDetailRow.classification}
                      </span>
                    ) : (
                      <span className="px-2.5 py-0.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-800 font-bold">
                        Chưa xếp loại
                      </span>
                    )}
                  </div>
                </div>
                <p className="text-[11px] text-blue-900/75">
                  Lưu ý: Kết quả tuần chỉ tính 50% Nền nếp + 50% Học tập từ dữ liệu thực tế, không cộng điểm thưởng cuối tháng.
                </p>
              </div>

              {/* Chi tiết 2 module nguồn */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Nguồn 1: Đoàn TN - Nền nếp HS */}
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/30 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-emerald-200/70 pb-2">
                    <h4 className="text-xs font-black text-emerald-900 uppercase">
                      1. Đoàn TN – Nền nếp học sinh
                    </h4>
                    <span className="text-xs font-black text-emerald-700">
                      {weeklyDetailRow.disciplineScore !== null
                        ? `${formatScoreDisplay(weeklyDetailRow.disciplineScore)} đ`
                        : sourceStatus.disciplineSource === 'error_empty'
                          ? 'Lỗi đồng bộ'
                          : 'Chưa có dữ liệu'}
                    </span>
                  </div>

                  {weeklyDetailRow.hasDisciplineData ? (
                    <>
                      <div className="grid grid-cols-3 gap-2 text-center text-[11px]">
                        <div className="bg-white rounded-lg p-2 border border-emerald-100">
                          <div className="text-slate-500 font-semibold">Điểm chuẩn</div>
                          <div className="font-black text-slate-800">
                            {weeklyDetailRow.disciplineBaseScore} đ
                          </div>
                        </div>
                        <div className="bg-white rounded-lg p-2 border border-emerald-100">
                          <div className="text-slate-500 font-semibold">Tổng điểm trừ</div>
                          <div className="font-black text-rose-600">
                            -{formatScoreDisplay(weeklyDetailRow.disciplineMinusPoints)} đ
                          </div>
                        </div>
                        <div className="bg-white rounded-lg p-2 border border-emerald-100">
                          <div className="text-slate-500 font-semibold">Lượt / HS lỗi</div>
                          <div className="font-black text-slate-800">
                            {weeklyDetailRow.disciplineViolationCount} /{' '}
                            {weeklyDetailRow.disciplineViolatingStudentCount}
                          </div>
                        </div>
                      </div>

                      {weeklyDetailRow.disciplineViolations.length > 0 ? (
                        <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                          <p className="text-[11px] font-bold text-slate-600">
                            Danh sách vi phạm trong tuần ({weeklyDetailRow.disciplineViolations.length}):
                          </p>
                          {weeklyDetailRow.disciplineViolations.map(v => (
                            <div
                              key={v.id}
                              className="bg-white rounded-lg border border-slate-200/80 px-2.5 py-2 text-[11px] flex items-start justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <p className="font-bold text-slate-800 truncate">
                                  {v.studentName || 'Tập thể lớp'} · {v.criterionName || v.content}
                                </p>
                                <p className="text-slate-500 text-[10.5px]">
                                  Ngày {v.violationDate || '—'}
                                  {v.location ? ` · ${v.location}` : ''}
                                </p>
                              </div>
                              <span className="shrink-0 px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 font-black">
                                -{Math.abs(Number(v.minusPoints) || 0)}đ
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-lg bg-white border border-emerald-100 p-3 text-center text-xs font-semibold text-emerald-700">
                          Không có vi phạm nền nếp nào được ghi nhận trong {weeklyResult.weekRange.weekLabel}.
                        </div>
                      )}
                    </>
                  ) : sourceStatus.disciplineSource === 'error_empty' ? (
                    <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-900">
                      Không thể tải dữ liệu nền nếp do Firestore đang hết hạn mức đọc (resource-exhausted). Dữ liệu trên máy chủ không bị mất.
                    </div>
                  ) : (
                    <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900">
                      Chưa có dữ liệu nền nếp được ghi nhận hoặc chốt điểm cho{' '}
                      <strong>{weeklyResult.weekRange.weekLabel}</strong> tại module Đoàn TN – Nền nếp HS.
                    </div>
                  )}
                </div>

                {/* Nguồn 2: Theo dõi học tập */}
                <div className="rounded-xl border border-violet-200 bg-violet-50/30 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-violet-200/70 pb-2">
                    <h4 className="text-xs font-black text-violet-900 uppercase">
                      2. Theo dõi học tập
                    </h4>
                    <span className="text-xs font-black text-violet-700">
                      {weeklyDetailRow.academicScore !== null
                        ? `${formatScoreDisplay(weeklyDetailRow.academicScore)} đ`
                        : sourceStatus.academicSource === 'error_empty'
                          ? 'Lỗi đồng bộ'
                          : 'Chưa có dữ liệu'}
                    </span>
                  </div>

                  {weeklyDetailRow.academicRecord ? (
                    <div className="space-y-2.5 text-xs">
                      <div className="grid grid-cols-2 gap-2">
                        <div className="bg-white rounded-lg p-2.5 border border-emerald-100">
                          <div className="text-[10.5px] font-bold text-emerald-700">Tổng điểm cộng</div>
                          <div className="text-base font-black text-emerald-700">
                            +{weeklyDetailRow.academicRecord.bonusPoints || 0} đ
                          </div>
                          <div className="text-[10.5px] text-slate-500 mt-1 space-y-0.5">
                            <div>• Điểm 8–10: {weeklyDetailRow.academicRecord.goodMarks || 0} lượt (+{weeklyDetailRow.academicRecord.bonusGoodMarks || 0}đ)</div>
                            <div>• Ngày học tốt: {weeklyDetailRow.academicRecord.goodDays || 0} (+{weeklyDetailRow.academicRecord.bonusGoodDays || 0}đ)</div>
                            <div>• Tuần học tốt: {weeklyDetailRow.academicRecord.goodWeeks || 0} (+{weeklyDetailRow.academicRecord.bonusGoodWeeks || 0}đ)</div>
                            <div>• Thưởng phong trào: +{weeklyDetailRow.academicRecord.movementBonusPoints || 0}đ</div>
                          </div>
                        </div>

                        <div className="bg-white rounded-lg p-2.5 border border-rose-100">
                          <div className="text-[10.5px] font-bold text-rose-700">Tổng điểm trừ</div>
                          <div className="text-base font-black text-rose-600">
                            -{weeklyDetailRow.academicRecord.deductionPoints || 0} đ
                          </div>
                          <div className="text-[10.5px] text-slate-500 mt-1 space-y-0.5">
                            <div>
                              • Giờ học: Tốt {weeklyDetailRow.academicRecord.goodLessons || 0} · Khá {weeklyDetailRow.academicRecord.fairLessons || 0} · TB {weeklyDetailRow.academicRecord.avgLessons || 0} · Yếu {weeklyDetailRow.academicRecord.weakLessons || 0}
                            </div>
                            <div>• Điểm dưới 5: {weeklyDetailRow.academicRecord.badMarks || 0} lượt (-{weeklyDetailRow.academicRecord.deductBadMarks || 0}đ)</div>
                            <div>• Mất trật tự truy bài: {weeklyDetailRow.academicRecord.disorderlyStudents || 0} HS (-{weeklyDetailRow.academicRecord.deductDisorderlyStudents || 0}đ)</div>
                          </div>
                        </div>
                      </div>

                      {weeklyDetailRow.academicRecord.updatedAt && (
                        <div className="text-[11px] text-slate-500 flex items-center justify-between bg-white rounded-lg border border-slate-200/80 px-2.5 py-1.5">
                          <span>
                            Cập nhật:{' '}
                            <strong className="text-slate-700">
                              {weeklyDetailRow.academicRecord.updatedByName ||
                                weeklyDetailRow.academicRecord.updatedBy ||
                                'Giáo viên trực'}
                            </strong>
                          </span>
                          <span>{formatDateTime(weeklyDetailRow.academicRecord.updatedAt)}</span>
                        </div>
                      )}
                    </div>
                  ) : sourceStatus.academicSource === 'error_empty' ? (
                    <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-900">
                      Không thể tải dữ liệu học tập cho <strong>{weeklyResult.weekRange.weekLabel}</strong> do Firestore hết hạn mức đọc (resource-exhausted).
                    </div>
                  ) : (
                    <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900">
                      Lớp <strong>{weeklyDetailRow.className}</strong> chưa có bản ghi điểm thi đua học tập cho{' '}
                      <strong>{weeklyResult.weekRange.weekLabel}</strong> tại module Theo dõi học tập.
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const targetMonth = weeklyDetailRow.monthNumber;
                  setWeeklyDetailRow(null);
                  setSelectedMonth(targetMonth);
                  setActiveTab('month');
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-extrabold cursor-pointer"
              >
                <span>Đối chiếu kết quả Tháng {weeklyDetailRow.monthNumber}</span>
                <ArrowUpRight size={14} />
              </button>
              <button
                type="button"
                onClick={() => setWeeklyDetailRow(null)}
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-bold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* MODAL 8: CẤU HÌNH XẾP LOẠI THI ĐUA TỔNG HỢP (TUẦN & THÁNG)         */}
      {/* ================================================================== */}
      <CombinedClassificationConfigModal
        isOpen={showClassificationModal}
        onClose={() => setShowClassificationModal(false)}
        schoolYear={selectedYear}
        config={combinedClassificationConfig}
        lockedMonths={lockedMonthNumbers}
        canManage={canConfigureClassification}
        onSaveConfig={handleSaveClassificationConfig}
      />
    </div>
  );
}
