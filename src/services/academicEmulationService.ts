import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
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
  invalidateFirestoreCache,
  isQuotaExceededError,
  reportFirestoreError,
  reportFirestoreSuccess
} from '../utils/firestoreQuotaManager';

const ACADEMIC_CONFIG_TTL_MS = 5 * 60 * 1000;
const ACADEMIC_RECORDS_TTL_MS = 3 * 60 * 1000;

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
   * Read emulation config directly from Firestore (single source of truth).
   * Never merges stale local lockedWeeks over remote lockedWeeks so unlock always persists.
   */
  async getConfig(schoolYear: string = '2026–2027', options?: { force?: boolean }): Promise<AcademicEmulationConfig> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CONFIG, docId);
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
          let snap;
          try {
            snap = await withStrictTimeout(
              getDocFromServer(docRef),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải cấu hình thi đua từ Firestore.'
            );
          } catch (serverErr) {
            if (isQuotaExceededError(serverErr)) throw serverErr;
            snap = await withStrictTimeout(
              getDoc(docRef),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải cấu hình thi đua.'
            );
          }

          if (snap.exists()) {
            const remoteCfg = snap.data() as AcademicEmulationConfig;
            return {
              ...fallbackCfg,
              ...remoteCfg,
              id: docId,
              schoolYear: normYear,
              lockedWeeks: Array.isArray(remoteCfg.lockedWeeks)
                ? Array.from(new Set(remoteCfg.lockedWeeks.map(w => Number(w)).filter(w => !isNaN(w))))
                : []
            };
          }
          return fallbackCfg;
        },
        { fallback: () => fallbackCfg, force: options?.force }
      );
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.GET, `${COLLECTIONS.CONFIG}/${docId}`);
      return fallbackCfg;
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
      invalidateFirestoreCache(`academic:config:${docId}`);
      return updatedCfg;
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.CONFIG}/${docId}`);
      throw e;
    }
  },

  /**
   * Read Academic Classification Configuration directly from its dedicated Firestore collection
   * (`academic_classification_config`). Isolated from `academic_emulation_config` so updating
   * point rules or lock/unlock state can NEVER overwrite classification tiers.
   */
  async getClassificationConfig(
    schoolYear: string = '2026–2027',
    options?: { force?: boolean }
  ): Promise<AcademicClassificationConfig> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildEmulationConfigDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId);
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
          let snap;
          let confirmedFromServer = false;
          try {
            snap = await withStrictTimeout(
              getDocFromServer(docRef),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải cấu hình xếp loại học tập từ Firestore.'
            );
            confirmedFromServer = true;
          } catch (serverErr) {
            if (isQuotaExceededError(serverErr)) throw serverErr;
            snap = await withStrictTimeout(
              getDoc(docRef),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải cấu hình xếp loại học tập.'
            );
          }

          if (snap.exists()) {
            const raw = snap.data() as Record<string, any>;
            return {
              id: docId,
              schoolYear: normYear,
              tiers: normalizeAcademicClassificationTiers(raw.tiers),
              updatedAt: raw.updatedAt,
              updatedBy: raw.updatedBy,
              updatedByName: raw.updatedByName,
              updatedByUid: raw.updatedByUid
            };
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
              reportFirestoreSuccess();
              return seedDoc;
            } catch {
              // Non-fatal if offline or read-only user; still return standard tiers
            }
          }

          return initialCfg;
        },
        { fallback: () => initialCfg, force: options?.force }
      );
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.GET, `${COLLECTIONS.CLASSIFICATION_CONFIG}/${docId}`);
      return initialCfg;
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
      invalidateFirestoreCache(`academic:classification_config:${docId}`);
      return payload;
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.WRITE, `${COLLECTIONS.CLASSIFICATION_CONFIG}/${docId}`);
      throw e;
    }
  },

  /**
   * Recalculate and persist ONLY the `classification` field (plus audit metadata) for already-saved
   * records in the specified weeks.
   *
   * GUARANTEES:
   * - NEVER modifies any score component or `totalScore`.
   * - NEVER modifies `lockedWeeks` (never unlocks locked weeks).
   * - Uses `{ merge: true }` updating strictly classification fields only.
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

      reportFirestoreSuccess();
      invalidateFirestoreCache(`academic:records:${normYear}:w0`);
      targetWeeksSet.forEach(w => invalidateFirestoreCache(`academic:records:${normYear}:w${w}`));

      return {
        updatedRecords: toUpdate,
        updatedCount: toUpdate.length,
        weekNumbers: Array.from(targetWeeksSet).sort((a, b) => a - b)
      };
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.WRITE, COLLECTIONS.RECORDS);
      throw e;
    }
  },

  /**
   * Read emulation records directly from Firestore with TTL caching & quota circuit breaker.
   * Supports both hyphen ("2026-2027") and legacy en-dash ("2026–2027") year formats.
   */
  async getRecords(
    schoolYear: string,
    weekNumber: number,
    options?: { force?: boolean }
  ): Promise<ClassAcademicEmulationRecord[]> {
    const normYear = normalizeAcademicYear(schoolYear);
    const enDashYear = normYear.replace('-', '–');
    const colRef = collection(db, COLLECTIONS.RECORDS);
    const cacheKey = `academic:records:${normYear}:w${Number(weekNumber)}`;

    try {
      return await cachedFirestoreFetch<ClassAcademicEmulationRecord[]>(
        cacheKey,
        ACADEMIC_RECORDS_TTL_MS,
        async () => {
          const targetQuery =
            weekNumber > 0
              ? query(colRef, where('weekNumber', '==', Number(weekNumber)))
              : query(colRef, where('schoolYear', 'in', Array.from(new Set([normYear, enDashYear]))));

          let snap;
          try {
            snap = await withStrictTimeout(
              getDocsFromServer(targetQuery),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải dữ liệu thi đua từ máy chủ Firestore.'
            );
          } catch (serverErr) {
            if (isQuotaExceededError(serverErr)) throw serverErr;
            snap = await withStrictTimeout(
              getDocs(targetQuery),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải dữ liệu thi đua.'
            );
          }

          const rawList = snap.docs.map(d => normalizeRemoteRecord(d.id, d.data()));
          const filtered = rawList.filter(r => {
            const rYear = normalizeAcademicYear(r.schoolYear);
            return rYear === normYear && (weekNumber === 0 || Number(r.weekNumber) === Number(weekNumber));
          });

          return deduplicateRecords(filtered);
        },
        { fallback: () => [], force: options?.force }
      );
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.LIST, COLLECTIONS.RECORDS);
      throw e;
    }
  },

  /**
   * Load records for a week WITHOUT writing default zeros to Firestore.
   * Existing server documents are restored verbatim; classes without a saved record yet
   * are rendered in memory with 0s until the user edits or saves.
   */
  async loadWeekRecords(
    classes: ClassInfo[],
    schoolYear: string,
    weekNumber: number,
    config: AcademicEmulationConfig,
    classificationConfig?: AcademicClassificationConfig | null
  ): Promise<{ records: ClassAcademicEmulationRecord[]; persistedIds: Set<string>; latestSavedAt: string | null; latestSavedBy: string | null }> {
    const existing = await this.getRecords(schoolYear, weekNumber);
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

    return { records: results, persistedIds, latestSavedAt, latestSavedBy };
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
      reportFirestoreSuccess();
      invalidateFirestoreCache(`academic:records:${payload.schoolYear}:w${payload.weekNumber}`);
      invalidateFirestoreCache(`academic:records:${payload.schoolYear}:w0`);
      return payload;
    } catch (e) {
      reportFirestoreError(e);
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
      savedRecords.forEach(r => {
        years.add(r.schoolYear);
        yearWeeks.add(`${r.schoolYear}:w${r.weekNumber}`);
      });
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
   * Read detailed movement bonus records for a school year (weekNumber = 0) or a specific week.
   * Each movement reward is stored as an independent document in `academic_movement_bonuses`.
   */
  async getMovementBonuses(
    schoolYear: string,
    weekNumber: number = 0,
    options?: { force?: boolean }
  ): Promise<AcademicMovementBonusRecord[]> {
    const normYear = normalizeAcademicYear(schoolYear);
    const enDashYear = normYear.replace('-', '–');
    const colRef = collection(db, COLLECTIONS.MOVEMENT_BONUSES);
    const cacheKey = `academic:movement_bonuses:${normYear}:w${Number(weekNumber)}`;

    try {
      return await cachedFirestoreFetch<AcademicMovementBonusRecord[]>(
        cacheKey,
        ACADEMIC_RECORDS_TTL_MS,
        async () => {
          const targetQuery =
            weekNumber > 0
              ? query(colRef, where('weekNumber', '==', Number(weekNumber)))
              : query(colRef, where('schoolYear', 'in', Array.from(new Set([normYear, enDashYear]))));

          let snap;
          try {
            snap = await withStrictTimeout(
              getDocsFromServer(targetQuery),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải chi tiết điểm thưởng phong trào từ Firestore.'
            );
          } catch (serverErr) {
            if (isQuotaExceededError(serverErr)) throw serverErr;
            snap = await withStrictTimeout(
              getDocs(targetQuery),
              FIRESTORE_READ_TIMEOUT_MS,
              'Hết thời gian tải chi tiết điểm thưởng phong trào.'
            );
          }

          const items: AcademicMovementBonusRecord[] = snap.docs
            .map(d => {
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
            })
            .filter(
              item =>
                item.schoolYear === normYear &&
                (weekNumber === 0 || Number(item.weekNumber) === Number(weekNumber))
            );

          items.sort((a, b) => {
            const dateCmp = (b.recordedDate || '').localeCompare(a.recordedDate || '');
            if (dateCmp !== 0) return dateCmp;
            return (a.createdAt || '').localeCompare(b.createdAt || '');
          });

          return items;
        },
        { fallback: () => [], force: options?.force }
      );
    } catch (e) {
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.LIST, COLLECTIONS.MOVEMENT_BONUSES);
      return [];
    }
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
      let snap;
      try {
        snap = await withStrictTimeout(
          getDocsFromServer(targetQuery),
          FIRESTORE_READ_TIMEOUT_MS,
          'Hết thời gian tải lịch sử điểm thưởng phong trào.'
        );
      } catch (serverErr) {
        if (isQuotaExceededError(serverErr)) throw serverErr;
        snap = await withStrictTimeout(
          getDocs(targetQuery),
          FIRESTORE_READ_TIMEOUT_MS,
          'Hết thời gian tải lịch sử điểm thưởng phong trào.'
        );
      }

      const logs = snap.docs
        .map(d => {
          const raw = d.data() as Record<string, any>;
          return {
            ...raw,
            id: raw.id || d.id,
            schoolYear: normalizeAcademicYear(raw.schoolYear),
            weekNumber: Number(raw.weekNumber) || 1
          } as AcademicMovementBonusLog;
        })
        .filter(
          l =>
            l.schoolYear === normYear &&
            Number(l.weekNumber) === Number(weekNumber) &&
            (!classId || l.classId === classId)
        );

      logs.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
      return logs;
    } catch (e) {
      reportFirestoreError(e);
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
      reportFirestoreError(e);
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
      reportFirestoreError(e);
      logStructuredFirestoreError(e, OperationType.DELETE, `${COLLECTIONS.MOVEMENT_BONUSES}/${bonusId}`);
      throw e;
    }
  }
};
