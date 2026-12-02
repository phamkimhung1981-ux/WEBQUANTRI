import { YouthViolationRecord } from './youthDiscipline';
import { ClassAcademicEmulationRecord } from './academicEmulation';

export const SCHOOL_YEAR_MONTHS = [9, 10, 11, 12, 1, 2, 3, 4, 5] as const;
export const SEMESTER_1_MONTHS = [9, 10, 11, 12] as const;
export const SEMESTER_2_MONTHS = [1, 2, 3, 4, 5] as const;

export type EmulationPeriodMode = 'week' | 'month' | 'semester_1' | 'semester_2' | 'full_year';

export interface CombinedEmulationActor {
  uid: string;
  fullName: string;
  username?: string;
  role?: string;
}

/**
 * Bản ghi điểm thưởng cuối tháng tách biệt hoàn toàn khỏi 2 module nguồn
 * (Theo dõi lớp / Nền nếp và Theo dõi học tập).
 * Khóa duy nhất: (schoolYear, monthNumber, classId) — đảm bảo không bao giờ tính trùng.
 */
export interface MonthlyEmulationBonus {
  id: string;
  schoolYear: string;
  monthNumber: number;
  classId: string;
  className: string;
  bonusPoints: number;
  reason: string;
  note: string;
  enteredByUid: string;
  enteredByName: string;
  enteredByRole?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Một mức xếp loại trong bảng cấu hình xếp loại thi đua tổng hợp.
 * Quy ước nửa mở [minScore, maxScore):
 * - maxScore === null nghĩa là "Không giới hạn" (score >= minScore).
 * - maxScore là số nghĩa là minScore <= score < maxScore.
 */
export interface CombinedClassificationTier {
  id: string;
  minScore: number;
  maxScore: number | null;
  label: string;
  color: string; // Hex color: '#10B981' (xanh lá), '#2563EB' (xanh dương), '#D97706' (vàng/cam), '#DC2626' (đỏ), ...
}

/**
 * Cấu hình xếp loại thống nhất cho module Kết quả thi đua tổng hợp
 * (áp dụng cho Tuần, Tháng, Học kỳ I, Học kỳ II và Cả năm).
 * Lưu tách biệt trên Firestore collection `combined_classification_config`.
 */
export interface CombinedClassificationConfig {
  id: string;
  schoolYear: string;
  tiers: CombinedClassificationTier[];
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
  updatedByUid?: string;
}

export function createDefaultCombinedClassificationTiers(): CombinedClassificationTier[] {
  return [
    { id: 'combined_tier_tot', minScore: 80, maxScore: null, label: 'Tốt', color: '#10B981' },
    { id: 'combined_tier_kha', minScore: 65, maxScore: 80, label: 'Khá', color: '#2563EB' },
    { id: 'combined_tier_dat', minScore: 50, maxScore: 65, label: 'Đạt', color: '#D97706' },
    { id: 'combined_tier_chuadat', minScore: 0, maxScore: 50, label: 'Chưa đạt', color: '#DC2626' }
  ];
}

/**
 * Bản ghi trạng thái khóa kết quả thi đua tổng hợp theo tháng.
 * Khi đã khóa, chỉ tài khoản Quản trị viên (ADMIN) mới được mở khóa và điều chỉnh.
 * Lưu kèm `classificationSnapshot` để bảo toàn xếp loại lịch sử khi thay đổi cấu hình mới.
 */
export interface MonthlyEmulationLock {
  id: string;
  schoolYear: string;
  monthNumber: number;
  isLocked: boolean;
  lockedAt?: string;
  lockedByUid?: string;
  lockedByName?: string;
  unlockedAt?: string;
  unlockedByUid?: string;
  unlockedByName?: string;
  unlockReason?: string;
  classificationSnapshot?: CombinedClassificationTier[];
  classificationSnapshotUpdatedAt?: string;
  classificationSnapshotUpdatedBy?: string;
  updatedAt: string;
}

export type BonusLogAction =
  | 'SET_BONUS'
  | 'UPDATE_BONUS'
  | 'CLEAR_BONUS'
  | 'LOCK_MONTH'
  | 'UNLOCK_MONTH'
  | 'RECLASSIFY_LOCKED_MONTH';

/**
 * Nhật ký lịch sử cập nhật điểm thưởng và khóa/mở khóa tháng.
 */
export interface MonthlyEmulationBonusLog {
  id: string;
  schoolYear: string;
  monthNumber: number;
  classId?: string;
  className?: string;
  action: BonusLogAction;
  previousBonusPoints?: number;
  newBonusPoints?: number;
  reason?: string;
  note?: string;
  performedByUid: string;
  performedByName: string;
  performedByRole?: string;
  timestamp: string;
}

/**
 * Kết quả xếp loại thi đua tổng hợp 1 lớp trong 1 tháng.
 * Công thức:
 * - averageBaseScore = (disciplineScore + academicScore) / 2
 * - totalMonthScore = averageBaseScore + bonusPoints
 */
export interface MonthlyCombinedRow {
  classId: string;
  className: string;
  grade: number;
  homeroomTeacherName?: string;
  monthNumber: number;
  disciplineScore: number;
  disciplineViolationCount: number;
  disciplineMinusPoints: number;
  academicScore: number;
  academicRecordedWeeks: number;
  hasAcademicData: boolean;
  hasDisciplineData: boolean;
  averageBaseScore: number;
  bonusPoints: number;
  bonusRecord: MonthlyEmulationBonus | null;
  totalMonthScore: number;
  rank: number;
  classification: string;
  classificationColor: string;
}

export interface PeriodMonthDetailItem {
  monthNumber: number;
  disciplineScore: number;
  academicScore: number;
  averageBaseScore: number;
  bonusPoints: number;
  totalMonthScore: number;
  reason?: string;
  note?: string;
  enteredByName?: string;
  updatedAt?: string;
}

/**
 * Kết quả tổng hợp Học kỳ I / Học kỳ II / Cả năm của 1 lớp.
 * Mỗi tháng chỉ được tính 1 lần duy nhất -> KHÔNG tính trùng điểm thưởng.
 */
export interface PeriodCombinedRow {
  classId: string;
  className: string;
  grade: number;
  homeroomTeacherName?: string;
  periodMode: 'semester_1' | 'semester_2' | 'full_year';
  includedMonths: number[];
  avgDisciplineScore: number;
  avgAcademicScore: number;
  avgBaseScore: number;
  totalBonusPoints: number;
  avgBonusPointsPerMonth: number;
  totalPeriodScore: number;
  monthlyDetails: PeriodMonthDetailItem[];
  rank: number;
  classification: string;
  classificationColor: string;
}

export type WeeklyDataStatus =
  | 'complete'
  | 'missing_academic'
  | 'missing_discipline'
  | 'missing_both';

export interface WeeklyDisplayRange {
  weekNumber: number;
  weekLabel: string; // e.g. 'Tuần 12'
  mondayStr: string; // 'dd/MM/yyyy' (Thứ Hai)
  sundayStr: string; // 'dd/MM/yyyy' (Chủ nhật)
  mondayIso: string; // 'yyyy-MM-dd'
  sundayIso: string; // 'yyyy-MM-dd'
  fullRangeText: string; // 'Thứ Hai 23/11/2026 – Chủ nhật 29/11/2026'
  shortRangeText: string; // '23/11/2026 – 29/11/2026'
  monthNumber: number; // Tháng đối chiếu tương ứng theo lịch năm học
}

/**
 * Kết quả tổng hợp thi đua 1 lớp trong 1 tuần học.
 * Công thức:
 * - Điểm tổng hợp tuần = (Điểm nền nếp tuần + Điểm học tập tuần) / 2
 * - Tỷ trọng 50% nền nếp + 50% học tập, KHÔNG cộng điểm thưởng cuối tháng.
 * - Lớp chưa có dữ liệu nguồn sẽ giữ null (không tự gán 0 hay 100).
 */
export interface WeeklyCombinedRow {
  classId: string;
  className: string;
  grade: number;
  homeroomTeacherName?: string;
  weekNumber: number;
  monthNumber: number;
  hasDisciplineData: boolean;
  disciplineScore: number | null;
  disciplineBaseScore: number;
  disciplineViolationCount: number;
  disciplineMinusPoints: number;
  disciplineViolatingStudentCount: number;
  disciplineViolations: YouthViolationRecord[];
  hasAcademicData: boolean;
  academicScore: number | null;
  academicRecord: ClassAcademicEmulationRecord | null;
  hasCompleteData: boolean;
  dataStatus: WeeklyDataStatus;
  averageScore: number | null;
  rank: number | null;
  classification: string | null;
  classificationColor: string | null;
}

export interface WeeklyCombinedStats {
  totalClasses: number;
  completeCount: number;
  missingCount: number;
  missingDisciplineCount: number;
  missingAcademicCount: number;
  missingBothCount: number;
  leadingClasses: WeeklyCombinedRow[];
  highestScore: number | null;
  hasDisciplineWeekData: boolean;
  hasAcademicWeekData: boolean;
  isDisciplineWeekLocked: boolean;
  isAcademicWeekLocked: boolean;
}

export interface WeeklyCombinedResult {
  weekRange: WeeklyDisplayRange;
  rows: WeeklyCombinedRow[];
  stats: WeeklyCombinedStats;
}

