import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  limit,
  writeBatch
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { safeLocalStorageSet } from '../utils/envUtils';
import {
  canAttemptFirestoreRead,
  createCachedSubscriptionChannel,
  invalidateFirestoreCache,
  isQuotaExceededError,
  recordFirestoreRead,
  recordFirestoreWrite,
  reportFirestoreError,
  reportFirestoreSuccess
} from '../utils/firestoreQuotaManager';
import {
  ClassInfo,
  HomeroomClassEditLog,
  Student,
  HomeroomAssignment,
  ConductCategory,
  ConductCriterion,
  ConductRecord,
  ConductEvaluation,
  ConductSettings,
  SeriousViolationConfig,
  TeacherAssessment,
  EvaluationRatingConfig,
  EvaluationRatingConfigHistory,
  RatingTierItem,
  EvaluationPeriodScopeType,
  TeacherAssessmentCompletion
} from '../types/homeroom';
import {
  DEFAULT_CONDUCT_CATEGORIES,
  DEFAULT_CONDUCT_CRITERIA,
  DEFAULT_CLASSES,
  SAMPLE_STUDENTS,
  DEFAULT_CONDUCT_SETTINGS,
  DEFAULT_SERIOUS_VIOLATION_CONFIGS,
  DEFAULT_RATING_TIERS,
  generateClassStudents
} from '../lib/homeroomData';

export function ensureFullStudentRoster(inputStudents: Student[] = []): Student[] {
  return inputStudents || [];
}

const HOMEROOM_CACHE_KEYS = {
  CLASSES: 'homeroom_cached_classes',
  STUDENTS: 'homeroom_cached_students',
  RECORDS: 'homeroom_cached_records',
  EVALUATIONS: 'homeroom_cached_evaluations',
  ASSIGNMENTS: 'homeroom_cached_assignments',
  TEACHER_ASSESSMENTS: 'homeroom_cached_teacher_assessments',
  SERIOUS_CONFIGS: 'homeroom_cached_serious_configs',
  SETTINGS: 'homeroom_cached_settings',
  AUDIT_LOGS: 'homeroom_cached_audit_logs'
};

const homeroomMemoryCache = new Map<string, any>();

const safeStorage = {
  getItem<T>(key: string): T | null {
    if (homeroomMemoryCache.has(key)) {
      return homeroomMemoryCache.get(key) as T;
    }
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw) as T;
          homeroomMemoryCache.set(key, parsed);
          return parsed;
        }
        return null;
      } catch (e) {
        return null;
      }
    }
    return null;
  },
  setItem(key: string, value: any): void {
    homeroomMemoryCache.set(key, value);
    try {
      safeLocalStorageSet(key, JSON.stringify(value));
    } catch (e) {
      // ignore
    }
  }
};

export function normalizeYear(yearStr?: string): string {
  if (!yearStr) return '2026-2027';
  return yearStr.replace(/[–—−]/g, '-').trim();
}

export interface HomeroomEditActor {
  uid?: string;
  id?: string;
  name?: string;
  role?: string;
  roleGroup?: string;
  position?: string;
}

export function canActorEditClassInfo(actor?: HomeroomEditActor | null): boolean {
  if (!actor) return false;
  const rg = String(actor.roleGroup || '').trim().toUpperCase();
  const role = String(actor.role || '').trim().toUpperCase();
  const uid = String(actor.uid || actor.id || '').trim().toLowerCase();
  const pos = String(actor.position || '').trim().toLowerCase();

  return (
    rg === 'ADMIN' ||
    rg === 'BGH' ||
    role === 'ADMIN' ||
    role === 'BGH' ||
    uid === 'admin' ||
    pos.includes('hiệu trưởng')
  );
}

let isQuotaExceededState = false;
const quotaListeners = new Set<(exceeded: boolean) => void>();

export function notifyQuotaStatus(exceeded: boolean) {
  if (isQuotaExceededState !== exceeded) {
    isQuotaExceededState = exceeded;
    quotaListeners.forEach(fn => fn(exceeded));
  }
}

export function subscribeQuotaStatus(callback: (exceeded: boolean) => void) {
  quotaListeners.add(callback);
  callback(isQuotaExceededState);
  return () => { quotaListeners.delete(callback); };
}

export function getIsQuotaExceeded(): boolean {
  return isQuotaExceededState;
}

const sanitize = <T extends Record<string, any>>(data: T): T => {
  const result = { ...data };
  for (const key in result) {
    if (result[key] === undefined) {
      delete result[key];
    }
  }
  return result;
};

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const msg = error instanceof Error ? error.message : String(error);
  const isQuota =
    isQuotaExceededError(error) ||
    msg.includes('Quota limit exceeded') ||
    msg.toLowerCase().includes('quota');
  if (isQuota) {
    notifyQuotaStatus(true);
    reportFirestoreError(error, `homeroom:${path || operationType}`);
  }
  const errInfo = {
    error: msg,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
    },
    operationType,
    path
  };
  console.warn('Firestore Homeroom Warning/Error (using cache/offline fallback): ', JSON.stringify(errInfo));
}

const HOMEROOM_SEEDED_KEY = 'thpt_sl_homeroom_seeded_v1';
const HOMEROOM_META_TTL_MS = 10 * 60 * 1000; // 10 minutes
const HOMEROOM_DATA_TTL_MS = 5 * 60 * 1000;  // 5 minutes

const sortStudentsList = (data: Student[]): Student[] =>
  [...data].sort((a, b) => {
    if (a.stt !== undefined && b.stt !== undefined && a.stt !== null && b.stt !== null) {
      const numA = Number(a.stt);
      const numB = Number(b.stt);
      if (!isNaN(numA) && !isNaN(numB) && numA !== numB) return numA - numB;
    }
    return (a.name || '').localeCompare(b.name || '', 'vi-VN');
  });

const classesChannel = createCachedSubscriptionChannel<ClassInfo[]>({
  cacheKey: 'homeroom:classes',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'classes'));
    let data = snap.docs.map(d => ({ id: d.id, ...d.data() } as ClassInfo));
    if (data.length === 0) data = DEFAULT_CLASSES;
    const sorted = [...data].sort((a, b) => a.name.localeCompare(b.name));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, sorted);
    return sorted;
  },
  getFallback: () => {
    const cached = safeStorage.getItem<ClassInfo[]>(HOMEROOM_CACHE_KEYS.CLASSES);
    return cached && cached.length > 0 ? [...cached].sort((a, b) => a.name.localeCompare(b.name)) : DEFAULT_CLASSES;
  },
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'classes')
});

const studentsChannel = createCachedSubscriptionChannel<Student[]>({
  cacheKey: 'homeroom:students',
  ttlMs: HOMEROOM_DATA_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'students'));
    const data = sortStudentsList(snap.docs.map(d => ({ id: d.id, ...d.data() } as Student)));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, data);
    return data;
  },
  getFallback: () => {
    const cached = safeStorage.getItem<Student[]>(HOMEROOM_CACHE_KEYS.STUDENTS);
    return cached ? sortStudentsList(cached) : [];
  },
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'students')
});

const assignmentsChannel = createCachedSubscriptionChannel<HomeroomAssignment[]>({
  cacheKey: 'homeroom:assignments',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'homeroom_assignments'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as HomeroomAssignment));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.ASSIGNMENTS, data);
    return data;
  },
  getFallback: () => safeStorage.getItem<HomeroomAssignment[]>(HOMEROOM_CACHE_KEYS.ASSIGNMENTS) || [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'homeroom_assignments')
});

const categoriesChannel = createCachedSubscriptionChannel<ConductCategory[]>({
  cacheKey: 'homeroom:conduct_categories',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'conduct_categories'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as ConductCategory));
    return data.length > 0 ? data.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)) : DEFAULT_CONDUCT_CATEGORIES;
  },
  getFallback: () => DEFAULT_CONDUCT_CATEGORIES,
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'conduct_categories')
});

const criteriaChannel = createCachedSubscriptionChannel<ConductCriterion[]>({
  cacheKey: 'homeroom:conduct_criteria',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'conduct_criteria'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as ConductCriterion));
    return data.length > 0 ? data.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)) : DEFAULT_CONDUCT_CRITERIA;
  },
  getFallback: () => DEFAULT_CONDUCT_CRITERIA,
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'conduct_criteria')
});

const recordsChannel = createCachedSubscriptionChannel<ConductRecord[]>({
  cacheKey: 'homeroom:conduct_records',
  ttlMs: HOMEROOM_DATA_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'conduct_records'));
    const data = snap.docs
      .map(d => ({ id: d.id, ...d.data() } as ConductRecord))
      .sort((a, b) => new Date(b.recordDate).getTime() - new Date(a.recordDate).getTime());
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, data);
    return data;
  },
  getFallback: () => safeStorage.getItem<ConductRecord[]>(HOMEROOM_CACHE_KEYS.RECORDS) || [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'conduct_records')
});

const evaluationsChannel = createCachedSubscriptionChannel<ConductEvaluation[]>({
  cacheKey: 'homeroom:conduct_evaluations',
  ttlMs: HOMEROOM_DATA_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'conduct_evaluations'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as ConductEvaluation));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.EVALUATIONS, data);
    return data;
  },
  getFallback: () => safeStorage.getItem<ConductEvaluation[]>(HOMEROOM_CACHE_KEYS.EVALUATIONS) || [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'conduct_evaluations')
});

const settingsChannel = createCachedSubscriptionChannel<ConductSettings>({
  cacheKey: 'homeroom:conduct_settings',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(query(collection(db, 'conduct_settings'), limit(5)));
    if (!snap.empty) {
      const d = snap.docs[0];
      const cfg = { id: d.id, ...d.data() } as ConductSettings;
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.SETTINGS, cfg);
      return cfg;
    }
    return DEFAULT_CONDUCT_SETTINGS;
  },
  getFallback: () => safeStorage.getItem<ConductSettings>(HOMEROOM_CACHE_KEYS.SETTINGS) || DEFAULT_CONDUCT_SETTINGS,
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'conduct_settings')
});

const violationConfigsChannel = createCachedSubscriptionChannel<SeriousViolationConfig[]>({
  cacheKey: 'homeroom:serious_violation_configs',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'serious_violation_configs'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as SeriousViolationConfig));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.SERIOUS_CONFIGS, data);
    return data.length > 0 ? data : DEFAULT_SERIOUS_VIOLATION_CONFIGS;
  },
  getFallback: () => safeStorage.getItem<SeriousViolationConfig[]>(HOMEROOM_CACHE_KEYS.SERIOUS_CONFIGS) || DEFAULT_SERIOUS_VIOLATION_CONFIGS,
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'serious_violation_configs')
});

const teacherAssessmentsChannel = createCachedSubscriptionChannel<TeacherAssessment[]>({
  cacheKey: 'homeroom:teacher_assessments',
  ttlMs: HOMEROOM_DATA_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'teacher_assessments'));
    const data = snap.docs.map(d => ({ id: d.id, ...d.data() } as TeacherAssessment));
    safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, data);
    return data;
  },
  getFallback: () => safeStorage.getItem<TeacherAssessment[]>(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS) || [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'teacher_assessments')
});

const ratingConfigsChannel = createCachedSubscriptionChannel<EvaluationRatingConfig[]>({
  cacheKey: 'homeroom:evaluation_rating_configs',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'evaluation_rating_configs'));
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as EvaluationRatingConfig));
  },
  getFallback: () => [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'evaluation_rating_configs')
});

const ratingHistoryChannel = createCachedSubscriptionChannel<EvaluationRatingConfigHistory[]>({
  cacheKey: 'homeroom:evaluation_rating_config_history',
  ttlMs: HOMEROOM_META_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(query(collection(db, 'evaluation_rating_config_history'), limit(50)));
    return snap.docs
      .map(d => ({ id: d.id, ...d.data() } as EvaluationRatingConfigHistory))
      .sort((a, b) => new Date(b.performed_at).getTime() - new Date(a.performed_at).getTime());
  },
  getFallback: () => [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'evaluation_rating_config_history')
});

const teacherAssessmentCompletionsChannel = createCachedSubscriptionChannel<TeacherAssessmentCompletion[]>({
  cacheKey: 'homeroom:teacher_assessment_completions',
  ttlMs: HOMEROOM_DATA_TTL_MS,
  fetcher: async () => {
    const snap = await getDocs(collection(db, 'teacher_assessment_completions'));
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as TeacherAssessmentCompletion));
  },
  getFallback: () => [],
  onError: (err) => handleFirestoreError(err, OperationType.GET, 'teacher_assessment_completions')
});

let hasSeeded = false;

export const homeroomService = {
  // 1. SEED DEFAULT DATA IF EMPTY (guarded by localStorage + circuit breaker so it never re-scans 7 collections on reload)
  async seedIfEmpty() {
    if (hasSeeded) return;
    hasSeeded = true;
    try {
      if (typeof window !== 'undefined' && window.localStorage.getItem(HOMEROOM_SEEDED_KEY) === '1') {
        return;
      }
    } catch {
      // ignore storage errors
    }
    if (!canAttemptFirestoreRead()) return;
    try {
      // Seed Categories
      const catCol = collection(db, 'conduct_categories');
      const catSnap = await getDocs(query(catCol, limit(1)));
      if (catSnap.empty) {
        const batch = writeBatch(db);
        DEFAULT_CONDUCT_CATEGORIES.forEach(c => {
          batch.set(doc(db, 'conduct_categories', c.id), sanitize(c));
        });
        await batch.commit();
      }

      // Seed Criteria
      const critCol = collection(db, 'conduct_criteria');
      const critSnap = await getDocs(query(critCol, limit(1)));
      if (critSnap.empty) {
        const batch = writeBatch(db);
        DEFAULT_CONDUCT_CRITERIA.forEach(c => {
          batch.set(doc(db, 'conduct_criteria', c.id), sanitize(c));
        });
        await batch.commit();
      }

      // Seed Classes
      const clsCol = collection(db, 'classes');
      const clsSnap = await getDocs(query(clsCol, limit(1)));
      if (clsSnap.empty) {
        const batch = writeBatch(db);
        DEFAULT_CLASSES.forEach(c => {
          batch.set(doc(db, 'classes', c.id), sanitize(c));
        });
        await batch.commit();
      }

      // Seed Students: Do NOT auto-seed fake sample students (Requirement 13)
      // Empty classes remain empty until user imports real Excel files.

      // Seed Homeroom Assignments
      const assignCol = collection(db, 'homeroom_assignments');
      const assignSnap = await getDocs(query(assignCol, limit(1)));
      if (assignSnap.empty) {
        const sampleAssignments: HomeroomAssignment[] = [
          { id: 'assign_1', teacherId: 't1', teacherName: 'Nguyễn Thị A', classId: 'class_10a1', className: '10A1', schoolYear: '2026–2027', startDate: '2026-09-01', status: 'active' },
          { id: 'assign_2', teacherId: 't2', teacherName: 'Trần Văn B', classId: 'class_10a2', className: '10A2', schoolYear: '2026–2027', startDate: '2026-09-01', status: 'active' },
          { id: 'assign_3', teacherId: 't3', teacherName: 'Lê Thị C', classId: 'class_10a3', className: '10A3', schoolYear: '2026–2027', startDate: '2026-09-01', status: 'active' }
        ];
        const batch = writeBatch(db);
        sampleAssignments.forEach(a => {
          batch.set(doc(db, 'homeroom_assignments', a.id), sanitize(a));
        });
        await batch.commit();
      }

      // Seed Settings
      const setCol = collection(db, 'conduct_settings');
      const setSnap = await getDocs(query(setCol, limit(1)));
      if (setSnap.empty) {
        await setDoc(doc(db, 'conduct_settings', DEFAULT_CONDUCT_SETTINGS.id), sanitize(DEFAULT_CONDUCT_SETTINGS));
      }

      // Seed Serious Violation Configs
      const vioCol = collection(db, 'serious_violation_configs');
      const vioSnap = await getDocs(query(vioCol, limit(1)));
      if (vioSnap.empty) {
        const batch = writeBatch(db);
        DEFAULT_SERIOUS_VIOLATION_CONFIGS.forEach(v => {
          batch.set(doc(db, 'serious_violation_configs', v.id), sanitize(v));
        });
        await batch.commit();
      }

      // Seed Default Rating Config
      const ratingCol = collection(db, 'evaluation_rating_configs');
      const ratingSnap = await getDocs(query(ratingCol, limit(1)));
      if (ratingSnap.empty) {
        const defaultRatingConfig: EvaluationRatingConfig = {
          id: 'rating_config_default_2026_2027',
          school_id: 'thpt_son_luong',
          name: 'Cấu hình xếp loại rèn luyện chuẩn (2026–2027)',
          school_year: '2026–2027',
          evaluation_period_type: 'all',
          evaluation_period_id: 'all',
          tiers: DEFAULT_RATING_TIERS,
          is_active: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          created_by: 'Hệ thống',
          updated_by: 'Hệ thống'
        };
        await setDoc(doc(db, 'evaluation_rating_configs', defaultRatingConfig.id), sanitize(defaultRatingConfig));
      }
      reportFirestoreSuccess();
      safeLocalStorageSet(HOMEROOM_SEEDED_KEY, '1');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'homeroom_seed');
    }
  },

  // 2. TTL-CACHED SHARED QUERIES & SUBSCRIPTIONS (ZERO REDUNDANT READS ACROSS MODULE SWITCHES)
  async getClasses(forceRefresh = false): Promise<ClassInfo[]> {
    const res = await classesChannel.refresh(forceRefresh);
    return res || safeStorage.getItem<ClassInfo[]>(HOMEROOM_CACHE_KEYS.CLASSES) || DEFAULT_CLASSES;
  },

  async getAssignments(forceRefresh = false): Promise<HomeroomAssignment[]> {
    const res = await assignmentsChannel.refresh(forceRefresh);
    return res || safeStorage.getItem<HomeroomAssignment[]>(HOMEROOM_CACHE_KEYS.ASSIGNMENTS) || [];
  },

  async getStudents(forceRefresh = false): Promise<Student[]> {
    const res = await studentsChannel.refresh(forceRefresh);
    return res || safeStorage.getItem<Student[]>(HOMEROOM_CACHE_KEYS.STUDENTS) || [];
  },

  subscribeClasses(callback: (classes: ClassInfo[]) => void) {
    return classesChannel.subscribe(callback);
  },

  subscribeStudents(callback: (students: Student[]) => void) {
    return studentsChannel.subscribe(callback);
  },

  subscribeAssignments(callback: (assignments: HomeroomAssignment[]) => void) {
    return assignmentsChannel.subscribe(callback);
  },

  subscribeCategories(callback: (categories: ConductCategory[]) => void) {
    return categoriesChannel.subscribe(callback);
  },

  subscribeCriteria(callback: (criteria: ConductCriterion[]) => void) {
    return criteriaChannel.subscribe(callback);
  },

  subscribeRecords(callback: (records: ConductRecord[]) => void) {
    return recordsChannel.subscribe(callback);
  },

  subscribeEvaluations(callback: (evaluations: ConductEvaluation[]) => void) {
    return evaluationsChannel.subscribe(callback);
  },

  subscribeSettings(callback: (settings: ConductSettings) => void) {
    return settingsChannel.subscribe(callback);
  },

  // 3. CRUD ACTIONS FOR CONDUCT RECORDS
  async addConductRecord(record: Omit<ConductRecord, 'id' | 'createdAt'>) {
    try {
      const id = `crec_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newRecord: ConductRecord = {
        ...record,
        id,
        createdAt: new Date().toISOString()
      };
      await setDoc(doc(db, 'conduct_records', id), sanitize(newRecord));
      const nextRecs = [newRecord, ...(recordsChannel.getSnapshot() || []).filter(r => r.id !== id)]
        .sort((a, b) => new Date(b.recordDate).getTime() - new Date(a.recordDate).getTime());
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, nextRecs);
      recordsChannel.publish(nextRecs);
      return newRecord;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'conduct_records');
      throw err;
    }
  },

  async updateConductRecord(id: string, data: Partial<ConductRecord>) {
    try {
      const updateData = { ...data, updatedAt: new Date().toISOString() };
      await updateDoc(doc(db, 'conduct_records', id), sanitize(updateData));
      const nextRecs = (recordsChannel.getSnapshot() || []).map(r => r.id === id ? { ...r, ...updateData } : r);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, nextRecs);
      recordsChannel.publish(nextRecs);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'conduct_records');
      throw err;
    }
  },

  async deleteConductRecord(id: string) {
    try {
      await deleteDoc(doc(db, 'conduct_records', id));
      const nextRecs = (recordsChannel.getSnapshot() || []).filter(r => r.id !== id);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, nextRecs);
      recordsChannel.publish(nextRecs);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'conduct_records');
      throw err;
    }
  },

  // 4. CRUD ACTIONS FOR CONDUCT CRITERIA
  async addCriterion(criterion: Omit<ConductCriterion, 'id'>) {
    try {
      const id = `crit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newCrit: ConductCriterion = { ...criterion, id };
      await setDoc(doc(db, 'conduct_criteria', id), sanitize(newCrit));
      const nextCrits = [...(criteriaChannel.getSnapshot() || []), newCrit].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
      criteriaChannel.publish(nextCrits);
      return newCrit;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'conduct_criteria');
      throw err;
    }
  },

  async updateCriterion(id: string, data: Partial<ConductCriterion>) {
    try {
      await updateDoc(doc(db, 'conduct_criteria', id), sanitize(data));
      const nextCrits = (criteriaChannel.getSnapshot() || []).map(c => c.id === id ? { ...c, ...data } : c);
      criteriaChannel.publish(nextCrits);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'conduct_criteria');
      throw err;
    }
  },

  async deleteCriterion(id: string) {
    try {
      await deleteDoc(doc(db, 'conduct_criteria', id));
      const nextCrits = (criteriaChannel.getSnapshot() || []).filter(c => c.id !== id);
      criteriaChannel.publish(nextCrits);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'conduct_criteria');
      throw err;
    }
  },

  // 5. CRUD ACTIONS FOR CONDUCT EVALUATIONS
  async saveEvaluation(evaluation: Omit<ConductEvaluation, 'id' | 'createdAt'> & { id?: string }) {
    try {
      const id = evaluation.id || `eval_${evaluation.studentId}_${evaluation.period.replace(/\s+/g, '_')}_${evaluation.schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}`;
      const payload: ConductEvaluation = {
        ...evaluation,
        id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await setDoc(doc(db, 'conduct_evaluations', id), sanitize(payload), { merge: true });
      const prevEvals = evaluationsChannel.getSnapshot() || [];
      const nextEvals = prevEvals.some(e => e.id === id)
        ? prevEvals.map(e => e.id === id ? { ...e, ...payload } : e)
        : [payload, ...prevEvals];
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.EVALUATIONS, nextEvals);
      evaluationsChannel.publish(nextEvals);
      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'conduct_evaluations');
      throw err;
    }
  },

  async updateEvaluationStatus(id: string, updates: Partial<ConductEvaluation>) {
    try {
      const updateData = { ...updates, updatedAt: new Date().toISOString() };
      await updateDoc(doc(db, 'conduct_evaluations', id), sanitize(updateData));
      const nextEvals = (evaluationsChannel.getSnapshot() || []).map(e => e.id === id ? { ...e, ...updateData } : e);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.EVALUATIONS, nextEvals);
      evaluationsChannel.publish(nextEvals);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'conduct_evaluations');
      throw err;
    }
  },

  // 6. SETTINGS & HOMEROOM ASSIGNMENTS
  async saveSettings(settings: ConductSettings) {
    try {
      await setDoc(doc(db, 'conduct_settings', settings.id || 'default_conduct_settings'), sanitize(settings), { merge: true });
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.SETTINGS, settings);
      settingsChannel.publish(settings);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'conduct_settings');
      throw err;
    }
  },

  async saveAssignment(assignment: Omit<HomeroomAssignment, 'id'> & { id?: string }) {
    try {
      const id = assignment.id || `assign_${Date.now()}`;
      const payload: HomeroomAssignment = { ...assignment, id };
      await setDoc(doc(db, 'homeroom_assignments', id), sanitize(payload), { merge: true });
      const prevAssign = assignmentsChannel.getSnapshot() || [];
      const nextAssign = prevAssign.some(a => a.id === id)
        ? prevAssign.map(a => a.id === id ? payload : a)
        : [...prevAssign, payload];
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.ASSIGNMENTS, nextAssign);
      assignmentsChannel.publish(nextAssign);
      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'homeroom_assignments');
      throw err;
    }
  },

  async addStudent(student: Omit<Student, 'id'>) {
    try {
      const id = `std_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const trimmedName = (student.name || '').trim();
      const payload: Student = {
        ...student,
        id,
        name: trimmedName,
        full_name: trimmedName,
        fullName: trimmedName,
        code: (student.code || '').trim(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await setDoc(doc(db, 'students', id), sanitize(payload));
      const nextStudents = sortStudentsList([...(studentsChannel.getSnapshot() || []), payload]);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, nextStudents);
      studentsChannel.publish(nextStudents);

      // Sync class total using cached/updated list without extra collection scan
      if (student.classId) {
        const classCount = nextStudents.filter(s => s.classId === student.classId).length;
        await updateDoc(doc(db, 'classes', student.classId), { totalStudents: classCount });
        const nextClasses = (classesChannel.getSnapshot() || []).map(c => c.id === student.classId ? { ...c, totalStudents: classCount } : c);
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, nextClasses);
        classesChannel.publish(nextClasses);
      }

      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'students');
      throw err;
    }
  },

  /**
   * Smart Upsert Students Bulk from Excel
   * - Uses student code as unique identifier
   * - If student exists -> UPDATE existing record (keeps existing student.id to preserve all records and evaluations)
   * - If student does not exist -> INSERT new record
   * - Accurately updates class totalStudents in database
   */
  async upsertStudentsBulk(
    studentsList: Array<Omit<Student, 'id'> & { id?: string }>,
    defaultClassId?: string,
    defaultClassName?: string
  ): Promise<{
    totalProcessed: number;
    newCount: number;
    updatedCount: number;
    byClass: Record<string, number>;
  }> {
    try {
      if (!studentsList || studentsList.length === 0) {
        return { totalProcessed: 0, newCount: 0, updatedCount: 0, byClass: {} };
      }

      // 1. Reuse cached classes channel (avoids redundant full-collection read)
      const classesList: ClassInfo[] =
        classesChannel.getSnapshot() ?? (await classesChannel.refresh(false)) ?? [];
      const classMapByName = new Map<string, ClassInfo>();
      const classMapById = new Map<string, ClassInfo>();
      classesList.forEach(c => {
        if (c.name) classMapByName.set(c.name.trim().toLowerCase(), c);
        classMapById.set(c.id, c);
      });

      // 2. Reuse cached students channel for upsert indexing (~1,236 reads saved when warm)
      const existingStudents: Student[] =
        studentsChannel.getSnapshot() ?? (await studentsChannel.refresh(false)) ?? [];

      const existingByCode = new Map<string, Student>();
      const existingByNameAndClass = new Map<string, Student>();

      existingStudents.forEach(s => {
        if (s.code) {
          existingByCode.set(s.code.trim().toLowerCase(), s);
        }
        if (s.name && s.classId) {
          const key = `${s.classId}::${s.name.trim().toLowerCase()}`;
          existingByNameAndClass.set(key, s);
        }
      });

      let newCount = 0;
      let updatedCount = 0;
      const byClassSummary: Record<string, number> = {};
      const affectedClassIds = new Set<string>();

      // Track operations to perform
      const operations: Array<{ docId: string; payload: Student; isUpdate: boolean }> = [];

      studentsList.forEach((s, idx) => {
        const rawName = (s.name || '').trim();
        const rawCode = (s.code || '').trim();
        const rawClassName = (s.className || defaultClassName || '').trim();

        // Resolve target class
        let targetClassId = s.classId || defaultClassId || '';
        let targetClassName = rawClassName;

        if (rawClassName) {
          const matchedCls = classMapByName.get(rawClassName.toLowerCase());
          if (matchedCls) {
            targetClassId = matchedCls.id;
            targetClassName = matchedCls.name;
          }
        }

        if (targetClassId) affectedClassIds.add(targetClassId);
        byClassSummary[targetClassName || 'Chưa phân lớp'] = (byClassSummary[targetClassName || 'Chưa phân lớp'] || 0) + 1;

        // Check if student already exists in DB
        let existing: Student | undefined = undefined;
        if (rawCode) {
          existing = existingByCode.get(rawCode.toLowerCase());
        }
        if (!existing && targetClassId && rawName) {
          existing = existingByNameAndClass.get(`${targetClassId}::${rawName.toLowerCase()}`);
        }

        if (existing) {
          // UPDATE EXISTING RECORD: Keep existing.id so all records/evaluations are preserved
          const updatedPayload: Student = {
            ...existing,
            classId: targetClassId || existing.classId,
            className: targetClassName || existing.className,
            code: rawCode || existing.code,
            name: rawName || existing.name,
            full_name: rawName || existing.name,
            fullName: rawName || existing.name,
            gender: s.gender || existing.gender || 'Nam',
            dob: s.dob || existing.dob,
            stt: s.stt !== undefined ? s.stt : existing.stt,
            parentPhone: s.parentPhone || existing.parentPhone,
            parentName: s.parentName || existing.parentName,
            address: s.address || existing.address,
            updatedAt: new Date().toISOString()
          };
          operations.push({ docId: existing.id, payload: updatedPayload, isUpdate: true });
          updatedCount++;
        } else {
          // INSERT NEW RECORD
          const newId = s.id || `std_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`;
          const newPayload: Student = {
            id: newId,
            classId: targetClassId,
            className: targetClassName,
            code: rawCode || `HS${String(idx + 1).padStart(3, '0')}`,
            name: rawName,
            full_name: rawName,
            fullName: rawName,
            gender: s.gender || 'Nam',
            dob: s.dob || '2009-01-01',
            stt: s.stt !== undefined ? s.stt : idx + 1,
            parentPhone: s.parentPhone,
            parentName: s.parentName,
            address: s.address,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          operations.push({ docId: newId, payload: newPayload, isUpdate: false });
          // Index this new student for subsequent rows in same import
          if (rawCode) existingByCode.set(rawCode.toLowerCase(), newPayload);
          if (targetClassId && rawName) existingByNameAndClass.set(`${targetClassId}::${rawName.toLowerCase()}`, newPayload);
          newCount++;
        }
      });

      // Commit batches (max 400 per batch)
      for (let i = 0; i < operations.length; i += 400) {
        const batch = writeBatch(db);
        const chunk = operations.slice(i, i + 400);
        chunk.forEach(op => {
          batch.set(doc(db, 'students', op.docId), sanitize(op.payload), { merge: true });
        });
        await batch.commit();
        recordFirestoreWrite('homeroom:students', chunk.length);
      }

      // 3. Merge into cached students list and recalculate affected class totals in memory (0 extra reads!)
      const mergedMap = new Map<string, Student>();
      existingStudents.forEach(s => mergedMap.set(s.id, s));
      operations.forEach(op => mergedMap.set(op.docId, op.payload));
      const mergedStudents = sortStudentsList(Array.from(mergedMap.values()));

      const updatedClasses = classesList.map(c => {
        if (!affectedClassIds.has(c.id)) return c;
        const count = mergedStudents.filter(s => s.classId === c.id).length;
        return { ...c, totalStudents: count };
      });
      if (affectedClassIds.size > 0) {
        const classBatch = writeBatch(db);
        let classWrites = 0;
        for (const cId of affectedClassIds) {
          const count = mergedStudents.filter(s => s.classId === cId).length;
          classBatch.set(doc(db, 'classes', cId), { totalStudents: count }, { merge: true });
          classWrites++;
        }
        if (classWrites > 0) {
          await classBatch.commit();
          recordFirestoreWrite('homeroom:classes', classWrites);
        }
      }

      safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, mergedStudents);
      studentsChannel.publish(mergedStudents);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, updatedClasses);
      classesChannel.publish(updatedClasses);
      reportFirestoreSuccess();

      return {
        totalProcessed: studentsList.length,
        newCount,
        updatedCount,
        byClass: byClassSummary
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'students_upsert_bulk');
      throw err;
    }
  },

  async addStudentsBulk(studentsList: Omit<Student, 'id'>[]) {
    return this.upsertStudentsBulk(studentsList);
  },

  async updateStudent(id: string, updates: Partial<Student>) {
    try {
      await updateDoc(doc(db, 'students', id), sanitize(updates));
      recordFirestoreWrite('homeroom:students', 1);
      reportFirestoreSuccess();
      const next = sortStudentsList((studentsChannel.getSnapshot() || []).map(s => s.id === id ? { ...s, ...updates } : s));
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, next);
      studentsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'students');
      throw err;
    }
  },

  async deleteStudent(id: string) {
    try {
      await deleteDoc(doc(db, 'students', id));
      recordFirestoreWrite('homeroom:students', 1);
      reportFirestoreSuccess();
      const next = (studentsChannel.getSnapshot() || []).filter(s => s.id !== id);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, next);
      studentsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'students');
      throw err;
    }
  },

  async deleteStudentsBulk(
    ids: string[],
    classId?: string,
    options?: { deleteRecordsAndAssessments?: boolean; className?: string; schoolYear?: string }
  ) {
    try {
      if (!ids || ids.length === 0) return;

      // 1. Delete student documents in batches
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db);
        const chunk = ids.slice(i, i + 400);
        chunk.forEach(id => {
          batch.delete(doc(db, 'students', id));
        });
        await batch.commit();
        recordFirestoreWrite('homeroom:students', chunk.length);
      }

      // 2. Clean up related records using targeted `where('studentId', 'in', chunk30)` queries
      // (eliminates 4 full-collection scans on every bulk student delete)
      if (options?.deleteRecordsAndAssessments !== false && ids.length > 0) {
        const relatedCollections = [
          'conduct_records',
          'conduct_evaluations',
          'teacher_assessments',
          'youth_discipline_violations'
        ];
        for (const colName of relatedCollections) {
          try {
            const docsToDelete: any[] = [];
            for (let i = 0; i < ids.length; i += 30) {
              const idChunk = ids.slice(i, i + 30);
              const snap = await getDocs(query(collection(db, colName), where('studentId', 'in', idChunk)));
              recordFirestoreRead(`homeroom:${colName}`, Math.max(1, snap.size));
              snap.docs.forEach(d => {
                const r = d.data();
                const matchYear = !options?.schoolYear || !r.schoolYear || r.schoolYear === options.schoolYear;
                if (matchYear) docsToDelete.push(d);
              });
            }
            for (let i = 0; i < docsToDelete.length; i += 400) {
              const batch = writeBatch(db);
              const chunk = docsToDelete.slice(i, i + 400);
              chunk.forEach(d => batch.delete(d.ref));
              await batch.commit();
              recordFirestoreWrite(`homeroom:${colName}`, chunk.length);
            }
          } catch (e) {
            console.warn(`Error deleting ${colName} in bulk delete:`, e);
          }
        }
      }

      // 3. Update local students snapshot & class totalStudents count (targeted query instead of full scan)
      const idSet = new Set(ids);
      const cachedStudents = studentsChannel.getSnapshot();
      let remainingStudents = cachedStudents ? cachedStudents.filter(s => !idSet.has(s.id)) : null;

      if (classId) {
        try {
          let remainingCount: number;
          if (remainingStudents) {
            remainingCount = remainingStudents.filter(s =>
              s.classId === classId ||
              (options?.className && s.className && s.className.trim().toLowerCase() === options.className.trim().toLowerCase())
            ).length;
          } else {
            const snap = await getDocs(query(collection(db, 'students'), where('classId', '==', classId)));
            recordFirestoreRead('homeroom:students', Math.max(1, snap.size));
            remainingCount = snap.size;
          }
          await setDoc(doc(db, 'classes', classId), { totalStudents: remainingCount }, { merge: true });
          recordFirestoreWrite('homeroom:classes', 1);
          const cachedClasses = classesChannel.getSnapshot();
          if (cachedClasses) {
            const nextClasses = cachedClasses.map(c => c.id === classId ? { ...c, totalStudents: remainingCount } : c);
            safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, nextClasses);
            classesChannel.publish(nextClasses);
          }
        } catch (e) {
          console.warn('Error updating class student count after bulk delete:', e);
        }
      }

      if (remainingStudents) {
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, remainingStudents);
        studentsChannel.publish(remainingStudents);
      } else {
        studentsChannel.invalidate(true);
      }
      recordsChannel.invalidate(false);
      evaluationsChannel.invalidate(false);
      teacherAssessmentsChannel.invalidate(false);
      reportFirestoreSuccess();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'students_bulk');
      throw err;
    }
  },

  /**
   * Save permanent A-B-C ranking and sorted STT order for a class into Firestore
   */
  async saveClassAbcRanking(
    classId: string,
    rankedStudents: Array<{
      id: string;
      stt: number;
      xepLoaiABC?: string;
      xep_loai_abc?: string;
      sortOrder?: number;
    }>,
    sortMode: string = 'name_asc'
  ): Promise<{ success: boolean; count: number }> {
    try {
      if (!rankedStudents || rankedStudents.length === 0) {
        return { success: true, count: 0 };
      }

      const now = new Date().toISOString();
      for (let i = 0; i < rankedStudents.length; i += 400) {
        const batch = writeBatch(db);
        const chunk = rankedStudents.slice(i, i + 400);
        chunk.forEach(st => {
          const studentRef = doc(db, 'students', st.id);
          const updates: Partial<Student> = {
            stt: st.stt,
            sortOrder: st.sortOrder !== undefined ? st.sortOrder : st.stt,
            xepLoaiABC: st.xepLoaiABC,
            xep_loai_abc: st.xep_loai_abc || st.xepLoaiABC,
            updatedAt: now
          };
          batch.set(studentRef, sanitize(updates), { merge: true });
        });
        await batch.commit();
        recordFirestoreWrite('homeroom:students', chunk.length);
      }

      if (classId) {
        try {
          const classRef = doc(db, 'classes', classId);
          await setDoc(classRef, {
            preferredSortMode: sortMode,
            lastAbcRankedAt: now
          }, { merge: true });
          recordFirestoreWrite('homeroom:classes', 1);
        } catch {
          // Non-critical if class doc doesn't exist
        }
      }

      // Update cached students directly instead of forcing a 1,236-doc re-read
      const rankMap = new Map(rankedStudents.map(r => [r.id, r]));
      const cachedStudents = studentsChannel.getSnapshot();
      if (cachedStudents) {
        const nextStudents = sortStudentsList(
          cachedStudents.map(s => {
            const r = rankMap.get(s.id);
            if (!r) return s;
            return {
              ...s,
              stt: r.stt,
              sortOrder: r.sortOrder !== undefined ? r.sortOrder : r.stt,
              xepLoaiABC: r.xepLoaiABC,
              xep_loai_abc: r.xep_loai_abc || r.xepLoaiABC,
              updatedAt: now
            };
          })
        );
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, nextStudents);
        studentsChannel.publish(nextStudents);
      } else {
        studentsChannel.invalidate(true);
      }
      reportFirestoreSuccess();
      return { success: true, count: rankedStudents.length };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'students_save_abc_ranking');
      throw err;
    }
  },

  async syncAllClassStudentCounts() {
    try {
      const classesList = classesChannel.getSnapshot() ?? (await classesChannel.refresh(false)) ?? [];
      const students = studentsChannel.getSnapshot() ?? (await studentsChannel.refresh(false)) ?? [];
      if (classesList.length === 0) return;

      const batch = writeBatch(db);
      let changedCount = 0;
      const updatedClasses = classesList.map(clsData => {
        const count = students.filter(s =>
          s.classId === clsData.id ||
          (s.className && clsData.name && s.className.trim().toLowerCase() === clsData.name.trim().toLowerCase())
        ).length;
        if (clsData.totalStudents !== count) {
          batch.update(doc(db, 'classes', clsData.id), { totalStudents: count });
          changedCount++;
          return { ...clsData, totalStudents: count };
        }
        return clsData;
      });

      if (changedCount > 0) {
        await batch.commit();
        recordFirestoreWrite('homeroom:classes', changedCount);
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, updatedClasses);
        classesChannel.publish(updatedClasses);
        reportFirestoreSuccess();
      }
    } catch (err) {
      reportFirestoreError(err, 'homeroom.syncAllClassStudentCounts');
      console.error('Error syncing class student counts:', err);
    }
  },

  async deleteAllStudentsOfClass(
    classId: string,
    options?: { deleteRecordsAndAssessments?: boolean; className?: string; schoolYear?: string }
  ): Promise<{ deletedCount: number }> {
    try {
      if (!classId && !options?.className) return { deletedCount: 0 };

      // 1. Targeted query for students of this class ONLY (avoids scanning all ~1,236 students)
      const matchingDocsMap = new Map<string, any>();
      if (classId) {
        const snapById = await getDocs(query(collection(db, 'students'), where('classId', '==', classId)));
        recordFirestoreRead('homeroom:students', Math.max(1, snapById.size));
        snapById.docs.forEach(d => matchingDocsMap.set(d.id, d));
      }
      if (options?.className) {
        const snapByName = await getDocs(query(collection(db, 'students'), where('className', '==', options.className.trim())));
        recordFirestoreRead('homeroom:students', Math.max(1, snapByName.size));
        snapByName.docs.forEach(d => matchingDocsMap.set(d.id, d));
      }
      const matchingDocs = Array.from(matchingDocsMap.values());
      const studentIdSet = new Set(matchingDocs.map(d => d.id));

      // 2. Batch-delete matching student documents
      if (matchingDocs.length > 0) {
        for (let i = 0; i < matchingDocs.length; i += 400) {
          const batch = writeBatch(db);
          const chunk = matchingDocs.slice(i, i + 400);
          chunk.forEach(d => batch.delete(d.ref));
          await batch.commit();
          recordFirestoreWrite('homeroom:students', chunk.length);
        }
      }

      // 3. Update class totalStudents count in Firestore
      if (classId) {
        try {
          await setDoc(doc(db, 'classes', classId), { totalStudents: 0 }, { merge: true });
          recordFirestoreWrite('homeroom:classes', 1);
        } catch (e) {
          console.warn('Could not reset class totalStudents count:', e);
        }
      }

      // 4. Clean up related collections using targeted `where('classId', '==', classId)` queries
      if (options?.deleteRecordsAndAssessments !== false && classId) {
        const relatedCollections = [
          'conduct_records',
          'conduct_evaluations',
          'teacher_assessments',
          'youth_discipline_violations'
        ];
        for (const colName of relatedCollections) {
          try {
            const snap = await getDocs(query(collection(db, colName), where('classId', '==', classId)));
            recordFirestoreRead(`homeroom:${colName}`, Math.max(1, snap.size));
            const docsToDelete = snap.docs.filter(d => {
              const r = d.data();
              return !options?.schoolYear || !r.schoolYear || r.schoolYear === options.schoolYear;
            });
            for (let i = 0; i < docsToDelete.length; i += 400) {
              const batch = writeBatch(db);
              const chunk = docsToDelete.slice(i, i + 400);
              chunk.forEach(d => batch.delete(d.ref));
              await batch.commit();
              recordFirestoreWrite(`homeroom:${colName}`, chunk.length);
            }
          } catch (e) {
            console.warn(`Error deleting related ${colName}:`, e);
          }
        }
      }

      // Update local caches cleanly without forcing unnecessary full-collection re-reads
      const cachedStudents = studentsChannel.getSnapshot();
      if (cachedStudents) {
        const nextStudents = cachedStudents.filter(s => !studentIdSet.has(s.id));
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.STUDENTS, nextStudents);
        studentsChannel.publish(nextStudents);
      } else {
        studentsChannel.invalidate(false);
      }
      const cachedClasses = classesChannel.getSnapshot();
      if (cachedClasses && classId) {
        const nextClasses = cachedClasses.map(c => c.id === classId ? { ...c, totalStudents: 0 } : c);
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, nextClasses);
        classesChannel.publish(nextClasses);
      } else {
        classesChannel.invalidate(false);
      }
      recordsChannel.invalidate(false);
      evaluationsChannel.invalidate(false);
      teacherAssessmentsChannel.invalidate(false);
      reportFirestoreSuccess();
      return { deletedCount: matchingDocs.length };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'students_deleteAll');
      throw err;
    }
  },

  // 7. CLASS MANAGEMENT
  async addClass(classInfo: Omit<ClassInfo, 'id'>) {
    try {
      const slug = classInfo.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const id = `class_${slug}_${Date.now()}`;
      const payload: ClassInfo = {
        name: classInfo.name.trim().toUpperCase(),
        grade: Number(classInfo.grade) || 10,
        schoolYear: classInfo.schoolYear || '2026–2027',
        homeroomTeacherId: classInfo.homeroomTeacherId || '',
        homeroomTeacherName: classInfo.homeroomTeacherName || '',
        room: classInfo.room || '',
        totalStudents: Number(classInfo.totalStudents) || 0,
        status: classInfo.status || 'active',
        id
      };
      await setDoc(doc(db, 'classes', id), sanitize(payload));

      // Also create a default homeroom assignment if teacher is assigned
      if (classInfo.homeroomTeacherName) {
        await this.saveAssignment({
          teacherId: classInfo.homeroomTeacherId || `teacher_${Date.now()}`,
          teacherName: classInfo.homeroomTeacherName,
          classId: id,
          className: classInfo.name,
          schoolYear: classInfo.schoolYear || '2026–2027',
          startDate: new Date().toISOString().split('T')[0],
          status: classInfo.status === 'inactive' ? 'inactive' : 'active'
        });
      }

      classesChannel.invalidate(true);
      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'classes');
      throw err;
    }
  },

  async addClassesBulk(classesList: Omit<ClassInfo, 'id'>[]) {
    try {
      const batch = writeBatch(db);
      const created: ClassInfo[] = [];

      classesList.forEach((c, idx) => {
        const slug = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
        const id = `class_${slug}_${Date.now()}_${idx}`;
        const payload: ClassInfo = {
          name: c.name.trim().toUpperCase(),
          grade: Number(c.grade) || 10,
          schoolYear: c.schoolYear || '2026–2027',
          homeroomTeacherId: c.homeroomTeacherId || '',
          homeroomTeacherName: c.homeroomTeacherName || '',
          room: c.room || '',
          totalStudents: Number(c.totalStudents) || 0,
          status: c.status || 'active',
          id
        };
        batch.set(doc(db, 'classes', id), sanitize(payload));
        created.push(payload);
      });

      await batch.commit();
      classesChannel.invalidate(true);
      return created;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'classes_bulk');
      throw err;
    }
  },

  async updateClass(id: string, updates: Partial<ClassInfo>) {
    try {
      const cachedClasses =
        classesChannel.getSnapshot() ||
        safeStorage.getItem<ClassInfo[]>(HOMEROOM_CACHE_KEYS.CLASSES) ||
        DEFAULT_CLASSES;
      const existingClass = cachedClasses.find(c => c.id === id);

      // Ensure Firestore classes collection doesn't collapse to 1 doc if it was previously unseeded
      const existingSnap = await getDocs(query(collection(db, 'classes'), limit(2)));
      if (existingSnap.empty && cachedClasses.length > 0) {
        const seedBatch = writeBatch(db);
        cachedClasses.forEach(c => {
          seedBatch.set(doc(db, 'classes', c.id), sanitize(c), { merge: true });
        });
        await seedBatch.commit();
        recordFirestoreWrite('homeroom:classes', cachedClasses.length);
      }

      const mergedPayload = existingClass
        ? { ...existingClass, ...updates, id, updatedAt: new Date().toISOString() }
        : { ...updates, id, updatedAt: new Date().toISOString() };

      await setDoc(doc(db, 'classes', id), sanitize(mergedPayload), { merge: true });
      recordFirestoreWrite('homeroom:classes', 1);

      const nextClasses = (
        cachedClasses.some(c => c.id === id)
          ? cachedClasses.map(c => (c.id === id ? { ...c, ...updates, updatedAt: mergedPayload.updatedAt } : c))
          : [...cachedClasses, mergedPayload as ClassInfo]
      ).sort((a, b) => a.name.localeCompare(b.name));

      safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, nextClasses);
      classesChannel.publish(nextClasses);
      invalidateFirestoreCache('appcol:classes');

      // Sync with homeroom_assignments
      if (
        updates.homeroomTeacherName !== undefined ||
        updates.homeroomTeacherId !== undefined ||
        updates.name !== undefined ||
        updates.status !== undefined ||
        updates.schoolYear !== undefined
      ) {
        const q = query(collection(db, 'homeroom_assignments'), where('classId', '==', id));
        const snap = await getDocs(q);
        const batch = writeBatch(db);
        const today = new Date().toISOString().split('T')[0];

        if (updates.homeroomTeacherName === '') {
          snap.docs.forEach((docSnap) => {
            const data = docSnap.data();
            if (data.status === 'active') {
              batch.update(docSnap.ref, {
                status: 'inactive',
                endDate: today
              });
            }
          });
        } else if (updates.homeroomTeacherName) {
          let hasActive = false;
          snap.docs.forEach((docSnap) => {
            const data = docSnap.data();
            if (data.status === 'active') {
              hasActive = true;
              batch.update(docSnap.ref, {
                teacherId: updates.homeroomTeacherId || data.teacherId,
                teacherName: updates.homeroomTeacherName,
                className: updates.name || data.className,
                schoolYear: updates.schoolYear || data.schoolYear || '2026–2027',
                status: updates.status === 'inactive' ? 'inactive' : 'active'
              });
            } else if (updates.name) {
              batch.update(docSnap.ref, { className: updates.name });
            }
          });

          if (!hasActive) {
            const assignId = `assign_${Date.now()}`;
            const newAssign = {
              id: assignId,
              teacherId: updates.homeroomTeacherId || `teacher_${Date.now()}`,
              teacherName: updates.homeroomTeacherName,
              classId: id,
              className: updates.name || existingClass?.name || '',
              schoolYear: updates.schoolYear || existingClass?.schoolYear || '2026–2027',
              startDate: today,
              status: updates.status === 'inactive' ? 'inactive' : 'active'
            };
            batch.set(doc(db, 'homeroom_assignments', assignId), sanitize(newAssign));
          }
        } else {
          snap.docs.forEach((docSnap) => {
            const fieldUpdates: any = {};
            if (updates.name !== undefined) fieldUpdates.className = updates.name;
            if (updates.schoolYear !== undefined) fieldUpdates.schoolYear = updates.schoolYear;
            if (updates.status !== undefined) {
              fieldUpdates.status = updates.status;
              if (updates.status === 'inactive') {
                fieldUpdates.endDate = today;
              }
            }
            if (Object.keys(fieldUpdates).length > 0) {
              batch.update(docSnap.ref, fieldUpdates);
            }
          });
        }
        await batch.commit();
        assignmentsChannel.invalidate(true);
      }
      reportFirestoreSuccess();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'classes');
      throw err;
    }
  },

  /**
   * Durable edit for existing class homeroom teacher (GVCN) and student headcount (Sĩ số).
   * - Strictly restricted to Admin & BGH.
   * - Never creates a duplicate class document.
   * - Never alters or deletes students, conduct_records, conduct_evaluations, teacher_assessments, or youth_discipline_violations.
   * - Rotates active homeroom_assignments cleanly & writes an immutable audit log in homeroom_audit_logs.
   */
  async updateClassBasicInfo(
    params: {
      classId: string;
      homeroomTeacherId: string;
      homeroomTeacherName: string;
      totalStudents: number;
      schoolYear?: string;
      note?: string;
    },
    actor: HomeroomEditActor
  ): Promise<{ updatedClass: ClassInfo; auditLog: HomeroomClassEditLog; verifiedFromServer: boolean }> {
    if (!canActorEditClassInfo(actor)) {
      throw new Error('Bạn không có quyền chỉnh sửa thông tin lớp. Chỉ Quản trị hệ thống và Ban Giám hiệu được phép thực hiện.');
    }

    const classId = String(params.classId || '').trim();
    if (!classId) {
      throw new Error('Thiếu mã lớp cần chỉnh sửa.');
    }

    const parsedTotal = Number(params.totalStudents);
    if (!Number.isFinite(parsedTotal) || parsedTotal < 0 || !Number.isInteger(parsedTotal)) {
      throw new Error('Sĩ số học sinh phải là số nguyên không âm (>= 0).');
    }

    try {
      const cachedClasses =
        classesChannel.getSnapshot() ||
        safeStorage.getItem<ClassInfo[]>(HOMEROOM_CACHE_KEYS.CLASSES) ||
        DEFAULT_CLASSES;

      const classRef = doc(db, 'classes', classId);
      let serverDocData: ClassInfo | null = null;
      try {
        const docSnap = await getDoc(classRef);
        recordFirestoreRead('homeroom:classes', 1);
        if (docSnap.exists()) {
          serverDocData = { id: docSnap.id, ...docSnap.data() } as ClassInfo;
        }
      } catch (readErr) {
        console.warn('Could not read existing class from Firestore before update, using snapshot:', readErr);
      }

      const existingClass = serverDocData || cachedClasses.find(c => c.id === classId) || DEFAULT_CLASSES.find(c => c.id === classId);
      if (!existingClass) {
        throw new Error('Không tìm thấy lớp học cần cập nhật trong hệ thống.');
      }

      // If Firestore `classes` collection is currently empty, seed the baseline list first so single class edit won't hide other classes on next load
      if (!serverDocData) {
        const checkSnap = await getDocs(query(collection(db, 'classes'), limit(2)));
        recordFirestoreRead('homeroom:classes', Math.max(1, checkSnap.size));
        if (checkSnap.empty && cachedClasses.length > 0) {
          const seedBatch = writeBatch(db);
          cachedClasses.forEach(c => {
            seedBatch.set(doc(db, 'classes', c.id), sanitize(c), { merge: true });
          });
          await seedBatch.commit();
          recordFirestoreWrite('homeroom:classes', cachedClasses.length);
        }
      }

      const now = new Date().toISOString();
      const today = now.split('T')[0];
      const cleanTeacherId = (params.homeroomTeacherId || '').trim();
      const cleanTeacherName = (params.homeroomTeacherName || '').trim();
      const cleanTotalStudents = Math.max(0, Math.round(parsedTotal));
      const targetSchoolYear = params.schoolYear || existingClass.schoolYear || '2026–2027';

      const before = {
        homeroomTeacherId: existingClass.homeroomTeacherId || '',
        homeroomTeacherName: existingClass.homeroomTeacherName || '',
        totalStudents: Number(existingClass.totalStudents) || 0
      };

      const updatedClass: ClassInfo = {
        ...existingClass,
        id: classId,
        homeroomTeacherId: cleanTeacherId,
        homeroomTeacherName: cleanTeacherName,
        totalStudents: cleanTotalStudents,
        schoolYear: targetSchoolYear,
        updatedAt: now,
        classInfoUpdatedAt: now,
        classInfoUpdatedBy: actor.name || 'Quản trị viên'
      };

      // Persist updated fields directly on the existing class document (NO new class created)
      await setDoc(classRef, sanitize(updatedClass), { merge: true });
      recordFirestoreWrite('homeroom:classes', 1);

      let verifiedFromServer = false;
      try {
        const verifiedSnap = await getDocFromServer(classRef);
        recordFirestoreRead('homeroom:classes', 1);
        if (verifiedSnap.exists()) {
          const data = verifiedSnap.data() as Partial<ClassInfo>;
          verifiedFromServer =
            Number(data.totalStudents) === cleanTotalStudents &&
            (data.homeroomTeacherName || '') === cleanTeacherName;
        }
      } catch (verifyErr) {
        // Offline persistence or transient network check — primary setDoc already succeeded
        console.warn('Server verification skipped/offline for class update:', verifyErr);
      }

      // Sync homeroom_assignments cleanly (preserve historical assignments, rotate active GVCN)
      const assignSnap = await getDocs(query(collection(db, 'homeroom_assignments'), where('classId', '==', classId)));
      recordFirestoreRead('homeroom:assignments', Math.max(1, assignSnap.size));
      const assignBatch = writeBatch(db);
      let assignWrites = 0;

      const currentAssignmentsSnapshot =
        assignmentsChannel.getSnapshot() ||
        safeStorage.getItem<HomeroomAssignment[]>(HOMEROOM_CACHE_KEYS.ASSIGNMENTS) ||
        [];
      const nextAssignmentsMap = new Map<string, HomeroomAssignment>();
      currentAssignmentsSnapshot.forEach(a => nextAssignmentsMap.set(a.id, a));

      let matchedExistingActiveSameTeacher = false;
      assignSnap.docs.forEach(d => {
        const data = { id: d.id, ...d.data() } as HomeroomAssignment;
        nextAssignmentsMap.set(data.id, data);
        if (data.status === 'active') {
          const isSameTeacher =
            cleanTeacherName !== '' &&
            ((cleanTeacherId && data.teacherId === cleanTeacherId) ||
              data.teacherName?.trim().toLowerCase() === cleanTeacherName.toLowerCase());
          if (isSameTeacher) {
            matchedExistingActiveSameTeacher = true;
            const patched: HomeroomAssignment = {
              ...data,
              teacherId: cleanTeacherId || data.teacherId,
              teacherName: cleanTeacherName,
              className: updatedClass.name,
              schoolYear: targetSchoolYear,
              status: updatedClass.status === 'inactive' ? 'inactive' : 'active'
            };
            assignBatch.set(d.ref, sanitize(patched), { merge: true });
            nextAssignmentsMap.set(data.id, patched);
            assignWrites++;
          } else {
            const retired: HomeroomAssignment = {
              ...data,
              status: 'inactive',
              endDate: today
            };
            assignBatch.update(d.ref, { status: 'inactive', endDate: today });
            nextAssignmentsMap.set(data.id, retired);
            assignWrites++;
          }
        }
      });

      if (cleanTeacherName && !matchedExistingActiveSameTeacher) {
        const newAssignId = `assign_${classId}_${Date.now()}`;
        const newAssign: HomeroomAssignment = {
          id: newAssignId,
          teacherId: cleanTeacherId || `teacher_${Date.now()}`,
          teacherName: cleanTeacherName,
          classId,
          className: updatedClass.name,
          schoolYear: targetSchoolYear,
          startDate: today,
          status: updatedClass.status === 'inactive' ? 'inactive' : 'active'
        };
        assignBatch.set(doc(db, 'homeroom_assignments', newAssignId), sanitize(newAssign));
        nextAssignmentsMap.set(newAssignId, newAssign);
        assignWrites++;
      }

      if (assignWrites > 0) {
        await assignBatch.commit();
        recordFirestoreWrite('homeroom:assignments', assignWrites);
      }

      const nextAssignments = Array.from(nextAssignmentsMap.values());
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.ASSIGNMENTS, nextAssignments);
      assignmentsChannel.publish(nextAssignments);

      // Update local classes cache & publish immediately to all subscribed modules
      const nextClasses = (
        cachedClasses.some(c => c.id === classId)
          ? cachedClasses.map(c => (c.id === classId ? updatedClass : c))
          : [...cachedClasses, updatedClass]
      ).sort((a, b) => a.name.localeCompare(b.name));

      safeStorage.setItem(HOMEROOM_CACHE_KEYS.CLASSES, nextClasses);
      classesChannel.publish(nextClasses);
      invalidateFirestoreCache('appcol:classes');
      try {
        safeLocalStorageSet('app_cache_classes', JSON.stringify(nextClasses));
      } catch {
        // ignore
      }

      // Record audit log in homeroom_audit_logs
      const logId = `audit_${classId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const auditLog: HomeroomClassEditLog = {
        id: logId,
        classId,
        className: updatedClass.name,
        schoolYear: targetSchoolYear,
        action: 'UPDATE_CLASS_INFO',
        before,
        after: {
          homeroomTeacherId: cleanTeacherId,
          homeroomTeacherName: cleanTeacherName,
          totalStudents: cleanTotalStudents
        },
        performedByUid: actor.uid || actor.id || 'admin',
        performedByName: actor.name || 'Quản trị viên',
        performedByRole: actor.roleGroup || actor.role || 'ADMIN',
        timestamp: now,
        note: params.note?.trim() || undefined
      };

      await setDoc(doc(db, 'homeroom_audit_logs', logId), sanitize(auditLog));
      recordFirestoreWrite('homeroom:audit_logs', 1);

      const prevLogs = safeStorage.getItem<HomeroomClassEditLog[]>(HOMEROOM_CACHE_KEYS.AUDIT_LOGS) || [];
      const nextLogs = [auditLog, ...prevLogs.filter(l => l.id !== logId)].slice(0, 200);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.AUDIT_LOGS, nextLogs);

      reportFirestoreSuccess();
      return { updatedClass, auditLog, verifiedFromServer };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `classes/${classId}`);
      throw err;
    }
  },

  async getClassEditHistory(classId: string): Promise<HomeroomClassEditLog[]> {
    const cached = (safeStorage.getItem<HomeroomClassEditLog[]>(HOMEROOM_CACHE_KEYS.AUDIT_LOGS) || [])
      .filter(l => l.classId === classId);
    if (!classId) return [];
    if (!canAttemptFirestoreRead()) {
      return [...cached].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    }
    try {
      const snap = await getDocs(query(collection(db, 'homeroom_audit_logs'), where('classId', '==', classId)));
      recordFirestoreRead('homeroom:audit_logs', Math.max(1, snap.size));
      const remoteLogs = snap.docs.map(d => ({ id: d.id, ...d.data() } as HomeroomClassEditLog));
      const mergedMap = new Map<string, HomeroomClassEditLog>();
      cached.forEach(l => mergedMap.set(l.id, l));
      remoteLogs.forEach(l => mergedMap.set(l.id, l));
      return Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'homeroom_audit_logs');
      return [...cached].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    }
  },

  async deleteClass(id: string) {
    try {
      await deleteDoc(doc(db, 'classes', id));
      
      // Also delete related assignments
      const q = query(collection(db, 'homeroom_assignments'), where('classId', '==', id));
      const snap = await getDocs(q);
      const batch = writeBatch(db);
      snap.docs.forEach((docSnap) => {
        batch.delete(docSnap.ref);
      });
      await batch.commit();

      // Also update related students to have empty classId
      const qStd = query(collection(db, 'students'), where('classId', '==', id));
      const snapStd = await getDocs(qStd);
      if (!snapStd.empty) {
        const batchStd = writeBatch(db);
        snapStd.docs.forEach((docSnap) => {
          batchStd.update(docSnap.ref, { classId: '' });
        });
        await batchStd.commit();
      }
      classesChannel.invalidate(true);
      assignmentsChannel.invalidate(true);
      studentsChannel.invalidate(true);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'classes');
      throw err;
    }
  },

  // 10. SERIOUS VIOLATION CONFIGS CRUD
  subscribeViolationConfigs(callback: (configs: SeriousViolationConfig[]) => void) {
    return violationConfigsChannel.subscribe(callback);
  },

  async saveViolationConfig(config: SeriousViolationConfig) {
    try {
      const id = config.id || `cfg_${Date.now()}`;
      const saved = { ...config, id };
      await setDoc(doc(db, 'serious_violation_configs', id), sanitize(saved));
      const prev = violationConfigsChannel.getSnapshot() || [];
      const next = prev.some(c => c.id === id) ? prev.map(c => c.id === id ? saved : c) : [...prev, saved];
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.SERIOUS_CONFIGS, next);
      violationConfigsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'serious_violation_configs');
      throw err;
    }
  },

  async deleteViolationConfig(id: string) {
    try {
      await deleteDoc(doc(db, 'serious_violation_configs', id));
      const next = (violationConfigsChannel.getSnapshot() || []).filter(c => c.id !== id);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.SERIOUS_CONFIGS, next);
      violationConfigsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'serious_violation_configs');
      throw err;
    }
  },

  // 11. BGH RECORD & EVALUATION APPROVAL
  async updateRecordBghApproval(
    recordId: string, 
    bghApprovalStatus: 'Chưa duyệt' | 'Đã duyệt' | 'Điều chỉnh' | 'Yêu cầu bổ sung',
    bghComment?: string,
    bghApprovedBy?: string,
    proposedRating?: string
  ) {
    try {
      const ref = doc(db, 'conduct_records', recordId);
      const payload: any = {
        bghApprovalStatus,
        bghComment: bghComment || '',
        bghApprovedBy: bghApprovedBy || 'BGH',
        bghApprovedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      if (proposedRating) {
        payload.proposedRating = proposedRating;
      }
      await updateDoc(ref, sanitize(payload));
      const nextRecs = (recordsChannel.getSnapshot() || []).map(r => r.id === recordId ? { ...r, ...payload } : r);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, nextRecs);
      recordsChannel.publish(nextRecs);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'conduct_records');
      throw err;
    }
  },

  async updateEvaluationBghStatus(
    evaluationId: string,
    confirmationStatus: 'Chờ GVCN đánh giá' | 'Đã GVCN đánh giá' | 'Chờ BGH xác nhận' | 'Đã xác nhận' | 'Yêu cầu điều chỉnh',
    classification?: any,
    principalComment?: string,
    confirmedBy?: string
  ) {
    try {
      const ref = doc(db, 'conduct_evaluations', evaluationId);
      const updatePayload: any = {
        confirmationStatus,
        principalComment: principalComment || '',
        confirmedBy: confirmedBy || 'BGH',
        confirmedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      if (classification) {
        updatePayload.classification = classification;
      }
      await updateDoc(ref, sanitize(updatePayload));
      const nextEvals = (evaluationsChannel.getSnapshot() || []).map(e => e.id === evaluationId ? { ...e, ...updatePayload } : e);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.EVALUATIONS, nextEvals);
      evaluationsChannel.publish(nextEvals);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'conduct_evaluations');
      throw err;
    }
  },

  // 12. RESET / DELETE ALL CONDUCT RESULTS BY EXACT SCOPE WITH BACKUP & AUDIT LOG
  async clearConductData(options: {
    schoolYear: string;
    classId: string;
    weekNumber: number;
    monthNumber: number;
    monthLabel?: string;
    resetTeacherAssessments?: boolean;
    operatorName?: string;
    operatorRole?: string;
    scope?: 'all' | 'class' | 'student';
    targetId?: string;
    deleteRecords?: boolean;
    deleteEvaluations?: boolean;
  }) {
    try {
      const {
        schoolYear,
        classId,
        weekNumber,
        monthNumber,
        monthLabel = `Tháng ${String(monthNumber).padStart(2, '0')}`,
        resetTeacherAssessments = true,
        operatorName,
        operatorRole,
        scope,
        targetId
      } = options;

      let deletedRecordsCount = 0;
      let deletedEvaluationsCount = 0;
      let deletedAssessmentsCount = 0;

      const targetClassId = classId || (scope === 'class' ? targetId : '');

      if (targetClassId) {
        // 1. Pre-reset local backup snapshot
        const existingRecs = safeStorage.getItem<ConductRecord[]>(HOMEROOM_CACHE_KEYS.RECORDS) || [];
        const existingEvals = safeStorage.getItem<ConductEvaluation[]>(HOMEROOM_CACHE_KEYS.EVALUATIONS) || [];
        const existingTAs = safeStorage.getItem<TeacherAssessment[]>(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS) || [];

        const backupSnapshot = {
          timestamp: new Date().toISOString(),
          schoolYear,
          classId: targetClassId,
          weekNumber,
          monthNumber,
          records: existingRecs.filter(r => r.classId === targetClassId),
          evaluations: existingEvals.filter(e => e.classId === targetClassId),
          teacherAssessments: existingTAs.filter(a => a.classId === targetClassId)
        };
        safeStorage.setItem(`homeroom_backup_prereset_${targetClassId}_${Date.now()}`, backupSnapshot);

        // 2. Delete conduct_records matching classId + normalized schoolYear + weekNumber + monthNumber
        try {
          const recQuery = query(collection(db, 'conduct_records'), where('classId', '==', targetClassId));
          const recSnap = await getDocs(recQuery);
          if (!recSnap.empty) {
            const matchingRecDocs = recSnap.docs.filter(docSnap => {
              const data = docSnap.data();
              const matchYear = !schoolYear || !data.schoolYear || normalizeYear(data.schoolYear) === normalizeYear(schoolYear);
              const matchWeek = weekNumber === undefined || Number(data.weekNumber) === Number(weekNumber);
              const matchMonth = monthNumber === undefined || !data.monthNumber || Number(data.monthNumber) === Number(monthNumber);
              return matchYear && matchWeek && matchMonth;
            });

            if (matchingRecDocs.length > 0) {
              for (let i = 0; i < matchingRecDocs.length; i += 400) {
                const batch = writeBatch(db);
                const chunk = matchingRecDocs.slice(i, i + 400);
                chunk.forEach(d => batch.delete(d.ref));
                await batch.commit();
              }
              deletedRecordsCount = matchingRecDocs.length;
            }
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, 'conduct_records');
        }

        // 3. Delete conduct_evaluations matching classId + normalized schoolYear + period
        try {
          const evalQuery = query(collection(db, 'conduct_evaluations'), where('classId', '==', targetClassId));
          const evalSnap = await getDocs(evalQuery);
          if (!evalSnap.empty) {
            const matchingEvalDocs = evalSnap.docs.filter(docSnap => {
              const data = docSnap.data();
              const matchYear = !schoolYear || !data.schoolYear || normalizeYear(data.schoolYear) === normalizeYear(schoolYear);
              const matchPeriod = !monthLabel ||
                data.period === monthLabel ||
                (weekNumber !== undefined && (
                  data.period === `Tuần ${String(weekNumber).padStart(2, '0')}` ||
                  data.period === `Tuần ${weekNumber}`
                ));
              return matchYear && matchPeriod;
            });

            if (matchingEvalDocs.length > 0) {
              for (let i = 0; i < matchingEvalDocs.length; i += 400) {
                const batch = writeBatch(db);
                const chunk = matchingEvalDocs.slice(i, i + 400);
                chunk.forEach(d => batch.delete(d.ref));
                await batch.commit();
              }
              deletedEvaluationsCount = matchingEvalDocs.length;
            }
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, 'conduct_evaluations');
        }

        // 4. Reset/Delete teacher_assessments (Ghi nhận GVCN) for this class + schoolYear
        if (resetTeacherAssessments) {
          try {
            const taQuery = query(collection(db, 'teacher_assessments'), where('classId', '==', targetClassId));
            const taSnap = await getDocs(taQuery);
            if (!taSnap.empty) {
              const matchingTaDocs = taSnap.docs.filter(docSnap => {
                const data = docSnap.data();
                const matchYear = !schoolYear || !data.schoolYear || normalizeYear(data.schoolYear) === normalizeYear(schoolYear);
                const matchMonth = !monthNumber || Number(data.monthNumber) === Number(monthNumber) || data.month === monthLabel;
                return matchYear && matchMonth;
              });

              if (matchingTaDocs.length > 0) {
                for (let i = 0; i < matchingTaDocs.length; i += 400) {
                  const batch = writeBatch(db);
                  const chunk = matchingTaDocs.slice(i, i + 400);
                  chunk.forEach(d => batch.delete(d.ref));
                  await batch.commit();
                }
                deletedAssessmentsCount = matchingTaDocs.length;
              }
            }
          } catch (err) {
            handleFirestoreError(err, OperationType.DELETE, 'teacher_assessments');
          }
        }

        // 5. Update local storage caches immediately
        const updatedRecs = existingRecs.filter(r => !(
          r.classId === targetClassId &&
          (!schoolYear || normalizeYear(r.schoolYear) === normalizeYear(schoolYear)) &&
          (weekNumber === undefined || Number(r.weekNumber) === Number(weekNumber)) &&
          (monthNumber === undefined || Number(r.monthNumber) === Number(monthNumber))
        ));
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.RECORDS, updatedRecs);

        const updatedEvals = existingEvals.filter(e => !(
          e.classId === targetClassId &&
          (!schoolYear || normalizeYear(e.schoolYear) === normalizeYear(schoolYear)) &&
          (e.period === monthLabel || e.period === `Tuần ${String(weekNumber).padStart(2, '0')}`)
        ));
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.EVALUATIONS, updatedEvals);

        if (resetTeacherAssessments) {
          const updatedTAs = existingTAs.filter(a => !(
            a.classId === targetClassId &&
            (!schoolYear || normalizeYear(a.schoolYear) === normalizeYear(schoolYear)) &&
            (monthNumber === undefined || Number(a.monthNumber) === Number(monthNumber))
          ));
          safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, updatedTAs);
        }

        // 6. Record Audit Log
        const auditLog = {
          id: `audit_${Date.now()}`,
          action: 'RESET_CONDUCT_DATA',
          schoolYear,
          classId: targetClassId,
          weekNumber,
          monthNumber,
          monthLabel,
          deletedRecordsCount,
          deletedEvaluationsCount,
          deletedAssessmentsCount,
          operator: operatorName || auth.currentUser?.email || 'Hệ thống',
          operatorRole: operatorRole || 'QTV',
          timestamp: new Date().toISOString()
        };

        try {
          await setDoc(doc(db, 'homeroom_audit_logs', auditLog.id), sanitize(auditLog));
        } catch (e) {
          // Ignore
        }
        const existingAuditLogs = safeStorage.getItem<any[]>(HOMEROOM_CACHE_KEYS.AUDIT_LOGS) || [];
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.AUDIT_LOGS, [auditLog, ...existingAuditLogs]);
        recordsChannel.publish(updatedRecs);
        evaluationsChannel.publish(updatedEvals);
        if (resetTeacherAssessments) {
          teacherAssessmentsChannel.publish(
            safeStorage.getItem<TeacherAssessment[]>(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS) || []
          );
        }
      }

      return {
        deletedRecordsCount,
        deletedEvaluationsCount,
        deletedAssessmentsCount
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'clear_conduct_data');
      throw err;
    }
  },

  // 13. TEACHER ASSESSMENTS (GHI NHẬN GVCN)
  subscribeTeacherAssessments(callback: (assessments: TeacherAssessment[]) => void) {
    return teacherAssessmentsChannel.subscribe(callback);
  },

  async saveTeacherAssessment(assessmentPayload: Partial<TeacherAssessment>): Promise<{ payload: TeacherAssessment; isUpdate: boolean }> {
    try {
      const now = new Date().toISOString();
      const month = assessmentPayload.month || 'Tháng 09';
      const parsedMonth = parseInt(month.replace(/\D/g, ''), 10);
      const monthNumber = assessmentPayload.monthNumber !== undefined ? assessmentPayload.monthNumber : (!isNaN(parsedMonth) ? parsedMonth : 9);
      const schoolYear = assessmentPayload.schoolYear || '2026–2027';
      const studentId = assessmentPayload.studentId || '';

      // Determine existing doc to distinguish UPDATE vs INSERT
      let targetId = assessmentPayload.id || '';
      let existingDocData: any = null;

      if (targetId) {
        const docRef = doc(db, 'teacher_assessments', targetId);
        const docSnap = await getDoc(docRef);
        if (docSnap.exists()) {
          existingDocData = docSnap.data();
        }
      }

      // If no doc found by targetId, check by (studentId + schoolYear + semester + month / monthNumber) to prevent any duplicate insertion
      if (!existingDocData && studentId) {
        const q = query(
          collection(db, 'teacher_assessments'),
          where('studentId', '==', studentId),
          where('schoolYear', '==', schoolYear)
        );
        const snap = await getDocs(q);
        const found = snap.docs.find(d => {
          const data = d.data();
          const matchSemester = !assessmentPayload.semester || !data.semester || data.semester === assessmentPayload.semester;
          return (Number(data.monthNumber) === monthNumber || data.month === month) && matchSemester;
        });
        if (found) {
          targetId = found.id;
          existingDocData = found.data();
        }
      }

      const isUpdate = !!existingDocData;

      if (!targetId) {
        const semesterSlug = (assessmentPayload.semester || 'HocKyI').replace(/[^a-zA-Z0-9]/g, '_');
        targetId = `ta_${studentId}_${schoolYear.replace(/[^a-zA-Z0-9]/g, '_')}_${semesterSlug}_m${monthNumber}`;
      }

      const recordDate = assessmentPayload.recordDate || existingDocData?.recordDate || now.split('T')[0];

      // Keep original creator if updating, unless newly provided
      const recordedBy = existingDocData?.recordedBy || assessmentPayload.recordedBy || 'GVCN';
      const teacherId = existingDocData?.teacherId || assessmentPayload.teacherId || 'gvcn';
      const teacherName = existingDocData?.teacherName || assessmentPayload.teacherName || 'Giáo viên chủ nhiệm';
      const createdAt = existingDocData?.createdAt || assessmentPayload.createdAt || now;

      const payload: TeacherAssessment = {
        id: targetId,
        studentId,
        studentName: assessmentPayload.studentName || existingDocData?.studentName || '',
        studentCode: assessmentPayload.studentCode || existingDocData?.studentCode || '',
        classId: assessmentPayload.classId || existingDocData?.classId || '',
        className: assessmentPayload.className || existingDocData?.className || '',
        teacherId,
        teacherName,
        semester: assessmentPayload.semester || existingDocData?.semester || 'Học kỳ I',
        schoolYear,
        month,
        monthNumber,
        recordDate,
        assessment: assessmentPayload.assessment || existingDocData?.assessment || {},
        comment: assessmentPayload.comment !== undefined ? assessmentPayload.comment : (existingDocData?.comment || ''),
        levelRating: assessmentPayload.levelRating || existingDocData?.levelRating || 'Tốt',
        needsMonitoring: assessmentPayload.needsMonitoring !== undefined ? !!assessmentPayload.needsMonitoring : (!!existingDocData?.needsMonitoring),
        teacherProposedRating: assessmentPayload.teacherProposedRating || existingDocData?.teacherProposedRating || 'Tốt',
        specialWarning: assessmentPayload.specialWarning !== undefined ? !!assessmentPayload.specialWarning : (!!existingDocData?.specialWarning),
        recordedBy,
        createdAt,
        updatedAt: now,
        updatedBy: assessmentPayload.updatedBy || 'GVCN'
      };

      await setDoc(doc(db, 'teacher_assessments', targetId), sanitize(payload), { merge: true });
      const prevTAs = teacherAssessmentsChannel.getSnapshot() || [];
      const nextTAs = prevTAs.some(a => a.id === targetId)
        ? prevTAs.map(a => a.id === targetId ? payload : a)
        : [payload, ...prevTAs];
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, nextTAs);
      teacherAssessmentsChannel.publish(nextTAs);

      return { payload, isUpdate };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessments');
      throw err;
    }
  },

  async bulkSaveTeacherAssessments(params: {
    students: Student[];
    classId: string;
    className: string;
    schoolYear: string;
    semester?: string;
    month: string;
    monthNumber?: number;
    assessment?: {
      ruleCompliance?: string;
      learningAttitude?: string;
      responsibility?: string;
      collectiveActivities?: string;
      relationships?: string;
      selfDiscipline?: string;
    };
    content?: string;
    comment: string;
    levelRating?: 'Tốt' | 'Khá' | 'Đạt' | 'Chưa đạt';
    teacherProposedRating?: 'Tốt' | 'Khá' | 'Đạt' | 'Yếu / Chưa đạt';
    needsMonitoring?: boolean;
    recordDate?: string;
    teacherId?: string;
    teacherName?: string;
    recordedBy?: string;
    updatedBy?: string;
    skipDuplicates?: boolean;
  }): Promise<{
    totalProcessed: number;
    successCount: number;
    failedCount: number;
    failedStudents: { id: string; name: string; reason: string }[];
    skippedDuplicatesCount: number;
    updatedCount: number;
    newCount: number;
    savedAssessments: TeacherAssessment[];
  }> {
    try {
      const {
        students,
        classId,
        className,
        schoolYear = '2026–2027',
        semester = 'Học kỳ I',
        month = 'Tháng 09',
        monthNumber = parseInt(month.replace(/\D/g, ''), 10) || 9,
        assessment = {},
        content,
        comment,
        levelRating = 'Tốt',
        teacherProposedRating = 'Tốt',
        needsMonitoring = false,
        recordDate = new Date().toISOString().split('T')[0],
        teacherId = 'gvcn',
        teacherName = 'Giáo viên chủ nhiệm',
        recordedBy = 'GVCN',
        updatedBy = 'GVCN',
        skipDuplicates = false
      } = params;

      if (students.length === 0) {
        return {
          totalProcessed: 0,
          successCount: 0,
          failedCount: 0,
          failedStudents: [],
          skippedDuplicatesCount: 0,
          updatedCount: 0,
          newCount: 0,
          savedAssessments: []
        };
      }

      // Query existing assessments for this class & schoolYear
      const q = query(
        collection(db, 'teacher_assessments'),
        where('classId', '==', classId),
        where('schoolYear', '==', schoolYear)
      );
      const snap = await getDocs(q);
      const existingMap = new Map<string, any>();
      snap.docs.forEach(d => {
        const data = d.data();
        const matchMonth = Number(data.monthNumber) === monthNumber || data.month === month;
        const matchSemester = !data.semester || data.semester === semester;
        if (matchMonth && matchSemester && data.studentId) {
          existingMap.set(data.studentId, { id: d.id, ...data });
        }
      });

      const now = new Date().toISOString();
      const savedAssessments: TeacherAssessment[] = [];
      const failedStudents: { id: string; name: string; reason: string }[] = [];
      let updatedCount = 0;
      let newCount = 0;
      let skippedDuplicatesCount = 0;

      const operations: { id: string; payload: any; isUpdate: boolean }[] = [];
      const semesterSlug = semester.replace(/[^a-zA-Z0-9]/g, '_');
      const yearSlug = schoolYear.replace(/[^a-zA-Z0-9]/g, '_');
      const finalContent = content || comment || 'Thực hiện nghiêm túc nội quy nhà trường.';

      students.forEach(st => {
        try {
          if (!st.id) {
            failedStudents.push({ id: 'unknown', name: st.name || 'Học sinh', reason: 'Không tìm thấy student_id hợp lệ.' });
            return;
          }

          const existing = existingMap.get(st.id);

          // Check duplicate condition: same date, same levelRating, same content/comment
          if (existing && skipDuplicates) {
            const sameDate = (existing.recordDate || existing.date) === recordDate;
            const sameContent = (existing.comment || existing.content || '').trim() === finalContent.trim();
            const sameRating = existing.levelRating === levelRating;
            if (sameDate && sameContent && sameRating) {
              skippedDuplicatesCount++;
              return;
            }
          }

          const studentName = st.full_name || st.fullName || st.name || (existing ? existing.studentName : '');
          const studentCode = st.code || (existing ? existing.studentCode : '');

          if (existing) {
            const payload: any = {
              ...existing,
              id: existing.id,
              // Strictly save student_id, class_id, teacher_id as per Section 11
              studentId: st.id,
              student_id: st.id,
              studentName,
              studentCode,
              classId,
              class_id: classId,
              className,
              teacherId,
              teacher_id: teacherId,
              teacherName,
              semester,
              schoolYear,
              month,
              monthNumber,
              date: recordDate || existing.recordDate || now.split('T')[0],
              recordDate: recordDate || existing.recordDate || now.split('T')[0],
              content: finalContent,
              evaluation_type: 'GHI_NHAN_GVCN',
              result: levelRating,
              note: finalContent,
              assessment: {
                ruleCompliance: assessment.ruleCompliance || existing.assessment?.ruleCompliance || finalContent,
                learningAttitude: assessment.learningAttitude || existing.assessment?.learningAttitude || 'Đi học đầy đủ, đúng giờ, hăng hái phát biểu xây dựng bài.',
                responsibility: assessment.responsibility || existing.assessment?.responsibility || 'Có tinh thần trách nhiệm cao trong công việc được giao.',
                collectiveActivities: assessment.collectiveActivities || existing.assessment?.collectiveActivities || 'Nhiệt tình tham gia các phong trào, hoạt động của trường lớp.',
                relationships: assessment.relationships || existing.assessment?.relationships || 'Kính trọng thầy cô, hòa đồng, thân thiện với bạn bè.',
                selfDiscipline: assessment.selfDiscipline || existing.assessment?.selfDiscipline || 'Có ý thức tự giác cao trong học tập và rèn luyện.'
              },
              comment: finalContent,
              levelRating,
              needsMonitoring: Boolean(needsMonitoring),
              teacherProposedRating,
              updatedAt: now,
              updated_at: now,
              updatedBy
            };
            operations.push({ id: existing.id, payload, isUpdate: true });
            savedAssessments.push(payload as TeacherAssessment);
            updatedCount++;
          } else {
            const targetId = `ta_${st.id}_${yearSlug}_${semesterSlug}_m${monthNumber}`;
            const payload: any = {
              id: targetId,
              // Strictly save student_id, class_id, teacher_id as per Section 11
              studentId: st.id,
              student_id: st.id,
              studentName,
              studentCode,
              classId,
              class_id: classId,
              className,
              teacherId,
              teacher_id: teacherId,
              teacherName,
              semester,
              schoolYear,
              month,
              monthNumber,
              date: recordDate,
              recordDate,
              content: finalContent,
              evaluation_type: 'GHI_NHAN_GVCN',
              result: levelRating,
              note: finalContent,
              assessment: {
                ruleCompliance: assessment.ruleCompliance || finalContent,
                learningAttitude: assessment.learningAttitude || 'Đi học đầy đủ, đúng giờ, hăng hái phát biểu xây dựng bài.',
                responsibility: assessment.responsibility || 'Có tinh thần trách nhiệm cao trong công việc được giao.',
                collectiveActivities: assessment.collectiveActivities || 'Nhiệt tình tham gia các phong trào, hoạt động của trường lớp.',
                relationships: assessment.relationships || 'Kính trọng thầy cô, hòa đồng, thân thiện với bạn bè.',
                selfDiscipline: assessment.selfDiscipline || 'Có ý thức tự giác cao trong học tập và rèn luyện.'
              },
              comment: finalContent,
              levelRating,
              needsMonitoring: Boolean(needsMonitoring),
              teacherProposedRating,
              specialWarning: false,
              recordedBy,
              createdAt: now,
              created_at: now,
              updatedAt: now,
              updated_at: now,
              updatedBy
            };
            operations.push({ id: targetId, payload, isUpdate: false });
            savedAssessments.push(payload as TeacherAssessment);
            newCount++;
          }
        } catch (err: any) {
          failedStudents.push({ id: st.id, name: st.name || 'Học sinh', reason: err.message || 'Lỗi không xác định' });
        }
      });

      // Commit batches (max 400 per batch)
      for (let i = 0; i < operations.length; i += 400) {
        const batch = writeBatch(db);
        const chunk = operations.slice(i, i + 400);
        chunk.forEach(op => {
          batch.set(doc(db, 'teacher_assessments', op.id), sanitize(op.payload), { merge: true });
        });
        await batch.commit();
      }

      if (savedAssessments.length > 0) {
        const prevMap = new Map<string, TeacherAssessment>((teacherAssessmentsChannel.getSnapshot() || []).map(a => [a.id, a]));
        savedAssessments.forEach(a => prevMap.set(a.id, a));
        const nextTAs = Array.from(prevMap.values());
        safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, nextTAs);
        teacherAssessmentsChannel.publish(nextTAs);
      }

      return {
        totalProcessed: operations.length,
        successCount: operations.length,
        failedCount: failedStudents.length,
        failedStudents,
        skippedDuplicatesCount,
        updatedCount,
        newCount,
        savedAssessments
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessments_bulk');
      throw err;
    }
  },

  async bulkSaveGoodTeacherAssessments(params: {
    students: Student[];
    classId: string;
    className: string;
    schoolYear: string;
    semester?: string;
    month: string;
    monthNumber?: number;
    assessment: {
      ruleCompliance: string;
      learningAttitude: string;
      responsibility: string;
      collectiveActivities: string;
      relationships: string;
      selfDiscipline: string;
    };
    comment: string;
    levelRating?: 'Tốt' | 'Khá' | 'Đạt' | 'Chưa đạt';
    teacherProposedRating?: 'Tốt' | 'Khá' | 'Đạt' | 'Yếu / Chưa đạt';
    needsMonitoring?: boolean;
    recordDate?: string;
    teacherId?: string;
    teacherName?: string;
    recordedBy?: string;
    updatedBy?: string;
  }): Promise<{
    totalProcessed: number;
    updatedCount: number;
    newCount: number;
    savedAssessments: TeacherAssessment[];
  }> {
    return this.bulkSaveTeacherAssessments(params);
  },

  async deleteTeacherAssessment(id: string) {
    try {
      await deleteDoc(doc(db, 'teacher_assessments', id));
      const nextTAs = (teacherAssessmentsChannel.getSnapshot() || []).filter(a => a.id !== id);
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, nextTAs);
      teacherAssessmentsChannel.publish(nextTAs);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'teacher_assessments');
      throw err;
    }
  },

  // 14. EVALUATION RATING CONFIGS & AUDIT LOGS
  subscribeRatingConfigs(callback: (configs: EvaluationRatingConfig[]) => void) {
    return ratingConfigsChannel.subscribe(callback);
  },

  subscribeRatingHistory(callback: (history: EvaluationRatingConfigHistory[]) => void) {
    return ratingHistoryChannel.subscribe(callback);
  },

  async saveRatingConfig(
    config: EvaluationRatingConfig,
    userPerformed: { name: string; role?: string },
    previousTiers?: RatingTierItem[] | null,
    note?: string
  ): Promise<EvaluationRatingConfig> {
    try {
      const now = new Date().toISOString();
      const periodIdSlug = (config.evaluation_period_id || 'all').replace(/[^a-zA-Z0-9]/g, '_');
      const yearSlug = config.school_year.replace(/[^a-zA-Z0-9]/g, '_');
      const id = config.id || `rating_cfg_${yearSlug}_${config.evaluation_period_type}_${periodIdSlug}`;

      const payload: EvaluationRatingConfig = {
        ...config,
        id,
        updated_at: now,
        updated_by: userPerformed.name || 'BGH'
      };
      if (!payload.created_at) {
        payload.created_at = now;
        payload.created_by = userPerformed.name || 'BGH';
      }

      await setDoc(doc(db, 'evaluation_rating_configs', id), sanitize(payload), { merge: true });

      // Record audit history (Requirement 12)
      const historyId = `hist_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const historyEntry: EvaluationRatingConfigHistory = {
        id: historyId,
        config_id: id,
        action: previousTiers ? 'update' : 'create',
        performed_by: userPerformed.name || 'BGH',
        performed_by_role: userPerformed.role || 'BGH',
        performed_at: now,
        before_change: previousTiers || null,
        after_change: config.tiers,
        note: note || `Cập nhật cấu hình xếp loại ${config.evaluation_period_type === 'all' ? 'mặc định' : config.evaluation_period_id} (${config.school_year})`
      };

      await setDoc(doc(db, 'evaluation_rating_config_history', historyId), sanitize(historyEntry));

      const prevCfgs = ratingConfigsChannel.getSnapshot() || [];
      const nextCfgs = prevCfgs.some(c => c.id === id) ? prevCfgs.map(c => c.id === id ? payload : c) : [...prevCfgs, payload];
      ratingConfigsChannel.publish(nextCfgs);
      ratingHistoryChannel.publish([historyEntry, ...(ratingHistoryChannel.getSnapshot() || [])].slice(0, 50));

      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'evaluation_rating_configs');
      throw err;
    }
  },

  async restoreDefaultRatingConfig(
    schoolYear: string,
    periodType: EvaluationPeriodScopeType,
    periodId: string,
    userPerformed: { name: string; role?: string },
    previousTiers?: RatingTierItem[]
  ): Promise<EvaluationRatingConfig> {
    const periodIdSlug = (periodId || 'all').replace(/[^a-zA-Z0-9]/g, '_');
    const yearSlug = schoolYear.replace(/[^a-zA-Z0-9]/g, '_');
    const configId = `rating_cfg_${yearSlug}_${periodType}_${periodIdSlug}`;

    const payload: EvaluationRatingConfig = {
      id: configId,
      school_id: 'thpt_son_luong',
      name: `Cấu hình xếp loại rèn luyện (${schoolYear})`,
      school_year: schoolYear,
      evaluation_period_type: periodType,
      evaluation_period_id: periodId,
      tiers: DEFAULT_RATING_TIERS,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: userPerformed.name || 'BGH',
      updated_by: userPerformed.name || 'BGH'
    };

    return this.saveRatingConfig(payload, userPerformed, previousTiers, 'Khôi phục về cấu hình xếp loại mặc định của nhà trường');
  },

  // 17. THEO DÕI VÀ BÁO CÁO HOÀN THÀNH XẾP LOẠI HỌC SINH CỦA GVCN
  subscribeTeacherAssessmentCompletions(callback: (completions: TeacherAssessmentCompletion[]) => void) {
    return teacherAssessmentCompletionsChannel.subscribe(callback);
  },

  async reportTeacherAssessmentCompletion(data: {
    classId: string;
    className: string;
    schoolYear: string;
    month: string;
    semester: string;
    totalStudents: number;
    evaluatedCount: number;
    ratingCounts?: Record<string, number>;
    note?: string;
    user?: { id?: string; name?: string; role?: string };
  }): Promise<TeacherAssessmentCompletion> {
    try {
      const yearSlug = (data.schoolYear || '2026–2027').replace(/[^a-zA-Z0-9]/g, '_');
      const monthSlug = (data.month || 'Thang_09').replace(/[^a-zA-Z0-9]/g, '_');
      const docId = `completion_${data.classId}_${yearSlug}_${monthSlug}`;
      const now = new Date();
      const dateStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')} ngày ${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

      const payload: TeacherAssessmentCompletion = {
        id: docId,
        classId: data.classId,
        className: data.className,
        schoolYear: data.schoolYear,
        month: data.month,
        semester: data.semester,
        totalStudents: data.totalStudents,
        evaluatedCount: data.evaluatedCount,
        isCompleted: true,
        completedAt: dateStr,
        completedBy: data.user?.id || 'gvcn',
        completedByName: data.user?.name || 'Giáo viên Chủ nhiệm',
        ratingCounts: data.ratingCounts,
        note: data.note || '',
        approvalStatus: 'Chờ BGH duyệt',
        updatedAt: now.toISOString()
      };

      await setDoc(doc(db, 'teacher_assessment_completions', docId), sanitize(payload), { merge: true });
      const prev = teacherAssessmentCompletionsChannel.getSnapshot() || [];
      const next = prev.some(c => c.id === docId) ? prev.map(c => c.id === docId ? payload : c) : [...prev, payload];
      teacherAssessmentCompletionsChannel.publish(next);
      return payload;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessment_completions');
      throw err;
    }
  },

  async reopenTeacherAssessmentCompletion(classId: string, schoolYear: string, month: string): Promise<void> {
    try {
      const yearSlug = (schoolYear || '2026–2027').replace(/[^a-zA-Z0-9]/g, '_');
      const monthSlug = (month || 'Thang_09').replace(/[^a-zA-Z0-9]/g, '_');
      const docId = `completion_${classId}_${yearSlug}_${monthSlug}`;
      const updatedAt = new Date().toISOString();
      await setDoc(doc(db, 'teacher_assessment_completions', docId), { isCompleted: false, approvalStatus: undefined, updatedAt }, { merge: true });
      const next = (teacherAssessmentCompletionsChannel.getSnapshot() || []).map(c =>
        c.id === docId ? { ...c, isCompleted: false, approvalStatus: undefined, updatedAt } : c
      );
      teacherAssessmentCompletionsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessment_completions');
      throw err;
    }
  },

  // 18. PHÊ DUYỆT XẾP LOẠI CỦA BAN GIÁM HIỆU
  async updateTeacherAssessmentCompletionApproval(
    docId: string,
    status: 'Đã duyệt' | 'Yêu cầu điều chỉnh',
    bghComment?: string,
    user?: { id?: string; name?: string; role?: string }
  ): Promise<void> {
    try {
      const now = new Date();
      const dateStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')} ngày ${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
      
      const payload: Partial<TeacherAssessmentCompletion> = {
        approvalStatus: status,
        approvedBy: user?.id || 'bgh',
        approvedByName: user?.name || 'Ban Giám hiệu',
        approvedAt: dateStr,
        bghComment: bghComment || '',
        updatedAt: now.toISOString()
      };

      await setDoc(doc(db, 'teacher_assessment_completions', docId), sanitize(payload), { merge: true });
      const next = (teacherAssessmentCompletionsChannel.getSnapshot() || []).map(c =>
        c.id === docId ? { ...c, ...payload } : c
      );
      teacherAssessmentCompletionsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessment_completions');
      throw err;
    }
  },

  async updateStudentTeacherAssessmentBghApproval(
    assessmentId: string,
    status: 'Đã duyệt' | 'Điều chỉnh' | 'Yêu cầu điều chỉnh',
    adjustedRating?: 'Tốt' | 'Khá' | 'Đạt' | 'Chưa đạt',
    bghComment?: string,
    user?: { id?: string; name?: string; role?: string }
  ): Promise<void> {
    try {
      const now = new Date();
      const dateStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')} ngày ${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

      const payload: Partial<TeacherAssessment> = {
        bghApprovalStatus: status,
        bghApprovedBy: user?.id || 'bgh',
        bghApprovedByName: user?.name || 'Ban Giám hiệu',
        bghApprovedAt: dateStr,
        bghComment: bghComment || '',
        updatedAt: now.toISOString(),
        updatedBy: user?.name || 'BGH'
      };

      if (adjustedRating) {
        payload.bghAdjustedRating = adjustedRating;
        payload.levelRating = adjustedRating;
        payload.teacherProposedRating = adjustedRating as any;
      }

      await setDoc(doc(db, 'teacher_assessments', assessmentId), sanitize(payload), { merge: true });
      const next = (teacherAssessmentsChannel.getSnapshot() || []).map(a =>
        a.id === assessmentId ? { ...a, ...payload } : a
      );
      safeStorage.setItem(HOMEROOM_CACHE_KEYS.TEACHER_ASSESSMENTS, next);
      teacherAssessmentsChannel.publish(next);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'teacher_assessments');
      throw err;
    }
  }
};

