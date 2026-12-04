import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  query,
  where,
  setDoc,
  writeBatch,
  waitForPendingWrites
} from 'firebase/firestore';
import { addDays } from 'date-fns';
import { db, auth } from '../lib/firebase';
import {
  ClassAcademicEmulationRecord,
  AcademicEmulationConfig,
  DEFAULT_EMULATION_CONFIG,
  MonthlyEmulationSummary,
  AcademicEmulationEditorInfo,
  AcademicEmulationBatchSaveResult,
  AcademicEmulationSaveFailure,
  AcademicMovementBonusRecord,
  AcademicMovementBonusInput,
  AcademicMovementBonusLog,
  AcademicClassificationTier,
  AcademicClassificationConfig,
  AcademicClassificationColor,
  createDefaultAcademicClassificationTiers
} from '../types/academicEmulation';
import { ClassInfo } from '../types/homeroom';
import { getWeekInfoByNumber, getWeeksForMonth } from '../utils/schoolWeekUtils';
import {
  cachedFirestoreFetch,
  canAttemptFirestoreRead,
  getCachedFirestoreValue,
  invalidateFirestoreCache,
  isNetworkUnavailableError,
  isQuotaExceededError,
  reportFirestoreError,
  reportFirestoreSuccess,
  setCachedFirestoreValue
} from '../utils/firestoreQuotaManager';
import { idbCacheGet, idbCacheSet } from '../utils/indexedDbCache';

const ACADEMIC_CONFIG_TTL_MS = 5 * 60 * 1000;
const ACADEMIC_RECORDS_TTL_MS = 3 * 60 * 1000;

export type AcademicLoadSource =
  | 'live'
  | 'memory_cache'
  | 'firestore_cache'
  | 'idb_cache'
  | 'error_empty';

export interface AcademicRecordsFetchResult {
  records: ClassAcademicEmulationRecord[];
  source: AcademicLoadSource;
  isQuotaExceeded: boolean;
  errorDetail?: AcademicEmulationErrorDetail;
}

export interface AcademicMovementsFetchResult {
  bonuses: AcademicMovementBonusRecord[];
  source: AcademicLoadSource;
  isQuotaExceeded: boolean;
  errorDetail?: AcademicEmulationErrorDetail;
}

export interface LocalRecoveryWeekSummary {
  weekNumber: number;
  records: ClassAcademicEmulationRecord[];
  movements: AcademicMovementBonusRecord[];
  sources: string[];
}

export interface LocalRecoveryScanResult {
  schoolYear: string;
  totalRecords: number;
  totalMovements: number;
  weeks: LocalRecoveryWeekSummary[];
  hasFirestoreCache: boolean;
  hasIdbCache: boolean;
  configFromCache: AcademicEmulationConfig | null;
  classificationConfigFromCache: AcademicClassificationConfig | null;
}

const COLLECTIONS = {
  RECORDS: 'academic_emulation_records',
  CONFIG: 'academic_emulation_config',
  CLASSIFICATION_CONFIG: 'academic_classification_config',
  MOVEMENT_BONUSES: 'academic_movement_bonuses',
  MOVEMENT_BONUS_LOGS: 'academic_movement_bonus_logs'
} as const;

const FIRESTORE_BATCH_LIMIT = 400; // Safe margin below Firestore's 500-op batch limit
const FIRESTORE_READ_TIMEOUT_MS = 12000;
const FIRESTORE_WRITE_TIMEOUT_MS = 15000;

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export interface AcademicEmulationErrorDetail {
  code: string;
  message: string;
  isOffline: boolean;
  isPermissionDenied: boolean;
  isQuotaExceeded: boolean;
  isTimeout: boolean;
}

export const normalizeAcademicYear = (yr?: string): string => {
  if (!yr) return '2026-2027';
  return yr.replace(/[\u2010-\u2015]/g, '-').trim();
};

export const buildEmulationConfigDocId = (schoolYear: string): string => {
  return normalizeAcademicYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
};

export const buildEmulationRecordId = (
  schoolYear: string,
  weekNumber: number,
  classId: string
): string => {
  const normYear = normalizeAcademicYear(schoolYear);
  return `${normYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${Number(weekNumber)}_${classId}`;
};

export const getMonthForSchoolWeek = (weekNumber: number, schoolYear: string): number => {
  try {
    const info = getWeekInfoByNumber(Number(weekNumber) || 1, schoolYear);
    const midWeek = addDays(info.startDate, 3); // Thứ Năm
    return midWeek.getMonth() + 1;
  } catch {
    return 10;
  }
};

function stripUndefinedFields<T extends Record<string, any>>(obj: T): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function logStructuredFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): void {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map(provider => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
}

export function classifyAcademicFirestoreError(error: unknown): AcademicEmulationErrorDetail {
  const rawCode = String((error as any)?.code || '').toLowerCase();
  const rawMsg = error instanceof Error ? error.message : String(error || '');
  const lowerMsg = rawMsg.toLowerCase();

  const isOffline =
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    rawCode === 'unavailable' ||
    rawCode === 'offline' ||
    lowerMsg.includes('client is offline') ||
    lowerMsg.includes('network') ||
    lowerMsg.includes('failed to get document because the client is offline') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('mất kết nối');

  const isPermissionDenied =
    rawCode === 'permission-denied' ||
    lowerMsg.includes('permission-denied') ||
    lowerMsg.includes('missing or insufficient permissions');

  const isQuotaExceeded =
    rawCode === 'resource-exhausted' ||
    lowerMsg.includes('quota') ||
    lowerMsg.includes('resource-exhausted');

  const isTimeout =
    rawCode === 'deadline-exceeded' ||
    rawCode === 'timeout' ||
    lowerMsg.includes('timeout') ||
    lowerMsg.includes('hết thời gian chờ');

  if (isOffline) {
    return {
      code: 'offline',
      message:
        'Mất kết nối Internet hoặc không thể kết nối máy chủ Firestore. Dữ liệu bạn vừa nhập vẫn được giữ nguyên trên giao diện — hãy kiểm tra mạng và nhấn lưu lại.',
      isOffline: true,
      isPermissionDenied: false,
      isQuotaExceeded: false,
      isTimeout: false
    };
  }

  if (isPermissionDenied) {
    return {
      code: 'permission-denied',
      message:
        'Firestore từ chối quyền ghi dữ liệu (Permission Denied). Vui lòng kiểm tra tài khoản đăng nhập hoặc liên hệ quản trị hệ thống.',
      isOffline: false,
      isPermissionDenied: true,
      isQuotaExceeded: false,
      isTimeout: false
    };
  }

  if (isQuotaExceeded) {
    return {
      code: 'resource-exhausted',
      message:
        'Hệ thống đã vượt hạn ngạch ghi Firestore (Quota Exceeded). Dữ liệu của bạn vẫn được giữ nguyên trên giao diện — vui lòng thử lại sau hoặc liên hệ quản trị viên.',
      isOffline: false,
      isPermissionDenied: false,
      isQuotaExceeded: true,
      isTimeout: false
    };
  }

  if (isTimeout) {
    return {
      code: 'deadline-exceeded',
      message:
        'Hết thời gian chờ xác nhận từ máy chủ Firestore. Dữ liệu bạn nhập vẫn được giữ nguyên trên giao diện — vui lòng nhấn lưu lại.',
      isOffline: false,
      isPermissionDenied: false,
      isQuotaExceeded: false,
      isTimeout: true
    };
  }

  return {
    code: rawCode || 'unknown',
    message: `Lỗi ghi dữ liệu lên Firestore${rawMsg ? ` (${rawMsg})` : ''}. Dữ liệu bạn nhập vẫn được giữ nguyên trên giao diện — vui lòng nhấn lưu lại.`,
    isOffline: false,
    isPermissionDenied: false,
    isQuotaExceeded: false,
    isTimeout: false
  };
}

function withStrictTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(timeoutMessage);
      (err as any).code = 'deadline-exceeded';
      reject(err);
    }, timeoutMs);

    promise
      .then(val => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch(err => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function assertBrowserOnline(): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const err = new Error('Trình duyệt đang ngoại tuyến (mất kết nối Internet).');
    (err as any).code = 'offline';
    throw err;
  }
}

/**
 * Infer badge color from a Vietnamese classification label if no explicit color is stored.
 */
export function inferClassificationColor(label: string): AcademicClassificationColor {
  const norm = String(label || '').trim().toLowerCase();
  if (norm.includes('xuất sắc')) return 'violet';
  if (norm.includes('chưa đạt') || norm.includes('yếu') || norm.includes('kém')) return 'rose';
  if (norm.includes('tốt') || norm.includes('giỏi')) return 'emerald';
  if (norm.includes('khá')) return 'blue';
  if (norm.includes('đạt') || norm.includes('trung bình')) return 'amber';
  return 'slate';
}

const CLASSIFICATION_BADGE_CLASSES: Record<AcademicClassificationColor, string> = {
  emerald: 'bg-emerald-100 text-emerald-800 border border-emerald-300',
  blue: 'bg-blue-100 text-blue-800 border border-blue-300',
  amber: 'bg-amber-100 text-amber-800 border border-amber-300',
  rose: 'bg-rose-100 text-rose-800 border border-rose-300',
  violet: 'bg-violet-100 text-violet-800 border border-violet-300',
  cyan: 'bg-cyan-100 text-cyan-800 border border-cyan-300',
  slate: 'bg-slate-100 text-slate-800 border border-slate-300'
};

export function getAcademicClassificationBadgeClass(
  label?: string,
  tiers?: AcademicClassificationTier[] | null
): string {
  const cleanLabel = String(label || '').trim();
  const matched = Array.isArray(tiers)
    ? tiers.find(t => t.label.trim().toLowerCase() === cleanLabel.toLowerCase())
    : undefined;
  const color = matched?.color || inferClassificationColor(cleanLabel);
  return CLASSIFICATION_BADGE_CLASSES[color] || CLASSIFICATION_BADGE_CLASSES.slate;
}

/**
 * Normalize and sort academic classification tiers descending by minScore.
 */
export function normalizeAcademicClassificationTiers(
  rawTiers?: AcademicClassificationTier[] | null
): AcademicClassificationTier[] {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    return createDefaultAcademicClassificationTiers();
  }

  const cleaned: AcademicClassificationTier[] = rawTiers
    .map((t, idx) => {
      const label = String(t?.label || '').trim().slice(0, 60);
      const parsedMin = Number(t?.minScore);
      const minScore = Number.isFinite(parsedMin) ? parsedMin : 0;
      const hasMax = t?.maxScore !== null && t?.maxScore !== undefined && String(t.maxScore).trim() !== '';
      const parsedMax = hasMax ? Number(t.maxScore) : null;
      const maxScore = parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null;
      return {
        id: String(t?.id || `tier_${idx + 1}`),
        minScore,
        maxScore,
        label,
        color: t?.color || inferClassificationColor(label)
      };
    })
    .filter(t => t.label.length > 0);

  if (cleaned.length === 0) {
    return createDefaultAcademicClassificationTiers();
  }

  cleaned.sort((a, b) => {
    if (b.minScore !== a.minScore) return b.minScore - a.minScore;
    if (a.maxScore === null && b.maxScore !== null) return -1;
    if (a.maxScore !== null && b.maxScore === null) return 1;
    return (b.maxScore ?? 0) - (a.maxScore ?? 0);
  });

  return cleaned;
}

export interface ClassificationValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate classification tiers before persisting to Firestore.
 * Uses half-open intervals [minScore, maxScore) where maxScore === null means unlimited.
 */
export function validateAcademicClassificationTiers(
  tiers: AcademicClassificationTier[]
): ClassificationValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(tiers) || tiers.length === 0) {
    return {
      valid: false,
      errors: ['Cần có ít nhất 1 mức xếp loại.'],
      warnings
    };
  }

  tiers.forEach((t, idx) => {
    const rowNum = idx + 1;
    const label = String(t.label || '').trim();
    if (!label) {
      errors.push(`Dòng ${rowNum}: Vui lòng nhập tên xếp loại.`);
    } else if (label.length > 60) {
      errors.push(`Dòng ${rowNum}: Tên xếp loại tối đa 60 ký tự.`);
    }

    if (typeof t.minScore !== 'number' || !Number.isFinite(t.minScore)) {
      errors.push(`Dòng ${rowNum}: Mức điểm từ phải là số hợp lệ.`);
    }

    if (t.maxScore !== null) {
      if (typeof t.maxScore !== 'number' || !Number.isFinite(t.maxScore)) {
        errors.push(`Dòng ${rowNum}: Mức điểm đến dưới phải là số hợp lệ hoặc "Không giới hạn".`);
      } else if (Number.isFinite(t.minScore) && t.maxScore <= t.minScore) {
        errors.push(`Dòng ${rowNum} (${label || 'Chưa đặt tên'}): Điểm "Đến dưới" (${t.maxScore}) phải lớn hơn "Mức điểm từ" (${t.minScore}).`);
      }
    }
  });

  if (errors.length > 0) {
    return { valid: false, errors, warnings };
  }

  const unlimitedTiers = tiers.filter(t => t.maxScore === null);
  if (unlimitedTiers.length > 1) {
    errors.push('Chỉ được phép có tối đa 1 mức xếp loại cao nhất ở trạng thái "Không giới hạn".');
  }

  const sorted = [...tiers].sort((a, b) => {
    if (b.minScore !== a.minScore) return b.minScore - a.minScore;
    if (a.maxScore === null && b.maxScore !== null) return -1;
    if (a.maxScore !== null && b.maxScore === null) return 1;
    return (b.maxScore ?? 0) - (a.maxScore ?? 0);
  });

  if (unlimitedTiers.length === 1 && sorted[0].maxScore !== null) {
    errors.push(`Mức "${unlimitedTiers[0].label}" đặt "Không giới hạn" phải có "Mức điểm từ" cao nhất.`);
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const higher = sorted[i];
    const lower = sorted[i + 1];

    if (lower.maxScore === null) {
      errors.push(`Mức "${lower.label}" không được để "Không giới hạn" khi nằm dưới mức "${higher.label}".`);
      continue;
    }

    if (lower.maxScore > higher.minScore) {
      errors.push(
        `Khoảng điểm bị chồng chéo giữa "${higher.label}" (từ ${higher.minScore}) và "${lower.label}" (${lower.minScore} đến dưới ${lower.maxScore}).`
      );
    } else if (lower.maxScore < higher.minScore) {
      warnings.push(
        `Có khoảng trống điểm từ ${lower.maxScore} đến dưới ${higher.minScore} giữa mức "${lower.label}" và "${higher.label}".`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings
  };
}

/**
 * Determine class academic classification purely from totalScore (or monthly averageScore)
 * against the Firestore-stored AcademicClassificationConfig tiers.
 *
 * Interval rule:
 * - maxScore === null: score >= minScore
 * - maxScore !== null: score >= minScore && score < maxScore
 * - Scores below the lowest tier's minScore (e.g., negative scores when lowest tier starts at 0)
 *   fall into the lowest tier (e.g., "Chưa đạt").
 */
export function classifyAcademicScore(
  score: number,
  classificationConfigOrTiers?: AcademicClassificationConfig | AcademicClassificationTier[] | null
): string {
  const numericScore = Number.isFinite(Number(score)) ? Number(score) : 0;
  const rawTiers = Array.isArray(classificationConfigOrTiers)
    ? classificationConfigOrTiers
    : classificationConfigOrTiers?.tiers;

  const tiers = normalizeAcademicClassificationTiers(rawTiers);

  // 1. Exact half-open interval match [minScore, maxScore)
  for (const tier of tiers) {
    if (tier.maxScore === null) {
      if (numericScore >= tier.minScore) {
        return tier.label;
      }
    } else if (numericScore >= tier.minScore && numericScore < tier.maxScore) {
      return tier.label;
    }
  }

  // 2. Scores strictly below lowest tier's minScore (e.g. negative scores < 0) -> lowest tier
  const lowestTier = tiers[tiers.length - 1];
  if (lowestTier && numericScore < lowestTier.minScore) {
    return lowestTier.label;
  }

  // 3. Fallback if an admin left a gap between tiers or a finite top cap below score
  const highestTier = tiers[0];
  if (highestTier && highestTier.maxScore !== null && numericScore >= highestTier.maxScore) {
    return highestTier.label;
  }

  for (const tier of tiers) {
    if (numericScore >= tier.minScore) {
      return tier.label;
    }
  }

  return lowestTier?.label || 'Chưa đạt';
}

/**
 * Format active classification rules into a human-readable summary string for UI & Word/Excel reports.
 */
export function formatClassificationRuleSummary(
  classificationConfigOrTiers?: AcademicClassificationConfig | AcademicClassificationTier[] | null
): string {
  const rawTiers = Array.isArray(classificationConfigOrTiers)
    ? classificationConfigOrTiers
    : classificationConfigOrTiers?.tiers;
  const tiers = normalizeAcademicClassificationTiers(rawTiers);
  return tiers
    .map((t, idx) => {
      const isLowest = idx === tiers.length - 1;
      if (t.maxScore === null) {
        return `${t.label} (≥ ${t.minScore}đ)`;
      }
      if (isLowest && t.minScore === 0) {
        return `${t.label} (< ${t.maxScore}đ)`;
      }
      return `${t.label} (${t.minScore} – <${t.maxScore}đ)`;
    })
    .join(' • ');
}

/**
 * Pure score calculation helper — preserves the EXACT school emulation scoring formula
 * and ALL fields on ClassAcademicEmulationRecord.
 */
export function computeEmulationRecord(
  record: ClassAcademicEmulationRecord,
  config: AcademicEmulationConfig,
  editor?: AcademicEmulationEditorInfo,
  options?: {
    preserveUpdatedAt?: boolean;
    timestamp?: string;
    classificationConfig?: AcademicClassificationConfig | AcademicClassificationTier[] | null;
    preserveClassification?: boolean;
  }
): ClassAcademicEmulationRecord {
  const normYear = normalizeAcademicYear(record.schoolYear);
  const weekNumber = Number(record.weekNumber) || 1;
  const id = buildEmulationRecordId(normYear, weekNumber, record.classId);

  const goodLessons = Math.max(0, Math.floor(Number(record.goodLessons) || 0));
  const fairLessons = Math.max(0, Math.floor(Number(record.fairLessons) || 0));
  const avgLessons = Math.max(0, Math.floor(Number(record.avgLessons) || 0));
  const weakLessons = Math.max(0, Math.floor(Number(record.weakLessons) || 0));
  const goodDays = Math.max(0, Math.floor(Number(record.goodDays) || 0));
  const goodWeeks = Math.max(0, Math.floor(Number(record.goodWeeks) || 0));
  const goodMarks = Math.max(0, Math.floor(Number(record.goodMarks) || 0));
  const badMarks = Math.max(0, Math.floor(Number(record.badMarks) || 0));
  const disorderlyStudents = Math.max(0, Math.floor(Number(record.disorderlyStudents) || 0));
  const movementBonusPoints = Math.max(0, Math.min(1000, Math.floor(Number(record.movementBonusPoints) || 0)));

  // Điểm cộng (bao gồm điểm thưởng các phong trào)
  const bonusGoodMarks = goodMarks * (config.pointPerGoodMark ?? 2);
  const bonusGoodDays = goodDays * (config.pointPerGoodDay ?? 10);
  const bonusGoodWeeks = goodWeeks * (config.pointPerGoodWeek ?? 20);
  const bonusPoints = bonusGoodMarks + bonusGoodDays + bonusGoodWeeks + movementBonusPoints;

  // Điểm trừ (giữ nguyên 100% công thức hiện hành)
  const deductFairLessons = fairLessons * Math.abs(config.pointPerFairLesson ?? 1);
  const deductAvgLessons = avgLessons * Math.abs(config.pointPerAvgLesson ?? 3);
  const deductWeakLessons = weakLessons * Math.abs(config.pointPerWeakLesson ?? 5);
  const deductLessonTotal = deductFairLessons + deductAvgLessons + deductWeakLessons;
  const deductBadMarks = badMarks * Math.abs(config.pointPerBadMark ?? 2);
  const deductDisorderlyStudents = disorderlyStudents * Math.abs(config.pointPerDisorderlyStudent ?? 1);
  const deductionPoints = deductLessonTotal + deductBadMarks + deductDisorderlyStudents;

  // Tổng điểm thi đua = bonusPoints - deductionPoints
  const totalScore = bonusPoints - deductionPoints;

  // Xếp loại căn cứ trực tiếp vào tổng điểm đạt được và bảng cấu hình xếp loại Firestore
  // Nếu tuần đã khóa và yêu cầu bảo toàn lịch sử -> giữ nguyên xếp loại đã chốt
  const classification =
    options?.preserveClassification && record.classification && String(record.classification).trim()
      ? String(record.classification).trim()
      : classifyAcademicScore(totalScore, options?.classificationConfig);

  const computedMonth = getMonthForSchoolWeek(weekNumber, normYear);
  const resolvedUpdatedAt = options?.preserveUpdatedAt
    ? (record.updatedAt || '')
    : (options?.timestamp || new Date().toISOString());

  const resolvedUpdatedBy = editor
    ? (editor.username || editor.email || editor.uid || record.updatedBy || '')
    : record.updatedBy;
  const resolvedUpdatedByName = editor
    ? (editor.fullName || editor.username || record.updatedByName || '')
    : record.updatedByName;
  const resolvedUpdatedByUid = editor
    ? (editor.uid || auth.currentUser?.uid || record.updatedByUid || '')
    : record.updatedByUid;

  const payload: ClassAcademicEmulationRecord = {
    ...record,
    id,
    schoolYear: normYear,
    weekNumber,
    monthNumber: computedMonth,
    classId: record.classId,
    className: record.className,
    goodLessons,
    fairLessons,
    avgLessons,
    weakLessons,
    goodDays,
    goodWeeks,
    goodMarks,
    badMarks,
    disorderlyStudents,
    movementBonusPoints,
    bonusGoodMarks,
    bonusGoodDays,
    bonusGoodWeeks,
    bonusPoints,
    deductFairLessons,
    deductAvgLessons,
    deductWeakLessons,
    deductLessonTotal,
    deductBadMarks,
    deductDisorderlyStudents,
    deductionPoints,
    totalScore,
    classification,
    updatedAt: resolvedUpdatedAt
  };

  if (resolvedUpdatedBy) payload.updatedBy = resolvedUpdatedBy;
  if (resolvedUpdatedByName) payload.updatedByName = resolvedUpdatedByName;
  if (resolvedUpdatedByUid) payload.updatedByUid = resolvedUpdatedByUid;

  return payload;
}

function normalizeRemoteRecord(docId: string, raw: Record<string, any>): ClassAcademicEmulationRecord {
  const r = { ...raw, id: raw.id || docId } as ClassAcademicEmulationRecord;
  r.schoolYear = normalizeAcademicYear(r.schoolYear);
  r.weekNumber = Number(r.weekNumber) || 1;
  const bp = r.bonusPoints ?? 0;
  const dp = r.deductionPoints ?? 0;
  if (r.totalScore === 100 && bp === 0 && dp === 0) {
    r.totalScore = 0;
  }
  return r;
}

function deduplicateRecords(records: ClassAcademicEmulationRecord[]): ClassAcademicEmulationRecord[] {
  const map = new Map<string, ClassAcademicEmulationRecord>();
  for (const r of records) {
    const key = buildEmulationRecordId(r.schoolYear, r.weekNumber, r.classId);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, r);
      continue;
    }
    const existingTime = existing.updatedAt ? Date.parse(existing.updatedAt) || 0 : 0;
    const candidateTime = r.updatedAt ? Date.parse(r.updatedAt) || 0 : 0;
    // Prefer canonical doc ID or newer timestamp
    if (candidateTime > existingTime || (candidateTime === existingTime && r.id === key)) {
      map.set(key, r);
    }
  }
  return Array.from(map.values());
}

function getAcademicIdbKeys(normYear: string) {
  const safeYear = normalizeAcademicYear(normYear).replace(/[^a-zA-Z0-9]/g, '_');
  return {
    records: `academic_idb_records_${safeYear}`,
    movements: `academic_idb_movements_${safeYear}`,
    config: `academic_idb_config_${safeYear}`,
    classificationConfig: `academic_idb_cls_cfg_${safeYear}`
  };
}

async function readRecordsFromIdb(normYear: string): Promise<ClassAcademicEmulationRecord[]> {
  try {
    const data = await idbCacheGet<ClassAcademicEmulationRecord[]>(getAcademicIdbKeys(normYear).records);
    if (!Array.isArray(data)) return [];
    return deduplicateRecords(data.map(r => normalizeRemoteRecord(r.id || '', r)));
  } catch {
    return [];
  }
}

async function mergeRecordsIntoIdb(
  normYear: string,
  incoming: ClassAcademicEmulationRecord[]
): Promise<ClassAcademicEmulationRecord[]> {
  const existing = await readRecordsFromIdb(normYear);
  if (!incoming || incoming.length === 0) {
    return existing;
  }
  const merged = deduplicateRecords([...existing, ...incoming]);
  await idbCacheSet(getAcademicIdbKeys(normYear).records, merged);
  return merged;
}

async function readMovementsFromIdb(normYear: string): Promise<AcademicMovementBonusRecord[]> {
  try {
    const data = await idbCacheGet<AcademicMovementBonusRecord[]>(getAcademicIdbKeys(normYear).movements);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function mergeMovementsIntoIdb(
  normYear: string,
  incoming: AcademicMovementBonusRecord[],
  options?: { removeIds?: string[] }
): Promise<AcademicMovementBonusRecord[]> {
  const existing = await readMovementsFromIdb(normYear);
  const removeSet = new Set(options?.removeIds || []);
  const map = new Map<string, AcademicMovementBonusRecord>();
  for (const m of existing) {
    if (m?.id && !removeSet.has(m.id)) {
      map.set(m.id, m);
    }
  }
  for (const m of incoming || []) {
    if (m?.id && !removeSet.has(m.id)) {
      const prev = map.get(m.id);
      const prevTs = prev?.updatedAt ? Date.parse(prev.updatedAt) || 0 : 0;
      const nextTs = m.updatedAt ? Date.parse(m.updatedAt) || 0 : 0;
      if (!prev || nextTs >= prevTs) {
        map.set(m.id, m);
      }
    }
  }
  const result = Array.from(map.values()).sort((a, b) => {
    const dateCmp = (b.recordedDate || '').localeCompare(a.recordedDate || '');
    if (dateCmp !== 0) return dateCmp;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });
  if (result.length > 0 || removeSet.size > 0) {
    await idbCacheSet(getAcademicIdbKeys(normYear).movements, result);
  }
  return result;
}

const lastAcademicRecordsMeta = new Map<string, {
  source: AcademicLoadSource;
  isQuotaExceeded: boolean;
  errorDetail?: AcademicEmulationErrorDetail;
}>();

const lastAcademicMovementsMeta = new Map<string, {
  source: AcademicLoadSource;
  isQuotaExceeded: boolean;
  errorDetail?: AcademicEmulationErrorDetail;
}>();

async function readDocWithCacheFallback(
  docRef: any,
  timeoutMessage: string,
  forceServer = false
): Promise<{ snap: any | null; fromCache: boolean; serverError: unknown | null }> {
  let serverError: unknown | null = null;
  if (canAttemptFirestoreRead({ forceManual: forceServer })) {
    try {
      const snap = await withStrictTimeout(
        getDocFromServer(docRef),
        FIRESTORE_READ_TIMEOUT_MS,
        timeoutMessage
      );
      return { snap, fromCache: false, serverError: null };
    } catch (err) {
      serverError = err;
    }
  } else {
    const cbErr = new Error('Firestore quota circuit breaker active (resource-exhausted)');
    (cbErr as any).code = 'resource-exhausted';
    serverError = cbErr;
  }

  try {
    const cacheSnap = await getDocFromCache(docRef);
    return { snap: cacheSnap, fromCache: true, serverError };
  } catch {
    // Also try default getDoc only if server error was NOT quota/offline
    if (serverError && !isQuotaExceededError(serverError) && !isNetworkUnavailableError(serverError)) {
      try {
        const snap = await withStrictTimeout(
          getDoc(docRef),
          FIRESTORE_READ_TIMEOUT_MS,
          timeoutMessage
        );
        return { snap, fromCache: false, serverError: null };
      } catch (fallbackErr) {
        serverError = fallbackErr;
      }
    }
    return { snap: null, fromCache: true, serverError };
  }
}

async function readQueryWithCacheFallback(
  targetQuery: any,
  timeoutMessage: string,
  forceServer = false
): Promise<{ snap: any | null; fromCache: boolean; serverError: unknown | null }> {
  let serverError: unknown | null = null;
  if (canAttemptFirestoreRead({ forceManual: forceServer })) {
    try {
      const snap = await withStrictTimeout(
        getDocsFromServer(targetQuery),
        FIRESTORE_READ_TIMEOUT_MS,
        timeoutMessage
      );
      return { snap, fromCache: false, serverError: null };
    } catch (err) {
      serverError = err;
    }
  } else {
    const cbErr = new Error('Firestore quota circuit breaker active (resource-exhausted)');
    (cbErr as any).code = 'resource-exhausted';
    serverError = cbErr;
  }

  try {
    const cacheSnap = await getDocsFromCache(targetQuery);
    if (cacheSnap && !cacheSnap.empty) {
      return { snap: cacheSnap, fromCache: true, serverError };
    }
  } catch {
    // ignore cache miss
  }

  if (serverError && !isQuotaExceededError(serverError) && !isNetworkUnavailableError(serverError)) {
    try {
      const snap = await withStrictTimeout(
        getDocs(targetQuery),
        FIRESTORE_READ_TIMEOUT_MS,
        timeoutMessage
      );
      return { snap, fromCache: false, serverError: null };
    } catch (fallbackErr) {
      serverError = fallbackErr;
    }
  }

  return { snap: null, fromCache: true, serverError };
}

/**
 * Verifies that a written document is actually persisted on the Firestore server
 * (not merely buffered in local persistent cache while offline).
 */
async function confirmDocumentOnServer(
  collectionName: string,
  docId: string,
  expectedTimestamp?: string,
  timestampField: string = 'updatedAt'
): Promise<void> {
  assertBrowserOnline();

  const verifyViaServerRead = async (): Promise<void> => {
    const snap = await withStrictTimeout(
      getDocFromServer(doc(db, collectionName, docId)),
      FIRESTORE_WRITE_TIMEOUT_MS,
      'Hết thời gian chờ xác nhận ghi dữ liệu từ máy chủ Firestore.'
    );
    if (!snap.exists()) {
      throw new Error('Không xác nhận được bản ghi trên máy chủ Firestore.');
    }
    if (expectedTimestamp && snap.data()?.[timestampField] !== expectedTimestamp) {
      throw new Error('Dữ liệu trên máy chủ Firestore chưa phản ánh phiên bản vừa lưu.');
    }
  };

  // First await waitForPendingWrites (resolves when Firestore backend ACKs the commit)
  try {
    await withStrictTimeout(
      waitForPendingWrites(db),
      FIRESTORE_WRITE_TIMEOUT_MS,
      'Hết thời gian chờ xác nhận ghi dữ liệu từ máy chủ Firestore.'
    );
    // Double-check directly against the server for the exact written document & timestamp
    await verifyViaServerRead();
  } catch (err) {
    // If waitForPendingWrites timed out due to an unrelated pending write elsewhere,
    // verify our exact document directly from server before failing
    await verifyViaServerRead();
  }
}

export const academicEmulationService = {
  /**
   * Read emulation config from Firestore, falling back cleanly to Firestore persistent cache
   * and IndexedDB mirror during quota/offline outages.
   */
  async getConfig(schoolYear: string = '2026–2027', options?: { force?: boolean }): Promise<AcademicEmulationConfig> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CONFIG, docId);
    const idbKey = getAcademicIdbKeys(normYear).config;
    const fallbackCfg: AcademicEmulationConfig = {
      ...DEFAULT_EMULATION_CONFIG,
      id: docId,
      schoolYear: normYear,
      lockedWeeks: []
    };

    try {
      return await cachedFirestoreFetch<AcademicEmulationConfig>(
        `academic:config:${docId}`,
        ACADEMIC_CONFIG_TTL_MS,
        async () => {
          const { snap, fromCache, serverError } = await readDocWithCacheFallback(
            docRef,
            'Hết thời gian tải cấu hình thi đua từ Firestore.',
            Boolean(options?.force)
          );

          if (snap && snap.exists()) {
            const remoteCfg = snap.data() as AcademicEmulationConfig;
            const parsed: AcademicEmulationConfig = {
              ...fallbackCfg,
              ...remoteCfg,
              id: docId,
              schoolYear: normYear,
              lockedWeeks: Array.isArray(remoteCfg.lockedWeeks)
                ? Array.from(new Set(remoteCfg.lockedWeeks.map(w => Number(w)).filter(w => !isNaN(w))))
                : []
            };
            await idbCacheSet(idbKey, parsed);
            if (!fromCache && !serverError) {
              return parsed;
            }
            if (serverError) {
              reportFirestoreError(serverError, `academic:config:${docId}`);
            }
            return parsed;
          }

          if (serverError) {
            const idbCfg = await idbCacheGet<AcademicEmulationConfig>(idbKey);
            if (idbCfg) {
              reportFirestoreError(serverError, `academic:config:${docId}`);
              return idbCfg;
            }
            throw serverError;
          }
          return fallbackCfg;
        },
        {
          fallback: async () => (await idbCacheGet<AcademicEmulationConfig>(idbKey)) || fallbackCfg,
          force: options?.force,
          forceManual: options?.force
        }
      );
    } catch (e) {
      reportFirestoreError(e, `academic:config:${docId}`);
      logStructuredFirestoreError(e, OperationType.GET, `${COLLECTIONS.CONFIG}/${docId}`);
      return (await idbCacheGet<AcademicEmulationConfig>(idbKey)) || fallbackCfg;
    }
  },

  /**
   * Persist emulation config (including lockedWeeks) to Firestore with real server confirmation.
   */
  async saveConfig(
    config: AcademicEmulationConfig,
    editor?: AcademicEmulationEditorInfo
  ): Promise<AcademicEmulationConfig> {
    assertBrowserOnline();
    const normYear = normalizeAcademicYear(config.schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CONFIG, docId);

    const updatedCfg: AcademicEmulationConfig = {
      ...config,
      id: docId,
      schoolYear: normYear,
      lockedWeeks: Array.isArray(config.lockedWeeks)
        ? Array.from(new Set(config.lockedWeeks.map(w => Number(w)).filter(w => !isNaN(w))))
        : [],
      updatedAt: new Date().toISOString(),
      ...(editor?.username || editor?.email ? { updatedBy: editor.username || editor.email } : {}),
      ...(editor?.fullName ? { updatedByName: editor.fullName } : {})
    };

    try {
      await withStrictTimeout(
        setDoc(docRef, stripUndefinedFields(updatedCfg), { merge: true }),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Hết thời gian chờ lưu cấu hình thi đua lên Firestore.'
      );
      await confirmDocumentOnServer(COLLECTIONS.CONFIG, docId, updatedCfg.updatedAt);
      reportFirestoreSuccess();
      await idbCacheSet(getAcademicIdbKeys(normYear).config, updatedCfg);
      setCachedFirestoreValue(`academic:config:${docId}`, updatedCfg, ACADEMIC_CONFIG_TTL_MS);
      return updatedCfg;
    } catch (e) {
      reportFirestoreError(e, `academic:saveConfig:${docId}`);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.CONFIG}/${docId}`);
      throw e;
    }
  },

  /**
   * Read Academic Classification Configuration directly from its dedicated Firestore collection
   * (`academic_classification_config`), with cache + IndexedDB fallback on quota/offline.
   */
  async getClassificationConfig(
    schoolYear: string = '2026–2027',
    options?: { force?: boolean }
  ): Promise<AcademicClassificationConfig> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId);
    const idbKey = getAcademicIdbKeys(normYear).classificationConfig;
    const initialCfg: AcademicClassificationConfig = {
      id: docId,
      schoolYear: normYear,
      tiers: createDefaultAcademicClassificationTiers()
    };

    try {
      return await cachedFirestoreFetch<AcademicClassificationConfig>(
        `academic:classification_config:${docId}`,
        ACADEMIC_CONFIG_TTL_MS,
        async () => {
          const { snap, fromCache, serverError } = await readDocWithCacheFallback(
            docRef,
            'Hết thời gian tải cấu hình xếp loại học tập từ Firestore.',
            Boolean(options?.force)
          );
          const confirmedFromServer = !fromCache && !serverError;

          if (snap && snap.exists()) {
            const raw = snap.data() as Record<string, any>;
            const parsed: AcademicClassificationConfig = {
              id: docId,
              schoolYear: normYear,
              tiers: normalizeAcademicClassificationTiers(raw.tiers),
              updatedAt: raw.updatedAt,
              updatedBy: raw.updatedBy,
              updatedByName: raw.updatedByName,
              updatedByUid: raw.updatedByUid
            };
            await idbCacheSet(idbKey, parsed);
            if (serverError) {
              reportFirestoreError(serverError, `academic:classification_config:${docId}`);
            }
            return parsed;
          }

          if (serverError) {
            const idbCfg = await idbCacheGet<AcademicClassificationConfig>(idbKey);
            if (idbCfg) {
              reportFirestoreError(serverError, `academic:classification_config:${docId}`);
              return idbCfg;
            }
            throw serverError;
          }

          // First-time bootstrap: persist initial standard tiers to Firestore only if confirmed absent on server
          if (confirmedFromServer) {
            const seedDoc: AcademicClassificationConfig = {
              ...initialCfg,
              updatedAt: new Date().toISOString()
            };
            try {
              await withStrictTimeout(
                setDoc(docRef, stripUndefinedFields(seedDoc), { merge: true }),
                FIRESTORE_WRITE_TIMEOUT_MS,
                'Hết thời gian khởi tạo cấu hình xếp loại học tập.'
              );
              await idbCacheSet(idbKey, seedDoc);
              reportFirestoreSuccess();
              return seedDoc;
            } catch {
              // Non-fatal if offline or read-only user; still return standard tiers
            }
          }

          return initialCfg;
        },
        {
          fallback: async () => (await idbCacheGet<AcademicClassificationConfig>(idbKey)) || initialCfg,
          force: options?.force,
          forceManual: options?.force
        }
      );
    } catch (e) {
      reportFirestoreError(e, `academic:classification_config:${docId}`);
      logStructuredFirestoreError(e, OperationType.GET, `${COLLECTIONS.CLASSIFICATION_CONFIG}/${docId}`);
      return (await idbCacheGet<AcademicClassificationConfig>(idbKey)) || initialCfg;
    }
  },

  /**
   * Persist Academic Classification Configuration to its dedicated Firestore collection
   * (`academic_classification_config`) with strict validation and server confirmation.
   */
  async saveClassificationConfig(
    config: AcademicClassificationConfig,
    editor?: AcademicEmulationEditorInfo
  ): Promise<AcademicClassificationConfig> {
    assertBrowserOnline();

    const validation = validateAcademicClassificationTiers(config.tiers);
    if (!validation.valid) {
      throw new Error(validation.errors[0] || 'Cấu hình xếp loại không hợp lệ.');
    }

    const normYear = normalizeAcademicYear(config.schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId);
    const now = new Date().toISOString();

    const normalizedTiers = normalizeAcademicClassificationTiers(config.tiers).map(t => ({
      id: t.id,
      minScore: Number(t.minScore),
      maxScore: t.maxScore === null ? null : Number(t.maxScore),
      label: String(t.label).trim().slice(0, 60),
      color: t.color || inferClassificationColor(t.label)
    }));

    const payload: AcademicClassificationConfig = {
      id: docId,
      schoolYear: normYear,
      tiers: normalizedTiers,
      updatedAt: now,
      ...(editor?.username || editor?.email ? { updatedBy: editor.username || editor.email } : {}),
      ...(editor?.fullName ? { updatedByName: editor.fullName } : {}),
      ...(editor?.uid || auth.currentUser?.uid ? { updatedByUid: editor?.uid || auth.currentUser?.uid } : {})
    };

    try {
      await withStrictTimeout(
        setDoc(docRef, stripUndefinedFields(payload)),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Hết thời gian chờ lưu cấu hình xếp loại học tập lên Firestore.'
      );
      await confirmDocumentOnServer(COLLECTIONS.CLASSIFICATION_CONFIG, docId, payload.updatedAt);
      reportFirestoreSuccess();
      await idbCacheSet(getAcademicIdbKeys(normYear).classificationConfig, payload);
      setCachedFirestoreValue(`academic:classification_config:${docId}`, payload, ACADEMIC_CONFIG_TTL_MS);
      return payload;
    } catch (e) {
      reportFirestoreError(e, `academic:saveClassificationConfig:${docId}`);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.CLASSIFICATION_CONFIG}/${docId}`);
      throw e;
    }
  },

  /**
   * Recalculate and persist ONLY the `classification` field (plus audit metadata) for already-saved
   * records in the specified weeks.
   */
  async reclassifyRecordsForWeeks(params: {
    schoolYear: string;
    weekNumbers: number[];
    classificationConfig: AcademicClassificationConfig;
    editor?: AcademicEmulationEditorInfo;
  }): Promise<{
    updatedRecords: ClassAcademicEmulationRecord[];
    updatedCount: number;
    weekNumbers: number[];
  }> {
    assertBrowserOnline();

    const { schoolYear, weekNumbers, classificationConfig, editor } = params;
    const normYear = normalizeAcademicYear(schoolYear);
    const targetWeeksSet = new Set(
      (weekNumbers || []).map(w => Number(w)).filter(w => Number.isFinite(w) && w > 0)
    );

    if (targetWeeksSet.size === 0) {
      return { updatedRecords: [], updatedCount: 0, weekNumbers: [] };
    }

    const allYearRecords = await this.getRecords(normYear, 0, { force: true });
    const matched = allYearRecords.filter(r => targetWeeksSet.has(Number(r.weekNumber)));

    if (matched.length === 0) {
      return {
        updatedRecords: [],
        updatedCount: 0,
        weekNumbers: Array.from(targetWeeksSet).sort((a, b) => a - b)
      };
    }

    const now = new Date().toISOString();
    const updatedBy = editor?.username || editor?.email || editor?.uid || '';
    const updatedByName = editor?.fullName || editor?.username || '';

    const toUpdate: ClassAcademicEmulationRecord[] = [];
    for (const rec of matched) {
      const score =
        rec.totalScore !== undefined && rec.totalScore !== null && Number.isFinite(Number(rec.totalScore))
          ? Number(rec.totalScore)
          : (Number(rec.bonusPoints) || 0) - (Number(rec.deductionPoints) || 0);
      const nextClassification = classifyAcademicScore(score, classificationConfig);
      if (rec.classification !== nextClassification) {
        toUpdate.push({
          ...rec,
          classification: nextClassification,
          classificationUpdatedAt: now,
          ...(updatedBy ? { classificationUpdatedBy: updatedBy } : {}),
          ...(updatedByName ? { classificationUpdatedByName: updatedByName } : {})
        });
      }
    }

    if (toUpdate.length === 0) {
      return {
        updatedRecords: [],
        updatedCount: 0,
        weekNumbers: Array.from(targetWeeksSet).sort((a, b) => a - b)
      };
    }

    try {
      for (let i = 0; i < toUpdate.length; i += FIRESTORE_BATCH_LIMIT) {
        const chunk = toUpdate.slice(i, i + FIRESTORE_BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const item of chunk) {
          const ref = doc(db, COLLECTIONS.RECORDS, item.id);
          batch.set(
            ref,
            stripUndefinedFields({
              classification: item.classification,
              classificationUpdatedAt: now,
              ...(updatedBy ? { classificationUpdatedBy: updatedBy } : {}),
              ...(updatedByName ? { classificationUpdatedByName: updatedByName } : {})
            }),
            { merge: true }
          );
        }

        await withStrictTimeout(
          batch.commit(),
          FIRESTORE_WRITE_TIMEOUT_MS,
          'Hết thời gian chờ cập nhật xếp loại lên Firestore.'
        );

        const verifyItem = chunk[chunk.length - 1];
        await confirmDocumentOnServer(COLLECTIONS.RECORDS, verifyItem.id, now, 'classificationUpdatedAt');
      }

      await mergeRecordsIntoIdb(normYear, toUpdate);
      reportFirestoreSuccess();
      invalidateFirestoreCache(`academic:records:${normYear}:w0`);
      targetWeeksSet.forEach(w => invalidateFirestoreCache(`academic:records:${normYear}:w${w}`));

      return {
        updatedRecords: toUpdate,
        updatedCount: toUpdate.length,
        weekNumbers: Array.from(targetWeeksSet).sort((a, b) => a - b)
      };
    } catch (e) {
      reportFirestoreError(e, `academic:reclassifyRecords:${normYear}`);
      logStructuredFirestoreError(e, OperationType.WRITE, COLLECTIONS.RECORDS);
      throw e;
    }
  },

  /**
   * Returns last fetch provenance metadata for a given year/week scope.
   */
  getLastRecordsStatus(schoolYear: string, weekNumber: number = 0) {
    const normYear = normalizeAcademicYear(schoolYear);
    return (
      lastAcademicRecordsMeta.get(`academic:records:${normYear}:w${Number(weekNumber)}`) || {
        source: 'live' as AcademicLoadSource,
        isQuotaExceeded: false
      }
    );
  },

  /**
   * Read emulation records with explicit provenance metadata (`live` | `memory_cache` | `firestore_cache` | `idb_cache` | `error_empty`).
   * Never bypasses Firestore persistent cache or IndexedDB mirror when quota is exceeded or offline.
   */
  async getRecordsWithStatus(
    schoolYear: string,
    weekNumber: number,
    options?: { force?: boolean }
  ): Promise<AcademicRecordsFetchResult> {
    const normYear = normalizeAcademicYear(schoolYear);
    const enDashYear = normYear.replace('-', '–');
    const colRef = collection(db, COLLECTIONS.RECORDS);
    const cacheKey = `academic:records:${normYear}:w${Number(weekNumber)}`;
    const yearCacheKey = `academic:records:${normYear}:w0`;

    // Optimization: if requesting a single week (not force) and full-year cache is fresh in memory, slice in 0 reads
    if (!options?.force && weekNumber > 0) {
      const freshYearList = getCachedFirestoreValue<ClassAcademicEmulationRecord[]>(yearCacheKey, false);
      if (freshYearList) {
        const sliced = freshYearList.filter(
          r => normalizeAcademicYear(r.schoolYear) === normYear && Number(r.weekNumber) === Number(weekNumber)
        );
        const yearMeta = lastAcademicRecordsMeta.get(yearCacheKey);
        const meta = {
          source: yearMeta?.source || ('memory_cache' as AcademicLoadSource),
          isQuotaExceeded: Boolean(yearMeta?.isQuotaExceeded),
          errorDetail: yearMeta?.errorDetail
        };
        lastAcademicRecordsMeta.set(cacheKey, meta);
        return { records: sliced, ...meta };
      }
    }

    let resolvedSource: AcademicLoadSource = 'live';
    let resolvedQuotaExceeded = false;
    let resolvedErrorDetail: AcademicEmulationErrorDetail | undefined;

    const filterYearAndWeek = (rawList: ClassAcademicEmulationRecord[]) => {
      const filtered = rawList.filter(r => {
        const rYear = normalizeAcademicYear(r.schoolYear);
        return rYear === normYear && (weekNumber === 0 || Number(r.weekNumber) === Number(weekNumber));
      });
      return deduplicateRecords(filtered);
    };

    const readIdbFiltered = async (): Promise<ClassAcademicEmulationRecord[]> => {
      const idbAll = await readRecordsFromIdb(normYear);
      return filterYearAndWeek(idbAll);
    };

    try {
      const records = await cachedFirestoreFetch<ClassAcademicEmulationRecord[]>(
        cacheKey,
        ACADEMIC_RECORDS_TTL_MS,
        async () => {
          const targetQuery =
            weekNumber > 0
              ? query(colRef, where('weekNumber', '==', Number(weekNumber)))
              : query(colRef, where('schoolYear', 'in', Array.from(new Set([normYear, enDashYear]))));

          const { snap, fromCache, serverError } = await readQueryWithCacheFallback(
            targetQuery,
            'Hết thời gian tải dữ liệu thi đua từ máy chủ Firestore.',
            Boolean(options?.force)
          );

          if (snap && !snap.empty) {
            const rawList = snap.docs.map((d: any) => normalizeRemoteRecord(d.id, d.data()));
            const deduped = filterYearAndWeek(rawList);
            if (deduped.length > 0) {
              await mergeRecordsIntoIdb(normYear, deduped);
            }
            if (!fromCache && !serverError) {
              resolvedSource = 'live';
              resolvedQuotaExceeded = false;
              resolvedErrorDetail = undefined;
              return deduped;
            }
            // Came from Firestore persistent cache while server failed / circuit breaker active
            if (serverError) {
              reportFirestoreError(serverError, cacheKey);
              resolvedErrorDetail = classifyAcademicFirestoreError(serverError);
              resolvedQuotaExceeded = isQuotaExceededError(serverError);
            }
            resolvedSource = 'firestore_cache';
            // Also merge with IDB in case IDB holds extra weeks/records not yet evicted
            const idbRecords = await readIdbFiltered();
            return deduplicateRecords([...idbRecords, ...deduped]);
          }

          if (serverError) {
            reportFirestoreError(serverError, cacheKey);
            resolvedErrorDetail = classifyAcademicFirestoreError(serverError);
            resolvedQuotaExceeded = isQuotaExceededError(serverError);
            const idbRecords = await readIdbFiltered();
            if (idbRecords.length > 0) {
              resolvedSource = 'idb_cache';
              return idbRecords;
            }
            // Throw so cachedFirestoreFetch does not treat error_empty as a valid live 0-doc cache!
            throw serverError;
          }

          // Server succeeded cleanly with 0 documents
          resolvedSource = 'live';
          resolvedQuotaExceeded = false;
          resolvedErrorDetail = undefined;
          return [];
        },
        {
          force: options?.force,
          forceManual: options?.force,
          onResolvedMeta: meta => {
            if (meta.source === 'memory_cache') {
              const prev = lastAcademicRecordsMeta.get(cacheKey);
              resolvedSource = prev?.source === 'firestore_cache' || prev?.source === 'idb_cache'
                ? prev.source
                : 'memory_cache';
              resolvedQuotaExceeded = meta.isQuotaExceeded || Boolean(prev?.isQuotaExceeded);
              resolvedErrorDetail = prev?.errorDetail;
            }
          }
        }
      );

      lastAcademicRecordsMeta.set(cacheKey, {
        source: resolvedSource,
        isQuotaExceeded: resolvedQuotaExceeded,
        errorDetail: resolvedErrorDetail
      });
      return {
        records,
        source: resolvedSource,
        isQuotaExceeded: resolvedQuotaExceeded,
        errorDetail: resolvedErrorDetail
      };
    } catch (e) {
      reportFirestoreError(e, cacheKey);
      logStructuredFirestoreError(e, OperationType.LIST, COLLECTIONS.RECORDS);
      const errDetail = classifyAcademicFirestoreError(e);
      const idbRecords = await readIdbFiltered();
      if (idbRecords.length > 0) {
        const meta = {
          source: 'idb_cache' as AcademicLoadSource,
          isQuotaExceeded: isQuotaExceededError(e) || errDetail.isQuotaExceeded,
          errorDetail: errDetail
        };
        lastAcademicRecordsMeta.set(cacheKey, meta);
        return { records: idbRecords, ...meta };
      }
      const meta = {
        source: 'error_empty' as AcademicLoadSource,
        isQuotaExceeded: isQuotaExceededError(e) || errDetail.isQuotaExceeded,
        errorDetail: errDetail
      };
      lastAcademicRecordsMeta.set(cacheKey, meta);
      return { records: [], ...meta };
    }
  },

  /**
   * Read emulation records directly from Firestore with TTL caching, Firestore persistent cache
   * fallback, and IndexedDB mirror fallback.
   */
  async getRecords(
    schoolYear: string,
    weekNumber: number,
    options?: { force?: boolean }
  ): Promise<ClassAcademicEmulationRecord[]> {
    const res = await this.getRecordsWithStatus(schoolYear, weekNumber, options);
    return res.records;
  },

  /**
   * Load records for a week WITHOUT writing default zeros to Firestore,
   * returning exact provenance status so the UI never confuses a quota/network failure with empty data.
   */
  async loadWeekRecordsWithStatus(
    classes: ClassInfo[],
    schoolYear: string,
    weekNumber: number,
    config: AcademicEmulationConfig,
    classificationConfig?: AcademicClassificationConfig | null,
    options?: { force?: boolean }
  ): Promise<{
    records: ClassAcademicEmulationRecord[];
    persistedIds: Set<string>;
    latestSavedAt: string | null;
    latestSavedBy: string | null;
    source: AcademicLoadSource;
    isQuotaExceeded: boolean;
    errorDetail?: AcademicEmulationErrorDetail;
  }> {
    const fetchResult = await this.getRecordsWithStatus(schoolYear, weekNumber, options);
    const existing = fetchResult.records;
    const normYear = normalizeAcademicYear(schoolYear);
    const isWeekLocked = Array.isArray(config.lockedWeeks)
      ? config.lockedWeeks.map(Number).includes(Number(weekNumber))
      : false;
    const persistedIds = new Set<string>();
    const results: ClassAcademicEmulationRecord[] = [];
    let latestSavedAt: string | null = null;
    let latestSavedBy: string | null = null;

    for (const cls of classes) {
      const canonicalId = buildEmulationRecordId(normYear, weekNumber, cls.id);
      const found =
        existing.find(r => r.id === canonicalId) ||
        existing.find(r => r.classId === cls.id) ||
        existing.find(r => r.className?.trim().toLowerCase() === cls.name?.trim().toLowerCase());

      if (found) {
        persistedIds.add(cls.id);
        const normalized = computeEmulationRecord(
          {
            ...found,
            id: canonicalId,
            classId: cls.id,
            className: cls.name,
            schoolYear: normYear,
            weekNumber: Number(weekNumber)
          },
          config,
          undefined,
          {
            preserveUpdatedAt: true,
            classificationConfig,
            preserveClassification: isWeekLocked && Boolean(found.classification && String(found.classification).trim())
          }
        );
        if (normalized.updatedAt) {
          if (!latestSavedAt || Date.parse(normalized.updatedAt) > Date.parse(latestSavedAt)) {
            latestSavedAt = normalized.updatedAt;
            latestSavedBy = normalized.updatedByName || normalized.updatedBy || null;
          }
        }
        results.push(normalized);
      } else {
        const template: ClassAcademicEmulationRecord = computeEmulationRecord(
          {
            id: canonicalId,
            schoolYear: normYear,
            weekNumber: Number(weekNumber),
            monthNumber: getMonthForSchoolWeek(weekNumber, normYear),
            classId: cls.id,
            className: cls.name,
            goodLessons: 0,
            fairLessons: 0,
            avgLessons: 0,
            weakLessons: 0,
            goodDays: 0,
            goodWeeks: 0,
            goodMarks: 0,
            badMarks: 0,
            disorderlyStudents: 0,
            movementBonusPoints: 0,
            updatedAt: ''
          },
          config,
          undefined,
          { preserveUpdatedAt: true, classificationConfig }
        );
        results.push(template);
      }
    }

    return {
      records: results,
      persistedIds,
      latestSavedAt,
      latestSavedBy,
      source: fetchResult.source,
      isQuotaExceeded: fetchResult.isQuotaExceeded,
      errorDetail: fetchResult.errorDetail
    };
  },

  /**
   * Load records for a week WITHOUT writing default zeros to Firestore.
   * Existing server/cache documents are restored verbatim; classes without a saved record yet
   * are rendered in memory with 0s until the user edits or saves.
   */
  async loadWeekRecords(
    classes: ClassInfo[],
    schoolYear: string,
    weekNumber: number,
    config: AcademicEmulationConfig,
    classificationConfig?: AcademicClassificationConfig | null
  ): Promise<{ records: ClassAcademicEmulationRecord[]; persistedIds: Set<string>; latestSavedAt: string | null; latestSavedBy: string | null }> {
    const res = await this.loadWeekRecordsWithStatus(
      classes,
      schoolYear,
      weekNumber,
      config,
      classificationConfig
    );
    return {
      records: res.records,
      persistedIds: res.persistedIds,
      latestSavedAt: res.latestSavedAt,
      latestSavedBy: res.latestSavedBy
    };
  },

  /**
   * Backward-compatible read-only wrapper (never wipes server data with zeros).
   */
  async initializeWeekRecords(
    classes: ClassInfo[],
    schoolYear: string,
    weekNumber: number,
    config: AcademicEmulationConfig,
    classificationConfig?: AcademicClassificationConfig | null
  ): Promise<ClassAcademicEmulationRecord[]> {
    const { records } = await this.loadWeekRecords(classes, schoolYear, weekNumber, config, classificationConfig);
    return records;
  },

  /**
   * Save a single class record to Firestore with real confirmation.
   */
  async saveRecord(
    record: ClassAcademicEmulationRecord,
    config: AcademicEmulationConfig,
    editor?: AcademicEmulationEditorInfo,
    classificationConfig?: AcademicClassificationConfig | null
  ): Promise<ClassAcademicEmulationRecord> {
    assertBrowserOnline();
    const payload = computeEmulationRecord(record, config, editor, { classificationConfig });
    const docRef = doc(db, COLLECTIONS.RECORDS, payload.id);

    try {
      await withStrictTimeout(
        setDoc(docRef, stripUndefinedFields(payload), { merge: true }),
        FIRESTORE_WRITE_TIMEOUT_MS,
        `Hết thời gian chờ lưu dữ liệu lớp ${payload.className}.`
      );
      await confirmDocumentOnServer(COLLECTIONS.RECORDS, payload.id, payload.updatedAt);
      await mergeRecordsIntoIdb(payload.schoolYear, [payload]);
      reportFirestoreSuccess();
      invalidateFirestoreCache(`academic:records:${payload.schoolYear}:w${payload.weekNumber}`);
      invalidateFirestoreCache(`academic:records:${payload.schoolYear}:w0`);
      return payload;
    } catch (e) {
      reportFirestoreError(e, `academic:saveRecord:${payload.id}`);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.RECORDS}/${payload.id}`);
      throw e;
    }
  },

  /**
   * Save multiple (or all) class records of a week to Firestore using chunked writeBatch.
   * Only reports success after Firestore confirms the write.
   * Reports exact savedCount, failedCount, and per-class failures.
   */
  async saveWeekRecordsBatch(
    records: ClassAcademicEmulationRecord[],
    config: AcademicEmulationConfig,
    editor?: AcademicEmulationEditorInfo,
    classificationConfig?: AcademicClassificationConfig | null
  ): Promise<AcademicEmulationBatchSaveResult> {
    const savedAt = new Date().toISOString();

    if (!records || records.length === 0) {
      return {
        savedRecords: [],
        savedCount: 0,
        failedCount: 0,
        failures: [],
        savedAt
      };
    }

    const prepared = records.map(rec =>
      computeEmulationRecord(rec, config, editor, { timestamp: savedAt, classificationConfig })
    );

    // Check online status before writing so we never return false success while offline
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineDetail = classifyAcademicFirestoreError({ code: 'offline' });
      return {
        savedRecords: [],
        savedCount: 0,
        failedCount: prepared.length,
        failures: prepared.map(r => ({
          classId: r.classId,
          className: r.className,
          recordId: r.id,
          reason: offlineDetail.message,
          code: offlineDetail.code
        })),
        savedAt,
        errorSummary: offlineDetail.message
      };
    }

    const savedRecords: ClassAcademicEmulationRecord[] = [];
    const failures: AcademicEmulationSaveFailure[] = [];

    for (let i = 0; i < prepared.length; i += FIRESTORE_BATCH_LIMIT) {
      const chunk = prepared.slice(i, i + FIRESTORE_BATCH_LIMIT);
      try {
        const batch = writeBatch(db);
        for (const item of chunk) {
          const ref = doc(db, COLLECTIONS.RECORDS, item.id);
          batch.set(ref, stripUndefinedFields(item), { merge: true });
        }

        await withStrictTimeout(
          batch.commit(),
          FIRESTORE_WRITE_TIMEOUT_MS,
          'Hết thời gian chờ ghi hàng loạt lên Firestore.'
        );

        // Confirm persistence on the actual Firestore server
        const verifyItem = chunk[chunk.length - 1];
        await confirmDocumentOnServer(COLLECTIONS.RECORDS, verifyItem.id, verifyItem.updatedAt);

        savedRecords.push(...chunk);
        reportFirestoreSuccess();
      } catch (batchErr) {
        reportFirestoreError(batchErr);
        logStructuredFirestoreError(batchErr, OperationType.WRITE, COLLECTIONS.RECORDS);
        const errDetail = classifyAcademicFirestoreError(batchErr);

        // For fatal transport/permission/quota errors, fail fast without hammering Firestore
        if (
          errDetail.isOffline ||
          errDetail.isPermissionDenied ||
          errDetail.isQuotaExceeded ||
          errDetail.isTimeout
        ) {
          for (const item of chunk) {
            failures.push({
              classId: item.classId,
              className: item.className,
              recordId: item.id,
              reason: errDetail.message,
              code: errDetail.code
            });
          }
          // Skip remaining chunks too if fatal transport/permission/quota error
          const remaining = prepared.slice(i + FIRESTORE_BATCH_LIMIT);
          for (const item of remaining) {
            failures.push({
              classId: item.classId,
              className: item.className,
              recordId: item.id,
              reason: errDetail.message,
              code: errDetail.code
            });
          }
          return {
            savedRecords,
            savedCount: savedRecords.length,
            failedCount: failures.length,
            failures,
            savedAt,
            errorSummary: errDetail.message
          };
        }

        // Otherwise isolate per-class errors cleanly
        for (const item of chunk) {
          try {
            const ref = doc(db, COLLECTIONS.RECORDS, item.id);
            await withStrictTimeout(
              setDoc(ref, stripUndefinedFields(item), { merge: true }),
              FIRESTORE_WRITE_TIMEOUT_MS,
              `Hết thời gian chờ lưu lớp ${item.className}.`
            );
            await confirmDocumentOnServer(COLLECTIONS.RECORDS, item.id, item.updatedAt);
            savedRecords.push(item);
          } catch (singleErr) {
            logStructuredFirestoreError(
              singleErr,
              OperationType.WRITE,
              `${COLLECTIONS.RECORDS}/${item.id}`
            );
            const singleDetail = classifyAcademicFirestoreError(singleErr);
            failures.push({
              classId: item.classId,
              className: item.className,
              recordId: item.id,
              reason: singleDetail.message,
              code: singleDetail.code
            });
          }
        }
      }
    }

    if (savedRecords.length > 0) {
      const years = new Set<string>();
      const yearWeeks = new Set<string>();
      const byYear = new Map<string, ClassAcademicEmulationRecord[]>();
      savedRecords.forEach(r => {
        years.add(r.schoolYear);
        yearWeeks.add(`${r.schoolYear}:w${r.weekNumber}`);
        const arr = byYear.get(r.schoolYear) || [];
        arr.push(r);
        byYear.set(r.schoolYear, arr);
      });
      await Promise.all(
        Array.from(byYear.entries()).map(([yr, list]) => mergeRecordsIntoIdb(yr, list))
      );
      years.forEach(y => invalidateFirestoreCache(`academic:records:${y}:w0`));
      yearWeeks.forEach(yw => invalidateFirestoreCache(`academic:records:${yw}`));
    }

    return {
      savedRecords,
      savedCount: savedRecords.length,
      failedCount: failures.length,
      failures,
      savedAt,
      errorSummary: failures.length > 0 ? failures[0].reason : undefined
    };
  },

  calculateMonthlySummary(
    classes: ClassInfo[],
    allRecords: ClassAcademicEmulationRecord[],
    monthNumber: number,
    schoolYear: string,
    config: AcademicEmulationConfig,
    activeWeeks?: number[],
    classificationConfig?: AcademicClassificationConfig | null
  ): MonthlyEmulationSummary[] {
    const normYear = normalizeAcademicYear(schoolYear);
    const targetWeeks =
      activeWeeks && activeWeeks.length > 0
        ? activeWeeks
        : getWeeksForMonth(monthNumber, normYear);

    const summaries: MonthlyEmulationSummary[] = classes.map(cls => {
      const clsRecords = allRecords.filter(
        r => r.classId === cls.id && normalizeAcademicYear(r.schoolYear) === normYear
      );
      const weekRecords: Record<number, ClassAcademicEmulationRecord | undefined> = {};

      let sumScores = 0;
      let recordedCount = 0;
      const weekScores: { weekNumber: number; score: number; hasRecord: boolean }[] = [];

      let totalGoodLessons = 0;
      let totalFairLessons = 0;
      let totalAvgLessons = 0;
      let totalWeakLessons = 0;
      let totalGoodDays = 0;
      let totalGoodWeeks = 0;
      let totalGoodMarks = 0;
      let totalBadMarks = 0;
      let totalDisorderlyStudents = 0;
      let totalMovementBonusPoints = 0;
      let totalBonusPoints = 0;
      let totalDeductionPoints = 0;

      targetWeeks.forEach(w => {
        const found = clsRecords.find(r => Number(r.weekNumber) === Number(w));
        if (found) {
          weekRecords[w] = found;
          const score =
            typeof found.totalScore === 'number'
              ? found.totalScore
              : (found.bonusPoints || 0) - (found.deductionPoints || 0);
          weekScores.push({ weekNumber: w, score, hasRecord: true });
          sumScores += score;
          recordedCount++;

          totalGoodLessons += found.goodLessons || 0;
          totalFairLessons += found.fairLessons || 0;
          totalAvgLessons += found.avgLessons || 0;
          totalWeakLessons += found.weakLessons || 0;
          totalGoodDays += found.goodDays || 0;
          totalGoodWeeks += found.goodWeeks || 0;
          totalGoodMarks += found.goodMarks || 0;
          totalBadMarks += found.badMarks || 0;
          totalDisorderlyStudents += found.disorderlyStudents || 0;
          totalMovementBonusPoints += found.movementBonusPoints || 0;
          totalBonusPoints += found.bonusPoints || 0;
          totalDeductionPoints += found.deductionPoints || 0;
        } else {
          weekRecords[w] = undefined;
          weekScores.push({ weekNumber: w, score: 0, hasRecord: false });
        }
      });

      const divisor =
        recordedCount > 0 ? recordedCount : targetWeeks.length > 0 ? targetWeeks.length : 1;
      const effectiveTotal = recordedCount > 0 ? sumScores : 0;
      const averageScore = Math.round((effectiveTotal / divisor) * 10) / 10;

      const classification = classifyAcademicScore(averageScore, classificationConfig);

      return {
        classId: cls.id,
        className: cls.name,
        monthNumber,
        schoolYear: normYear,
        targetWeeks,
        weekRecords,
        weekScores,
        totalScore: effectiveTotal,
        weekCount: divisor,
        averageScore,
        classification,
        rank: 1,
        totalGoodLessons,
        totalFairLessons,
        totalAvgLessons,
        totalWeakLessons,
        totalGoodDays,
        totalGoodWeeks,
        totalGoodMarks,
        totalBadMarks,
        totalDisorderlyStudents,
        totalMovementBonusPoints,
        totalBonusPoints,
        totalDeductionPoints
      };
    });

    summaries.sort((a, b) => {
      if (b.averageScore !== a.averageScore) return b.averageScore - a.averageScore;
      return a.className.localeCompare(b.className, 'vi', { numeric: true });
    });

    summaries.forEach((s, idx, arr) => {
      if (idx > 0 && s.averageScore === arr[idx - 1].averageScore) {
        s.rank = arr[idx - 1].rank;
      } else {
        s.rank = idx + 1;
      }
    });

    return summaries;
  },

  /**
   * Read detailed movement bonus records for a school year (weekNumber = 0) or a specific week,
   * with full provenance status + Firestore persistent cache & IndexedDB mirror fallback.
   */
  async getMovementBonusesWithStatus(
    schoolYear: string,
    weekNumber: number = 0,
    options?: { force?: boolean }
  ): Promise<AcademicMovementsFetchResult> {
    const normYear = normalizeAcademicYear(schoolYear);
    const enDashYear = normYear.replace('-', '–');
    const colRef = collection(db, COLLECTIONS.MOVEMENT_BONUSES);
    const cacheKey = `academic:movement_bonuses:${normYear}:w${Number(weekNumber)}`;
    const yearCacheKey = `academic:movement_bonuses:${normYear}:w0`;

    if (!options?.force && weekNumber > 0) {
      const freshYear = getCachedFirestoreValue<AcademicMovementBonusRecord[]>(yearCacheKey, false);
      if (freshYear) {
        const sliced = freshYear.filter(
          item => item.schoolYear === normYear && Number(item.weekNumber) === Number(weekNumber)
        );
        const yearMeta = lastAcademicMovementsMeta.get(yearCacheKey);
        return {
          bonuses: sliced,
          source: yearMeta?.source || 'memory_cache',
          isQuotaExceeded: Boolean(yearMeta?.isQuotaExceeded),
          errorDetail: yearMeta?.errorDetail
        };
      }
    }

    let resolvedSource: AcademicLoadSource = 'live';
    let resolvedQuotaExceeded = false;
    let resolvedErrorDetail: AcademicEmulationErrorDetail | undefined;

    const filterBonuses = (list: AcademicMovementBonusRecord[]) =>
      list
        .filter(
          item =>
            normalizeAcademicYear(item.schoolYear) === normYear &&
            (weekNumber === 0 || Number(item.weekNumber) === Number(weekNumber))
        )
        .sort((a, b) => {
          const dateCmp = (b.recordedDate || '').localeCompare(a.recordedDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.createdAt || '').localeCompare(b.createdAt || '');
        });

    try {
      const bonuses = await cachedFirestoreFetch<AcademicMovementBonusRecord[]>(
        cacheKey,
        ACADEMIC_RECORDS_TTL_MS,
        async () => {
          const targetQuery =
            weekNumber > 0
              ? query(colRef, where('weekNumber', '==', Number(weekNumber)))
              : query(colRef, where('schoolYear', 'in', Array.from(new Set([normYear, enDashYear]))));

          const { snap, fromCache, serverError } = await readQueryWithCacheFallback(
            targetQuery,
            'Hết thời gian tải chi tiết điểm thưởng phong trào từ Firestore.',
            Boolean(options?.force)
          );

          if (snap && !snap.empty) {
            const items: AcademicMovementBonusRecord[] = snap.docs.map((d: any) => {
              const raw = d.data() as Record<string, any>;
              return {
                ...raw,
                id: raw.id || d.id,
                schoolYear: normalizeAcademicYear(raw.schoolYear),
                weekNumber: Number(raw.weekNumber) || 1,
                monthNumber: Number(raw.monthNumber) || getMonthForSchoolWeek(Number(raw.weekNumber) || 1, normYear),
                points: Math.max(0, Math.floor(Number(raw.points) || 0)),
                activityName: String(raw.activityName || '').trim(),
                achievementContent: String(raw.achievementContent || '').trim(),
                recordedDate: String(raw.recordedDate || '').trim(),
                recordedBy: String(raw.recordedBy || '').trim(),
                recordedByName: String(raw.recordedByName || raw.recordedBy || '').trim(),
                note: raw.note ? String(raw.note).trim() : '',
                createdAt: String(raw.createdAt || raw.updatedAt || ''),
                updatedAt: String(raw.updatedAt || raw.createdAt || '')
              } as AcademicMovementBonusRecord;
            });

            const filtered = filterBonuses(items);
            if (filtered.length > 0) {
              await mergeMovementsIntoIdb(normYear, filtered);
            }
            if (!fromCache && !serverError) {
              resolvedSource = 'live';
              resolvedQuotaExceeded = false;
              resolvedErrorDetail = undefined;
              return filtered;
            }
            if (serverError) {
              reportFirestoreError(serverError, cacheKey);
              resolvedErrorDetail = classifyAcademicFirestoreError(serverError);
              resolvedQuotaExceeded = isQuotaExceededError(serverError);
            }
            resolvedSource = 'firestore_cache';
            const idbItems = filterBonuses(await readMovementsFromIdb(normYear));
            const mergedMap = new Map<string, AcademicMovementBonusRecord>();
            [...idbItems, ...filtered].forEach(it => {
              if (it?.id) mergedMap.set(it.id, it);
            });
            return filterBonuses(Array.from(mergedMap.values()));
          }

          if (serverError) {
            reportFirestoreError(serverError, cacheKey);
            resolvedErrorDetail = classifyAcademicFirestoreError(serverError);
            resolvedQuotaExceeded = isQuotaExceededError(serverError);
            const idbItems = filterBonuses(await readMovementsFromIdb(normYear));
            if (idbItems.length > 0) {
              resolvedSource = 'idb_cache';
              return idbItems;
            }
            throw serverError;
          }

          resolvedSource = 'live';
          resolvedQuotaExceeded = false;
          resolvedErrorDetail = undefined;
          return [];
        },
        {
          force: options?.force,
          forceManual: options?.force,
          onResolvedMeta: meta => {
            if (meta.source === 'memory_cache') {
              const prev = lastAcademicMovementsMeta.get(cacheKey);
              resolvedSource = prev?.source === 'firestore_cache' || prev?.source === 'idb_cache'
                ? prev.source
                : 'memory_cache';
              resolvedQuotaExceeded = meta.isQuotaExceeded || Boolean(prev?.isQuotaExceeded);
              resolvedErrorDetail = prev?.errorDetail;
            }
          }
        }
      );

      lastAcademicMovementsMeta.set(cacheKey, {
        source: resolvedSource,
        isQuotaExceeded: resolvedQuotaExceeded,
        errorDetail: resolvedErrorDetail
      });
      return {
        bonuses,
        source: resolvedSource,
        isQuotaExceeded: resolvedQuotaExceeded,
        errorDetail: resolvedErrorDetail
      };
    } catch (e) {
      reportFirestoreError(e, cacheKey);
      logStructuredFirestoreError(e, OperationType.LIST, COLLECTIONS.MOVEMENT_BONUSES);
      const errDetail = classifyAcademicFirestoreError(e);
      const idbItems = filterBonuses(await readMovementsFromIdb(normYear));
      if (idbItems.length > 0) {
        const meta = {
          source: 'idb_cache' as AcademicLoadSource,
          isQuotaExceeded: isQuotaExceededError(e) || errDetail.isQuotaExceeded,
          errorDetail: errDetail
        };
        lastAcademicMovementsMeta.set(cacheKey, meta);
        return { bonuses: idbItems, ...meta };
      }
      const meta = {
        source: 'error_empty' as AcademicLoadSource,
        isQuotaExceeded: isQuotaExceededError(e) || errDetail.isQuotaExceeded,
        errorDetail: errDetail
      };
      lastAcademicMovementsMeta.set(cacheKey, meta);
      return { bonuses: [], ...meta };
    }
  },

  async getMovementBonuses(
    schoolYear: string,
    weekNumber: number = 0,
    options?: { force?: boolean }
  ): Promise<AcademicMovementBonusRecord[]> {
    const res = await this.getMovementBonusesWithStatus(schoolYear, weekNumber, options);
    return res.bonuses;
  },

  /**
   * Read audit logs for movement bonus edits of a class/week.
   */
  async getMovementBonusLogs(
    schoolYear: string,
    weekNumber: number,
    classId?: string
  ): Promise<AcademicMovementBonusLog[]> {
    const normYear = normalizeAcademicYear(schoolYear);
    const colRef = collection(db, COLLECTIONS.MOVEMENT_BONUS_LOGS);

    try {
      const targetQuery = query(colRef, where('weekNumber', '==', Number(weekNumber)));
      const { snap } = await readQueryWithCacheFallback(
        targetQuery,
        'Hết thời gian tải lịch sử điểm thưởng phong trào.'
      );
      if (!snap) return [];

      const logs = snap.docs
        .map((d: any) => {
          const raw = d.data() as Record<string, any>;
          return {
            ...raw,
            id: raw.id || d.id,
            schoolYear: normalizeAcademicYear(raw.schoolYear),
            weekNumber: Number(raw.weekNumber) || 1
          } as AcademicMovementBonusLog;
        })
        .filter(
          (l: AcademicMovementBonusLog) =>
            l.schoolYear === normYear &&
            Number(l.weekNumber) === Number(weekNumber) &&
            (!classId || l.classId === classId)
        );

      logs.sort((a: AcademicMovementBonusLog, b: AcademicMovementBonusLog) =>
        (b.timestamp || '').localeCompare(a.timestamp || '')
      );
      return logs;
    } catch (e) {
      reportFirestoreError(e, 'academic:getMovementBonusLogs');
      logStructuredFirestoreError(e, OperationType.LIST, COLLECTIONS.MOVEMENT_BONUS_LOGS);
      return [];
    }
  },

  /**
   * Create or update a movement bonus entry and atomically sync the class's weekly
   * `movementBonusPoints` (and derived `bonusPoints`, `totalScore`, `classification`)
   * without touching any other score component or double-counting.
   */
  async saveMovementBonusAndSyncClassRecord(params: {
    baseClassRecord: ClassAcademicEmulationRecord;
    existingClassBonuses: AcademicMovementBonusRecord[];
    input: AcademicMovementBonusInput;
    config: AcademicEmulationConfig;
    classificationConfig?: AcademicClassificationConfig | null;
    editor?: AcademicEmulationEditorInfo;
    preserveLegacyPoints?: number;
  }): Promise<{
    savedBonus: AcademicMovementBonusRecord;
    preservedLegacyBonus?: AcademicMovementBonusRecord;
    updatedClassRecord: ClassAcademicEmulationRecord;
    updatedClassBonuses: AcademicMovementBonusRecord[];
    log: AcademicMovementBonusLog;
  }> {
    assertBrowserOnline();

    const { baseClassRecord, existingClassBonuses, input, config, classificationConfig, editor, preserveLegacyPoints } = params;
    const normYear = normalizeAcademicYear(baseClassRecord.schoolYear);
    const weekNumber = Number(baseClassRecord.weekNumber) || 1;
    const monthNumber = getMonthForSchoolWeek(weekNumber, normYear);

    const activityName = String(input.activityName || '').trim().slice(0, 200);
    const achievementContent = String(input.achievementContent || '').trim().slice(0, 600);
    const points = Math.max(0, Math.min(1000, Math.floor(Number(input.points) || 0)));
    const recordedDate = String(input.recordedDate || '').trim();
    const note = String(input.note || '').trim().slice(0, 500);

    if (!activityName) throw new Error('Vui lòng nhập tên phong trào hoặc hoạt động.');
    if (!achievementContent) throw new Error('Vui lòng nhập nội dung thành tích được thưởng.');
    if (points <= 0) throw new Error('Số điểm thưởng phải là số nguyên lớn hơn 0.');
    if (!recordedDate) throw new Error('Vui lòng chọn ngày tổ chức hoặc ngày ghi nhận.');

    const now = new Date().toISOString();
    const performerId = editor?.username || editor?.email || editor?.uid || 'manager';
    const performerName = String(
      input.recordedByName?.trim() || editor?.fullName || editor?.username || 'Cán bộ quản lý'
    ).slice(0, 150);
    const performerUid = editor?.uid || auth.currentUser?.uid || '';

    const existingTarget = input.id
      ? existingClassBonuses.find(b => b.id === input.id)
      : undefined;
    const isEdit = Boolean(existingTarget);

    const yearKey = normYear.replace(/[^a-zA-Z0-9]/g, '_');
    const bonusId =
      existingTarget?.id ||
      `${yearKey}_w${weekNumber}_${baseClassRecord.classId}_mb_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 7)}`;

    const savedBonus: AcademicMovementBonusRecord = {
      id: bonusId,
      schoolYear: normYear,
      weekNumber,
      monthNumber,
      classId: baseClassRecord.classId,
      className: baseClassRecord.className,
      activityName,
      achievementContent,
      points,
      recordedDate,
      recordedBy: existingTarget?.recordedBy || performerId,
      recordedByName: performerName,
      recordedByUid: existingTarget?.recordedByUid || performerUid || undefined,
      note,
      isLegacyPreserved: false,
      createdAt: existingTarget?.createdAt || now,
      createdBy: existingTarget?.createdBy || performerId,
      createdByName: existingTarget?.createdByName || editor?.fullName || performerName,
      createdByUid: existingTarget?.createdByUid || performerUid || undefined,
      updatedAt: now,
      updatedBy: performerId,
      updatedByName: editor?.fullName || performerName,
      updatedByUid: performerUid || undefined
    };

    const nextList: AcademicMovementBonusRecord[] = isEdit
      ? existingClassBonuses.map(b => (b.id === bonusId ? savedBonus : b))
      : [...existingClassBonuses, savedBonus];

    // Optional: preserve legacy un-itemized movement points as a distinct record so no prior data is lost
    let preservedLegacyBonus: AcademicMovementBonusRecord | undefined;
    const safeLegacy = Math.max(0, Math.floor(Number(preserveLegacyPoints) || 0));
    if (!isEdit && existingClassBonuses.length === 0 && safeLegacy > 0) {
      const legacyId = `${yearKey}_w${weekNumber}_${baseClassRecord.classId}_mb_legacy_${Date.now()}`;
      preservedLegacyBonus = {
        id: legacyId,
        schoolYear: normYear,
        weekNumber,
        monthNumber,
        classId: baseClassRecord.classId,
        className: baseClassRecord.className,
        activityName: 'Điểm thưởng phong trào đã ghi nhận trước đó',
        achievementContent: 'Bảo toàn điểm thưởng phong trào nhập trước khi bổ sung ghi chú chi tiết',
        points: safeLegacy,
        recordedDate,
        recordedBy: baseClassRecord.updatedBy || performerId,
        recordedByName: baseClassRecord.updatedByName || performerName,
        note: 'Có thể chỉnh sửa để cập nhật tên phong trào cụ thể',
        isLegacyPreserved: true,
        createdAt: baseClassRecord.updatedAt || now,
        createdBy: baseClassRecord.updatedBy || performerId,
        createdByName: baseClassRecord.updatedByName || performerName,
        updatedAt: now,
        updatedBy: performerId,
        updatedByName: editor?.fullName || performerName
      };
      nextList.unshift(preservedLegacyBonus);
    }

    nextList.sort((a, b) => {
      const dateCmp = (b.recordedDate || '').localeCompare(a.recordedDate || '');
      if (dateCmp !== 0) return dateCmp;
      return (a.createdAt || '').localeCompare(b.createdAt || '');
    });

    const previousTotal = Math.max(0, Math.floor(Number(baseClassRecord.movementBonusPoints) || 0));
    const newTotal = nextList.reduce(
      (sum, item) => sum + Math.max(0, Math.floor(Number(item.points) || 0)),
      0
    );

    const updatedClassRecord = computeEmulationRecord(
      {
        ...baseClassRecord,
        schoolYear: normYear,
        weekNumber,
        movementBonusPoints: newTotal,
        movementBonusCount: nextList.length
      },
      config,
      editor,
      { timestamp: now, classificationConfig }
    );

    const logId = `${yearKey}_w${weekNumber}_${baseClassRecord.classId}_log_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;

    const log: AcademicMovementBonusLog = {
      id: logId,
      bonusId,
      schoolYear: normYear,
      weekNumber,
      classId: baseClassRecord.classId,
      className: baseClassRecord.className,
      action: isEdit ? 'update' : 'create',
      activityName,
      previousPoints: isEdit ? existingTarget?.points : 0,
      newPoints: points,
      previousTotal,
      newTotal,
      summary: isEdit
        ? `Chỉnh sửa "${activityName}": +${existingTarget?.points || 0}đ → +${points}đ (Tổng phong trào tuần: +${newTotal}đ)`
        : `Thêm mới "${activityName}" (+${points}đ)${preservedLegacyBonus ? ` • Bảo toàn +${safeLegacy}đ trước đó` : ''} (Tổng phong trào tuần: +${newTotal}đ)`,
      performedBy: performerId,
      performedByName: editor?.fullName || performerName,
      performedByUid: performerUid || undefined,
      timestamp: now
    };

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, COLLECTIONS.MOVEMENT_BONUSES, savedBonus.id), stripUndefinedFields(savedBonus));
      if (preservedLegacyBonus) {
        batch.set(
          doc(db, COLLECTIONS.MOVEMENT_BONUSES, preservedLegacyBonus.id),
          stripUndefinedFields(preservedLegacyBonus)
        );
      }
      batch.set(
        doc(db, COLLECTIONS.RECORDS, updatedClassRecord.id),
        stripUndefinedFields(updatedClassRecord),
        { merge: true }
      );
      batch.set(doc(db, COLLECTIONS.MOVEMENT_BONUS_LOGS, log.id), stripUndefinedFields(log));

      await withStrictTimeout(
        batch.commit(),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Hết thời gian chờ lưu điểm thưởng phong trào lên Firestore.'
      );
      await confirmDocumentOnServer(COLLECTIONS.RECORDS, updatedClassRecord.id, updatedClassRecord.updatedAt);

      reportFirestoreSuccess();
      await mergeRecordsIntoIdb(normYear, [updatedClassRecord]);
      await mergeMovementsIntoIdb(
        normYear,
        preservedLegacyBonus ? [savedBonus, preservedLegacyBonus] : [savedBonus]
      );
      invalidateFirestoreCache(`academic:records:${normYear}:w${weekNumber}`);
      invalidateFirestoreCache(`academic:records:${normYear}:w0`);
      invalidateFirestoreCache(`academic:movement_bonuses:${normYear}:w${weekNumber}`);
      invalidateFirestoreCache(`academic:movement_bonuses:${normYear}:w0`);

      return {
        savedBonus,
        preservedLegacyBonus,
        updatedClassRecord,
        updatedClassBonuses: nextList,
        log
      };
    } catch (e) {
      reportFirestoreError(e, `academic:saveMovementBonus:${bonusId}`);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.MOVEMENT_BONUSES}/${bonusId}`);
      throw e;
    }
  },

  /**
   * Delete a movement bonus record and atomically recalculate the class's weekly
   * `movementBonusPoints` (and derived totals) on Firestore.
   */
  async deleteMovementBonusAndSyncClassRecord(params: {
    baseClassRecord: ClassAcademicEmulationRecord;
    existingClassBonuses: AcademicMovementBonusRecord[];
    bonusId: string;
    config: AcademicEmulationConfig;
    classificationConfig?: AcademicClassificationConfig | null;
    editor?: AcademicEmulationEditorInfo;
  }): Promise<{
    deletedBonusId: string;
    updatedClassRecord: ClassAcademicEmulationRecord;
    updatedClassBonuses: AcademicMovementBonusRecord[];
    log: AcademicMovementBonusLog;
  }> {
    assertBrowserOnline();

    const { baseClassRecord, existingClassBonuses, bonusId, config, classificationConfig, editor } = params;
    const target = existingClassBonuses.find(b => b.id === bonusId);
    if (!target) {
      throw new Error('Không tìm thấy bản ghi điểm thưởng phong trào cần xóa.');
    }

    const normYear = normalizeAcademicYear(baseClassRecord.schoolYear);
    const weekNumber = Number(baseClassRecord.weekNumber) || 1;
    const now = new Date().toISOString();
    const performerId = editor?.username || editor?.email || editor?.uid || 'manager';
    const performerName = editor?.fullName || editor?.username || 'Cán bộ quản lý';
    const performerUid = editor?.uid || auth.currentUser?.uid || '';

    const nextList = existingClassBonuses.filter(b => b.id !== bonusId);
    const previousTotal = Math.max(0, Math.floor(Number(baseClassRecord.movementBonusPoints) || 0));
    const newTotal = nextList.reduce(
      (sum, item) => sum + Math.max(0, Math.floor(Number(item.points) || 0)),
      0
    );

    const updatedClassRecord = computeEmulationRecord(
      {
        ...baseClassRecord,
        schoolYear: normYear,
        weekNumber,
        movementBonusPoints: newTotal,
        movementBonusCount: nextList.length
      },
      config,
      editor,
      { timestamp: now, classificationConfig }
    );

    const yearKey = normYear.replace(/[^a-zA-Z0-9]/g, '_');
    const logId = `${yearKey}_w${weekNumber}_${baseClassRecord.classId}_log_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;

    const log: AcademicMovementBonusLog = {
      id: logId,
      bonusId,
      schoolYear: normYear,
      weekNumber,
      classId: baseClassRecord.classId,
      className: baseClassRecord.className,
      action: 'delete',
      activityName: target.activityName,
      previousPoints: target.points,
      newPoints: 0,
      previousTotal,
      newTotal,
      summary: `Xóa phong trào "${target.activityName}" (+${target.points}đ) • Tổng phong trào tuần: +${previousTotal}đ → +${newTotal}đ`,
      performedBy: performerId,
      performedByName: performerName,
      performedByUid: performerUid || undefined,
      timestamp: now
    };

    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, COLLECTIONS.MOVEMENT_BONUSES, bonusId));
      batch.set(
        doc(db, COLLECTIONS.RECORDS, updatedClassRecord.id),
        stripUndefinedFields(updatedClassRecord),
        { merge: true }
      );
      batch.set(doc(db, COLLECTIONS.MOVEMENT_BONUS_LOGS, log.id), stripUndefinedFields(log));

      await withStrictTimeout(
        batch.commit(),
        FIRESTORE_WRITE_TIMEOUT_MS,
        'Hết thời gian chờ xóa điểm thưởng phong trào trên Firestore.'
      );
      await confirmDocumentOnServer(COLLECTIONS.RECORDS, updatedClassRecord.id, updatedClassRecord.updatedAt);

      reportFirestoreSuccess();
      await mergeRecordsIntoIdb(normYear, [updatedClassRecord]);
      await mergeMovementsIntoIdb(normYear, [], { removeIds: [bonusId] });
      invalidateFirestoreCache(`academic:records:${normYear}:w${weekNumber}`);
      invalidateFirestoreCache(`academic:records:${normYear}:w0`);
      invalidateFirestoreCache(`academic:movement_bonuses:${normYear}:w${weekNumber}`);
      invalidateFirestoreCache(`academic:movement_bonuses:${normYear}:w0`);

      return {
        deletedBonusId: bonusId,
        updatedClassRecord,
        updatedClassBonuses: nextList,
        log
      };
    } catch (e) {
      reportFirestoreError(e, `academic:deleteMovementBonus:${bonusId}`);
      logStructuredFirestoreError(e, OperationType.DELETE, `${COLLECTIONS.MOVEMENT_BONUSES}/${bonusId}`);
      throw e;
    }
  },

  /**
   * Scan browser-local caches ONLY (0 Firestore server reads, 0 destructive actions):
   * 1. Firestore persistentLocalCache via getDocsFromCache / getDocFromCache
   * 2. IndexedDB mirror (`ThptSonLuongSafeCacheDB`)
   * Discovers any cached emulation records for weeks 1..45 (e.g., Weeks 9–13).
   */
  async scanLocalRecoveryCache(schoolYear: string = '2026–2027'): Promise<LocalRecoveryScanResult> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    let hasFirestoreCache = false;
    let hasIdbCache = false;
    const foundRecords: ClassAcademicEmulationRecord[] = [];
    const foundMovements: AcademicMovementBonusRecord[] = [];
    const weekSourcesMap = new Map<number, Set<string>>();

    const trackWeekSource = (weekNum: number, label: string) => {
      if (!weekSourcesMap.has(weekNum)) {
        weekSourcesMap.set(weekNum, new Set<string>());
      }
      weekSourcesMap.get(weekNum)!.add(label);
    };

    // 1. Scan Firestore persistentLocalCache (unfiltered collection query in local cache = 0 server reads)
    try {
      const cacheSnap = await getDocsFromCache(collection(db, COLLECTIONS.RECORDS));
      if (!cacheSnap.empty) {
        for (const d of cacheSnap.docs) {
          const rec = normalizeRemoteRecord(d.id, d.data());
          if (normalizeAcademicYear(rec.schoolYear) === normYear) {
            hasFirestoreCache = true;
            foundRecords.push(rec);
            trackWeekSource(Number(rec.weekNumber) || 1, 'Firestore Offline Cache');
          }
        }
      }
    } catch {
      // Firestore persistent cache unavailable or empty
    }

    try {
      const mCacheSnap = await getDocsFromCache(collection(db, COLLECTIONS.MOVEMENT_BONUSES));
      if (!mCacheSnap.empty) {
        for (const d of mCacheSnap.docs) {
          const raw = d.data() as Record<string, any>;
          if (normalizeAcademicYear(raw.schoolYear) === normYear) {
            hasFirestoreCache = true;
            const item = {
              ...raw,
              id: raw.id || d.id,
              schoolYear: normYear,
              weekNumber: Number(raw.weekNumber) || 1
            } as AcademicMovementBonusRecord;
            foundMovements.push(item);
            trackWeekSource(item.weekNumber, 'Firestore Offline Cache');
          }
        }
      }
    } catch {
      // ignore
    }

    // 2. Scan IndexedDB mirror
    const idbRecords = await readRecordsFromIdb(normYear);
    if (idbRecords.length > 0) {
      hasIdbCache = true;
      for (const r of idbRecords) {
        foundRecords.push(r);
        trackWeekSource(Number(r.weekNumber) || 1, 'IndexedDB Mirror');
      }
    }

    const idbMovements = await readMovementsFromIdb(normYear);
    if (idbMovements.length > 0) {
      hasIdbCache = true;
      for (const m of idbMovements) {
        foundMovements.push(m);
        trackWeekSource(Number(m.weekNumber) || 1, 'IndexedDB Mirror');
      }
    }

    // Also try config caches
    let configFromCache: AcademicEmulationConfig | null = null;
    try {
      const cSnap = await getDocFromCache(doc(db, COLLECTIONS.CONFIG, docId));
      if (cSnap.exists()) {
        configFromCache = cSnap.data() as AcademicEmulationConfig;
      }
    } catch {
      // ignore
    }
    if (!configFromCache) {
      configFromCache = await idbCacheGet<AcademicEmulationConfig>(getAcademicIdbKeys(normYear).config);
    }

    let classificationConfigFromCache: AcademicClassificationConfig | null = null;
    try {
      const clsSnap = await getDocFromCache(doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId));
      if (clsSnap.exists()) {
        classificationConfigFromCache = clsSnap.data() as AcademicClassificationConfig;
      }
    } catch {
      // ignore
    }
    if (!classificationConfigFromCache) {
      classificationConfigFromCache = await idbCacheGet<AcademicClassificationConfig>(
        getAcademicIdbKeys(normYear).classificationConfig
      );
    }

    const dedupedRecords = deduplicateRecords(foundRecords);
    const movementMap = new Map<string, AcademicMovementBonusRecord>();
    foundMovements.forEach(m => {
      if (m?.id) movementMap.set(m.id, m);
    });
    const dedupedMovements = Array.from(movementMap.values());

    // Group by week
    const weekNumbersSet = new Set<number>();
    dedupedRecords.forEach(r => weekNumbersSet.add(Number(r.weekNumber) || 1));
    dedupedMovements.forEach(m => weekNumbersSet.add(Number(m.weekNumber) || 1));

    const weeks: LocalRecoveryWeekSummary[] = Array.from(weekNumbersSet)
      .sort((a, b) => a - b)
      .map(wk => ({
        weekNumber: wk,
        records: dedupedRecords.filter(r => Number(r.weekNumber) === wk),
        movements: dedupedMovements.filter(m => Number(m.weekNumber) === wk),
        sources: Array.from(weekSourcesMap.get(wk) || [])
      }));

    // Persist discovered Firestore-cache records into IndexedDB mirror so they stay protected
    if (dedupedRecords.length > 0) {
      await mergeRecordsIntoIdb(normYear, dedupedRecords);
    }
    if (dedupedMovements.length > 0) {
      await mergeMovementsIntoIdb(normYear, dedupedMovements);
    }

    return {
      schoolYear: normYear,
      totalRecords: dedupedRecords.length,
      totalMovements: dedupedMovements.length,
      weeks,
      hasFirestoreCache,
      hasIdbCache,
      configFromCache,
      classificationConfigFromCache
    };
  },

  /**
   * Non-destructive restore/import:
   * 1. Always preserves restored records in IndexedDB mirror immediately.
   * 2. Only writes to Firestore records that do not already exist (unless `overwriteExisting === true`).
   * 3. Never deletes existing records.
   */
  async importRecordsNonDestructive(params: {
    schoolYear: string;
    recordsToImport: ClassAcademicEmulationRecord[];
    existingRecords?: ClassAcademicEmulationRecord[];
    config: AcademicEmulationConfig;
    classificationConfig?: AcademicClassificationConfig | null;
    editor?: AcademicEmulationEditorInfo;
    overwriteExisting?: boolean;
    saveLocalOnlyIfQuotaExceeded?: boolean;
  }): Promise<{
    restoredToIdbCount: number;
    writtenToFirestoreCount: number;
    skippedExistingCount: number;
    firestoreError?: string;
    mergedRecords: ClassAcademicEmulationRecord[];
  }> {
    const {
      schoolYear,
      recordsToImport,
      existingRecords = [],
      config,
      classificationConfig,
      editor,
      overwriteExisting = false,
      saveLocalOnlyIfQuotaExceeded = true
    } = params;

    const normYear = normalizeAcademicYear(schoolYear);
    const existingKeys = new Set(
      existingRecords
        .filter(r => normalizeAcademicYear(r.schoolYear) === normYear && (r.updatedAt || (r.totalScore ?? 0) !== 0 || (r.bonusPoints ?? 0) !== 0 || (r.deductionPoints ?? 0) !== 0))
        .map(r => buildEmulationRecordId(normYear, Number(r.weekNumber), r.classId))
    );

    const candidateRecords: ClassAcademicEmulationRecord[] = [];
    let skippedExistingCount = 0;

    for (const rawRec of recordsToImport) {
      const recId = buildEmulationRecordId(normYear, Number(rawRec.weekNumber), rawRec.classId);
      if (!overwriteExisting && existingKeys.has(recId)) {
        skippedExistingCount += 1;
        continue;
      }
      candidateRecords.push({
        ...rawRec,
        id: recId,
        schoolYear: normYear,
        updatedAt: rawRec.updatedAt || new Date().toISOString()
      });
    }

    if (candidateRecords.length === 0) {
      return {
        restoredToIdbCount: 0,
        writtenToFirestoreCount: 0,
        skippedExistingCount,
        mergedRecords: existingRecords
      };
    }

    // Check if candidate records are summary-only (e.g. from Monthly Word export where lesson breakdowns are 0)
    const normalizedCandidates = candidateRecords.map(rec => {
      const hasBreakdown =
        (rec.goodLessons || 0) +
          (rec.fairLessons || 0) +
          (rec.avgLessons || 0) +
          (rec.weakLessons || 0) +
          (rec.goodDays || 0) +
          (rec.goodWeeks || 0) +
          (rec.goodMarks || 0) +
          (rec.badMarks || 0) +
          (rec.disorderlyStudents || 0) +
          (rec.movementBonusPoints || 0) >
        0;
      if (hasBreakdown) {
        return computeEmulationRecord(rec, config, editor, { classificationConfig });
      }
      // Preserve explicit summary totalScore cleanly
      const score = Number(rec.totalScore) || 0;
      return {
        ...rec,
        id: buildEmulationRecordId(normYear, Number(rec.weekNumber), rec.classId),
        schoolYear: normYear,
        weekNumber: Number(rec.weekNumber) || 1,
        monthNumber: rec.monthNumber || getMonthForSchoolWeek(Number(rec.weekNumber) || 1, normYear),
        classification: classifyAcademicScore(score, classificationConfig),
        updatedAt: new Date().toISOString(),
        ...(editor?.username || editor?.email ? { updatedBy: editor.username || editor.email } : {}),
        ...(editor?.fullName ? { updatedByName: editor.fullName } : {})
      };
    });

    // Step 1: Always mirror into IndexedDB safely
    const mergedIdb = await mergeRecordsIntoIdb(normYear, normalizedCandidates);
    invalidateFirestoreCache(`academic:records:${normYear}:w0`);
    normalizedCandidates.forEach(r => invalidateFirestoreCache(`academic:records:${normYear}:w${r.weekNumber}`));

    // Step 2: Attempt Firestore batch commit
    try {
      assertBrowserOnline();
      let writtenCount = 0;
      for (let i = 0; i < normalizedCandidates.length; i += FIRESTORE_BATCH_LIMIT) {
        const chunk = normalizedCandidates.slice(i, i + FIRESTORE_BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const item of chunk) {
          batch.set(doc(db, COLLECTIONS.RECORDS, item.id), stripUndefinedFields(item), { merge: true });
        }
        await withStrictTimeout(
          batch.commit(),
          FIRESTORE_WRITE_TIMEOUT_MS,
          'Hết thời gian chờ đồng bộ dữ liệu khôi phục lên Firestore.'
        );
        const verifyItem = chunk[chunk.length - 1];
        await confirmDocumentOnServer(COLLECTIONS.RECORDS, verifyItem.id, verifyItem.updatedAt);
        writtenCount += chunk.length;
      }
      reportFirestoreSuccess();
      return {
        restoredToIdbCount: normalizedCandidates.length,
        writtenToFirestoreCount: writtenCount,
        skippedExistingCount,
        mergedRecords: mergedIdb
      };
    } catch (e) {
      reportFirestoreError(e, `academic:importRecords:${normYear}`);
      const errDetail = classifyAcademicFirestoreError(e);
      if (saveLocalOnlyIfQuotaExceeded) {
        return {
          restoredToIdbCount: normalizedCandidates.length,
          writtenToFirestoreCount: 0,
          skippedExistingCount,
          firestoreError: errDetail.message,
          mergedRecords: mergedIdb
        };
      }
      throw e;
    }
  }
};
