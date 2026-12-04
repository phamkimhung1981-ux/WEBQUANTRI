import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  getDocsFromCache,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { safeLocalStorageSet } from '../utils/envUtils';
import {
  cachedFirestoreFetch,
  canAttemptFirestoreRead,
  getQuotaManagerState,
  invalidateFirestoreCache,
  isQuotaExceededError,
  reportFirestoreError,
  reportFirestoreSuccess,
  subscribeQuotaManager
} from '../utils/firestoreQuotaManager';
import { idbCacheGet, idbCacheSet } from '../utils/indexedDbCache';

const violationSubscribers = new Set<() => void>();
function notifyYouthViolationsChanged(): void {
  violationSubscribers.forEach(fn => {
    try {
      fn();
    } catch (e) {
      console.warn('Youth violation subscriber callback error:', e);
    }
  });
}
import {
  YouthDisciplineCriterion,
  YouthViolationRecord,
  YouthDailyCheckSheet,
  YouthWeeklyLockRecord,
  YouthDisciplineSettings,
  YouthAuditLog,
  ClassDisciplineSummary,
  ViolationStatus,
  YouthClassificationConfig,
  DisciplineClassificationTier,
  DisciplineSemesterScope,
  StudentWithViolationsSummary
} from '../types/youthDiscipline';
import { Student } from '../types/homeroom';
import { parseViolationDateInfo } from './studentViolationService';
import { getWeekInfoByNumber, getMonthDateRange } from '../utils/schoolWeekUtils';


export function isAuthorizedToUnlock(role: string): boolean {
  const r = (role || '').toUpperCase();
  return r === 'ADMIN' || r === 'BAN_GIAM_HIEU' || r === 'BI_THU_DOAN';
}

export function getEffectiveMinusPoints(v: YouthViolationRecord, criteria: YouthDisciplineCriterion[] = []): number {
  let pts = Number(v.minusPoints) || Number((v as any).pointsDeducted) || Number((v as any).point) || Number((v as any).diemTru) || 0;
  if (pts === 0 && (v.criterionId || v.criterionName) && criteria.length > 0) {
    const crit = criteria.find(c => 
      c.id === v.criterionId || 
      c.code === v.criterionCode || 
      (c.name && v.criterionName && c.name.toLowerCase() === v.criterionName.toLowerCase())
    );
    if (crit) {
      pts = Number(crit.minusPoints) || 0;
    }
  }
  return Math.abs(pts);
}

export function isViolationInSemester(
  v: YouthViolationRecord,
  semester?: DisciplineSemesterScope,
  schoolYear?: string
): boolean {
  if (!semester || semester === 'all') return true;
  const hk1Months = new Set([9, 10, 11, 12]);
  const hk2Months = new Set([1, 2, 3, 4, 5]);
  const targetMonths = semester === 'HK1' ? hk1Months : hk2Months;

  if (v.violationDate) {
    const dInfo = parseViolationDateInfo(v.violationDate);
    if (dInfo) {
      const m = Number(dInfo.isoDate.slice(5, 7));
      if (Number.isFinite(m) && m >= 1 && m <= 12) {
        return targetMonths.has(m);
      }
    }
  }
  const vMonth = Number(v.monthNumber || 0);
  if (vMonth >= 1 && vMonth <= 12) {
    return targetMonths.has(vMonth);
  }
  if (v.weekNumber && v.weekNumber > 0) {
    const wInfo = getWeekInfoByNumber(Number(v.weekNumber), schoolYear || v.schoolYear || '2026–2027');
    if (wInfo?.startDateIso) {
      const m = Number(wInfo.startDateIso.slice(5, 7));
      if (Number.isFinite(m)) return targetMonths.has(m);
    }
  }
  return false;
}

export function getStudentsWithViolationsByClass(
  violations: YouthViolationRecord[],
  students: Student[] = [],
  classId: string,
  academicYear?: string,
  weekNumber?: number,
  criteria: YouthDisciplineCriterion[] = [],
  monthNumber?: number,
  semester?: DisciplineSemesterScope
): StudentWithViolationsSummary[] {
  const normalizeClassStr = (s?: string) => {
    if (!s) return '';
    return s.toLowerCase().replace(/^(lớp|lop|class|c_|c-)\s*/i, '').replace(/[^a-z0-9]/g, '');
  };

  const targetClassNorm = normalizeClassStr(classId);

  const targetWeekInfo = weekNumber !== undefined && weekNumber > 0 ? getWeekInfoByNumber(weekNumber, academicYear || '2026–2027') : null;
  const targetMonthRange = monthNumber !== undefined && monthNumber > 0 && (!weekNumber || weekNumber === 0)
    ? getMonthDateRange(monthNumber, academicYear || '2026–2027')
    : null;

  // Filter violations by scope
  const scopedViolations = violations.filter(v => {
    if (v.status === 'TU_CHOI' || (v.status as any) === 'NHAP') return false;

    // Academic year
    if (academicYear && academicYear !== 'All') {
      const vY = (v.schoolYear || '').replace(/[\u2010-\u2015]/g, '-').trim();
      const aY = academicYear.replace(/[\u2010-\u2015]/g, '-').trim();
      if (vY && aY && vY !== aY) return false;
    }

    // Month filter: strict calendar date range [startDateIso, endDateIso)
    if (targetMonthRange) {
      if (!v.violationDate) return false;
      const dInfo = parseViolationDateInfo(v.violationDate);
      if (!dInfo) return false;
      if (!(dInfo.isoDate >= targetMonthRange.startDateIso && dInfo.isoDate < targetMonthRange.endDateIso)) {
        return false;
      }
    } else if (weekNumber !== undefined && weekNumber > 0) {
      if (targetWeekInfo && v.violationDate) {
        const dInfo = parseViolationDateInfo(v.violationDate);
        if (dInfo) {
          const weekMaxIso = targetWeekInfo.weekSundayIso || targetWeekInfo.endDateIso;
          if (!(dInfo.isoDate >= targetWeekInfo.startDateIso && dInfo.isoDate <= weekMaxIso) && Number(v.weekNumber || 0) !== Number(weekNumber)) {
            return false;
          }
        } else if (Number(v.weekNumber || 0) !== Number(weekNumber)) {
          return false;
        }
      } else if (Number(v.weekNumber || 0) !== Number(weekNumber)) {
        return false;
      }
    } else if (semester && semester !== 'all') {
      if (!isViolationInSemester(v, semester, academicYear)) {
        return false;
      }
    }

    // Class match
    const vNormId = normalizeClassStr(v.classId);
    const vNormName = normalizeClassStr(v.className);

    let isMatch =
      (v.classId && classId && v.classId === classId) ||
      (v.className && classId && v.className.toLowerCase() === classId.toLowerCase()) ||
      (vNormId && targetClassNorm && vNormId === targetClassNorm) ||
      (vNormName && targetClassNorm && vNormName === targetClassNorm);

    if (!isMatch && v.studentId && v.studentId !== 'ALL_CLASS' && students.length > 0) {
      const stu = students.find(s => s.id === v.studentId || s.code === v.studentId);
      if (stu) {
        const stuNormClassId = normalizeClassStr(stu.classId);
        const stuNormClassName = normalizeClassStr(stu.className);
        if (
          (stu.classId && classId && stu.classId === classId) ||
          (stu.className && classId && stu.className.toLowerCase() === classId.toLowerCase()) ||
          (stuNormClassId && targetClassNorm && stuNormClassId === targetClassNorm) ||
          (stuNormClassName && targetClassNorm && stuNormClassName === targetClassNorm)
        ) {
          isMatch = true;
        }
      }
    }

    return isMatch;
  });

  // Deduplicate violations by unique ID or key
  const seenIds = new Set<string>();
  const uniqueViolations: YouthViolationRecord[] = [];
  for (const v of scopedViolations) {
    const vKey = v.id || `${v.violationDate}_${v.studentId}_${v.criterionId}`;
    if (!seenIds.has(vKey)) {
      seenIds.add(vKey);
      uniqueViolations.push(v);
    }
  }

  // Group by studentId
  const map = new Map<string, YouthViolationRecord[]>();

  uniqueViolations.forEach(v => {
    const sKey = v.studentId && v.studentId !== 'ALL_CLASS' ? v.studentId : null;
    if (sKey) {
      if (!map.has(sKey)) {
        map.set(sKey, []);
      }
      map.get(sKey)!.push(v);
    }
  });

  const result: StudentWithViolationsSummary[] = [];

  map.forEach((vList, sId) => {
    const foundStu = students.find(s => s.id === sId || s.code === sId);
    const firstV = vList[0];

    const studentName = foundStu?.fullName || foundStu?.name || (firstV.studentName && !firstV.studentName.toLowerCase().includes('tập thể') ? firstV.studentName : 'Không xác định được học sinh');
    const studentCode = foundStu?.code || firstV.studentCode || '';
    const className = foundStu?.className || firstV.className || '';
    const resolvedClassId = foundStu?.classId || firstV.classId || classId;

    const totalDeduction = vList.reduce((sum, item) => sum + getEffectiveMinusPoints(item, criteria), 0);

    result.push({
      studentId: sId,
      studentName,
      studentCode,
      classId: resolvedClassId,
      className,
      violationCount: vList.length,
      totalDeduction,
      violations: vList.sort((a, b) => new Date(b.violationDate).getTime() - new Date(a.violationDate).getTime())
    });
  });

  return result.sort((a, b) => {
    if (b.totalDeduction !== a.totalDeduction) return b.totalDeduction - a.totalDeduction;
    if (b.violationCount !== a.violationCount) return b.violationCount - a.violationCount;
    return a.studentName.localeCompare(b.studentName, 'vi');
  });
}
import { classificationService } from './classificationService';
import {
  DEFAULT_YOUTH_CRITERIA,
  DEFAULT_YOUTH_SETTINGS,
  SAMPLE_YOUTH_VIOLATIONS
} from '../lib/youthDisciplineData';
import { ClassInfo } from '../types/homeroom';

const COLLECTIONS = {
  CRITERIA: 'youth_discipline_criteria',
  VIOLATIONS: 'youth_discipline_violations',
  DAILY_CHECKS: 'youth_discipline_daily_checks',
  WEEKLY_LOCKS: 'youth_discipline_weekly_locks',
  SETTINGS: 'youth_discipline_settings',
  AUDIT_LOGS: 'youth_discipline_audit_logs'
};

const CACHE_KEYS = {
  CRITERIA: 'youth_discipline_cached_criteria',
  VIOLATIONS: 'youth_discipline_cached_violations',
  SETTINGS: 'youth_discipline_cached_settings',
  LOCKS: 'youth_discipline_cached_locks',
  DAILY_CHECKS: 'youth_discipline_cached_daily_checks',
  AUDIT_LOGS: 'youth_discipline_cached_audit_logs'
};

const YOUTH_IDB_KEYS = {
  VIOLATIONS: 'youth_idb_violations_v1',
  LOCKS_PREFIX: 'youth_idb_locks_v1_'
};

export type YouthLoadSource =
  | 'live'
  | 'memory_cache'
  | 'firestore_cache'
  | 'idb_cache'
  | 'local_cache'
  | 'error_empty';

export interface YouthViolationsLoadStatus {
  source: YouthLoadSource;
  isQuotaExceeded: boolean;
  errorMessage?: string;
}

let lastYouthViolationsStatus: YouthViolationsLoadStatus = {
  source: 'live',
  isQuotaExceeded: false
};

const youthDisciplineMemoryCache = new Map<string, string>();

const safeStorage = {
  getItem(key: string): string | null {
    if (youthDisciplineMemoryCache.has(key)) {
      return youthDisciplineMemoryCache.get(key) ?? null;
    }
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw !== null) {
          youthDisciplineMemoryCache.set(key, raw);
        }
        return raw;
      } catch (e) {
        return null;
      }
    }
    return null;
  },
  setItem(key: string, value: string): void {
    youthDisciplineMemoryCache.set(key, value);
    safeLocalStorageSet(key, value);
  },
  removeItem(key: string): void {
    youthDisciplineMemoryCache.delete(key);
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.removeItem(key);
      } catch (e) {
        // ignore
      }
    }
  }
};

export function cleanFirestoreData<T extends Record<string, any>>(obj: T): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      result[key] = null;
    } else if (Array.isArray(value)) {
      result[key] = value.map(item => (typeof item === 'object' && item !== null ? cleanFirestoreData(item) : item));
    } else if (typeof value === 'object') {
      result[key] = cleanFirestoreData(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

const YOUTH_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL
const YOUTH_SEEDED_STORAGE_KEY = 'thpt_sl_youth_discipline_seeded_v1';
let isSeeded = false;

export const youthDisciplineService = {
  // 1. SEED DEFAULT DATA IF EMPTY (guarded by localStorage so it never re-scans Firestore on every reload)
  async seedIfEmpty() {
    if (isSeeded) return;
    isSeeded = true;
    try {
      if (typeof window !== 'undefined' && window.localStorage.getItem(YOUTH_SEEDED_STORAGE_KEY) === '1') {
        return;
      }
    } catch {
      // ignore storage errors
    }

    try {
      // 1.1 Criteria
      const critSnap = await getDocs(collection(db, COLLECTIONS.CRITERIA));
      if (critSnap.empty) {
        for (const crit of DEFAULT_YOUTH_CRITERIA) {
          await setDoc(doc(db, COLLECTIONS.CRITERIA, crit.id), crit);
        }
        safeStorage.setItem(CACHE_KEYS.CRITERIA, JSON.stringify(DEFAULT_YOUTH_CRITERIA));
      } else {
        // Đảm bảo các tiêu chí mới bổ sung (như lỗi Học sinh ăn quà vặt trong lớp) luôn được cập nhật vào Firestore
        const existingIds = new Set(critSnap.docs.map(d => d.id));
        const existingCodes = new Set(critSnap.docs.map(d => (d.data() as any).code));
        for (const crit of DEFAULT_YOUTH_CRITERIA) {
          if (!existingIds.has(crit.id) && !existingCodes.has(crit.code)) {
            await setDoc(doc(db, COLLECTIONS.CRITERIA, crit.id), crit).catch(() => {});
          }
        }
      }

      // 1.2 Settings
      const setSnap = await getDoc(doc(db, COLLECTIONS.SETTINGS, DEFAULT_YOUTH_SETTINGS.id));
      if (!setSnap.exists()) {
        await setDoc(doc(db, COLLECTIONS.SETTINGS, DEFAULT_YOUTH_SETTINGS.id), DEFAULT_YOUTH_SETTINGS);
        safeStorage.setItem(CACHE_KEYS.SETTINGS, JSON.stringify(DEFAULT_YOUTH_SETTINGS));
      }

      // 1.3 Mark seeded so future sessions skip redundant seed scans
      safeStorage.setItem(YOUTH_SEEDED_STORAGE_KEY, '1');
    } catch (e) {
      reportFirestoreError(e, 'youthDisciplineService.seedIfEmpty');
      console.warn('YouthDiscipline seed error (using local storage fallback):', e);
      if (!safeStorage.getItem(CACHE_KEYS.CRITERIA)) {
        safeStorage.setItem(CACHE_KEYS.CRITERIA, JSON.stringify(DEFAULT_YOUTH_CRITERIA));
      }
      if (!safeStorage.getItem(CACHE_KEYS.SETTINGS)) {
        safeStorage.setItem(CACHE_KEYS.SETTINGS, JSON.stringify(DEFAULT_YOUTH_SETTINGS));
      }
    }
  },

  async cleanupSampleViolations(): Promise<void> {
    try {
      const snap = await getDocs(collection(db, COLLECTIONS.VIOLATIONS));
      if (!snap.empty) {
        for (const docSnap of snap.docs) {
          if (docSnap.id.startsWith('yv_sample_')) {
            try {
              await deleteDoc(doc(db, COLLECTIONS.VIOLATIONS, docSnap.id));
            } catch (err) {
              console.warn('Failed to delete sample doc:', docSnap.id, err);
            }
          }
        }
      }
      const cached = safeStorage.getItem(CACHE_KEYS.VIOLATIONS);
      if (cached) {
        try {
          const list: YouthViolationRecord[] = JSON.parse(cached);
          const filtered = list.filter(v => !v.id.startsWith('yv_sample_'));
          safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(filtered));
        } catch (err) {
          console.error(err);
        }
      }
    } catch (e) {
      console.warn('cleanupSampleViolations error:', e);
    }
  },

  // 2. CRITERIA CRUD (5-min TTL cached)
  async getCriteria(forceRefresh = false): Promise<YouthDisciplineCriterion[]> {
    const readCached = (): YouthDisciplineCriterion[] => {
      const cached = safeStorage.getItem(CACHE_KEYS.CRITERIA);
      if (cached) {
        try {
          const list: YouthDisciplineCriterion[] = JSON.parse(cached);
          const existingCodes = new Set(list.map(c => c.code));
          const existingNames = new Set(list.map(c => c.name.toLowerCase().trim()));
          for (const defCrit of DEFAULT_YOUTH_CRITERIA) {
            if (!existingCodes.has(defCrit.code) && !existingNames.has(defCrit.name.toLowerCase().trim())) {
              list.push(defCrit);
            }
          }
          list.sort((a, b) => (a.order || 0) - (b.order || 0));
          return list;
        } catch {
          // ignore
        }
      }
      return DEFAULT_YOUTH_CRITERIA;
    };

    try {
      return await cachedFirestoreFetch<YouthDisciplineCriterion[]>(
        'youth:criteria',
        YOUTH_TTL_MS,
        async () => {
          const snap = await getDocs(collection(db, COLLECTIONS.CRITERIA));
          if (!snap.empty) {
            const list = snap.docs.map(d => d.data() as YouthDisciplineCriterion);
            const existingCodes = new Set(list.map(c => c.code));
            const existingNames = new Set(list.map(c => c.name.toLowerCase().trim()));
            for (const defCrit of DEFAULT_YOUTH_CRITERIA) {
              if (!existingCodes.has(defCrit.code) && !existingNames.has(defCrit.name.toLowerCase().trim())) {
                list.push(defCrit);
              }
            }
            list.sort((a, b) => (a.order || 0) - (b.order || 0));
            safeStorage.setItem(CACHE_KEYS.CRITERIA, JSON.stringify(list));
            return list;
          }
          return readCached();
        },
        { force: forceRefresh, fallback: readCached }
      );
    } catch (e) {
      console.warn('Cannot fetch youth criteria from Firestore, using cache:', e);
      return readCached();
    }
  },

  async saveCriterion(criterion: YouthDisciplineCriterion, userRole: string = 'BI_THU_DOAN'): Promise<void> {
    const isNew = !criterion.id || criterion.id === '';
    const id = isNew ? `crit_${Date.now()}_${Math.random().toString(36).substring(2, 6)}` : criterion.id;
    const item: YouthDisciplineCriterion = {
      ...criterion,
      id,
      updatedAt: new Date().toISOString(),
      createdAt: criterion.createdAt || new Date().toISOString()
    };

    // Save local cache
    const current = await this.getCriteria();
    const existingIdx = current.findIndex(c => c.id === id);
    if (existingIdx >= 0) {
      current[existingIdx] = item;
    } else {
      current.push(item);
    }
    safeStorage.setItem(CACHE_KEYS.CRITERIA, JSON.stringify(current));
    invalidateFirestoreCache('youth:criteria');

    // Save Firestore
    try {
      await setDoc(doc(db, COLLECTIONS.CRITERIA, id), item, { merge: true });
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e);
      console.warn('Firestore saveCriterion error, saved locally:', e);
    }

    await this.addAuditLog({
      action: isNew ? 'CREATE' : 'UPDATE',
      entityType: 'CRITERION',
      entityId: id,
      performedBy: auth.currentUser?.uid || 'user',
      performedByName: auth.currentUser?.displayName || 'Cán bộ Đoàn',
      performedByRole: userRole,
      timestamp: new Date().toISOString(),
      summary: `${isNew ? 'Thêm mới' : 'Cập nhật'} tiêu chí nền nếp: [${item.code}] ${item.name} (-${item.minusPoints}đ)`,
      newData: item
    });
  },

  async deleteCriterion(id: string, userRole: string = 'BI_THU_DOAN'): Promise<void> {
    const current = await this.getCriteria();
    const target = current.find(c => c.id === id);
    const filtered = current.filter(c => c.id !== id);
    safeStorage.setItem(CACHE_KEYS.CRITERIA, JSON.stringify(filtered));
    invalidateFirestoreCache('youth:criteria');

    try {
      await deleteDoc(doc(db, COLLECTIONS.CRITERIA, id));
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e);
      console.warn('Firestore deleteCriterion error:', e);
    }

    if (target) {
      await this.addAuditLog({
        action: 'DELETE',
        entityType: 'CRITERION',
        entityId: id,
        performedBy: auth.currentUser?.uid || 'user',
        performedByName: auth.currentUser?.displayName || 'Cán bộ Đoàn',
        performedByRole: userRole,
        timestamp: new Date().toISOString(),
        summary: `Xóa tiêu chí nền nếp: [${target.code}] ${target.name}`,
        previousData: target
      });
    }
  },

  getLastViolationsStatus(): YouthViolationsLoadStatus {
    return { ...lastYouthViolationsStatus };
  },

  // 3. VIOLATIONS CRUD (5-min TTL cached, Firestore cache + IndexedDB fallback, filtered in memory across weeks/months)
  async getViolationsWithStatus(filters?: {
    schoolYear?: string;
    weekNumber?: number;
    monthNumber?: number;
    classId?: string;
    studentId?: string;
    date?: string;
    severity?: string;
    status?: string;
    forceRefresh?: boolean;
  }): Promise<{ violations: YouthViolationRecord[]; status: YouthViolationsLoadStatus }> {
    const mapDocsToViolations = (docs: any[]): YouthViolationRecord[] =>
      docs.map(d => {
        const raw = d.data();
        const stdId = raw.studentId || raw.student_id || '';
        const stdName = raw.studentName || raw.student_name || '';
        const stdCode = raw.studentCode || raw.student_code || '';
        const clsId = raw.classId || raw.class_id || '';
        const clsName = raw.className || raw.class_name || '';
        const vDate = raw.violationDate || raw.violation_date || '';
        const vTime = raw.violationTime || raw.violation_time || '07:15';
        const pSlot = raw.periodSlot || raw.period_slot || 'Sáng';
        const critId = raw.criterionId || raw.criterion_id || '';
        const critCode = raw.criterionCode || raw.criterion_code || '';
        const critName = raw.criterionName || raw.criterion_name || '';
        const cat = raw.category || 'CHUYEN_CAN';
        const catName = raw.categoryName || raw.category_name || 'Chuyên cần';
        const sev = raw.severity || 'Nhẹ';
        const minus = Math.abs(Number(raw.minusPoints ?? raw.minus_points ?? 0));
        const loc = raw.location || '';
        const cnt = raw.content || critName || '';
        const recBy = raw.recordedBy || raw.recorded_by || '';
        const recByName = raw.recordedByName || raw.recorded_by_name || 'Cán bộ ghi nhận';
        const recByRole = raw.recordedByRole || raw.recorded_by_role || 'CAN_BO_DOAN';
        const stat = raw.status || 'CHO_XAC_NHAN';
        const cAt = raw.createdAt || raw.created_at || new Date().toISOString();
        const uAt = raw.updatedAt || raw.updated_at || new Date().toISOString();

        return {
          id: d.id,
          schoolYear: raw.schoolYear || raw.school_year || '2026–2027',
          weekNumber: Number(raw.weekNumber ?? raw.week_number ?? 1),
          monthNumber: Number(raw.monthNumber ?? raw.month_number ?? 1),
          violationDate: vDate,
          violationTime: vTime,
          periodSlot: pSlot,
          classId: clsId,
          className: clsName,
          studentId: stdId,
          studentName: stdName,
          studentCode: stdCode,
          isWholeClass: Boolean(raw.isWholeClass ?? raw.is_whole_class ?? false),
          criterionId: critId,
          criterionCode: critCode,
          criterionName: critName,
          category: cat,
          categoryName: catName,
          severity: sev,
          minusPoints: minus,
          location: loc,
          content: cnt,
          evidenceUrl: raw.evidenceUrl || raw.evidence_url || '',
          evidenceName: raw.evidenceName || raw.evidence_name || '',
          recordedBy: recBy,
          recordedByName: recByName,
          recordedByRole: recByRole,
          confirmedBy: raw.confirmedBy || raw.confirmed_by || '',
          confirmedByName: raw.confirmedByName || raw.confirmed_by_name || '',
          confirmedAt: raw.confirmedAt || raw.confirmed_at || '',
          status: stat,
          notes: raw.notes || '',
          teacherComment: raw.teacherComment || raw.teacher_comment || '',
          youthComment: raw.youthComment || raw.youth_comment || '',
          createdAt: cAt,
          updatedAt: uAt,
          student_id: stdId,
          student_name: stdName,
          student_code: stdCode,
          class_id: clsId,
          class_name: clsName,
          violation_date: vDate,
          violation_time: vTime,
          minus_points: minus,
          recorded_by: recBy,
          recorded_by_name: recByName,
          created_at: cAt
        } as unknown as YouthViolationRecord;
      });

    const readBackupViolations = async (): Promise<{
      items: YouthViolationRecord[];
      source: YouthLoadSource;
    }> => {
      try {
        const cacheSnap = await getDocsFromCache(collection(db, COLLECTIONS.VIOLATIONS));
        if (cacheSnap && !cacheSnap.empty) {
          const mapped = mapDocsToViolations(cacheSnap.docs);
          await idbCacheSet(YOUTH_IDB_KEYS.VIOLATIONS, mapped);
          return { items: mapped, source: 'firestore_cache' };
        }
      } catch {
        // ignore persistent cache miss
      }

      const idbList = await idbCacheGet<YouthViolationRecord[]>(YOUTH_IDB_KEYS.VIOLATIONS);
      if (Array.isArray(idbList) && idbList.length > 0) {
        return { items: idbList, source: 'idb_cache' };
      }

      const cached = safeStorage.getItem(CACHE_KEYS.VIOLATIONS);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) || [];
          if (Array.isArray(parsed) && parsed.length > 0) {
            return { items: parsed, source: 'local_cache' };
          }
        } catch {
          // ignore
        }
      }
      return { items: [], source: 'error_empty' };
    };

    let resolvedStatus: YouthViolationsLoadStatus = {
      source: 'live',
      isQuotaExceeded: false
    };

    let list: YouthViolationRecord[] = [];
    try {
      list = await cachedFirestoreFetch<YouthViolationRecord[]>(
        'youth:violations',
        YOUTH_TTL_MS,
        async () => {
          const snap = await getDocs(collection(db, COLLECTIONS.VIOLATIONS));
          const mapped = mapDocsToViolations(snap.docs);
          if (mapped.length > 0) {
            await idbCacheSet(YOUTH_IDB_KEYS.VIOLATIONS, mapped);
            safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(mapped));
          }
          resolvedStatus = { source: 'live', isQuotaExceeded: false };
          return mapped;
        },
        {
          force: Boolean(filters?.forceRefresh),
          forceManual: Boolean(filters?.forceRefresh),
          fallback: async () => {
            const backup = await readBackupViolations();
            resolvedStatus = {
              source: backup.source,
              isQuotaExceeded: true,
              errorMessage: 'Firestore đã đạt hạn mức đọc trong ngày (resource-exhausted).'
            };
            return backup.items;
          },
          onResolvedMeta: meta => {
            if (meta.source === 'memory_cache') {
              resolvedStatus = {
                source: lastYouthViolationsStatus.source === 'firestore_cache' || lastYouthViolationsStatus.source === 'idb_cache'
                  ? lastYouthViolationsStatus.source
                  : 'memory_cache',
                isQuotaExceeded: meta.isQuotaExceeded || lastYouthViolationsStatus.isQuotaExceeded,
                errorMessage: meta.errorMessage || lastYouthViolationsStatus.errorMessage
              };
            }
          }
        }
      );
    } catch (e) {
      reportFirestoreError(e, 'youth:violations');
      console.warn('Firestore getViolations query error, falling back to cache:', e);
      const backup = await readBackupViolations();
      list = backup.items;
      resolvedStatus = {
        source: backup.source,
        isQuotaExceeded: isQuotaExceededError(e),
        errorMessage: (e as Error)?.message || 'Không thể tải dữ liệu nền nếp từ Firestore.'
      };
    }

    lastYouthViolationsStatus = resolvedStatus;
    list = [...list];

    // Apply filtering
    if (filters) {
      if (filters.schoolYear && filters.schoolYear !== 'All') {
        const fY = filters.schoolYear.replace(/[\u2010-\u2015]/g, '-').trim();
        list = list.filter(v => {
          if (!v.schoolYear) return true;
          const vY = v.schoolYear.replace(/[\u2010-\u2015]/g, '-').trim();
          return vY === fY;
        });
      }
      if (filters.weekNumber !== undefined && filters.weekNumber > 0) {
        list = list.filter(v => Number(v.weekNumber) === Number(filters.weekNumber));
      }
      if (filters.monthNumber !== undefined && filters.monthNumber > 0) {
        list = list.filter(v => Number(v.monthNumber) === Number(filters.monthNumber));
      }
      if (filters.classId && filters.classId !== 'All') {
        list = list.filter(v => v.classId === filters.classId || (v as any).class_id === filters.classId || v.className === filters.classId);
      }
      if (filters.studentId && filters.studentId !== 'All') {
        list = list.filter(v => v.studentId === filters.studentId || (v as any).student_id === filters.studentId);
      }
      if (filters.date) {
        list = list.filter(v => v.violationDate === filters.date);
      }
      if (filters.severity && filters.severity !== 'All') {
        list = list.filter(v => v.severity === filters.severity);
      }
      if (filters.status && filters.status !== 'All') {
        list = list.filter(v => v.status === filters.status);
      }
    }

    // Sort descending by date & created time
    list.sort((a, b) => new Date(b.violationDate + 'T' + (b.violationTime || '00:00')).getTime() - new Date(a.violationDate + 'T' + (a.violationTime || '00:00')).getTime());
    return { violations: list, status: resolvedStatus };
  },

  async getViolations(filters?: {
    schoolYear?: string;
    weekNumber?: number;
    monthNumber?: number;
    classId?: string;
    studentId?: string;
    date?: string;
    severity?: string;
    status?: string;
    forceRefresh?: boolean;
  }): Promise<YouthViolationRecord[]> {
    const res = await this.getViolationsWithStatus(filters);
    return res.violations;
  },

  // 3.1 TTL-CACHED SUBSCRIPTION FOR VIOLATIONS (replaces permanent onSnapshot)
  subscribeViolations(
    callback: (violations: YouthViolationRecord[]) => void,
    filters?: { schoolYear?: string }
  ): () => void {
    let active = true;
    let lastEpoch = getQuotaManagerState().epoch;

    const load = async (forceRefresh: boolean = false) => {
      try {
        const list = await this.getViolations({
          schoolYear: filters?.schoolYear,
          forceRefresh
        });
        if (active) {
          callback(list);
        }
      } catch (err) {
        console.warn('subscribeViolations fetch error:', err);
      }
    };

    // Initial load (0 reads if within 5-min TTL cache)
    void load(false);

    // Refresh immediately when local mutations occur
    const onMutation = () => {
      void load(false);
    };
    violationSubscribers.add(onMutation);

    // Re-sync once when user clicks manual "Thử đồng bộ lại"
    const unsubQuota = subscribeQuotaManager((state) => {
      if (state.epoch !== lastEpoch) {
        lastEpoch = state.epoch;
        void load(true);
      }
    });

    return () => {
      active = false;
      violationSubscribers.delete(onMutation);
      unsubQuota();
    };
  },

  async saveViolation(
    violation: YouthViolationRecord,
    performedByRole: string = 'CAN_BO_DOAN'
  ): Promise<YouthViolationRecord> {
    const isNew = !violation.id || violation.id === '';
    const id = isNew ? `yv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}` : violation.id;

    // Resolve accurate student, class, and date fields
    const resolvedStudentId = violation.studentId || (violation as any).student_id || 'ALL_CLASS';
    const resolvedStudentName = violation.studentName || (violation as any).student_name || 'Học sinh';
    const resolvedStudentCode = violation.studentCode || (violation as any).student_code || '';
    const resolvedClassId = violation.classId || (violation as any).class_id || '';
    const resolvedClassName = violation.className || (violation as any).class_name || '';
    const resolvedViolationDate = violation.violationDate || (violation as any).violation_date || new Date().toISOString().split('T')[0];
    const resolvedViolationTime = violation.violationTime || (violation as any).violation_time || '07:15';
    const resolvedPeriodSlot = violation.periodSlot || (violation as any).period_slot || 'Sáng';
    const resolvedMinusPoints = Math.abs(Number(violation.minusPoints ?? (violation as any).minus_points ?? 0));
    const nowIso = new Date().toISOString();
    const resolvedCreatedAt = violation.createdAt || (violation as any).created_at || nowIso;
    const resolvedUpdatedAt = nowIso;
    const resolvedRecordedBy = violation.recordedBy || (violation as any).recorded_by || auth.currentUser?.uid || 'can_bo_doan';
    const resolvedRecordedByName = violation.recordedByName || (violation as any).recorded_by_name || 'Cán bộ ghi nhận';
    const resolvedRecordedByRole = violation.recordedByRole || (violation as any).recorded_by_role || performedByRole;
    const resolvedStatus = violation.status || 'CHO_XAC_NHAN';
    const isWholeClass = Boolean(violation.isWholeClass || (violation as any).is_whole_class || resolvedStudentId === 'ALL_CLASS');

    // Check if updating existing locked record
    if (!isNew) {
      const existingList = await this.getViolations();
      const existingTarget = existingList.find(v => v.id === id);
      if (existingTarget && existingTarget.isLocked && !isAuthorizedToUnlock(performedByRole)) {
        throw new Error('Bản ghi vi phạm đã bị khóa. Giáo viên không được phép chỉnh sửa dữ liệu đã khóa. Vui lòng liên hệ Đoàn Thanh niên hoặc BGH để mở khóa.');
      }
    }

    const record: YouthViolationRecord = {
      ...violation,
      id,
      schoolYear: violation.schoolYear || '2026–2027',
      weekNumber: Number(violation.weekNumber) || 1,
      monthNumber: Number(violation.monthNumber) || 1,
      violationDate: resolvedViolationDate,
      violationTime: resolvedViolationTime,
      periodSlot: resolvedPeriodSlot,
      classId: resolvedClassId,
      className: resolvedClassName,
      studentId: resolvedStudentId,
      studentName: resolvedStudentName,
      studentCode: resolvedStudentCode,
      isWholeClass,
      criterionId: violation.criterionId,
      criterionCode: violation.criterionCode || '',
      criterionName: violation.criterionName,
      category: violation.category,
      categoryName: violation.categoryName,
      severity: violation.severity || 'Nhẹ',
      minusPoints: resolvedMinusPoints,
      location: violation.location?.trim() || 'Cổng trường',
      content: violation.content?.trim() || violation.criterionName || '',
      evidenceUrl: violation.evidenceUrl?.trim() || '',
      recordedBy: resolvedRecordedBy,
      recordedByName: resolvedRecordedByName,
      recordedByRole: resolvedRecordedByRole,
      status: resolvedStatus,
      notes: violation.notes?.trim() || '',
      isLocked: true, // Tự động khóa ngay sau khi ghi nhận thành công
      createdAt: resolvedCreatedAt,
      updatedAt: resolvedUpdatedAt
    };

    // Prepare complete DB document containing both camelCase and snake_case properties
    // with NO undefined values
    const dbPayload = cleanFirestoreData({
      id,
      schoolYear: record.schoolYear,
      school_year: record.schoolYear,
      weekNumber: record.weekNumber,
      week_number: record.weekNumber,
      monthNumber: record.monthNumber,
      month_number: record.monthNumber,
      violationDate: resolvedViolationDate,
      violation_date: resolvedViolationDate,
      violationTime: resolvedViolationTime,
      violation_time: resolvedViolationTime,
      periodSlot: resolvedPeriodSlot,
      period_slot: resolvedPeriodSlot,
      classId: resolvedClassId,
      class_id: resolvedClassId,
      className: resolvedClassName,
      class_name: resolvedClassName,
      studentId: resolvedStudentId,
      student_id: resolvedStudentId,
      studentName: resolvedStudentName,
      student_name: resolvedStudentName,
      studentCode: resolvedStudentCode,
      student_code: resolvedStudentCode,
      isWholeClass,
      is_whole_class: isWholeClass,
      criterionId: record.criterionId,
      criterion_id: record.criterionId,
      criterionCode: record.criterionCode || '',
      criterion_code: record.criterionCode || '',
      criterionName: record.criterionName,
      criterion_name: record.criterionName,
      category: record.category,
      categoryName: record.categoryName,
      category_name: record.categoryName,
      severity: record.severity,
      minusPoints: resolvedMinusPoints,
      minus_points: resolvedMinusPoints,
      location: record.location,
      content: record.content,
      evidenceUrl: record.evidenceUrl,
      recordedBy: resolvedRecordedBy,
      recorded_by: resolvedRecordedBy,
      recordedByName: resolvedRecordedByName,
      recorded_by_name: resolvedRecordedByName,
      recordedByRole: resolvedRecordedByRole,
      recorded_by_role: resolvedRecordedByRole,
      status: resolvedStatus,
      notes: record.notes,
      isLocked: true,
      is_locked: true,
      createdAt: resolvedCreatedAt,
      created_at: resolvedCreatedAt,
      updatedAt: resolvedUpdatedAt,
      updated_at: resolvedUpdatedAt
    });

    // Check weekly lock status before modifying
    const lock = await this.getWeeklyLock(record.schoolYear, record.weekNumber);
    if (lock.isLocked && !isAuthorizedToUnlock(performedByRole)) {
      throw new Error(`Tuần ${record.weekNumber} đã được chốt kết quả. Vui lòng liên hệ Bí thư Đoàn hoặc BGH để mở khóa.`);
    }

    // 1. SAVE TO FIRESTORE DATABASE - CRITICAL: Must not swallow database error!
    try {
      await setDoc(doc(db, COLLECTIONS.VIOLATIONS, id), dbPayload, { merge: true });
    } catch (e: any) {
      console.error('Lỗi khi INSERT vi phạm vào Firestore database:', e);
      throw new Error(`Lỗi lưu vào cơ sở dữ liệu: ${e?.message || 'Không thể lưu bản ghi vi phạm'}`);
    }

    // 2. Update local + IndexedDB cache & invalidate TTL cache
    const current = await this.getViolations();
    const existingIdx = current.findIndex(v => v.id === id);
    if (existingIdx >= 0) {
      current[existingIdx] = record;
    } else {
      current.unshift(record);
    }
    await idbCacheSet(YOUTH_IDB_KEYS.VIOLATIONS, current);
    safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(current));
    invalidateFirestoreCache('youth:violations');
    notifyYouthViolationsChanged();

    // 3. Add Audit Log
    try {
      await this.addAuditLog({
        action: isNew ? 'CREATE' : 'UPDATE',
        entityType: 'VIOLATION',
        entityId: id,
        performedBy: record.recordedBy || 'user',
        performedByName: record.recordedByName || 'Cán bộ ghi nhận',
        performedByRole,
        timestamp: new Date().toISOString(),
        summary: `${isNew ? 'Ghi nhận' : 'Cập nhật'} vi phạm nền nếp lớp ${record.className}: ${record.studentName} - ${record.criterionName} (-${record.minusPoints}đ) [ĐÃ KHÓA]`,
        newData: record
      });
    } catch (auditErr) {
      console.warn('Lỗi ghi audit log:', auditErr);
    }

    return record;
  },

  async unlockViolation(
    id: string,
    unlockedBy: string,
    unlockedByName: string,
    reason: string,
    performedByRole: string = 'ADMIN'
  ): Promise<YouthViolationRecord> {
    if (!isAuthorizedToUnlock(performedByRole)) {
      throw new Error('Bạn không có quyền mở khóa bản ghi vi phạm này. Chỉ Quản trị viên, BGH hoặc Bí thư Đoàn mới được phép mở khóa.');
    }
    const current = await this.getViolations();
    const target = current.find(v => v.id === id);
    if (!target) throw new Error('Không tìm thấy bản ghi vi phạm');

    target.isLocked = false;
    target.unlockedBy = unlockedBy;
    target.unlockedByName = unlockedByName;
    target.unlockReason = reason;
    target.unlockedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();

    safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(current));
    invalidateFirestoreCache('youth:violations');
    notifyYouthViolationsChanged();

    try {
      await updateDoc(doc(db, COLLECTIONS.VIOLATIONS, id), {
        isLocked: false,
        is_locked: false,
        unlockedBy,
        unlocked_by: unlockedBy,
        unlockedByName,
        unlocked_by_name: unlockedByName,
        unlockReason: reason,
        unlock_reason: reason,
        unlockedAt: target.unlockedAt,
        unlocked_at: target.unlockedAt,
        updatedAt: target.updatedAt,
        updated_at: target.updatedAt
      });
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e);
      console.warn('Firestore unlockViolation error:', e);
    }

    await this.addAuditLog({
      action: 'UPDATE',
      entityType: 'VIOLATION',
      entityId: id,
      performedBy: unlockedBy,
      performedByName: unlockedByName,
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Mở khóa bản ghi vi phạm lớp ${target.className} (${target.studentName} - ${target.criterionName}). Lý do: ${reason}`,
      previousData: { isLocked: true },
      newData: { isLocked: false, unlockReason: reason }
    });

    return target;
  },

  async deleteViolation(id: string, performedByName: string = 'Người dùng', performedByRole: string = 'BI_THU_DOAN'): Promise<void> {
    const current = await this.getViolations();
    const target = current.find(v => v.id === id);
    if (target) {
      if (target.isLocked && !isAuthorizedToUnlock(performedByRole)) {
        throw new Error('Bản ghi vi phạm đã bị khóa. Giáo viên không thể xóa dữ liệu đã khóa. Vui lòng liên hệ quản trị viên hoặc Bí thư Đoàn.');
      }
      const lock = await this.getWeeklyLock(target.schoolYear, target.weekNumber);
      if (lock.isLocked && !isAuthorizedToUnlock(performedByRole)) {
        throw new Error(`Tuần ${target.weekNumber} đã được chốt kết quả. Không thể xóa dữ liệu đã chốt.`);
      }
    }

    try {
      await deleteDoc(doc(db, COLLECTIONS.VIOLATIONS, id));
      reportFirestoreSuccess();
    } catch (e: any) {
      reportFirestoreError(e);
      console.error('Firestore deleteViolation error:', e);
      throw new Error(`Lỗi khi xóa bản ghi trong cơ sở dữ liệu: ${e?.message || ''}`);
    }

    const filtered = current.filter(v => v.id !== id);
    await idbCacheSet(YOUTH_IDB_KEYS.VIOLATIONS, filtered);
    safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(filtered));
    invalidateFirestoreCache('youth:violations');
    notifyYouthViolationsChanged();

    if (target) {
      try {
        await this.addAuditLog({
          action: 'DELETE',
          entityType: 'VIOLATION',
          entityId: id,
          performedBy: auth.currentUser?.uid || 'user',
          performedByName,
          performedByRole,
          timestamp: new Date().toISOString(),
          summary: `Xóa bản ghi vi phạm lớp ${target.className}: ${target.studentName} - ${target.criterionName}`,
          previousData: target
        });
      } catch (err) {
        console.warn('Audit log error:', err);
      }
    }
  },

  async deleteMultipleViolations(
    ids: string[],
    performedByName: string = 'Người dùng',
    performedByRole: string = 'BI_THU_DOAN',
    reasonDescription: string = 'Xóa hàng loạt bản ghi vi phạm'
  ): Promise<number> {
    if (!ids || ids.length === 0) return 0;
    const current = await this.getViolations();
    const idSet = new Set(ids);
    
    const lockedItems = current.filter(v => idSet.has(v.id) && v.isLocked);
    if (lockedItems.length > 0 && !isAuthorizedToUnlock(performedByRole)) {
      throw new Error(`Có ${lockedItems.length} bản ghi đã bị khóa. Giáo viên không thể xóa dữ liệu đã khóa.`);
    }

    const deletedItems = current.filter(v => idSet.has(v.id));
    const remaining = current.filter(v => !idSet.has(v.id));

    // Delete in Firestore
    for (const id of ids) {
      try {
        await deleteDoc(doc(db, COLLECTIONS.VIOLATIONS, id));
      } catch (e) {
        console.warn('Firestore batch delete item error:', id, e);
      }
    }

    safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(remaining));
    invalidateFirestoreCache('youth:violations');
    notifyYouthViolationsChanged();

    try {
      await this.addAuditLog({
        action: 'DELETE',
        entityType: 'VIOLATION',
        entityId: `batch_${Date.now()}`,
        performedBy: auth.currentUser?.uid || 'user',
        performedByName,
        performedByRole,
        timestamp: new Date().toISOString(),
        summary: `${reasonDescription} (Đã xóa ${deletedItems.length} bản ghi)`,
        previousData: deletedItems.map(d => ({ id: d.id, student: d.studentName, class: d.className, crit: d.criterionName }))
      });
    } catch (err) {
      console.warn('Audit log error:', err);
    }

    return deletedItems.length;
  },

  async deleteLateArrivals(
    schoolYear: string,
    weekNumber?: number,
    date?: string,
    classId?: string,
    performedByName: string = 'Bí thư Đoàn',
    performedByRole: string = 'BI_THU_DOAN'
  ): Promise<number> {
    const all = await this.getViolations({ schoolYear });
    const lateViolations = all.filter(v => {
      const isLate = (v.criterionCode && v.criterionCode.toLowerCase().includes('cc02')) ||
                     v.criterionName.toLowerCase().includes('muộn') ||
                     v.content.toLowerCase().includes('muộn') ||
                     v.criterionId === 'crit_cc_2';
      if (!isLate) return false;
      if (weekNumber !== undefined && weekNumber > 0 && v.weekNumber !== weekNumber) return false;
      if (date && v.violationDate !== date) return false;
      if (classId && classId !== 'All' && v.classId !== classId) return false;
      return true;
    });

    const idsToDelete = lateViolations.map(v => v.id);
    if (idsToDelete.length === 0) return 0;

    const count = await this.deleteMultipleViolations(
      idsToDelete,
      performedByName,
      performedByRole,
      `Xóa danh sách ${idsToDelete.length} học sinh đi học muộn ${date ? `ngày ${date}` : weekNumber ? `Tuần ${weekNumber}` : ''}`
    );

    return count;
  },

  async updateViolationStatus(
    id: string,
    status: ViolationStatus,
    confirmedBy: string,
    confirmedByName: string,
    performedByRole: string = 'BI_THU_DOAN'
  ): Promise<void> {
    const current = await this.getViolations();
    const target = current.find(v => v.id === id);
    if (!target) return;

    const prevStatus = target.status;
    target.status = status;
    target.confirmedBy = confirmedBy;
    target.confirmedByName = confirmedByName;
    target.confirmedAt = new Date().toISOString();
    target.updatedAt = new Date().toISOString();

    safeStorage.setItem(CACHE_KEYS.VIOLATIONS, JSON.stringify(current));
    invalidateFirestoreCache('youth:violations');
    notifyYouthViolationsChanged();

    try {
      await updateDoc(doc(db, COLLECTIONS.VIOLATIONS, id), {
        status,
        confirmedBy,
        confirmedByName,
        confirmedAt: target.confirmedAt,
        updatedAt: target.updatedAt
      });
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e);
      console.warn('Firestore updateViolationStatus error:', e);
    }

    await this.addAuditLog({
      action: status === 'DA_XAC_NHAN' ? 'CONFIRM' : status === 'CHO_XAC_NHAN' ? 'UNCONFIRM' : 'UPDATE',
      entityType: 'VIOLATION',
      entityId: id,
      performedBy: confirmedBy,
      performedByName: confirmedByName,
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Thay đổi trạng thái vi phạm lớp ${target.className} (${target.studentName}) từ "${prevStatus}" sang "${status}"`,
      previousData: { status: prevStatus },
      newData: { status }
    });
  },

  // 4. DAILY QUICK CHECK SHEET
  async getDailyCheckSheet(date: string, session: 'morning' | 'afternoon', schoolYear: string, weekNumber: number): Promise<YouthDailyCheckSheet | null> {
    const sheetId = `check_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${weekNumber}_${date}_${session}`;
    try {
      const snap = await getDoc(doc(db, COLLECTIONS.DAILY_CHECKS, sheetId));
      if (snap.exists()) {
        return snap.data() as YouthDailyCheckSheet;
      }
    } catch (e) {
      console.warn('Firestore getDailyCheckSheet error:', e);
    }

    const cached = safeStorage.getItem(`${CACHE_KEYS.DAILY_CHECKS}_${sheetId}`);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (err) {
        console.error(err);
      }
    }
    return null;
  },

  async saveDailyCheckSheet(sheet: YouthDailyCheckSheet, performedByRole: string = 'CAN_BO_DOAN'): Promise<void> {
    const sheetId = sheet.id || `check_${sheet.schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${sheet.weekNumber}_${sheet.checkDate}_${sheet.session}`;
    const payload = { ...sheet, id: sheetId, updatedAt: new Date().toISOString() };

    safeStorage.setItem(`${CACHE_KEYS.DAILY_CHECKS}_${sheetId}`, JSON.stringify(payload));

    try {
      await setDoc(doc(db, COLLECTIONS.DAILY_CHECKS, sheetId), payload, { merge: true });
    } catch (e) {
      console.warn('Firestore saveDailyCheckSheet error:', e);
    }

    await this.addAuditLog({
      action: 'UPDATE',
      entityType: 'DAILY_CHECK',
      entityId: sheetId,
      performedBy: sheet.inspectorId,
      performedByName: sheet.inspectorName,
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Lưu sổ kiểm tra nền nếp hằng ngày (${sheet.session === 'morning' ? 'Buổi Sáng' : 'Buổi Chiều'}) ngày ${sheet.checkDate} (Tuần ${sheet.weekNumber})`,
      newData: payload
    });
  },

  // 5. WEEKLY LOCK / UNLOCK (1 single query for all 37 weeks + Firestore cache + IndexedDB fallback)
  async getAllWeeklyLocks(schoolYear: string, forceRefresh = false): Promise<Record<number, YouthWeeklyLockRecord>> {
    const idbKey = `${YOUTH_IDB_KEYS.LOCKS_PREFIX}${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}`;
    const buildEmptyMap = async (): Promise<Record<number, YouthWeeklyLockRecord>> => {
      const map: Record<number, YouthWeeklyLockRecord> = {};
      // Try Firestore persistent cache first if available
      try {
        const qLocks = query(collection(db, COLLECTIONS.WEEKLY_LOCKS), where('schoolYear', '==', schoolYear));
        const cacheSnap = await getDocsFromCache(qLocks);
        if (cacheSnap && !cacheSnap.empty) {
          cacheSnap.docs.forEach((d) => {
            const data = d.data() as YouthWeeklyLockRecord;
            if (data && typeof data.weekNumber === 'number') {
              map[data.weekNumber] = data;
            }
          });
        }
      } catch {
        // ignore cache miss
      }

      const idbLocks = await idbCacheGet<Record<number, YouthWeeklyLockRecord>>(idbKey);
      if (idbLocks && typeof idbLocks === 'object') {
        Object.entries(idbLocks).forEach(([wk, rec]) => {
          const wNum = Number(wk);
          if (!map[wNum] && rec) map[wNum] = rec;
        });
      }

      for (let w = 1; w <= 37; w++) {
        if (map[w]) continue;
        const lockId = `lock_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${w}`;
        const cached = safeStorage.getItem(`${CACHE_KEYS.LOCKS}_${lockId}`);
        if (cached) {
          try {
            map[w] = JSON.parse(cached);
            continue;
          } catch {
            // ignore
          }
        }
        map[w] = { id: lockId, schoolYear, weekNumber: w, isLocked: false };
      }
      return map;
    };

    try {
      return await cachedFirestoreFetch<Record<number, YouthWeeklyLockRecord>>(
        `youth:weekly_locks:${schoolYear}`,
        YOUTH_TTL_MS,
        async () => {
          const map = await buildEmptyMap();
          const qLocks = query(collection(db, COLLECTIONS.WEEKLY_LOCKS), where('schoolYear', '==', schoolYear));
          const snap = await getDocs(qLocks);
          snap.docs.forEach((d) => {
            const data = d.data() as YouthWeeklyLockRecord;
            if (data && typeof data.weekNumber === 'number') {
              map[data.weekNumber] = data;
              safeStorage.setItem(`${CACHE_KEYS.LOCKS}_${d.id}`, JSON.stringify(data));
            }
          });
          await idbCacheSet(idbKey, map);
          return map;
        },
        { force: forceRefresh, forceManual: forceRefresh, fallback: buildEmptyMap }
      );
    } catch (e) {
      reportFirestoreError(e, `youth:weekly_locks:${schoolYear}`);
      console.warn('Firestore getAllWeeklyLocks error, using cache:', e);
      return buildEmptyMap();
    }
  },

  async getWeeklyLock(schoolYear: string, weekNumber: number): Promise<YouthWeeklyLockRecord> {
    const allLocks = await this.getAllWeeklyLocks(schoolYear);
    if (allLocks[weekNumber]) {
      return allLocks[weekNumber];
    }
    const lockId = `lock_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${weekNumber}`;
    return {
      id: lockId,
      schoolYear,
      weekNumber,
      isLocked: false
    };
  },

  async lockWeek(
    schoolYear: string,
    weekNumber: number,
    lockedBy: string,
    lockedByName: string,
    performedByRole: string = 'BI_THU_DOAN',
    snapshotSummary?: any
  ): Promise<YouthWeeklyLockRecord> {
    const lockId = `lock_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${weekNumber}`;
    const payload: YouthWeeklyLockRecord = {
      id: lockId,
      schoolYear,
      weekNumber,
      isLocked: true,
      lockedAt: new Date().toISOString(),
      lockedBy,
      lockedByName,
      snapshotSummary
    };

    safeStorage.setItem(`${CACHE_KEYS.LOCKS}_${lockId}`, JSON.stringify(payload));
    invalidateFirestoreCache(`youth:weekly_locks:${schoolYear}`);

    try {
      await setDoc(doc(db, COLLECTIONS.WEEKLY_LOCKS, lockId), payload, { merge: true });
    } catch (e) {
      reportFirestoreError(e, 'youthDisciplineService.lockWeek');
      console.warn('Firestore lockWeek error:', e);
    }

    await this.addAuditLog({
      action: 'LOCK_WEEK',
      entityType: 'WEEK_LOCK',
      entityId: lockId,
      performedBy: lockedBy,
      performedByName: lockedByName,
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Chốt kết quả thi đua nền nếp Tuần ${weekNumber} (${schoolYear}) bởi ${lockedByName}`,
      newData: payload
    });

    return payload;
  },

  async unlockWeek(
    schoolYear: string,
    weekNumber: number,
    unlockedBy: string,
    unlockedByName: string,
    reason: string,
    performedByRole: string = 'ADMIN'
  ): Promise<YouthWeeklyLockRecord> {
    const lockId = `lock_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_w${weekNumber}`;
    const payload: YouthWeeklyLockRecord = {
      id: lockId,
      schoolYear,
      weekNumber,
      isLocked: false,
      unlockedAt: new Date().toISOString(),
      unlockedBy,
      unlockedByName,
      unlockReason: reason
    };

    safeStorage.setItem(`${CACHE_KEYS.LOCKS}_${lockId}`, JSON.stringify(payload));
    invalidateFirestoreCache(`youth:weekly_locks:${schoolYear}`);

    try {
      await setDoc(doc(db, COLLECTIONS.WEEKLY_LOCKS, lockId), payload, { merge: true });
    } catch (e) {
      reportFirestoreError(e, 'youthDisciplineService.unlockWeek');
      console.warn('Firestore unlockWeek error:', e);
    }

    await this.addAuditLog({
      action: 'UNLOCK_WEEK',
      entityType: 'WEEK_LOCK',
      entityId: lockId,
      performedBy: unlockedBy,
      performedByName: unlockedByName,
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Mở khóa sửa kết quả Tuần ${weekNumber} (${schoolYear}). Lý do: ${reason}`,
      newData: payload
    });

    return payload;
  },

  // 6. SETTINGS (5-min TTL cached)
  async getSettings(schoolYear: string = '2026–2027'): Promise<YouthDisciplineSettings> {
    const readCached = (): YouthDisciplineSettings => {
      const cached = safeStorage.getItem(CACHE_KEYS.SETTINGS);
      if (cached) {
        try {
          return JSON.parse(cached);
        } catch {
          // ignore
        }
      }
      return DEFAULT_YOUTH_SETTINGS;
    };

    try {
      return await cachedFirestoreFetch<YouthDisciplineSettings>(
        `youth:settings:${schoolYear}`,
        YOUTH_TTL_MS,
        async () => {
          const snap = await getDoc(doc(db, COLLECTIONS.SETTINGS, DEFAULT_YOUTH_SETTINGS.id));
          if (snap.exists()) {
            const data = snap.data() as YouthDisciplineSettings;
            safeStorage.setItem(CACHE_KEYS.SETTINGS, JSON.stringify(data));
            return data;
          }
          return readCached();
        },
        { fallback: readCached }
      );
    } catch (e) {
      console.warn('Firestore getSettings error:', e);
      return readCached();
    }
  },

  async saveSettings(settings: YouthDisciplineSettings, performedByRole: string = 'ADMIN'): Promise<void> {
    safeStorage.setItem(CACHE_KEYS.SETTINGS, JSON.stringify(settings));
    invalidateFirestoreCache('youth:settings:');
    try {
      await setDoc(doc(db, COLLECTIONS.SETTINGS, settings.id), settings, { merge: true });
    } catch (e) {
      reportFirestoreError(e, 'youthDisciplineService.saveSettings');
      console.warn('Firestore saveSettings error:', e);
    }

    await this.addAuditLog({
      action: 'CONFIG_CHANGE',
      entityType: 'SETTINGS',
      entityId: settings.id,
      performedBy: auth.currentUser?.uid || 'user',
      performedByName: auth.currentUser?.displayName || 'Quản trị viên',
      performedByRole,
      timestamp: new Date().toISOString(),
      summary: `Cập nhật cấu hình điểm nền nếp: Điểm chuẩn ${settings.baseScore}đ, Tốt >= ${settings.thresholdGood}đ, Khá >= ${settings.thresholdFair}đ`,
      newData: settings
    });
  },

  // 7. AUDIT LOGS (bounded + 5-min TTL cached; addAuditLog updates cache directly without triggering extra Firestore read)
  async addAuditLog(log: Omit<YouthAuditLog, 'id'>): Promise<void> {
    const id = `log_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const fullLog: YouthAuditLog = { ...log, id };

    try {
      const cached = safeStorage.getItem(CACHE_KEYS.AUDIT_LOGS);
      const current: YouthAuditLog[] = cached ? JSON.parse(cached) : [];
      current.unshift(fullLog);
      safeStorage.setItem(CACHE_KEYS.AUDIT_LOGS, JSON.stringify(current.slice(0, 50)));
    } catch {
      // ignore cache parse errors
    }
    invalidateFirestoreCache('youth:audit_logs');

    try {
      await setDoc(doc(db, COLLECTIONS.AUDIT_LOGS, id), fullLog);
    } catch (e) {
      reportFirestoreError(e, 'youthDisciplineService.addAuditLog');
      console.warn('Firestore addAuditLog warning:', e);
    }
  },

  async getAuditLogs(limitCount: number = 30): Promise<YouthAuditLog[]> {
    const readCached = (): YouthAuditLog[] => {
      const cached = safeStorage.getItem(CACHE_KEYS.AUDIT_LOGS);
      if (cached) {
        try {
          return (JSON.parse(cached) as YouthAuditLog[]).slice(0, limitCount);
        } catch {
          return [];
        }
      }
      return [];
    };

    try {
      return await cachedFirestoreFetch<YouthAuditLog[]>(
        `youth:audit_logs:${limitCount}`,
        YOUTH_TTL_MS,
        async () => {
          const q = query(collection(db, COLLECTIONS.AUDIT_LOGS), orderBy('timestamp', 'desc'), limit(limitCount));
          const snap = await getDocs(q);
          if (!snap.empty) {
            const logs = snap.docs.map(d => d.data() as YouthAuditLog);
            safeStorage.setItem(CACHE_KEYS.AUDIT_LOGS, JSON.stringify(logs));
            return logs;
          }
          return readCached();
        },
        { fallback: readCached }
      );
    } catch (e) {
      console.warn('Firestore getAuditLogs error, using cache:', e);
      return readCached();
    }
  },

  // 8. SUMMARY CALCULATION & STUDENT VIOLATION DEDUCTION
  getStudentsWithViolationsByClass(
    violations: YouthViolationRecord[],
    students: Student[] = [],
    classId: string,
    academicYear?: string,
    weekNumber?: number,
    criteria: YouthDisciplineCriterion[] = [],
    monthNumber?: number,
    semester?: DisciplineSemesterScope
  ): StudentWithViolationsSummary[] {
    return getStudentsWithViolationsByClass(violations, students, classId, academicYear, weekNumber, criteria, monthNumber, semester);
  },

  calculateClassSummaries(
    classes: ClassInfo[],
    violations: YouthViolationRecord[],
    settings: YouthDisciplineSettings,
    targetWeek?: number,
    targetYear?: string,
    students: Student[] = [],
    criteria: YouthDisciplineCriterion[] = [],
    targetMonth?: number,
    customClassifications?: YouthClassificationConfig[] | DisciplineClassificationTier[],
    targetSemester?: DisciplineSemesterScope
  ): ClassDisciplineSummary[] {
    const baseScore = settings?.baseScore || 100;

    const normalizeClassStr = (s?: string) => {
      if (!s) return '';
      return s.toLowerCase().replace(/^(lớp|lop|class|c_|c-)\s*/i, '').replace(/[^a-z0-9]/g, '');
    };

    const targetWeekInfo = targetWeek !== undefined && targetWeek > 0 ? getWeekInfoByNumber(targetWeek, targetYear || '2026–2027') : null;
    const targetMonthRange = targetMonth !== undefined && targetMonth > 0 && (!targetWeek || targetWeek === 0)
      ? getMonthDateRange(targetMonth, targetYear || '2026–2027')
      : null;

    // Filter violations by school year, week, month, or semester if provided
    const scopedViolations = violations.filter(v => {
      if (v.status === 'TU_CHOI' || (v.status as any) === 'NHAP') return false;
      if (targetYear && targetYear !== 'All') {
        const vY = (v.schoolYear || '').replace(/[\u2010-\u2015]/g, '-').trim();
        const tY = targetYear.replace(/[\u2010-\u2015]/g, '-').trim();
        if (vY && tY && vY !== tY) return false;
      }
      // Month filter: strict calendar date range [startDateIso, endDateIso)
      if (targetMonthRange) {
        if (!v.violationDate) return false;
        const dInfo = parseViolationDateInfo(v.violationDate);
        if (!dInfo) return false;
        if (!(dInfo.isoDate >= targetMonthRange.startDateIso && dInfo.isoDate < targetMonthRange.endDateIso)) {
          return false;
        }
      } else if (targetWeek !== undefined && targetWeek > 0) {
        if (targetWeekInfo && v.violationDate) {
          const dInfo = parseViolationDateInfo(v.violationDate);
          if (dInfo) {
            const weekMaxIso = targetWeekInfo.weekSundayIso || targetWeekInfo.endDateIso;
            if (!(dInfo.isoDate >= targetWeekInfo.startDateIso && dInfo.isoDate <= weekMaxIso) && Number(v.weekNumber || 0) !== Number(targetWeek)) {
              return false;
            }
          } else if (Number(v.weekNumber || 0) !== Number(targetWeek)) {
            return false;
          }
        } else if (Number(v.weekNumber || 0) !== Number(targetWeek)) {
          return false;
        }
      } else if (targetSemester && targetSemester !== 'all') {
        if (!isViolationInSemester(v, targetSemester, targetYear)) {
          return false;
        }
      }
      return true;
    });

    const summaries: ClassDisciplineSummary[] = classes.map(cls => {
      const clsNormId = normalizeClassStr(cls.id);
      const clsNormName = normalizeClassStr(cls.name);

      // Find violations belonging to this class
      const classViolationsRaw = scopedViolations.filter(v => {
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
              (stuNormClassName && clsNormName && stuNormClassName === clsNormName) ||
              (stuNormClassId && clsNormName && stuNormClassId === clsNormName) ||
              (stuNormClassName && clsNormId && stuNormClassName === clsNormId)
            ) {
              isMatch = true;
            }
          }
        }

        return isMatch;
      });

      // Deduplicate class violations by unique ID or key
      const seenVioIds = new Set<string>();
      const classViolations: YouthViolationRecord[] = [];
      for (const v of classViolationsRaw) {
        const vKey = v.id || `${v.violationDate}_${v.studentId}_${v.criterionId}`;
        if (!seenVioIds.has(vKey)) {
          seenVioIds.add(vKey);
          classViolations.push(v);
        }
      }

      // Total deduction: SUM of deduction points
      const totalMinusPoints = classViolations.reduce((sum, v) => sum + getEffectiveMinusPoints(v, criteria), 0);
      const finalScore = Math.max(0, baseScore - totalMinusPoints);

      // Distinct violating students calculated via getStudentsWithViolationsByClass helper
      const studentSummaries = getStudentsWithViolationsByClass(
        classViolations,
        students,
        cls.id,
        targetYear,
        targetWeek,
        criteria,
        targetMonth,
        targetSemester
      );

      // Dynamic Classification from Classification Service (half-open [minScore, maxScore), default 80/65/50/0)
      const classifMatch = classificationService.getClassificationByScore(
        finalScore,
        targetYear || '2026–2027',
        customClassifications
      );
      const classification = classifMatch?.name || (finalScore >= 80 ? 'Tốt' : finalScore >= 65 ? 'Khá' : finalScore >= 50 ? 'Đạt' : 'Chưa đạt');
      const classificationColor = classifMatch?.color || (classification === 'Tốt' ? '#10B981' : classification === 'Khá' ? '#2563EB' : classification === 'Đạt' ? '#D97706' : '#DC2626');

      // Top violations in this class
      const countMap: Record<string, number> = {};
      classViolations.forEach(v => {
        const label = v.criterionName || v.content || 'Lỗi vi phạm';
        countMap[label] = (countMap[label] || 0) + 1;
      });
      const topViolations = Object.entries(countMap)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3);

      return {
        classId: cls.id,
        className: cls.name,
        grade: cls.grade || (cls.name.startsWith('10') ? 10 : cls.name.startsWith('11') ? 11 : 12),
        homeroomTeacherName: cls.homeroomTeacherName,
        totalStudents: cls.totalStudents || 40,
        baseScore,
        totalMinusPoints,
        finalScore,
        violationCount: classViolations.length,
        violatingStudentCount: studentSummaries.length,
        classification,
        classificationColor,
        rank: 1, // Will be computed below
        topViolations
      };
    });

    // Sort by final score descending, then by totalMinusPoints ascending, then by violation count ascending
    summaries.sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      if (a.totalMinusPoints !== b.totalMinusPoints) return a.totalMinusPoints - b.totalMinusPoints;
      if (a.violationCount !== b.violationCount) return a.violationCount - b.violationCount;
      return a.className.localeCompare(b.className);
    });

    // Assign ranks
    let currentRank = 1;
    for (let i = 0; i < summaries.length; i++) {
      if (i > 0 && summaries[i].finalScore < summaries[i - 1].finalScore) {
        currentRank = i + 1;
      }
      summaries[i].rank = currentRank;
    }

    return summaries;
  }
};
