import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  setDoc,
  writeBatch,
  query,
  where
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { safeLocalStorageSet } from '../utils/envUtils';
import { addDays, format } from 'date-fns';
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
  ClassAcademicEmulationRecord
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
  PeriodMonthDetailItem,
  SCHOOL_YEAR_MONTHS,
  WeeklyCombinedResult,
  WeeklyCombinedRow,
  WeeklyCombinedStats,
  WeeklyDataStatus,
  WeeklyDisplayRange
} from '../types/combinedEmulation';
import { youthDisciplineService } from './youthDisciplineService';
import {
  academicEmulationService,
  buildEmulationRecordId,
  getMonthForSchoolWeek,
  normalizeAcademicYear
} from './academicEmulationService';
import { parseViolationDateInfo } from './studentViolationService';
import { getWeekInfoByNumber } from '../utils/schoolWeekUtils';
import { classificationService } from './classificationService';
import {
  cachedFirestoreFetch,
  invalidateFirestoreCache,
  reportFirestoreError,
  reportFirestoreSuccess
} from '../utils/firestoreQuotaManager';
import { idbCacheGet, idbCacheSet } from '../utils/indexedDbCache';

const COLLECTIONS = {
  BONUSES: 'monthly_emulation_bonuses',
  LOCKS: 'monthly_emulation_locks',
  LOGS: 'monthly_emulation_bonus_logs',
  CLASSIFICATION_CONFIG: 'combined_classification_config'
} as const;

const CACHE_TTL_MS = 3 * 60 * 1000;
const CLASSIFICATION_CONFIG_TTL_MS = 5 * 60 * 1000;

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write'
}

function logFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null
    }
  };
  console.error('[CombinedEmulation Firestore Error]', JSON.stringify(errInfo));
}

export function roundScore2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

export function formatScoreDisplay(value: number): string {
  const r = roundScore2(value);
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/\.?0+$/, '');
}

export function buildBonusDocId(schoolYear: string, monthNumber: number, classId: string): string {
  const normYear = normalizeAcademicYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
  const safeClass = String(classId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${normYear}_m${Number(monthNumber)}_${safeClass}`;
}

export function buildMonthLockDocId(schoolYear: string, monthNumber: number): string {
  const normYear = normalizeAcademicYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
  return `${normYear}_m${Number(monthNumber)}`;
}

export function buildCombinedClassificationDocId(schoolYear: string): string {
  return normalizeAcademicYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
}

function stripUndefined<T extends Record<string, any>>(obj: T): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function getLocalCache<T>(key: string, fallback: T): T {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function setLocalCache(key: string, value: unknown): void {
  try {
    safeLocalStorageSet(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

function bonusesCacheKey(schoolYear: string): string {
  return `combined_emulation_bonuses_${normalizeAcademicYear(schoolYear)}`;
}

function locksCacheKey(schoolYear: string): string {
  return `combined_emulation_locks_${normalizeAcademicYear(schoolYear)}`;
}

function logsCacheKey(schoolYear: string): string {
  return `combined_emulation_logs_${normalizeAcademicYear(schoolYear)}`;
}

function classificationConfigCacheKey(schoolYear: string): string {
  return `combined_classification_config_${normalizeAcademicYear(schoolYear)}`;
}

function getCombinedIdbKeys(schoolYear: string) {
  const safeYear = normalizeAcademicYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
  return {
    bonuses: `combined_idb_bonuses_${safeYear}`,
    locks: `combined_idb_locks_${safeYear}`,
    logs: `combined_idb_logs_${safeYear}`,
    classificationConfig: `combined_idb_cls_cfg_${safeYear}`
  };
}

/**
 * Suy luận màu hiển thị mặc định theo tên mức xếp loại:
 * - Tốt: xanh lá (#10B981)
 * - Khá: xanh dương (#2563EB)
 * - Đạt: vàng/cam (#D97706)
 * - Chưa đạt: đỏ (#DC2626)
 */
export function inferCombinedClassificationColor(label: string): string {
  const norm = String(label || '').trim().toLowerCase();
  if (norm.includes('xuất sắc') || norm.includes('xuat sac')) return '#7C3AED';
  if (
    norm.includes('chưa đạt') ||
    norm.includes('chua dat') ||
    norm.includes('kém') ||
    norm.includes('kem') ||
    norm.includes('yếu') ||
    norm.includes('yeu')
  ) {
    return '#DC2626';
  }
  if (norm.includes('tốt') || norm.includes('tot') || norm.includes('giỏi') || norm.includes('gioi')) {
    return '#10B981';
  }
  if (norm.includes('khá') || norm.includes('kha')) return '#2563EB';
  if (norm.includes('đạt') || norm.includes('dat') || norm.includes('trung bình') || norm.includes('tb')) {
    return '#D97706';
  }
  return '#475569';
}

/**
 * Chuẩn hóa danh sách mức xếp loại thi đua tổng hợp (sắp xếp từ mức điểm cao xuống thấp).
 */
export function normalizeCombinedClassificationTiers(
  rawTiers?: CombinedClassificationTier[] | null
): CombinedClassificationTier[] {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    return createDefaultCombinedClassificationTiers();
  }

  const cleaned = rawTiers
    .filter(t => t && typeof t === 'object' && String(t.label || '').trim().length > 0)
    .map((t, idx) => {
      const minNum = Number(t.minScore);
      const maxNum =
        t.maxScore === null || t.maxScore === undefined || (t.maxScore as any) === ''
          ? null
          : Number(t.maxScore);
      const label = String(t.label).trim().slice(0, 60);
      const hex =
        typeof t.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(t.color.trim())
          ? t.color.trim()
          : inferCombinedClassificationColor(label);
      return {
        id: String(t.id || `combined_tier_${idx + 1}`),
        minScore: Number.isFinite(minNum) ? roundScore2(minNum) : 0,
        maxScore: maxNum !== null && Number.isFinite(maxNum) ? roundScore2(maxNum) : null,
        label,
        color: hex
      };
    });

  if (cleaned.length === 0) {
    return createDefaultCombinedClassificationTiers();
  }

  cleaned.sort((a, b) => {
    if (b.minScore !== a.minScore) return b.minScore - a.minScore;
    if (a.maxScore === null && b.maxScore !== null) return -1;
    if (a.maxScore !== null && b.maxScore === null) return 1;
    return (b.maxScore ?? Infinity) - (a.maxScore ?? Infinity);
  });

  return cleaned;
}

/**
 * Kiểm tra tính hợp lệ của bảng cấu hình mức xếp loại thi đua tổng hợp trước khi lưu lên Firestore.
 */
export function validateCombinedClassificationTiers(
  tiers: CombinedClassificationTier[]
): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(tiers) || tiers.length === 0) {
    return { valid: false, errors: ['Phải có ít nhất 1 mức xếp loại.'], warnings: [] };
  }

  const seenLabels = new Set<string>();
  let unlimitedCount = 0;

  tiers.forEach((tier, idx) => {
    const rowNo = idx + 1;
    const label = String(tier.label || '').trim();
    if (!label) {
      errors.push(`Dòng ${rowNo}: Tên xếp loại không được để trống.`);
    } else if (label.length > 60) {
      errors.push(`Dòng ${rowNo}: Tên xếp loại không vượt quá 60 ký tự.`);
    } else {
      const key = label.toLowerCase();
      if (seenLabels.has(key)) {
        warnings.push(`Tên xếp loại "${label}" xuất hiện nhiều hơn 1 lần.`);
      }
      seenLabels.add(key);
    }

    if (!Number.isFinite(tier.minScore)) {
      errors.push(`Dòng ${rowNo}: Mức điểm bắt đầu phải là số hợp lệ.`);
    }

    if (tier.maxScore === null) {
      unlimitedCount += 1;
    } else if (!Number.isFinite(tier.maxScore)) {
      errors.push(`Dòng ${rowNo}: Mức "Đến dưới" phải là số hợp lệ hoặc chọn "Không giới hạn".`);
    } else if (Number.isFinite(tier.minScore) && tier.maxScore <= tier.minScore) {
      errors.push(
        `Dòng ${rowNo} (${label || 'chưa đặt tên'}): Mức "Đến dưới" (${tier.maxScore}) phải lớn hơn "Điểm từ" (${tier.minScore}).`
      );
    }
  });

  if (unlimitedCount > 1) {
    errors.push('Chỉ được có tối đa 1 mức xếp loại cao nhất chọn "Không giới hạn".');
  }

  if (errors.length === 0) {
    const sorted = normalizeCombinedClassificationTiers(tiers);
    for (let i = 0; i < sorted.length; i++) {
      const curr = sorted[i];
      if (curr.maxScore === null && i !== 0) {
        errors.push(`Mức "${curr.label}" chọn "Không giới hạn" nhưng không phải mức điểm cao nhất.`);
      }
      if (i > 0) {
        const higher = sorted[i - 1];
        if (curr.maxScore === null) {
          errors.push(`Khoảng điểm của "${curr.label}" bị chồng lấn với "${higher.label}".`);
        } else if (curr.maxScore > higher.minScore) {
          errors.push(
            `Khoảng điểm bị chồng lấn giữa "${higher.label}" (từ ${higher.minScore}) và "${curr.label}" (đến dưới ${curr.maxScore}).`
          );
        } else if (curr.maxScore < higher.minScore) {
          warnings.push(
            `Có khoảng trống điểm từ ${curr.maxScore} đến dưới ${higher.minScore} giữa "${curr.label}" và "${higher.label}".`
          );
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Định dạng chuỗi mô tả tóm tắt ngưỡng xếp loại đang áp dụng để hiển thị trên giao diện và file Word/Excel.
 */
export function formatCombinedClassificationRuleSummary(
  configOrTiers?: CombinedClassificationConfig | CombinedClassificationTier[] | null
): string {
  const raw = Array.isArray(configOrTiers) ? configOrTiers : configOrTiers?.tiers;
  const tiers = normalizeCombinedClassificationTiers(raw);
  return tiers
    .map((t, idx) => {
      const isLowest = idx === tiers.length - 1;
      if (t.maxScore === null) {
        return `${t.label} (≥ ${formatScoreDisplay(t.minScore)}đ)`;
      }
      if (isLowest && t.minScore === 0) {
        return `${t.label} (< ${formatScoreDisplay(t.maxScore)}đ)`;
      }
      return `${t.label} (${formatScoreDisplay(t.minScore)} – <${formatScoreDisplay(t.maxScore)}đ)`;
    })
    .join(' • ');
}

/**
 * Phân loại xếp loại thống nhất theo điểm bình quân / tổng điểm cuối cùng của module Kết quả thi đua tổng hợp.
 * Quy ước chuẩn nửa mở [minScore, maxScore):
 * - Mặc định: >= 80 Tốt, 65 – <80 Khá, 50 – <65 Đạt, < 50 Chưa đạt.
 * - Áp dụng thống nhất cho Tuần, Tháng, Học kỳ I, Học kỳ II và Cả năm.
 */
export function classifyCombinedScore(
  score: number,
  _schoolYear?: string,
  _legacyClassifications?: YouthClassificationConfig[],
  combinedConfig?: CombinedClassificationConfig | CombinedClassificationTier[] | null
): { name: string; color: string } {
  const safeScore = roundScore2(Number(score));
  const rawTiers = Array.isArray(combinedConfig) ? combinedConfig : combinedConfig?.tiers;
  const tiers = normalizeCombinedClassificationTiers(rawTiers);

  // 1. Khớp chính xác theo khoảng nửa mở [minScore, maxScore)
  for (const tier of tiers) {
    const meetsMin = safeScore >= tier.minScore;
    const meetsMax = tier.maxScore === null ? true : safeScore < tier.maxScore;
    if (meetsMin && meetsMax) {
      return {
        name: tier.label,
        color: tier.color || inferCombinedClassificationColor(tier.label)
      };
    }
  }

  // 2. Điểm nhỏ hơn ngưỡng thấp nhất (vd: điểm âm < 0) -> mức thấp nhất
  const lowest = tiers[tiers.length - 1];
  if (lowest && safeScore < lowest.minScore) {
    return {
      name: lowest.label,
      color: lowest.color || inferCombinedClassificationColor(lowest.label)
    };
  }

  // 3. Điểm >= trần hữu hạn cao nhất (nếu quản trị cấu hình trần hữu hạn) -> mức cao nhất
  const highest = tiers[0];
  if (highest && highest.maxScore !== null && safeScore >= highest.maxScore) {
    return {
      name: highest.label,
      color: highest.color || inferCombinedClassificationColor(highest.label)
    };
  }

  // 4. Fallback nếu quản trị để trống khoảng giữa 2 mức
  for (const tier of tiers) {
    if (safeScore >= tier.minScore) {
      return {
        name: tier.label,
        color: tier.color || inferCombinedClassificationColor(tier.label)
      };
    }
  }

  return {
    name: lowest?.label || 'Chưa đạt',
    color: lowest?.color || '#DC2626'
  };
}

function deduplicateBonuses(bonuses: MonthlyEmulationBonus[]): MonthlyEmulationBonus[] {
  const map = new Map<string, MonthlyEmulationBonus>();
  for (const b of bonuses) {
    const normYear = normalizeAcademicYear(b.schoolYear);
    const key = buildBonusDocId(normYear, b.monthNumber, b.classId);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...b, schoolYear: normYear, id: key });
      continue;
    }
    const existingTs = existing.updatedAt ? Date.parse(existing.updatedAt) || 0 : 0;
    const candidateTs = b.updatedAt ? Date.parse(b.updatedAt) || 0 : 0;
    if (candidateTs >= existingTs) {
      map.set(key, { ...b, schoolYear: normYear, id: key });
    }
  }
  return Array.from(map.values());
}

export const combinedEmulationService = {
  /**
   * Đọc cấu hình xếp loại thống nhất của module Kết quả thi đua tổng hợp từ Firestore
   * (`combined_classification_config`). Hoàn toàn độc lập với các cấu hình khác để không bao giờ bị ghi đè.
   */
  async getClassificationConfig(
    schoolYear: string,
    forceRefresh = false
  ): Promise<CombinedClassificationConfig> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildCombinedClassificationDocId(normYear);
    const lKey = classificationConfigCacheKey(normYear);
    const defaultCfg: CombinedClassificationConfig = {
      id: docId,
      schoolYear: normYear,
      tiers: createDefaultCombinedClassificationTiers()
    };

    return cachedFirestoreFetch<CombinedClassificationConfig>(
      `combinedEmulation:classificationConfig:${docId}`,
      CLASSIFICATION_CONFIG_TTL_MS,
      async () => {
        const docRef = doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId);
        let snap;
        let confirmedFromServer = false;
        let serverErr: unknown = null;
        try {
          snap = await getDocFromServer(docRef);
          confirmedFromServer = true;
        } catch (err) {
          serverErr = err;
          try {
            snap = await getDocFromCache(docRef);
          } catch {
            snap = null;
          }
        }

        if (snap && snap.exists()) {
          const raw = snap.data() as Record<string, any>;
          const loaded: CombinedClassificationConfig = {
            id: docId,
            schoolYear: normYear,
            tiers: normalizeCombinedClassificationTiers(raw.tiers),
            updatedAt: raw.updatedAt,
            updatedBy: raw.updatedBy,
            updatedByName: raw.updatedByName,
            updatedByUid: raw.updatedByUid
          };
          setLocalCache(lKey, loaded);
          await idbCacheSet(getCombinedIdbKeys(normYear).classificationConfig, loaded);
          if (confirmedFromServer) {
            reportFirestoreSuccess();
          } else if (serverErr) {
            reportFirestoreError(serverErr);
          }
          return loaded;
        }

        if (serverErr) {
          throw serverErr;
        }

        // Khởi tạo bản ghi mặc định chuẩn (80/65/50/0) lên Firestore lần đầu tiên khi xác nhận server chưa có
        if (confirmedFromServer) {
          const seedCfg: CombinedClassificationConfig = {
            ...defaultCfg,
            updatedAt: new Date().toISOString()
          };
          try {
            await setDoc(docRef, stripUndefined(seedCfg));
            setLocalCache(lKey, seedCfg);
            await idbCacheSet(getCombinedIdbKeys(normYear).classificationConfig, seedCfg);
            reportFirestoreSuccess();
            return seedCfg;
          } catch {
            // Không chặn luồng đọc nếu tài khoản hoặc mạng tạm thời hạn chế ghi
          }
        }

        return defaultCfg;
      },
      {
        force: forceRefresh,
        forceManual: forceRefresh,
        fallback: async () => {
          const idbCached = await idbCacheGet<CombinedClassificationConfig>(
            getCombinedIdbKeys(normYear).classificationConfig
          );
          if (idbCached && Array.isArray(idbCached.tiers) && idbCached.tiers.length > 0) {
            return {
              ...idbCached,
              id: docId,
              schoolYear: normYear,
              tiers: normalizeCombinedClassificationTiers(idbCached.tiers)
            };
          }
          const cached = getLocalCache<CombinedClassificationConfig | null>(lKey, null);
          if (cached && Array.isArray(cached.tiers) && cached.tiers.length > 0) {
            return {
              ...cached,
              id: docId,
              schoolYear: normYear,
              tiers: normalizeCombinedClassificationTiers(cached.tiers)
            };
          }
          return defaultCfg;
        }
      }
    );
  },

  /**
   * Lưu cấu hình xếp loại thi đua tổng hợp lên Firestore (`combined_classification_config`).
   * Xác thực chặt chẽ và xác nhận ghi trực tiếp trên máy chủ Firestore.
   */
  async saveClassificationConfig(
    config: CombinedClassificationConfig,
    actor?: CombinedEmulationActor
  ): Promise<CombinedClassificationConfig> {
    const validation = validateCombinedClassificationTiers(config.tiers);
    if (!validation.valid) {
      throw new Error(validation.errors[0] || 'Cấu hình xếp loại không hợp lệ.');
    }

    const normYear = normalizeAcademicYear(config.schoolYear);
    const docId = buildCombinedClassificationDocId(normYear);
    const docRef = doc(db, COLLECTIONS.CLASSIFICATION_CONFIG, docId);
    const nowIso = new Date().toISOString();

    const normalizedTiers = normalizeCombinedClassificationTiers(config.tiers).map(t => ({
      id: t.id,
      minScore: roundScore2(Number(t.minScore)),
      maxScore: t.maxScore === null ? null : roundScore2(Number(t.maxScore)),
      label: String(t.label).trim().slice(0, 60),
      color: t.color || inferCombinedClassificationColor(t.label)
    }));

    const payload: CombinedClassificationConfig = {
      id: docId,
      schoolYear: normYear,
      tiers: normalizedTiers,
      updatedAt: nowIso,
      ...(actor?.username || actor?.uid ? { updatedBy: actor.username || actor.uid } : {}),
      ...(actor?.fullName ? { updatedByName: actor.fullName } : {}),
      ...(actor?.uid || auth.currentUser?.uid ? { updatedByUid: actor?.uid || auth.currentUser?.uid } : {})
    };

    try {
      await setDoc(docRef, stripUndefined(payload));
      // Xác nhận ghi thành công trực tiếp từ server Firestore
      try {
        await getDocFromServer(docRef);
      } catch {
        // Fallback nếu môi trường mạng tạm chậm sau khi setDoc đã resolve
      }
      reportFirestoreSuccess();
      setLocalCache(classificationConfigCacheKey(normYear), payload);
      await idbCacheSet(getCombinedIdbKeys(normYear).classificationConfig, payload);
      invalidateFirestoreCache(`combinedEmulation:classificationConfig:${docId}`);
      return payload;
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.WRITE, `${COLLECTIONS.CLASSIFICATION_CONFIG}/${docId}`);
      throw new Error('Không thể lưu cấu hình xếp loại lên Firebase Firestore. Vui lòng thử lại.');
    }
  },

  /**
   * Bảo toàn snapshot xếp loại lịch sử cho các tháng đã khóa chưa từng lưu snapshot trước đó,
   * đảm bảo thay đổi ngưỡng mới KHÔNG tự ý làm thay đổi xếp loại của các tháng đã chốt.
   */
  async preserveLockedMonthsSnapshot(params: {
    schoolYear: string;
    existingLocks: Record<number, MonthlyEmulationLock>;
    previousTiers: CombinedClassificationTier[];
    actor: CombinedEmulationActor;
  }): Promise<number[]> {
    const normYear = normalizeAcademicYear(params.schoolYear);
    const lockedWithoutSnapshot = Object.values(params.existingLocks || {}).filter(
      l =>
        l &&
        l.isLocked &&
        (!Array.isArray(l.classificationSnapshot) || l.classificationSnapshot.length === 0)
    );

    if (lockedWithoutSnapshot.length === 0) return [];

    const cleanSnapshot = normalizeCombinedClassificationTiers(params.previousTiers);
    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    const preservedMonths: number[] = [];

    for (const lockRec of lockedWithoutSnapshot) {
      const m = Number(lockRec.monthNumber);
      const docId = buildMonthLockDocId(normYear, m);
      batch.set(
        doc(db, COLLECTIONS.LOCKS, docId),
        {
          classificationSnapshot: cleanSnapshot,
          classificationSnapshotUpdatedAt: lockRec.lockedAt || nowIso,
          classificationSnapshotUpdatedBy: lockRec.lockedByName || params.actor.fullName || 'Hệ thống'
        },
        { merge: true }
      );
      preservedMonths.push(m);
    }

    try {
      await batch.commit();
      reportFirestoreSuccess();
      invalidateFirestoreCache(`combinedEmulation:locks:${normYear}`);
      return preservedMonths.sort((a, b) => a - b);
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.UPDATE, COLLECTIONS.LOCKS);
      throw new Error('Không thể bảo toàn snapshot xếp loại cho các tháng đã khóa.');
    }
  },

  /**
   * Áp dụng cấu hình xếp loại mới cho các tháng ĐÃ KHÓA được quản trị viên/BGH chọn sau khi xác nhận.
   * TUYỆT ĐỐI không mở khóa tháng (`isLocked` giữ nguyên true) và không thay đổi bất kỳ điểm số hay điểm thưởng nào.
   */
  async applyClassificationToLockedMonths(params: {
    schoolYear: string;
    monthNumbers: number[];
    tiers: CombinedClassificationTier[];
    actor: CombinedEmulationActor;
  }): Promise<{ updatedMonths: number[] }> {
    const normYear = normalizeAcademicYear(params.schoolYear);
    const uniqueMonths = Array.from(
      new Set((params.monthNumbers || []).map(Number).filter(m => Number.isFinite(m) && m >= 1 && m <= 12))
    ).sort((a, b) => a - b);

    if (uniqueMonths.length === 0) return { updatedMonths: [] };

    const cleanTiers = normalizeCombinedClassificationTiers(params.tiers);
    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    const summaryText = formatCombinedClassificationRuleSummary(cleanTiers);
    const newLogs: MonthlyEmulationBonusLog[] = [];

    uniqueMonths.forEach((m, idx) => {
      const docId = buildMonthLockDocId(normYear, m);
      batch.set(
        doc(db, COLLECTIONS.LOCKS, docId),
        stripUndefined({
          classificationSnapshot: cleanTiers,
          classificationSnapshotUpdatedAt: nowIso,
          classificationSnapshotUpdatedBy: params.actor.fullName || params.actor.username || 'Ban Giám hiệu',
          updatedAt: nowIso
        }),
        { merge: true }
      );

      const logId = `reclass_log_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const logRecord: MonthlyEmulationBonusLog = {
        id: logId,
        schoolYear: normYear,
        monthNumber: m,
        action: 'RECLASSIFY_LOCKED_MONTH',
        reason: `Áp dụng ngưỡng xếp loại mới cho Tháng ${m} đã chốt (giữ nguyên trạng thái khóa & điểm số)`,
        note: summaryText,
        performedByUid: params.actor.uid || 'admin',
        performedByName: params.actor.fullName || params.actor.username || 'Ban Giám hiệu',
        performedByRole: params.actor.role || '',
        timestamp: nowIso
      };
      batch.set(doc(db, COLLECTIONS.LOGS, logId), stripUndefined(logRecord));
      newLogs.push(logRecord);
    });

    try {
      await batch.commit();
      reportFirestoreSuccess();
      invalidateFirestoreCache(`combinedEmulation:locks:${normYear}`);
      const cachedLogs = getLocalCache<MonthlyEmulationBonusLog[]>(logsCacheKey(normYear), []);
      setLocalCache(logsCacheKey(normYear), [...newLogs, ...cachedLogs].slice(0, 500));
      invalidateFirestoreCache(`combinedEmulation:logs:${normYear}`);
      return { updatedMonths: uniqueMonths };
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.UPDATE, COLLECTIONS.LOCKS);
      throw new Error('Không thể áp dụng ngưỡng xếp loại mới cho các tháng đã chốt.');
    }
  },

  /**
   * Đọc toàn bộ điểm thưởng cuối tháng của năm học (đã chống trùng theo năm học + tháng + lớp).
   */
  async getBonusesForYear(
    schoolYear: string,
    forceRefresh = false
  ): Promise<MonthlyEmulationBonus[]> {
    const normYear = normalizeAcademicYear(schoolYear);
    const lKey = bonusesCacheKey(normYear);

    return cachedFirestoreFetch<MonthlyEmulationBonus[]>(
      `combinedEmulation:bonuses:${normYear}`,
      CACHE_TTL_MS,
      async () => {
        const q = query(collection(db, COLLECTIONS.BONUSES), where('schoolYear', '==', normYear));
        try {
          const snap = await getDocsFromServer(q);
          const list = deduplicateBonuses(
            snap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as MonthlyEmulationBonus))
          );
          setLocalCache(lKey, list);
          await idbCacheSet(getCombinedIdbKeys(normYear).bonuses, list);
          reportFirestoreSuccess();
          return list;
        } catch (err) {
          reportFirestoreError(err);
          try {
            const cacheSnap = await getDocsFromCache(q);
            if (!cacheSnap.empty) {
              const list = deduplicateBonuses(
                cacheSnap.docs.map(d => ({ id: d.id, ...(d.data() as any) } as MonthlyEmulationBonus))
              );
              setLocalCache(lKey, list);
              await idbCacheSet(getCombinedIdbKeys(normYear).bonuses, list);
              return list;
            }
          } catch {
            // ignore persistent cache miss
          }
          logFirestoreError(err, OperationType.LIST, COLLECTIONS.BONUSES);
          throw err;
        }
      },
      {
        force: forceRefresh,
        forceManual: forceRefresh,
        fallback: async () => {
          const idb = await idbCacheGet<MonthlyEmulationBonus[]>(getCombinedIdbKeys(normYear).bonuses);
          if (Array.isArray(idb) && idb.length > 0) {
            return deduplicateBonuses(idb);
          }
          return deduplicateBonuses(getLocalCache<MonthlyEmulationBonus[]>(lKey, []));
        }
      }
    );
  },

  /**
   * Đọc trạng thái khóa tháng của cả năm học.
   */
  async getLocksForYear(
    schoolYear: string,
    forceRefresh = false
  ): Promise<Record<number, MonthlyEmulationLock>> {
    const normYear = normalizeAcademicYear(schoolYear);
    const lKey = locksCacheKey(normYear);

    return cachedFirestoreFetch<Record<number, MonthlyEmulationLock>>(
      `combinedEmulation:locks:${normYear}`,
      CACHE_TTL_MS,
      async () => {
        const q = query(collection(db, COLLECTIONS.LOCKS), where('schoolYear', '==', normYear));
        const mapSnap = (snap: any) => {
          const map: Record<number, MonthlyEmulationLock> = {};
          snap.docs.forEach((d: any) => {
            const data = { id: d.id, ...(d.data() as any) } as MonthlyEmulationLock;
            if (data.monthNumber) {
              map[Number(data.monthNumber)] = data;
            }
          });
          return map;
        };
        try {
          const snap = await getDocsFromServer(q);
          const map = mapSnap(snap);
          setLocalCache(lKey, map);
          await idbCacheSet(getCombinedIdbKeys(normYear).locks, map);
          reportFirestoreSuccess();
          return map;
        } catch (err) {
          reportFirestoreError(err);
          try {
            const cacheSnap = await getDocsFromCache(q);
            if (!cacheSnap.empty) {
              const map = mapSnap(cacheSnap);
              setLocalCache(lKey, map);
              await idbCacheSet(getCombinedIdbKeys(normYear).locks, map);
              return map;
            }
          } catch {
            // ignore persistent cache miss
          }
          logFirestoreError(err, OperationType.LIST, COLLECTIONS.LOCKS);
          throw err;
        }
      },
      {
        force: forceRefresh,
        forceManual: forceRefresh,
        fallback: async () => {
          const idb = await idbCacheGet<Record<number, MonthlyEmulationLock>>(
            getCombinedIdbKeys(normYear).locks
          );
          if (idb && Object.keys(idb).length > 0) return idb;
          return getLocalCache<Record<number, MonthlyEmulationLock>>(lKey, {});
        }
      }
    );
  },

  /**
   * Đọc nhật ký lịch sử cập nhật điểm thưởng và khóa/mở khóa tháng.
   */
  async getBonusLogsForYear(
    schoolYear: string,
    forceRefresh = false
  ): Promise<MonthlyEmulationBonusLog[]> {
    const normYear = normalizeAcademicYear(schoolYear);
    const lKey = logsCacheKey(normYear);

    return cachedFirestoreFetch<MonthlyEmulationBonusLog[]>(
      `combinedEmulation:logs:${normYear}`,
      CACHE_TTL_MS,
      async () => {
        const q = query(collection(db, COLLECTIONS.LOGS), where('schoolYear', '==', normYear));
        try {
          const snap = await getDocsFromServer(q);
          const list = snap.docs
            .map(d => ({ id: d.id, ...(d.data() as any) } as MonthlyEmulationBonusLog))
            .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
          setLocalCache(lKey, list);
          await idbCacheSet(getCombinedIdbKeys(normYear).logs, list);
          reportFirestoreSuccess();
          return list;
        } catch (err) {
          reportFirestoreError(err);
          try {
            const cacheSnap = await getDocsFromCache(q);
            if (!cacheSnap.empty) {
              const list = cacheSnap.docs
                .map(d => ({ id: d.id, ...(d.data() as any) } as MonthlyEmulationBonusLog))
                .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
              setLocalCache(lKey, list);
              await idbCacheSet(getCombinedIdbKeys(normYear).logs, list);
              return list;
            }
          } catch {
            // ignore persistent cache miss
          }
          logFirestoreError(err, OperationType.LIST, COLLECTIONS.LOGS);
          throw err;
        }
      },
      {
        force: forceRefresh,
        forceManual: forceRefresh,
        fallback: async () => {
          const idb = await idbCacheGet<MonthlyEmulationBonusLog[]>(getCombinedIdbKeys(normYear).logs);
          if (Array.isArray(idb) && idb.length > 0) return idb;
          return getLocalCache<MonthlyEmulationBonusLog[]>(lKey, []);
        }
      }
    );
  },

  /**
   * Kiểm tra trực tiếp trạng thái khóa của 1 tháng trước khi ghi dữ liệu.
   */
  async getMonthLockDirect(
    schoolYear: string,
    monthNumber: number
  ): Promise<MonthlyEmulationLock | null> {
    const normYear = normalizeAcademicYear(schoolYear);
    const docId = buildMonthLockDocId(normYear, monthNumber);
    const docRef = doc(db, COLLECTIONS.LOCKS, docId);
    try {
      const snap = await getDoc(docRef);
      if (!snap.exists()) return null;
      return { id: snap.id, ...(snap.data() as any) } as MonthlyEmulationLock;
    } catch {
      try {
        const cacheSnap = await getDocFromCache(docRef);
        if (cacheSnap.exists()) {
          return { id: cacheSnap.id, ...(cacheSnap.data() as any) } as MonthlyEmulationLock;
        }
      } catch {
        // ignore
      }
      const idb = await idbCacheGet<Record<number, MonthlyEmulationLock>>(
        getCombinedIdbKeys(normYear).locks
      );
      if (idb && idb[monthNumber]) return idb[monthNumber];
      const cached = getLocalCache<Record<number, MonthlyEmulationLock>>(locksCacheKey(normYear), {});
      return cached[monthNumber] || null;
    }
  },

  /**
   * Lưu/cập nhật điểm thưởng cuối tháng cho 1 lớp.
   * Ghi tách biệt vào collection `monthly_emulation_bonuses`, KHÔNG bao giờ ghi vào module nguồn.
   */
  async saveClassMonthlyBonus(params: {
    schoolYear: string;
    monthNumber: number;
    classId: string;
    className: string;
    bonusPoints: number;
    reason: string;
    note: string;
    actor: CombinedEmulationActor;
    isAdmin: boolean;
    existingBonus?: MonthlyEmulationBonus | null;
  }): Promise<MonthlyEmulationBonus> {
    const normYear = normalizeAcademicYear(params.schoolYear);
    const monthNumber = Number(params.monthNumber);

    // Kiểm tra khóa tháng trước khi lưu
    const lockRecord = await this.getMonthLockDirect(normYear, monthNumber);
    if (lockRecord?.isLocked && !params.isAdmin) {
      throw new Error(
        `Kết quả Tháng ${monthNumber} đã bị khóa. Chỉ tài khoản Quản trị viên mới có quyền mở khóa và điều chỉnh.`
      );
    }

    const docId = buildBonusDocId(normYear, monthNumber, params.classId);
    const nowIso = new Date().toISOString();
    const numericBonus = roundScore2(Number(params.bonusPoints) || 0);
    const trimmedReason = String(params.reason || '').trim().slice(0, 300);
    const trimmedNote = String(params.note || '').trim().slice(0, 1000);

    const prevPoints = params.existingBonus?.bonusPoints;
    const isClear = numericBonus === 0 && !trimmedReason && !trimmedNote;

    const record: MonthlyEmulationBonus = {
      id: docId,
      schoolYear: normYear,
      monthNumber,
      classId: params.classId,
      className: params.className,
      bonusPoints: numericBonus,
      reason: trimmedReason,
      note: trimmedNote,
      enteredByUid: params.actor.uid || 'unknown',
      enteredByName: params.actor.fullName || params.actor.username || 'Cán bộ',
      enteredByRole: params.actor.role || '',
      createdAt: params.existingBonus?.createdAt || nowIso,
      updatedAt: nowIso
    };

    const logId = `bonus_log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const logRecord: MonthlyEmulationBonusLog = {
      id: logId,
      schoolYear: normYear,
      monthNumber,
      classId: params.classId,
      className: params.className,
      action: isClear ? 'CLEAR_BONUS' : params.existingBonus ? 'UPDATE_BONUS' : 'SET_BONUS',
      previousBonusPoints: typeof prevPoints === 'number' ? prevPoints : 0,
      newBonusPoints: numericBonus,
      reason: trimmedReason,
      note: trimmedNote,
      performedByUid: record.enteredByUid,
      performedByName: record.enteredByName,
      performedByRole: record.enteredByRole,
      timestamp: nowIso
    };

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, COLLECTIONS.BONUSES, docId), stripUndefined(record), { merge: true });
      batch.set(doc(db, COLLECTIONS.LOGS, logId), stripUndefined(logRecord));
      await batch.commit();
      reportFirestoreSuccess();
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.WRITE, `${COLLECTIONS.BONUSES}/${docId}`);
      throw new Error('Không thể lưu điểm thưởng lên cơ sở dữ liệu. Vui lòng thử lại.');
    }

    // Update local cache + invalidate TTL cache
    const cachedBonuses = getLocalCache<MonthlyEmulationBonus[]>(bonusesCacheKey(normYear), []);
    const nextBonuses = deduplicateBonuses([
      ...cachedBonuses.filter(b => b.id !== docId),
      record
    ]);
    setLocalCache(bonusesCacheKey(normYear), nextBonuses);
    await idbCacheSet(getCombinedIdbKeys(normYear).bonuses, nextBonuses);
    invalidateFirestoreCache(`combinedEmulation:bonuses:${normYear}`);

    const cachedLogs = getLocalCache<MonthlyEmulationBonusLog[]>(logsCacheKey(normYear), []);
    const nextLogs = [logRecord, ...cachedLogs].slice(0, 500);
    setLocalCache(logsCacheKey(normYear), nextLogs);
    await idbCacheSet(getCombinedIdbKeys(normYear).logs, nextLogs);
    invalidateFirestoreCache(`combinedEmulation:logs:${normYear}`);

    return record;
  },

  /**
   * Lưu hàng loạt điểm thưởng cuối tháng cho nhiều lớp trong 1 tháng.
   */
  async saveBatchMonthlyBonuses(params: {
    schoolYear: string;
    monthNumber: number;
    entries: {
      classId: string;
      className: string;
      bonusPoints: number;
      reason: string;
      note: string;
      existingBonus?: MonthlyEmulationBonus | null;
    }[];
    actor: CombinedEmulationActor;
    isAdmin: boolean;
  }): Promise<MonthlyEmulationBonus[]> {
    const normYear = normalizeAcademicYear(params.schoolYear);
    const monthNumber = Number(params.monthNumber);

    const lockRecord = await this.getMonthLockDirect(normYear, monthNumber);
    if (lockRecord?.isLocked && !params.isAdmin) {
      throw new Error(
        `Kết quả Tháng ${monthNumber} đã bị khóa. Chỉ tài khoản Quản trị viên mới có quyền mở khóa và điều chỉnh.`
      );
    }

    const nowIso = new Date().toISOString();
    const savedRecords: MonthlyEmulationBonus[] = [];
    const newLogs: MonthlyEmulationBonusLog[] = [];

    const batch = writeBatch(db);

    params.entries.forEach((entry, idx) => {
      const docId = buildBonusDocId(normYear, monthNumber, entry.classId);
      const numericBonus = roundScore2(Number(entry.bonusPoints) || 0);
      const trimmedReason = String(entry.reason || '').trim().slice(0, 300);
      const trimmedNote = String(entry.note || '').trim().slice(0, 1000);

      const prevBonus = entry.existingBonus;
      const prevPts = prevBonus?.bonusPoints ?? 0;
      const prevReason = (prevBonus?.reason || '').trim();
      const prevNote = (prevBonus?.note || '').trim();

      // Bỏ qua các lớp không thay đổi gì để tiết kiệm lượt ghi & giữ nhật ký sạch
      if (
        prevBonus &&
        roundScore2(prevPts) === numericBonus &&
        prevReason === trimmedReason &&
        prevNote === trimmedNote
      ) {
        return;
      }
      if (!prevBonus && numericBonus === 0 && !trimmedReason && !trimmedNote) {
        return;
      }

      const record: MonthlyEmulationBonus = {
        id: docId,
        schoolYear: normYear,
        monthNumber,
        classId: entry.classId,
        className: entry.className,
        bonusPoints: numericBonus,
        reason: trimmedReason,
        note: trimmedNote,
        enteredByUid: params.actor.uid || 'unknown',
        enteredByName: params.actor.fullName || params.actor.username || 'Cán bộ',
        enteredByRole: params.actor.role || '',
        createdAt: prevBonus?.createdAt || nowIso,
        updatedAt: nowIso
      };

      const isClear = numericBonus === 0 && !trimmedReason && !trimmedNote;
      const logId = `bonus_log_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const logRecord: MonthlyEmulationBonusLog = {
        id: logId,
        schoolYear: normYear,
        monthNumber,
        classId: entry.classId,
        className: entry.className,
        action: isClear ? 'CLEAR_BONUS' : prevBonus ? 'UPDATE_BONUS' : 'SET_BONUS',
        previousBonusPoints: prevPts,
        newBonusPoints: numericBonus,
        reason: trimmedReason,
        note: trimmedNote,
        performedByUid: record.enteredByUid,
        performedByName: record.enteredByName,
        performedByRole: record.enteredByRole,
        timestamp: nowIso
      };

      batch.set(doc(db, COLLECTIONS.BONUSES, docId), stripUndefined(record), { merge: true });
      batch.set(doc(db, COLLECTIONS.LOGS, logId), stripUndefined(logRecord));
      savedRecords.push(record);
      newLogs.push(logRecord);
    });

    if (savedRecords.length === 0) {
      return [];
    }

    try {
      await batch.commit();
      reportFirestoreSuccess();
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.WRITE, COLLECTIONS.BONUSES);
      throw new Error('Không thể lưu danh sách điểm thưởng lên cơ sở dữ liệu.');
    }

    const cachedBonuses = getLocalCache<MonthlyEmulationBonus[]>(bonusesCacheKey(normYear), []);
    const savedIds = new Set(savedRecords.map(r => r.id));
    const nextBonuses = deduplicateBonuses([
      ...cachedBonuses.filter(b => !savedIds.has(b.id)),
      ...savedRecords
    ]);
    setLocalCache(bonusesCacheKey(normYear), nextBonuses);
    await idbCacheSet(getCombinedIdbKeys(normYear).bonuses, nextBonuses);
    invalidateFirestoreCache(`combinedEmulation:bonuses:${normYear}`);

    const cachedLogs = getLocalCache<MonthlyEmulationBonusLog[]>(logsCacheKey(normYear), []);
    const nextLogs = [...newLogs, ...cachedLogs].slice(0, 500);
    setLocalCache(logsCacheKey(normYear), nextLogs);
    await idbCacheSet(getCombinedIdbKeys(normYear).logs, nextLogs);
    invalidateFirestoreCache(`combinedEmulation:logs:${normYear}`);

    return savedRecords;
  },

  /**
   * Khóa kết quả thi đua tổng hợp của 1 tháng (tự động lưu snapshot ngưỡng xếp loại tại thời điểm chốt).
   */
  async lockMonth(params: {
    schoolYear: string;
    monthNumber: number;
    actor: CombinedEmulationActor;
    classificationSnapshot?: CombinedClassificationTier[];
  }): Promise<MonthlyEmulationLock> {
    const normYear = normalizeAcademicYear(params.schoolYear);
    const monthNumber = Number(params.monthNumber);
    const docId = buildMonthLockDocId(normYear, monthNumber);
    const nowIso = new Date().toISOString();

    const lockRecord: MonthlyEmulationLock = {
      id: docId,
      schoolYear: normYear,
      monthNumber,
      isLocked: true,
      lockedAt: nowIso,
      lockedByUid: params.actor.uid || 'admin',
      lockedByName: params.actor.fullName || params.actor.username || 'Ban Giám hiệu',
      ...(params.classificationSnapshot && params.classificationSnapshot.length > 0
        ? {
            classificationSnapshot: normalizeCombinedClassificationTiers(params.classificationSnapshot),
            classificationSnapshotUpdatedAt: nowIso,
            classificationSnapshotUpdatedBy: params.actor.fullName || params.actor.username || 'Ban Giám hiệu'
          }
        : {}),
      updatedAt: nowIso
    };

    const logId = `lock_log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const logRecord: MonthlyEmulationBonusLog = {
      id: logId,
      schoolYear: normYear,
      monthNumber,
      action: 'LOCK_MONTH',
      reason: `Khóa kết quả thi đua tổng hợp Tháng ${monthNumber}`,
      performedByUid: lockRecord.lockedByUid || 'admin',
      performedByName: lockRecord.lockedByName || 'Ban Giám hiệu',
      performedByRole: params.actor.role || '',
      timestamp: nowIso
    };

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, COLLECTIONS.LOCKS, docId), stripUndefined(lockRecord), { merge: true });
      batch.set(doc(db, COLLECTIONS.LOGS, logId), stripUndefined(logRecord));
      await batch.commit();
      reportFirestoreSuccess();
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.WRITE, `${COLLECTIONS.LOCKS}/${docId}`);
      throw new Error('Không thể khóa kết quả tháng trên cơ sở dữ liệu.');
    }

    const cachedLocks = getLocalCache<Record<number, MonthlyEmulationLock>>(locksCacheKey(normYear), {});
    cachedLocks[monthNumber] = lockRecord;
    setLocalCache(locksCacheKey(normYear), cachedLocks);
    await idbCacheSet(getCombinedIdbKeys(normYear).locks, cachedLocks);
    invalidateFirestoreCache(`combinedEmulation:locks:${normYear}`);

    const cachedLogs = getLocalCache<MonthlyEmulationBonusLog[]>(logsCacheKey(normYear), []);
    const nextLogs = [logRecord, ...cachedLogs].slice(0, 500);
    setLocalCache(logsCacheKey(normYear), nextLogs);
    await idbCacheSet(getCombinedIdbKeys(normYear).logs, nextLogs);
    invalidateFirestoreCache(`combinedEmulation:logs:${normYear}`);

    return lockRecord;
  },

  /**
   * Mở khóa kết quả thi đua tổng hợp của 1 tháng.
   * BẮT BUỘC chỉ tài khoản Quản trị viên (isAdmin === true) mới được phép thực hiện.
   */
  async unlockMonth(params: {
    schoolYear: string;
    monthNumber: number;
    reason: string;
    actor: CombinedEmulationActor;
    isAdmin: boolean;
  }): Promise<MonthlyEmulationLock> {
    if (!params.isAdmin) {
      throw new Error('Chỉ tài khoản Quản trị hệ thống (ADMIN) mới được phép mở khóa kết quả tháng.');
    }

    const trimmedReason = String(params.reason || '').trim().slice(0, 300);
    if (!trimmedReason) {
      throw new Error('Vui lòng nhập lý do mở khóa kết quả tháng.');
    }

    const normYear = normalizeAcademicYear(params.schoolYear);
    const monthNumber = Number(params.monthNumber);
    const docId = buildMonthLockDocId(normYear, monthNumber);
    const nowIso = new Date().toISOString();

    const lockRecord: MonthlyEmulationLock = {
      id: docId,
      schoolYear: normYear,
      monthNumber,
      isLocked: false,
      unlockedAt: nowIso,
      unlockedByUid: params.actor.uid || 'admin',
      unlockedByName: params.actor.fullName || params.actor.username || 'Quản trị viên',
      unlockReason: trimmedReason,
      updatedAt: nowIso
    };

    const logId = `unlock_log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const logRecord: MonthlyEmulationBonusLog = {
      id: logId,
      schoolYear: normYear,
      monthNumber,
      action: 'UNLOCK_MONTH',
      reason: trimmedReason,
      performedByUid: lockRecord.unlockedByUid || 'admin',
      performedByName: lockRecord.unlockedByName || 'Quản trị viên',
      performedByRole: params.actor.role || 'ADMIN',
      timestamp: nowIso
    };

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, COLLECTIONS.LOCKS, docId), stripUndefined(lockRecord), { merge: true });
      batch.set(doc(db, COLLECTIONS.LOGS, logId), stripUndefined(logRecord));
      await batch.commit();
      reportFirestoreSuccess();
    } catch (err) {
      reportFirestoreError(err);
      logFirestoreError(err, OperationType.WRITE, `${COLLECTIONS.LOCKS}/${docId}`);
      throw new Error('Không thể mở khóa kết quả tháng trên cơ sở dữ liệu.');
    }

    const cachedLocks = getLocalCache<Record<number, MonthlyEmulationLock>>(locksCacheKey(normYear), {});
    cachedLocks[monthNumber] = lockRecord;
    setLocalCache(locksCacheKey(normYear), cachedLocks);
    await idbCacheSet(getCombinedIdbKeys(normYear).locks, cachedLocks);
    invalidateFirestoreCache(`combinedEmulation:locks:${normYear}`);

    const cachedLogs = getLocalCache<MonthlyEmulationBonusLog[]>(logsCacheKey(normYear), []);
    const nextLogs = [logRecord, ...cachedLogs].slice(0, 500);
    setLocalCache(logsCacheKey(normYear), nextLogs);
    await idbCacheSet(getCombinedIdbKeys(normYear).logs, nextLogs);
    invalidateFirestoreCache(`combinedEmulation:logs:${normYear}`);

    return lockRecord;
  },

  /**
   * Tính bảng tổng hợp thi đua 1 tháng từ dữ liệu chỉ đọc của 2 module nguồn + bảng điểm thưởng riêng.
   * Công thức chuẩn:
   *   Điểm bình quân = (Điểm nền nếp tháng + Điểm học tập tháng) / 2
   *   Tổng điểm tháng = Điểm bình quân + Điểm thưởng cuối tháng
   */
  calculateMonthlyCombinedResults(params: {
    classes: ClassInfo[];
    violations: YouthViolationRecord[];
    disciplineSettings: YouthDisciplineSettings;
    criteria: YouthDisciplineCriterion[];
    students: Student[];
    academicRecords: ClassAcademicEmulationRecord[];
    academicConfig: AcademicEmulationConfig;
    bonuses: MonthlyEmulationBonus[];
    classifications: YouthClassificationConfig[];
    classificationConfig?: CombinedClassificationConfig | CombinedClassificationTier[] | null;
    monthLock?: MonthlyEmulationLock | null;
    monthNumber: number;
    schoolYear: string;
  }): MonthlyCombinedRow[] {
    const {
      classes,
      violations,
      disciplineSettings,
      criteria,
      students,
      academicRecords,
      academicConfig,
      bonuses,
      classifications,
      classificationConfig,
      monthLock,
      monthNumber,
      schoolYear
    } = params;

    // Nếu tháng đã khóa và có snapshot ngưỡng xếp loại lịch sử -> bảo toàn xếp loại đã chốt
    const effectiveClassificationTiers =
      monthLock?.isLocked &&
      Array.isArray(monthLock.classificationSnapshot) &&
      monthLock.classificationSnapshot.length > 0
        ? monthLock.classificationSnapshot
        : classificationConfig;

    const normYear = normalizeAcademicYear(schoolYear);

    // 1. Điểm nền nếp tháng (CHỈ ĐỌC từ module Đoàn TN - Theo dõi theo Lớp)
    const disciplineSummaries = youthDisciplineService.calculateClassSummaries(
      classes,
      violations,
      disciplineSettings,
      0,
      schoolYear,
      students,
      criteria,
      monthNumber
    );
    const disciplineMap = new Map(disciplineSummaries.map(d => [d.classId, d]));

    // 2. Điểm học tập tháng (CHỈ ĐỌC từ module Theo dõi học tập)
    const academicSummaries = academicEmulationService.calculateMonthlySummary(
      classes,
      academicRecords,
      monthNumber,
      schoolYear,
      academicConfig
    );
    const academicMap = new Map(academicSummaries.map(a => [a.classId, a]));

    // 3. Điểm thưởng cuối tháng (TÁCH BIỆT, mỗi lớp tối đa 1 bản ghi/tháng -> không tính trùng)
    const dedupBonuses = deduplicateBonuses(bonuses);
    const bonusMap = new Map<string, MonthlyEmulationBonus>();
    dedupBonuses.forEach(b => {
      if (Number(b.monthNumber) === Number(monthNumber) && normalizeAcademicYear(b.schoolYear) === normYear) {
        bonusMap.set(b.classId, b);
      }
    });

    const rows: MonthlyCombinedRow[] = classes.map(cls => {
      const disc = disciplineMap.get(cls.id);
      const acad = academicMap.get(cls.id);
      const bonusRec = bonusMap.get(cls.id) || null;

      const disciplineScore = roundScore2(disc ? disc.finalScore : (disciplineSettings?.baseScore || 100));
      const academicScore = roundScore2(acad ? acad.averageScore : 0);
      const recordedWeeks = acad ? acad.weekScores.filter(ws => ws.hasRecord).length : 0;

      const averageBaseScore = roundScore2((disciplineScore + academicScore) / 2);
      const bonusPoints = roundScore2(bonusRec ? Number(bonusRec.bonusPoints) || 0 : 0);
      const totalMonthScore = roundScore2(averageBaseScore + bonusPoints);

      const classif = classifyCombinedScore(
        totalMonthScore,
        schoolYear,
        classifications,
        effectiveClassificationTiers
      );

      return {
        classId: cls.id,
        className: cls.name,
        grade: cls.grade || (cls.name.startsWith('10') ? 10 : cls.name.startsWith('11') ? 11 : 12),
        homeroomTeacherName: cls.homeroomTeacherName,
        monthNumber,
        disciplineScore,
        disciplineViolationCount: disc?.violationCount || 0,
        disciplineMinusPoints: disc?.totalMinusPoints || 0,
        academicScore,
        academicRecordedWeeks: recordedWeeks,
        hasAcademicData: recordedWeeks > 0,
        hasDisciplineData: (disc?.violationCount || 0) > 0,
        averageBaseScore,
        bonusPoints,
        bonusRecord: bonusRec,
        totalMonthScore,
        rank: 1,
        classification: classif.name,
        classificationColor: classif.color
      };
    });

    // Xếp hạng giảm dần theo Tổng điểm tháng (đồng hạng khi bằng điểm)
    rows.sort((a, b) => {
      if (b.totalMonthScore !== a.totalMonthScore) return b.totalMonthScore - a.totalMonthScore;
      if (b.averageBaseScore !== a.averageBaseScore) return b.averageBaseScore - a.averageBaseScore;
      if (b.disciplineScore !== a.disciplineScore) return b.disciplineScore - a.disciplineScore;
      if (b.academicScore !== a.academicScore) return b.academicScore - a.academicScore;
      return a.className.localeCompare(b.className, 'vi', { numeric: true });
    });

    rows.forEach((r, idx, arr) => {
      if (idx > 0 && r.totalMonthScore === arr[idx - 1].totalMonthScore) {
        r.rank = arr[idx - 1].rank;
      } else {
        r.rank = idx + 1;
      }
    });

    return rows;
  },

  /**
   * Tính toàn bộ kết quả 9 tháng trong năm học (T9..T5) một lần để tái sử dụng cho
   * Học kỳ I, Học kỳ II và Cả năm — đảm bảo mỗi tháng chỉ tính đúng 1 lần, tuyệt đối không tính trùng điểm thưởng.
   */
  calculateAllMonthsResults(params: {
    classes: ClassInfo[];
    violations: YouthViolationRecord[];
    disciplineSettings: YouthDisciplineSettings;
    criteria: YouthDisciplineCriterion[];
    students: Student[];
    academicRecords: ClassAcademicEmulationRecord[];
    academicConfig: AcademicEmulationConfig;
    bonuses: MonthlyEmulationBonus[];
    classifications: YouthClassificationConfig[];
    classificationConfig?: CombinedClassificationConfig | CombinedClassificationTier[] | null;
    locksByMonth?: Record<number, MonthlyEmulationLock>;
    schoolYear: string;
  }): Record<number, MonthlyCombinedRow[]> {
    const map: Record<number, MonthlyCombinedRow[]> = {};
    for (const m of SCHOOL_YEAR_MONTHS) {
      map[m] = this.calculateMonthlyCombinedResults({
        ...params,
        monthLock: params.locksByMonth?.[m] || null,
        monthNumber: m
      });
    }
    return map;
  },

  /**
   * Tổng hợp kết quả Học kỳ I / Học kỳ II / Cả năm từ các tháng thuộc kỳ tương ứng.
   * Mỗi tháng `m` trong `includedMonths` được khử trùng bằng Set -> mỗi điểm thưởng tháng chỉ cộng ĐÚNG 1 LẦN.
   */
  calculatePeriodCombinedResults(params: {
    classes: ClassInfo[];
    periodMode: 'semester_1' | 'semester_2' | 'full_year';
    includedMonths: number[];
    monthlyResultsByMonth: Record<number, MonthlyCombinedRow[]>;
    classifications: YouthClassificationConfig[];
    classificationConfig?: CombinedClassificationConfig | CombinedClassificationTier[] | null;
    schoolYear: string;
  }): PeriodCombinedRow[] {
    const {
      classes,
      periodMode,
      monthlyResultsByMonth,
      classifications,
      classificationConfig,
      schoolYear
    } = params;

    // Khử trùng tuyệt đối danh sách tháng của kỳ
    const uniqueMonths = Array.from(new Set(params.includedMonths));
    const divisor = uniqueMonths.length > 0 ? uniqueMonths.length : 1;

    // Index nhanh theo [month][classId]
    const monthClassLookup = new Map<number, Map<string, MonthlyCombinedRow>>();
    uniqueMonths.forEach(m => {
      const mRows = monthlyResultsByMonth[m] || [];
      monthClassLookup.set(m, new Map(mRows.map(r => [r.classId, r])));
    });

    const rows: PeriodCombinedRow[] = classes.map(cls => {
      let sumDiscipline = 0;
      let sumAcademic = 0;
      let sumBonus = 0;
      let sumTotalMonth = 0;
      const monthlyDetails: PeriodMonthDetailItem[] = [];

      uniqueMonths.forEach(m => {
        const mRow = monthClassLookup.get(m)?.get(cls.id);
        const discScore = mRow ? mRow.disciplineScore : 100;
        const acadScore = mRow ? mRow.academicScore : 0;
        const avgBase = mRow ? mRow.averageBaseScore : roundScore2((discScore + acadScore) / 2);
        const bonus = mRow ? mRow.bonusPoints : 0;
        const totalM = mRow ? mRow.totalMonthScore : roundScore2(avgBase + bonus);

        sumDiscipline += discScore;
        sumAcademic += acadScore;
        sumBonus += bonus;
        sumTotalMonth += totalM;

        monthlyDetails.push({
          monthNumber: m,
          disciplineScore: discScore,
          academicScore: acadScore,
          averageBaseScore: avgBase,
          bonusPoints: bonus,
          totalMonthScore: totalM,
          reason: mRow?.bonusRecord?.reason,
          note: mRow?.bonusRecord?.note,
          enteredByName: mRow?.bonusRecord?.enteredByName,
          updatedAt: mRow?.bonusRecord?.updatedAt
        });
      });

      const avgDisciplineScore = roundScore2(sumDiscipline / divisor);
      const avgAcademicScore = roundScore2(sumAcademic / divisor);
      const avgBaseScore = roundScore2((avgDisciplineScore + avgAcademicScore) / 2);
      const totalBonusPoints = roundScore2(sumBonus);
      const avgBonusPointsPerMonth = roundScore2(totalBonusPoints / divisor);
      // Tổng điểm kỳ = Bình quân tổng điểm các tháng trong kỳ (= avgBaseScore + avgBonusPointsPerMonth)
      // Không cộng lại lần 2 => tuyệt đối không tính trùng điểm thưởng!
      const totalPeriodScore = roundScore2(sumTotalMonth / divisor);

      const classif = classifyCombinedScore(
        totalPeriodScore,
        schoolYear,
        classifications,
        classificationConfig
      );

      return {
        classId: cls.id,
        className: cls.name,
        grade: cls.grade || (cls.name.startsWith('10') ? 10 : cls.name.startsWith('11') ? 11 : 12),
        homeroomTeacherName: cls.homeroomTeacherName,
        periodMode,
        includedMonths: uniqueMonths,
        avgDisciplineScore,
        avgAcademicScore,
        avgBaseScore,
        totalBonusPoints,
        avgBonusPointsPerMonth,
        totalPeriodScore,
        monthlyDetails,
        rank: 1,
        classification: classif.name,
        classificationColor: classif.color
      };
    });

    rows.sort((a, b) => {
      if (b.totalPeriodScore !== a.totalPeriodScore) return b.totalPeriodScore - a.totalPeriodScore;
      if (b.avgBaseScore !== a.avgBaseScore) return b.avgBaseScore - a.avgBaseScore;
      if (b.avgDisciplineScore !== a.avgDisciplineScore) return b.avgDisciplineScore - a.avgDisciplineScore;
      return a.className.localeCompare(b.className, 'vi', { numeric: true });
    });

    rows.forEach((r, idx, arr) => {
      if (idx > 0 && r.totalPeriodScore === arr[idx - 1].totalPeriodScore) {
        r.rank = arr[idx - 1].rank;
      } else {
        r.rank = idx + 1;
      }
    });

    return rows;
  },

  /**
   * Trả về thông tin tuần học với khoảng thời gian đầy đủ từ Thứ Hai đến Chủ nhật.
   */
  getWeeklyDisplayRange(weekNumber: number, schoolYear: string): WeeklyDisplayRange {
    const safeWeek = Math.max(1, Math.min(45, Number(weekNumber) || 1));
    const info = getWeekInfoByNumber(safeWeek, schoolYear);
    const monday = info.startDate;
    const sunday = info.weekSunday || addDays(monday, 6);
    const mondayStr = format(monday, 'dd/MM/yyyy');
    const sundayStr = format(sunday, 'dd/MM/yyyy');
    const mondayIso = info.startDateIso;
    const sundayIso = info.weekSundayIso || format(sunday, 'yyyy-MM-dd');
    const padNum = String(safeWeek).padStart(2, '0');
    const monthNumber = getMonthForSchoolWeek(safeWeek, schoolYear);

    return {
      weekNumber: safeWeek,
      weekLabel: `Tuần ${padNum}`,
      mondayStr,
      sundayStr,
      mondayIso,
      sundayIso,
      fullRangeText: `Thứ Hai ${mondayStr} – Chủ nhật ${sundayStr}`,
      shortRangeText: `${mondayStr} – ${sundayStr}`,
      monthNumber
    };
  },

  /**
   * Xác định nhanh các tuần trong năm học đã có dữ liệu nguồn (Nền nếp / Học tập)
   * từ dữ liệu đã tải sẵn trong bộ nhớ — KHÔNG phát sinh thêm truy vấn Firestore.
   */
  getWeekDataAvailabilityMap(params: {
    violations: YouthViolationRecord[];
    disciplineWeeklyLocks: Record<number, YouthWeeklyLockRecord>;
    academicRecords: ClassAcademicEmulationRecord[];
    schoolYear: string;
  }): Record<number, { hasDiscipline: boolean; hasAcademic: boolean; academicClassCount: number }> {
    const { violations, disciplineWeeklyLocks, academicRecords, schoolYear } = params;
    const normYear = normalizeAcademicYear(schoolYear);
    const map: Record<number, { hasDiscipline: boolean; hasAcademic: boolean; academicClassCount: number }> = {};

    const ensure = (w: number) => {
      if (!map[w]) {
        map[w] = { hasDiscipline: false, hasAcademic: false, academicClassCount: 0 };
      }
      return map[w];
    };

    // 1. Tuần có khóa hoặc vi phạm nền nếp hợp lệ
    Object.values(disciplineWeeklyLocks || {}).forEach(lock => {
      if (lock?.isLocked && lock.weekNumber >= 1 && lock.weekNumber <= 45) {
        ensure(Number(lock.weekNumber)).hasDiscipline = true;
      }
    });

    (violations || []).forEach(v => {
      if (v.status === 'TU_CHOI' || (v.status as any) === 'NHAP') return;
      const vYear = normalizeAcademicYear(v.schoolYear);
      if (v.schoolYear && vYear !== normYear) return;
      const w = Number(v.weekNumber || 0);
      if (w >= 1 && w <= 45) {
        ensure(w).hasDiscipline = true;
      }
    });

    // 2. Tuần có bản ghi học tập đã lưu thực tế
    const academicClassSetByWeek = new Map<number, Set<string>>();
    (academicRecords || []).forEach(r => {
      const rYear = normalizeAcademicYear(r.schoolYear);
      if (rYear !== normYear) return;
      const w = Number(r.weekNumber || 0);
      if (w >= 1 && w <= 45) {
        if (!academicClassSetByWeek.has(w)) {
          academicClassSetByWeek.set(w, new Set());
        }
        academicClassSetByWeek.get(w)!.add(r.classId || r.className);
      }
    });

    academicClassSetByWeek.forEach((clsSet, w) => {
      const entry = ensure(w);
      entry.hasAcademic = clsSet.size > 0;
      entry.academicClassCount = clsSet.size;
    });

    return map;
  },

  /**
   * Tổng hợp kết quả thi đua theo TUẦN từ dữ liệu thực tế (chỉ đọc) của 2 module nguồn:
   * - Đoàn TN – Nền nếp học sinh (`youthDisciplineService.calculateClassSummaries`)
   * - Theo dõi học tập (`academic_emulation_records`)
   *
   * Công thức chuẩn:
   *   Điểm tổng hợp tuần = (Điểm nền nếp tuần + Điểm học tập tuần) / 2
   *   (50% Nền nếp + 50% Học tập, KHÔNG tự ý quy đổi, KHÔNG cộng điểm thưởng cuối tháng,
   *    KHÔNG tự gán 0 hay 100 khi chưa có kết quả nguồn).
   */
  calculateWeeklyCombinedResults(params: {
    classes: ClassInfo[];
    violations: YouthViolationRecord[];
    disciplineSettings: YouthDisciplineSettings;
    disciplineWeeklyLocks: Record<number, YouthWeeklyLockRecord>;
    criteria: YouthDisciplineCriterion[];
    students: Student[];
    academicRecords: ClassAcademicEmulationRecord[];
    academicConfig: AcademicEmulationConfig;
    classifications: YouthClassificationConfig[];
    classificationConfig?: CombinedClassificationConfig | CombinedClassificationTier[] | null;
    weekNumber: number;
    schoolYear: string;
  }): WeeklyCombinedResult {
    const {
      classes,
      violations,
      disciplineSettings,
      disciplineWeeklyLocks,
      criteria,
      students,
      academicRecords,
      academicConfig,
      classifications,
      classificationConfig,
      weekNumber,
      schoolYear
    } = params;

    const safeWeek = Math.max(1, Math.min(45, Number(weekNumber) || 1));
    const normYear = normalizeAcademicYear(schoolYear);
    const weekRange = this.getWeeklyDisplayRange(safeWeek, schoolYear);
    const baseScore = disciplineSettings?.baseScore || 100;

    // 1. Lấy kết quả nền nếp tuần ĐÚNG CHUẨN từ youthDisciplineService (chỉ đọc)
    const disciplineSummaries = youthDisciplineService.calculateClassSummaries(
      classes,
      violations,
      disciplineSettings,
      safeWeek,
      schoolYear,
      students,
      criteria
    );
    const disciplineMap = new Map(disciplineSummaries.map(d => [d.classId, d]));

    // Lọc các vi phạm thuộc đúng tuần đang chọn để hiển thị trong cửa sổ chi tiết lớp
    const normalizeClassStr = (s?: string) => {
      if (!s) return '';
      return s.toLowerCase().replace(/^(lớp|lop|class|c_|c-)\s*/i, '').replace(/[^a-z0-9]/g, '');
    };

    const weekViolations = (violations || []).filter(v => {
      if (v.status === 'TU_CHOI' || (v.status as any) === 'NHAP') return false;
      if (schoolYear && schoolYear !== 'All') {
        const vY = normalizeAcademicYear(v.schoolYear);
        if (v.schoolYear && vY !== normYear) return false;
      }
      if (v.violationDate) {
        const dInfo = parseViolationDateInfo(v.violationDate);
        if (dInfo) {
          const inDateRange = dInfo.isoDate >= weekRange.mondayIso && dInfo.isoDate <= weekRange.sundayIso;
          if (!inDateRange && Number(v.weekNumber || 0) !== safeWeek) {
            return false;
          }
          return true;
        }
      }
      return Number(v.weekNumber || 0) === safeWeek;
    });

    const isDisciplineWeekLocked = Boolean(disciplineWeeklyLocks?.[safeWeek]?.isLocked);
    const totalWeekViolations = disciplineSummaries.reduce((sum, d) => sum + d.violationCount, 0);
    // Tuần có dữ liệu nền nếp khi đã có ít nhất 1 ghi nhận vi phạm trong tuần hoặc tuần đã được Đoàn TN chốt điểm
    const hasDisciplineWeekData =
      isDisciplineWeekLocked || totalWeekViolations > 0 || weekViolations.length > 0;

    // 2. Lấy bản ghi học tập thực tế đã lưu trong tuần đang chọn (chỉ đọc)
    const weekAcadRecords = (academicRecords || []).filter(
      r => normalizeAcademicYear(r.schoolYear) === normYear && Number(r.weekNumber) === safeWeek
    );
    const isAcademicWeekLocked = Array.isArray(academicConfig?.lockedWeeks)
      ? academicConfig.lockedWeeks.map(Number).includes(safeWeek)
      : false;

    const rows: WeeklyCombinedRow[] = classes.map(cls => {
      const disc = disciplineMap.get(cls.id);
      const clsNormId = normalizeClassStr(cls.id);
      const clsNormName = normalizeClassStr(cls.name);

      // Các vi phạm của riêng lớp này trong tuần (đã khử trùng theo ID)
      const seenVioIds = new Set<string>();
      const clsViolations: YouthViolationRecord[] = [];
      for (const v of weekViolations) {
        const vNormId = normalizeClassStr(v.classId);
        const vNormName = normalizeClassStr(v.className);
        let isMatch =
          (v.classId && cls.id && v.classId === cls.id) ||
          (v.className && cls.name && v.className.toLowerCase() === cls.name.toLowerCase()) ||
          (vNormId && clsNormId && vNormId === clsNormId) ||
          (vNormName && clsNormName && vNormName === clsNormName) ||
          (vNormId && clsNormName && vNormId === clsNormName) ||
          (vNormName && clsNormId && vNormName === clsNormId);

        if (!isMatch && v.studentId && v.studentId !== 'ALL_CLASS' && students.length > 0) {
          const stu = students.find(s => s.id === v.studentId || s.code === v.studentId);
          if (stu) {
            const stuNormClassId = normalizeClassStr(stu.classId);
            const stuNormClassName = normalizeClassStr(stu.className);
            if (
              (stu.classId && cls.id && stu.classId === cls.id) ||
              (stu.className && cls.name && stu.className.toLowerCase() === cls.name.toLowerCase()) ||
              (stuNormClassId && clsNormId && stuNormClassId === clsNormId) ||
              (stuNormClassName && clsNormName && stuNormClassName === clsNormName)
            ) {
              isMatch = true;
            }
          }
        }

        if (isMatch) {
          const vKey = v.id || `${v.violationDate}_${v.studentId}_${v.criterionId}`;
          if (!seenVioIds.has(vKey)) {
            seenVioIds.add(vKey);
            clsViolations.push(v);
          }
        }
      }

      // Nền nếp tuần: không tự gán 100 khi tuần chưa có dữ liệu nguồn
      const hasDisciplineData = hasDisciplineWeekData;
      const disciplineScore = hasDisciplineData
        ? roundScore2(disc ? disc.finalScore : baseScore)
        : null;

      // Học tập tuần: chỉ lấy kết quả thực tế đã lưu trong Firestore, không tự gán 0 khi chưa có bản ghi
      const canonicalAcadId = buildEmulationRecordId(normYear, safeWeek, cls.id);
      const acadRec =
        weekAcadRecords.find(r => r.id === canonicalAcadId) ||
        weekAcadRecords.find(r => r.classId === cls.id) ||
        weekAcadRecords.find(
          r => r.className?.trim().toLowerCase() === cls.name?.trim().toLowerCase()
        ) ||
        null;

      const hasAcademicData = Boolean(acadRec);
      const academicScore = acadRec
        ? roundScore2(
            typeof acadRec.totalScore === 'number'
              ? acadRec.totalScore
              : (acadRec.bonusPoints || 0) - (acadRec.deductionPoints || 0)
          )
        : null;

      const hasCompleteData = hasDisciplineData && hasAcademicData;
      const dataStatus: WeeklyDataStatus = hasCompleteData
        ? 'complete'
        : !hasDisciplineData && !hasAcademicData
          ? 'missing_both'
          : !hasAcademicData
            ? 'missing_academic'
            : 'missing_discipline';

      // Công thức chuẩn 50% Nền nếp + 50% Học tập, KHÔNG cộng điểm thưởng cuối tháng
      const averageScore =
        hasCompleteData && disciplineScore !== null && academicScore !== null
          ? roundScore2((disciplineScore + academicScore) / 2)
          : null;

      const classif =
        averageScore !== null
          ? classifyCombinedScore(averageScore, schoolYear, classifications, classificationConfig)
          : null;

      return {
        classId: cls.id,
        className: cls.name,
        grade: cls.grade || (cls.name.startsWith('10') ? 10 : cls.name.startsWith('11') ? 11 : 12),
        homeroomTeacherName: cls.homeroomTeacherName,
        weekNumber: safeWeek,
        monthNumber: weekRange.monthNumber,
        hasDisciplineData,
        disciplineScore,
        disciplineBaseScore: baseScore,
        disciplineViolationCount: disc?.violationCount || 0,
        disciplineMinusPoints: disc?.totalMinusPoints || 0,
        disciplineViolatingStudentCount: disc?.violatingStudentCount || 0,
        disciplineViolations: clsViolations,
        hasAcademicData,
        academicScore,
        academicRecord: acadRec,
        hasCompleteData,
        dataStatus,
        averageScore,
        rank: null,
        classification: classif ? classif.name : null,
        classificationColor: classif ? classif.color : null
      };
    });

    // Sắp xếp: lớp đủ dữ liệu lên trước theo điểm bình quân giảm dần; lớp thiếu dữ liệu ở cuối theo tên lớp
    rows.sort((a, b) => {
      if (a.hasCompleteData && !b.hasCompleteData) return -1;
      if (!a.hasCompleteData && b.hasCompleteData) return 1;
      if (a.hasCompleteData && b.hasCompleteData) {
        const diffAvg = (b.averageScore ?? 0) - (a.averageScore ?? 0);
        if (diffAvg !== 0) return diffAvg;
        const diffDisc = (b.disciplineScore ?? 0) - (a.disciplineScore ?? 0);
        if (diffDisc !== 0) return diffDisc;
        const diffAcad = (b.academicScore ?? 0) - (a.academicScore ?? 0);
        if (diffAcad !== 0) return diffAcad;
      }
      return a.className.localeCompare(b.className, 'vi', { numeric: true });
    });

    // Xếp hạng tự động từ cao xuống thấp; bằng điểm thì ĐỒNG HẠNG; thiếu dữ liệu không xếp hạng (null)
    let rankedPosition = 0;
    let prevScore: number | null = null;
    let prevRank = 1;
    rows.forEach(r => {
      if (!r.hasCompleteData || r.averageScore === null) {
        r.rank = null;
        return;
      }
      rankedPosition += 1;
      if (prevScore !== null && r.averageScore === prevScore) {
        r.rank = prevRank;
      } else {
        r.rank = rankedPosition;
        prevRank = rankedPosition;
        prevScore = r.averageScore;
      }
    });

    const completeRows = rows.filter(r => r.hasCompleteData && r.averageScore !== null);
    const highestScore = completeRows.length > 0 ? completeRows[0].averageScore : null;
    const leadingClasses =
      highestScore !== null
        ? completeRows.filter(r => r.rank === 1)
        : [];

    const stats: WeeklyCombinedStats = {
      totalClasses: rows.length,
      completeCount: completeRows.length,
      missingCount: rows.length - completeRows.length,
      missingDisciplineCount: rows.filter(r => !r.hasDisciplineData).length,
      missingAcademicCount: rows.filter(r => !r.hasAcademicData).length,
      missingBothCount: rows.filter(r => r.dataStatus === 'missing_both').length,
      leadingClasses,
      highestScore,
      hasDisciplineWeekData,
      hasAcademicWeekData: weekAcadRecords.length > 0,
      isDisciplineWeekLocked,
      isAcademicWeekLocked
    };

    return {
      weekRange,
      rows,
      stats
    };
  }
};
