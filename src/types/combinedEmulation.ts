export const SCHOOL_YEAR_MONTHS = [9, 10, 11, 12, 1, 2, 3, 4, 5] as const;
export const SEMESTER_1_MONTHS = [9, 10, 11, 12] as const;
export const SEMESTER_2_MONTHS = [1, 2, 3, 4, 5] as const;

export type EmulationPeriodMode = 'month' | 'semester_1' | 'semester_2' | 'full_year';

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
 * Bản ghi trạng thái khóa kết quả thi đua tổng hợp theo tháng.
 * Khi đã khóa, chỉ tài khoản Quản trị viên (ADMIN) mới được mở khóa và điều chỉnh.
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
  updatedAt: string;
}

export type BonusLogAction =
  | 'SET_BONUS'
  | 'UPDATE_BONUS'
  | 'CLEAR_BONUS'
  | 'LOCK_MONTH'
  | 'UNLOCK_MONTH';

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
