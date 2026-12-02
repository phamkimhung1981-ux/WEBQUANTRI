import {
  doc,
  getDoc,
  getDocFromServer,
  setDoc
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { safeLocalStorageSet } from '../utils/envUtils';
import {
  DisciplineClassificationConfig,
  DisciplineClassificationTier,
  YouthAuditLog,
  YouthClassificationConfig,
  createDefaultDisciplineClassificationTiers
} from '../types/youthDiscipline';
import {
  cachedFirestoreFetch,
  canAttemptFirestoreRead,
  invalidateFirestoreCache,
  reportFirestoreError,
  reportFirestoreSuccess
} from '../utils/firestoreQuotaManager';

const CLASSIFICATION_CACHE_TTL_MS = 10 * 60 * 1000;

const COLLECTIONS = {
  DISCIPLINE_CONFIG: 'discipline_classification_config',
  AUDIT_LOGS: 'youth_discipline_audit_logs'
};

const CACHE_KEY_PREFIX = 'thpt_sl_discipline_classification_config_v2_';

const classificationMemoryCache = new Map<string, string>();

const safeStorage = {
  getItem: (key: string): string | null => {
    if (classificationMemoryCache.has(key)) {
      return classificationMemoryCache.get(key) ?? null;
    }
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      const raw = window.localStorage.getItem(key);
      if (raw !== null) classificationMemoryCache.set(key, raw);
      return raw;
    } catch {
      return null;
    }
  },
  setItem: (key: string, val: string): void => {
    classificationMemoryCache.set(key, val);
    safeLocalStorageSet(key, val);
  }
};

export function normalizeDisciplineYear(schoolYear: string = '2026–2027'): string {
  return (schoolYear || '2026–2027').replace(/[\u2010-\u2015]/g, '-').trim();
}

export function buildDisciplineClassificationDocId(schoolYear: string = '2026–2027'): string {
  return normalizeDisciplineYear(schoolYear).replace(/[^a-zA-Z0-9]/g, '_');
}

export function inferDisciplineClassificationColor(label: string): string {
  const norm = (label || '').trim().toLowerCase();
  if (norm.includes('xuất sắc') || norm.includes('xuat sac')) return '#7C3AED';
  if (norm.includes('tốt') || norm === 'tot') return '#10B981';
  if (norm.includes('khá') || norm === 'kha') return '#2563EB';
  if (norm.includes('chưa đạt') || norm.includes('chua dat') || norm.includes('yếu') || norm.includes('kém')) return '#DC2626';
  if (norm.includes('đạt') || norm === 'dat' || norm.includes('trung bình')) return '#D97706';
  return '#475569';
}

export function normalizeDisciplineClassificationTiers(
  rawTiers?: Partial<DisciplineClassificationTier>[] | null
): DisciplineClassificationTier[] {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    return createDefaultDisciplineClassificationTiers();
  }

  const cleaned = rawTiers.map((tier, idx) => {
    const label = String(tier?.label ?? '').trim();
    const minScore = Number(tier?.minScore);
    const maxScore =
      tier?.maxScore === null || tier?.maxScore === undefined || (tier?.maxScore as any) === ''
        ? null
        : Number(tier.maxScore);
    return {
      id: tier?.id ? String(tier.id) : `disc_tier_${idx + 1}`,
      minScore: Number.isFinite(minScore) ? minScore : 0,
      maxScore: maxScore !== null && Number.isFinite(maxScore) ? maxScore : null,
      label,
      color: tier?.color && String(tier.color).trim()
        ? String(tier.color).trim()
        : inferDisciplineClassificationColor(label),
      sortOrder: idx + 1
    };
  });

  // Sort descending by minScore (unlimited upper bound prioritized if same minScore)
  cleaned.sort((a, b) => {
    if (b.minScore !== a.minScore) return b.minScore - a.minScore;
    if (a.maxScore === null && b.maxScore !== null) return -1;
    if (a.maxScore !== null && b.maxScore === null) return 1;
    return (b.maxScore ?? Number.POSITIVE_INFINITY) - (a.maxScore ?? Number.POSITIVE_INFINITY);
  });

  return cleaned.map((tier, idx) => ({
    ...tier,
    sortOrder: idx + 1
  }));
}

export interface DisciplineClassificationValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  error?: string;
  warning?: string;
}

export function validateDisciplineClassificationTiers(
  tiers: DisciplineClassificationTier[]
): DisciplineClassificationValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(tiers) || tiers.length === 0) {
    const msg = 'Phải có ít nhất một mức xếp loại nền nếp.';
    return { valid: false, errors: [msg], warnings: [], error: msg };
  }

  let unlimitedCount = 0;

  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    const rowNo = i + 1;
    const label = (t.label || '').trim();
    if (!label) {
      errors.push(`Dòng ${rowNo}: Tên xếp loại không được để trống.`);
    }
    if (!Number.isFinite(t.minScore)) {
      errors.push(`Dòng ${rowNo} (${label || 'Chưa đặt tên'}): Giá trị "Điểm từ" không hợp lệ.`);
    }
    if (t.maxScore === null) {
      unlimitedCount += 1;
    } else {
      if (!Number.isFinite(t.maxScore)) {
        errors.push(`Dòng ${rowNo} (${label || 'Chưa đặt tên'}): Giá trị "Đến dưới" không hợp lệ.`);
      } else if (t.maxScore <= t.minScore) {
        errors.push(
          `Mức "${label || `Dòng ${rowNo}`}": Điểm "Đến dưới" (${t.maxScore}) phải lớn hơn "Điểm từ" (${t.minScore}).`
        );
      }
    }
  }

  if (unlimitedCount > 1) {
    errors.push('Chỉ được phép có tối đa 1 mức xếp loại cao nhất với giới hạn trên là "Không giới hạn".');
  }

  if (errors.length === 0) {
    const sortedAsc = [...tiers].sort((a, b) => a.minScore - b.minScore);
    for (let i = 0; i < sortedAsc.length - 1; i++) {
      const cur = sortedAsc[i];
      const next = sortedAsc[i + 1];
      const curMax = cur.maxScore === null ? Number.POSITIVE_INFINITY : cur.maxScore;

      // Half-open [min, max): overlap iff curMax > next.minScore
      if (curMax > next.minScore) {
        errors.push(
          `Khoảng điểm của "${cur.label}" (${cur.minScore} đến ${
            cur.maxScore === null ? 'Không giới hạn' : `< ${cur.maxScore}`
          }) đang chồng lấn với "${next.label}" (từ ${next.minScore}).`
        );
      } else if (curMax < next.minScore) {
        warnings.push(
          `Có khoảng trống điểm từ ${curMax} đến dưới ${next.minScore} chưa thuộc mức xếp loại nào.`
        );
      }
    }

    if (sortedAsc[0].minScore > 0) {
      warnings.push(
        `Chưa bao phủ khoảng điểm dưới ${sortedAsc[0].minScore} (hệ thống sẽ tự động xếp vào mức thấp nhất "${sortedAsc[0].label}").`
      );
    }

    const topTier = sortedAsc[sortedAsc.length - 1];
    if (topTier.maxScore !== null && topTier.maxScore < 100) {
      warnings.push(
        `Mức cao nhất "${topTier.label}" kết thúc dưới ${topTier.maxScore}đ (điểm từ ${topTier.maxScore}đ trở lên sẽ tự động xếp vào mức cao nhất).`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    error: errors[0],
    warning: warnings[0]
  };
}

export function formatDisciplineClassificationRuleSummary(
  tiers?: DisciplineClassificationTier[] | null
): string {
  const list = normalizeDisciplineClassificationTiers(tiers);
  return list
    .map(t => {
      if (t.maxScore === null) return `${t.label} (≥ ${t.minScore}đ)`;
      if (t.minScore === 0) return `${t.label} (< ${t.maxScore}đ)`;
      return `${t.label} (${t.minScore}–<${t.maxScore}đ)`;
    })
    .join(' • ');
}

/**
 * Classify a discipline score against half-open tiers [minScore, maxScore).
 * Default rule:
 * - >= 80: Tốt
 * - 65 <= score < 80: Khá
 * - 50 <= score < 65: Đạt
 * - < 50: Chưa đạt
 */
export function classifyDisciplineScore(
  score: number,
  tiers?: DisciplineClassificationTier[] | YouthClassificationConfig[] | null
): {
  label: string;
  color: string;
  minScore: number;
  maxScore: number | null;
  sortOrder: number;
} {
  const normalizedScore = Number.isFinite(score) ? Math.round(score * 100) / 100 : 0;

  let normalizedTiers: DisciplineClassificationTier[];
  if (Array.isArray(tiers) && tiers.length > 0) {
    const mapped = tiers
      .filter((t: any) => t && t.active !== false)
      .map((t: any, idx: number) => ({
        id: t.id || `tier_${idx + 1}`,
        minScore: Number(t.minScore),
        maxScore:
          t.maxScore === null || t.maxScore === undefined || t.maxScore === ''
            ? null
            : Number(t.maxScore),
        label: String(t.label ?? t.name ?? '').trim(),
        color: t.color || inferDisciplineClassificationColor(String(t.label ?? t.name ?? '')),
        sortOrder: t.sortOrder || idx + 1
      }));
    normalizedTiers = normalizeDisciplineClassificationTiers(mapped);
  } else {
    normalizedTiers = createDefaultDisciplineClassificationTiers();
  }

  // Primary match: half-open [minScore, maxScore) where maxScore === null means +Infinity
  for (const tier of normalizedTiers) {
    const meetsMin = normalizedScore >= tier.minScore;
    const meetsMax = tier.maxScore === null ? true : normalizedScore < tier.maxScore;
    if (meetsMin && meetsMax) {
      return {
        label: tier.label,
        color: tier.color || inferDisciplineClassificationColor(tier.label),
        minScore: tier.minScore,
        maxScore: tier.maxScore,
        sortOrder: tier.sortOrder || 1
      };
    }
  }

  // Fallback for scores >= highest finite maxScore -> highest tier
  const highest = normalizedTiers[0];
  if (highest && normalizedScore >= highest.minScore) {
    return {
      label: highest.label,
      color: highest.color || inferDisciplineClassificationColor(highest.label),
      minScore: highest.minScore,
      maxScore: highest.maxScore,
      sortOrder: highest.sortOrder || 1
    };
  }

  // Fallback for scores below lowest minScore (e.g. negative scores or gap below min) -> lowest tier
  const lowest = normalizedTiers[normalizedTiers.length - 1];
  if (lowest) {
    return {
      label: lowest.label,
      color: lowest.color || inferDisciplineClassificationColor(lowest.label),
      minScore: lowest.minScore,
      maxScore: lowest.maxScore,
      sortOrder: lowest.sortOrder || normalizedTiers.length
    };
  }

  return {
    label: 'Chưa đạt',
    color: '#DC2626',
    minScore: 0,
    maxScore: 50,
    sortOrder: 4
  };
}

export const DEFAULT_CLASSIFICATIONS: Omit<YouthClassificationConfig, 'id'>[] =
  createDefaultDisciplineClassificationTiers().map((t, idx) => ({
    academicYear: '2026–2027',
    name: t.label,
    minScore: t.minScore,
    maxScore: t.maxScore,
    color: t.color || inferDisciplineClassificationColor(t.label),
    sortOrder: idx + 1,
    active: true
  }));

function tiersToYouthConfigs(
  tiers: DisciplineClassificationTier[],
  schoolYear: string,
  updatedAt?: string
): YouthClassificationConfig[] {
  return normalizeDisciplineClassificationTiers(tiers).map((t, idx) => ({
    id: t.id,
    academicYear: schoolYear,
    name: t.label,
    minScore: t.minScore,
    maxScore: t.maxScore,
    color: t.color || inferDisciplineClassificationColor(t.label),
    sortOrder: idx + 1,
    active: true,
    updatedAt
  }));
}

function buildDefaultDisciplineConfig(schoolYear: string = '2026–2027'): DisciplineClassificationConfig {
  return {
    id: buildDisciplineClassificationDocId(schoolYear),
    schoolYear,
    tiers: createDefaultDisciplineClassificationTiers()
  };
}

function sanitize<T>(obj: T): T {
  return JSON.parse(
    JSON.stringify(obj, (_key, value) => (value === undefined ? null : value))
  );
}

function readCachedConfig(schoolYear: string): DisciplineClassificationConfig | null {
  const key = `${CACHE_KEY_PREFIX}${buildDisciplineClassificationDocId(schoolYear)}`;
  const raw = safeStorage.getItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DisciplineClassificationConfig;
    if (parsed && Array.isArray(parsed.tiers) && parsed.tiers.length > 0) {
      return {
        ...parsed,
        schoolYear: parsed.schoolYear || schoolYear,
        tiers: normalizeDisciplineClassificationTiers(parsed.tiers)
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCachedConfig(schoolYear: string, config: DisciplineClassificationConfig): void {
  const key = `${CACHE_KEY_PREFIX}${buildDisciplineClassificationDocId(schoolYear)}`;
  safeStorage.setItem(key, JSON.stringify(config));
}

export const classificationService = {
  // 1. Ensure default config exists for the academic year (non-blocking)
  async seedIfEmpty(academicYear: string = '2026–2027'): Promise<void> {
    try {
      await this.getDisciplineClassificationConfig(academicYear, false);
    } catch (e) {
      console.warn('discipline classification seedIfEmpty warning:', e);
    }
  },

  // 2. Get isolated per-school-year discipline classification config from Firestore
  async getDisciplineClassificationConfig(
    schoolYear: string = '2026–2027',
    forceRefresh: boolean = false
  ): Promise<DisciplineClassificationConfig> {
    const docId = buildDisciplineClassificationDocId(schoolYear);
    const cacheKey = `youth:discipline_classification_config:${docId}`;
    const localFallback = () => readCachedConfig(schoolYear) || buildDefaultDisciplineConfig(schoolYear);

    if (forceRefresh) {
      invalidateFirestoreCache(cacheKey);
    }

    if (!canAttemptFirestoreRead()) {
      return localFallback();
    }

    return cachedFirestoreFetch<DisciplineClassificationConfig>(
      cacheKey,
      CLASSIFICATION_CACHE_TTL_MS,
      async () => {
        const ref = doc(db, COLLECTIONS.DISCIPLINE_CONFIG, docId);
        let snap;
        try {
          snap = await getDocFromServer(ref);
        } catch {
          snap = await getDoc(ref);
        }

        if (snap.exists()) {
          const data = snap.data() as Partial<DisciplineClassificationConfig>;
          const normalized: DisciplineClassificationConfig = {
            id: docId,
            schoolYear: data.schoolYear || schoolYear,
            tiers: normalizeDisciplineClassificationTiers(data.tiers),
            updatedAt: data.updatedAt,
            updatedBy: data.updatedBy,
            updatedByName: data.updatedByName,
            updatedByUid: data.updatedByUid
          };
          writeCachedConfig(schoolYear, normalized);
          reportFirestoreSuccess();
          return normalized;
        }

        // Seed default config on confirmed absence without touching any other module/collection
        const defaultConfig: DisciplineClassificationConfig = {
          ...buildDefaultDisciplineConfig(schoolYear),
          updatedAt: new Date().toISOString(),
          updatedBy: 'system',
          updatedByName: 'Mặc định hệ thống'
        };
        try {
          await setDoc(ref, sanitize(defaultConfig));
          reportFirestoreSuccess();
        } catch (seedErr) {
          reportFirestoreError(seedErr);
        }
        writeCachedConfig(schoolYear, defaultConfig);
        return defaultConfig;
      },
      { fallback: localFallback }
    );
  },

  // 3. Save full discipline classification config atomically to Firestore per school year
  async saveDisciplineClassificationConfig(
    config: {
      schoolYear: string;
      tiers: DisciplineClassificationTier[];
    },
    actor?: {
      uid?: string;
      name?: string;
      role?: string;
    }
  ): Promise<DisciplineClassificationConfig> {
    const validation = validateDisciplineClassificationTiers(config.tiers);
    if (!validation.valid) {
      throw new Error(validation.error || 'Cấu hình mức xếp loại nền nếp không hợp lệ.');
    }

    const schoolYear = config.schoolYear || '2026–2027';
    const docId = buildDisciplineClassificationDocId(schoolYear);
    const normalizedTiers = normalizeDisciplineClassificationTiers(config.tiers);
    const nowIso = new Date().toISOString();

    const payload: DisciplineClassificationConfig = {
      id: docId,
      schoolYear,
      tiers: normalizedTiers,
      updatedAt: nowIso,
      updatedBy: actor?.role || 'ADMIN',
      updatedByName: actor?.name || 'Quản trị hệ thống',
      updatedByUid: actor?.uid || auth.currentUser?.uid || 'admin'
    };

    const ref = doc(db, COLLECTIONS.DISCIPLINE_CONFIG, docId);
    try {
      await setDoc(ref, sanitize(payload));
      // Confirm persisted on Firestore server so reload always matches
      try {
        const verifiedSnap = await getDocFromServer(ref);
        if (!verifiedSnap.exists()) {
          throw new Error('Không thể xác nhận bản ghi cấu hình trên máy chủ Firestore.');
        }
      } catch (verifyErr: any) {
        // Only surface hard persistence failure if it's not a transient offline read error
        if (verifyErr?.message?.includes('Không thể xác nhận')) {
          throw verifyErr;
        }
      }
      reportFirestoreSuccess();
    } catch (e: any) {
      reportFirestoreError(e);
      console.error('Firestore saveDisciplineClassificationConfig error:', e);
      throw new Error(`Không thể lưu cấu hình xếp loại nền nếp lên Firestore: ${e?.message || e}`);
    }

    writeCachedConfig(schoolYear, payload);
    invalidateFirestoreCache(`youth:discipline_classification_config:${docId}`);

    await this.addAuditLog({
      action: 'CONFIG_CHANGE',
      entityType: 'SETTINGS',
      entityId: docId,
      performedBy: payload.updatedByUid || 'admin',
      performedByName: payload.updatedByName || 'Quản trị hệ thống',
      performedByRole: actor?.role || 'ADMIN',
      timestamp: nowIso,
      summary: `Cập nhật cấu hình điểm xếp loại nền nếp năm học ${schoolYear}: ${formatDisciplineClassificationRuleSummary(normalizedTiers)}`,
      newData: payload
    });

    return payload;
  },

  // 4. Backward-compatible local cache reader
  getLocalCached(academicYear: string = '2026–2027'): YouthClassificationConfig[] {
    const cached = readCachedConfig(academicYear);
    if (cached) {
      return tiersToYouthConfigs(cached.tiers, cached.schoolYear, cached.updatedAt);
    }
    return tiersToYouthConfigs(createDefaultDisciplineClassificationTiers(), academicYear);
  },

  // 5. Backward-compatible list getter (used by YouthDiscipline, CombinedEmulation, etc.)
  async getClassifications(
    academicYear: string = '2026–2027',
    _includeInactive: boolean = false,
    forceRefresh: boolean = false
  ): Promise<YouthClassificationConfig[]> {
    const cfg = await this.getDisciplineClassificationConfig(academicYear, forceRefresh);
    return tiersToYouthConfigs(cfg.tiers, cfg.schoolYear, cfg.updatedAt);
  },

  // 6. Unified score classification (half-open [minScore, maxScore), default 80 / 65 / 50 / 0)
  getClassificationByScore(
    score: number,
    academicYear: string = '2026–2027',
    customConfigs?: YouthClassificationConfig[] | DisciplineClassificationTier[]
  ): {
    name: string;
    minScore: number;
    maxScore: number | null;
    color: string;
    sortOrder: number;
  } {
    const source =
      Array.isArray(customConfigs) && customConfigs.length > 0
        ? customConfigs
        : readCachedConfig(academicYear)?.tiers || createDefaultDisciplineClassificationTiers();

    const matched = classifyDisciplineScore(score, source);
    return {
      name: matched.label,
      minScore: matched.minScore,
      maxScore: matched.maxScore,
      color: matched.color,
      sortOrder: matched.sortOrder
    };
  },

  // 7. Validate ranges (compatible helper)
  validateClassificationRanges(
    configs: YouthClassificationConfig[] | DisciplineClassificationTier[]
  ): DisciplineClassificationValidationResult {
    const tiers: DisciplineClassificationTier[] = configs.map((c: any, idx: number) => ({
      id: c.id || `tier_${idx + 1}`,
      minScore: Number(c.minScore),
      maxScore:
        c.maxScore === null || c.maxScore === undefined || c.maxScore === ''
          ? null
          : Number(c.maxScore),
      label: String(c.label ?? c.name ?? ''),
      color: c.color,
      sortOrder: c.sortOrder || idx + 1
    }));
    return validateDisciplineClassificationTiers(tiers);
  },

  // 8. Restore defaults (80 / 65 / 50 / 0) and persist to Firestore
  async restoreDefaults(
    academicYear: string = '2026–2027',
    performedByName: string = 'Quản trị hệ thống',
    performedByRole: string = 'ADMIN'
  ): Promise<DisciplineClassificationConfig> {
    return this.saveDisciplineClassificationConfig(
      {
        schoolYear: academicYear,
        tiers: createDefaultDisciplineClassificationTiers()
      },
      {
        uid: auth.currentUser?.uid || 'admin',
        name: performedByName,
        role: performedByRole
      }
    );
  },

  // 9. Audit log helper
  async addAuditLog(log: Omit<YouthAuditLog, 'id'>): Promise<void> {
    const id = `audit_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const fullLog: YouthAuditLog = { ...log, id };

    try {
      await setDoc(doc(db, COLLECTIONS.AUDIT_LOGS, id), sanitize(fullLog));
    } catch (e) {
      console.warn('Firestore classification audit log error:', e);
    }
  }
};
