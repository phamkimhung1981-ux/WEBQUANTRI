export interface ClassAcademicEmulationRecord {
  id: string; // `${schoolYear}_w${weekNumber}_${classId}`
  schoolYear: string;
  weekNumber: number;
  monthNumber: number;
  classId: string;
  className: string;

  // Thống kê giờ học & nền nếp học tập
  goodLessons: number; // Giờ học Tốt (không cộng, không trừ)
  fairLessons: number; // Giờ học Khá (trừ 1đ/giờ)
  avgLessons: number; // Giờ học Tb (trừ 3đ/giờ)
  weakLessons: number; // Giờ học Yếu (trừ 5đ/giờ)
  goodDays: number; // Ngày học tốt (cộng 10đ/ngày nếu cả ngày đạt giờ tốt)
  goodWeeks: number; // Tuần học tốt (cộng 20đ/tuần nếu cả tuần toàn giờ tốt, không có giờ khá/tb/yếu)
  goodMarks: number; // Lượt học sinh đạt điểm 8, 9, 10 (cộng 2đ/lượt)
  badMarks: number; // Lượt học sinh có điểm dưới 5 (trừ 2đ/lượt)
  disorderlyStudents?: number; // Số học sinh mất trật tự giờ truy bài (trừ 1đ/học sinh)
  movementBonusPoints?: number; // Điểm thưởng các phong trào (cộng trực tiếp vào điểm cộng)
  movementBonusCount?: number; // Số lượng bản ghi phong trào chi tiết trong tuần

  // Chi tiết điểm cộng
  bonusGoodMarks?: number; // goodMarks * 2
  bonusGoodDays?: number; // goodDays * 10
  bonusGoodWeeks?: number; // goodWeeks * 20
  bonusPoints?: number; // Tổng điểm cộng (bao gồm điểm thưởng các phong trào)

  // Chi tiết điểm trừ
  deductFairLessons?: number; // fairLessons * 1
  deductAvgLessons?: number; // avgLessons * 3
  deductWeakLessons?: number; // weakLessons * 5
  deductLessonTotal?: number; // Tổng trừ giờ học
  deductBadMarks?: number; // badMarks * 2
  deductDisorderlyStudents?: number; // disorderlyStudents * 1
  deductionPoints?: number; // Tổng điểm trừ

  // Tổng kết
  totalScore?: number; // bonusPoints - deductionPoints
  classification?: string; // Tốt / Khá / Đạt / Chưa đạt (theo cấu hình xếp loại Firestore)
  classificationUpdatedAt?: string;
  classificationUpdatedBy?: string;
  classificationUpdatedByName?: string;
  updatedAt: string;
  updatedBy?: string;
  updatedByName?: string;
  updatedByUid?: string;
}

export type AcademicClassificationColor =
  | 'emerald'
  | 'blue'
  | 'amber'
  | 'rose'
  | 'violet'
  | 'cyan'
  | 'slate';

export interface AcademicClassificationTier {
  id: string;
  minScore: number; // Mức điểm từ (>= minScore)
  maxScore: number | null; // Đến dưới (< maxScore); null = Không giới hạn
  label: string; // Tên xếp loại (VD: Tốt, Khá, Đạt, Chưa đạt)
  color?: AcademicClassificationColor;
}

export interface AcademicClassificationConfig {
  id: string; // e.g., '2026_2027'
  schoolYear: string; // normalized e.g., '2026-2027'
  tiers: AcademicClassificationTier[];
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
  updatedByUid?: string;
}

export function createDefaultAcademicClassificationTiers(): AcademicClassificationTier[] {
  return [
    { id: 'tier_tot', minScore: 70, maxScore: null, label: 'Tốt', color: 'emerald' },
    { id: 'tier_kha', minScore: 60, maxScore: 70, label: 'Khá', color: 'blue' },
    { id: 'tier_dat', minScore: 50, maxScore: 60, label: 'Đạt', color: 'amber' },
    { id: 'tier_chua_dat', minScore: 0, maxScore: 50, label: 'Chưa đạt', color: 'rose' }
  ];
}

export interface AcademicMovementBonusRecord {
  id: string;
  schoolYear: string; // Normalized e.g. '2026-2027'
  weekNumber: number;
  monthNumber: number;
  classId: string;
  className: string;
  activityName: string; // Tên phong trào hoặc hoạt động
  achievementContent: string; // Nội dung thành tích được thưởng
  points: number; // Số điểm thưởng (> 0)
  recordedDate: string; // YYYY-MM-DD (Ngày tổ chức hoặc ngày ghi nhận)
  recordedBy: string; // username/email/uid người ghi nhận
  recordedByName: string; // Họ tên người ghi nhận
  recordedByUid?: string;
  note?: string; // Ghi chú bổ sung (nếu có)
  isLegacyPreserved?: boolean; // Đánh dấu bản ghi bảo toàn từ điểm nhập trước khi nâng cấp ghi chú chi tiết
  createdAt: string;
  createdBy?: string;
  createdByName?: string;
  createdByUid?: string;
  updatedAt: string;
  updatedBy?: string;
  updatedByName?: string;
  updatedByUid?: string;
}

export interface AcademicMovementBonusInput {
  id?: string; // Omit when creating a new record; provide when updating
  activityName: string;
  achievementContent: string;
  points: number;
  recordedDate: string;
  recordedByName?: string;
  note?: string;
}

export type AcademicMovementBonusLogAction = 'create' | 'update' | 'delete';

export interface AcademicMovementBonusLog {
  id: string;
  bonusId: string;
  schoolYear: string;
  weekNumber: number;
  classId: string;
  className: string;
  action: AcademicMovementBonusLogAction;
  activityName: string;
  previousPoints?: number;
  newPoints?: number;
  previousTotal?: number;
  newTotal?: number;
  summary: string;
  performedBy: string;
  performedByName: string;
  performedByUid?: string;
  timestamp: string;
}

export interface AcademicEmulationEditorInfo {
  uid?: string;
  username?: string;
  fullName?: string;
  email?: string;
}

export interface AcademicEmulationSaveFailure {
  classId: string;
  className: string;
  recordId: string;
  reason: string;
  code?: string;
}

export interface AcademicEmulationBatchSaveResult {
  savedRecords: ClassAcademicEmulationRecord[];
  savedCount: number;
  failedCount: number;
  failures: AcademicEmulationSaveFailure[];
  savedAt: string;
  errorSummary?: string;
}

export type AcademicEmulationSaveStatus = 'idle' | 'unsaved' | 'saving' | 'saved' | 'error';

export interface AcademicEmulationConfig {
  id: string;
  schoolYear: string;
  baseScore: number; // Điểm chuẩn ban đầu (mặc định 0)
  pointPerGoodLesson: number; // Giờ tốt (mặc định 0)
  pointPerFairLesson: number; // Trừ giờ khá (mặc định 1)
  pointPerAvgLesson: number; // Trừ giờ TB (mặc định 3)
  pointPerWeakLesson: number; // Trừ giờ yếu (mặc định 5)
  pointPerGoodDay: number; // Cộng ngày học tốt (mặc định 10)
  pointPerGoodWeek: number; // Cộng tuần học tốt (mặc định 20)
  pointPerGoodMark: number; // Cộng điểm 8, 9, 10 (mặc định 2)
  pointPerBadMark: number; // Trừ điểm < 5 (mặc định 2)
  pointPerDisorderlyStudent?: number; // Trừ mất trật tự giờ truy bài (mặc định 1đ/học sinh)
  thresholdExcellent: number; // Ngưỡng Tốt (>= 20)
  thresholdGood: number; // Ngưỡng Khá (>= 10)
  thresholdPass: number; // Ngưỡng Đạt (>= 0)
  lockedWeeks?: number[]; // Danh sách các tuần đã khóa
  updatedAt?: string;
  updatedBy?: string;
  updatedByName?: string;
}

export const DEFAULT_EMULATION_CONFIG: AcademicEmulationConfig = {
  id: "default_emulation_config",
  schoolYear: "2026–2027",
  baseScore: 0,
  pointPerGoodLesson: 0,
  pointPerFairLesson: 1,
  pointPerAvgLesson: 3,
  pointPerWeakLesson: 5,
  pointPerGoodDay: 10,
  pointPerGoodWeek: 20,
  pointPerGoodMark: 2,
  pointPerBadMark: 2,
  pointPerDisorderlyStudent: 1,
  thresholdExcellent: 20,
  thresholdGood: 10,
  thresholdPass: 0
};

export interface MonthlyEmulationSummary {
  classId: string;
  className: string;
  monthNumber: number;
  schoolYear: string;
  targetWeeks: number[];
  weekRecords: Record<number, ClassAcademicEmulationRecord | undefined>;
  weekScores: { weekNumber: number; score: number; hasRecord: boolean }[];
  totalScore: number;
  weekCount: number;
  averageScore: number;
  classification: string;
  rank: number;
  // Accumulated statistics in month
  totalGoodLessons: number;
  totalFairLessons: number;
  totalAvgLessons: number;
  totalWeakLessons: number;
  totalGoodDays: number;
  totalGoodWeeks: number;
  totalGoodMarks: number;
  totalBadMarks: number;
  totalDisorderlyStudents: number;
  totalMovementBonusPoints?: number;
  totalBonusPoints: number;
  totalDeductionPoints: number;
}

