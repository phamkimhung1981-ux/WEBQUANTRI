import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
  limit,
  writeBatch
} from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { YouthDutySchedule, YouthDutyTaskConfig, YouthDutyMetadata } from '../types/youthDuty';
import { DEFAULT_DUTY_TASKS, DEFAULT_DUTY_METADATA, DEFAULT_SAMPLE_SCHEDULES } from '../lib/youthDutyData';
import { safeLocalStorageSet } from '../utils/envUtils';
import {
  cachedFirestoreFetch,
  canAttemptFirestoreRead,
  getCachedFirestoreValue,
  setCachedFirestoreValue,
  recordFirestoreRead,
  recordFirestoreWrite,
  reportFirestoreError,
  reportFirestoreSuccess
} from '../utils/firestoreQuotaManager';

const COLLECTIONS = {
  SCHEDULES: 'do_duty_schedules',
  TASKS: 'duty_task_configs',
  METADATA: 'duty_metadata'
};

const CACHE_KEYS = {
  SCHEDULES: 'cached_do_duty_schedules',
  TASKS: 'cached_duty_task_configs',
  METADATA: 'cached_duty_metadata',
  SEEDED_FLAG: 'thpt_sl_youth_duty_seeded_v1'
};

const YOUTH_DUTY_TTL_MS = 10 * 60 * 1000; // 10 minutes TTL

const sanitize = (obj: any) => {
  return JSON.parse(JSON.stringify(obj, (_key, value) => {
    return value === undefined ? null : value;
  }));
};

function readLocalJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // ignore parse error
  }
  return fallback;
}

let isSeededInSession = false;

export const youthDutyService = {
  // 1. SEED DEFAULT DATA IF EMPTY (guarded by localStorage + limit(1) + circuit breaker)
  async seedIfEmpty() {
    if (isSeededInSession) return;
    isSeededInSession = true;

    if (typeof window !== 'undefined' && window.localStorage.getItem(CACHE_KEYS.SEEDED_FLAG) === '1') {
      return;
    }
    if (!canAttemptFirestoreRead()) {
      return;
    }

    try {
      // Lightweight existence probes (1 doc each max instead of full collection scans)
      const taskSnap = await getDocs(query(collection(db, COLLECTIONS.TASKS), limit(1)));
      recordFirestoreRead('youthDuty:seed', Math.max(1, taskSnap.size));
      if (taskSnap.empty) {
        const batch = writeBatch(db);
        for (const t of DEFAULT_DUTY_TASKS) {
          batch.set(doc(db, COLLECTIONS.TASKS, t.id), sanitize(t));
        }
        await batch.commit();
        recordFirestoreWrite('youthDuty:tasks', DEFAULT_DUTY_TASKS.length);
        safeLocalStorageSet(CACHE_KEYS.TASKS, JSON.stringify(DEFAULT_DUTY_TASKS));
        setCachedFirestoreValue('youthDuty:tasks', DEFAULT_DUTY_TASKS, YOUTH_DUTY_TTL_MS);
      }

      const metaSnap = await getDoc(doc(db, COLLECTIONS.METADATA, 'default_meta'));
      recordFirestoreRead('youthDuty:metadata', 1);
      if (!metaSnap.exists()) {
        await setDoc(doc(db, COLLECTIONS.METADATA, 'default_meta'), sanitize(DEFAULT_DUTY_METADATA));
        recordFirestoreWrite('youthDuty:metadata', 1);
        safeLocalStorageSet(CACHE_KEYS.METADATA, JSON.stringify(DEFAULT_DUTY_METADATA));
        setCachedFirestoreValue('youthDuty:metadata', DEFAULT_DUTY_METADATA, YOUTH_DUTY_TTL_MS);
      }

      const schedSnap = await getDocs(query(collection(db, COLLECTIONS.SCHEDULES), limit(1)));
      recordFirestoreRead('youthDuty:seed', Math.max(1, schedSnap.size));
      if (schedSnap.empty) {
        const batch = writeBatch(db);
        for (const s of DEFAULT_SAMPLE_SCHEDULES) {
          batch.set(doc(db, COLLECTIONS.SCHEDULES, s.id), sanitize(s));
        }
        await batch.commit();
        recordFirestoreWrite('youthDuty:schedules', DEFAULT_SAMPLE_SCHEDULES.length);
        safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(DEFAULT_SAMPLE_SCHEDULES));
        setCachedFirestoreValue('youthDuty:schedules', DEFAULT_SAMPLE_SCHEDULES, YOUTH_DUTY_TTL_MS);
      }

      reportFirestoreSuccess();
      safeLocalStorageSet(CACHE_KEYS.SEEDED_FLAG, '1');
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.seedIfEmpty');
      console.warn('Firestore seed youthDuty error, using local fallback:', e);
      if (typeof window !== 'undefined') {
        if (!localStorage.getItem(CACHE_KEYS.TASKS)) {
          safeLocalStorageSet(CACHE_KEYS.TASKS, JSON.stringify(DEFAULT_DUTY_TASKS));
        }
        if (!localStorage.getItem(CACHE_KEYS.METADATA)) {
          safeLocalStorageSet(CACHE_KEYS.METADATA, JSON.stringify(DEFAULT_DUTY_METADATA));
        }
        if (!localStorage.getItem(CACHE_KEYS.SCHEDULES)) {
          safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(DEFAULT_SAMPLE_SCHEDULES));
        }
      }
    }
  },

  // 2. SCHEDULES CRUD (TTL-cached -> 0 extra reads when switching weeks/filters)
  async getSchedules(academicYear?: string, fromWeek?: number, toWeek?: number): Promise<YouthDutySchedule[]> {
    try {
      const list = await cachedFirestoreFetch<YouthDutySchedule[]>(
        'youthDuty:schedules',
        YOUTH_DUTY_TTL_MS,
        async () => {
          const snap = await getDocs(collection(db, COLLECTIONS.SCHEDULES));
          if (!snap.empty) {
            const fresh = snap.docs.map(d => ({ id: d.id, ...d.data() } as YouthDutySchedule));
            safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(fresh));
            return fresh;
          }
          return readLocalJson<YouthDutySchedule[]>(CACHE_KEYS.SCHEDULES, DEFAULT_SAMPLE_SCHEDULES);
        },
        {
          fallback: () => readLocalJson<YouthDutySchedule[]>(CACHE_KEYS.SCHEDULES, DEFAULT_SAMPLE_SCHEDULES)
        }
      );
      return this.filterAndSortSchedules(list, academicYear, fromWeek, toWeek);
    } catch (e) {
      console.warn('Firestore getSchedules error, using cache:', e);
      const fallback = readLocalJson<YouthDutySchedule[]>(CACHE_KEYS.SCHEDULES, DEFAULT_SAMPLE_SCHEDULES);
      return this.filterAndSortSchedules(fallback, academicYear, fromWeek, toWeek);
    }
  },

  filterAndSortSchedules(
    list: YouthDutySchedule[],
    academicYear?: string,
    fromWeek?: number,
    toWeek?: number
  ): YouthDutySchedule[] {
    let filtered = [...list];

    if (academicYear && academicYear !== 'All') {
      const normAY = academicYear.replace(/[\u2010-\u2015]/g, '-').trim();
      filtered = filtered.filter(s => {
        const sAY = (s.academicYear || '').replace(/[\u2010-\u2015]/g, '-').trim();
        return !sAY || sAY === normAY;
      });
    }

    if (fromWeek !== undefined && fromWeek > 0) {
      if (toWeek !== undefined && toWeek >= fromWeek) {
        filtered = filtered.filter(s => {
          const w = s.weekNumber;
          const toW = s.toWeekNumber || w;
          return (w >= fromWeek && w <= toWeek) || (toW >= fromWeek && w <= toWeek);
        });
      } else {
        filtered = filtered.filter(s => {
          const w = s.weekNumber;
          const toW = s.toWeekNumber || w;
          return fromWeek >= w && fromWeek <= toW;
        });
      }
    }

    return filtered.sort((a, b) => {
      if (a.weekNumber !== b.weekNumber) return a.weekNumber - b.weekNumber;
      return (a.dayOfWeekNumber || 0) - (b.dayOfWeekNumber || 0);
    });
  },

  async saveSchedule(schedule: YouthDutySchedule, _performedByRole: string = 'BI_THU_DOAN'): Promise<YouthDutySchedule> {
    const isNew = !schedule.id || schedule.id.trim() === '';
    const id = isNew ? `duty_${Date.now()}_${Math.random().toString(36).substring(2, 7)}` : schedule.id;

    const record: YouthDutySchedule = {
      ...schedule,
      id,
      updatedAt: new Date().toISOString()
    };
    if (isNew) {
      record.createdAt = new Date().toISOString();
      record.createdBy = auth.currentUser?.uid || 'bi_thu_doan';
    }

    // Update in-memory TTL cache + localStorage directly (0 Firestore reads!)
    const base = [
      ...(getCachedFirestoreValue<YouthDutySchedule[]>('youthDuty:schedules', true) ??
        readLocalJson<YouthDutySchedule[]>(CACHE_KEYS.SCHEDULES, DEFAULT_SAMPLE_SCHEDULES))
    ];
    const idx = base.findIndex(s => s.id === id);
    if (idx >= 0) {
      base[idx] = record;
    } else {
      base.push(record);
    }
    setCachedFirestoreValue('youthDuty:schedules', base, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(base));

    // Persist to Firestore
    try {
      await setDoc(doc(db, COLLECTIONS.SCHEDULES, id), sanitize(record), { merge: true });
      recordFirestoreWrite('youthDuty:schedules', 1);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.saveSchedule');
      console.warn('Firestore saveSchedule error:', e);
    }

    return record;
  },

  async deleteSchedule(id: string, _performedByRole: string = 'BI_THU_DOAN'): Promise<void> {
    const base =
      getCachedFirestoreValue<YouthDutySchedule[]>('youthDuty:schedules', true) ??
      readLocalJson<YouthDutySchedule[]>(CACHE_KEYS.SCHEDULES, DEFAULT_SAMPLE_SCHEDULES);
    const remaining = base.filter(s => s.id !== id);
    setCachedFirestoreValue('youthDuty:schedules', remaining, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(remaining));

    try {
      await deleteDoc(doc(db, COLLECTIONS.SCHEDULES, id));
      recordFirestoreWrite('youthDuty:schedules', 1);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.deleteSchedule');
      console.warn('Firestore deleteSchedule error:', e);
    }
  },

  async copyWeekSchedules(
    fromWeek: number,
    toWeek: number,
    academicYear: string,
    overwrite: boolean = false
  ): Promise<number> {
    const all = await this.getSchedules();
    const normAY = academicYear.replace(/[\u2010-\u2015]/g, '-').trim();

    const sourceSchedules = all.filter(s => {
      const sAY = (s.academicYear || '').replace(/[\u2010-\u2015]/g, '-').trim();
      return (!sAY || sAY === normAY) && s.weekNumber === fromWeek;
    });

    if (sourceSchedules.length === 0) {
      throw new Error(`Không tìm thấy lịch trực nào của Tuần ${fromWeek} để sao chép.`);
    }

    const existingTarget = all.filter(s => {
      const sAY = (s.academicYear || '').replace(/[\u2010-\u2015]/g, '-').trim();
      return (!sAY || sAY === normAY) && s.weekNumber === toWeek;
    });

    if (existingTarget.length > 0 && !overwrite) {
      throw new Error(`Tuần ${toWeek} đã có ${existingTarget.length} lịch trực. Vui lòng chọn ghi đè hoặc chỉnh sửa lịch hiện tại.`);
    }

    const nowIso = new Date().toISOString();
    const toDeleteIds = overwrite ? existingTarget.map(o => o.id) : [];
    const newRecords: YouthDutySchedule[] = sourceSchedules.map(src => ({
      ...src,
      id: `duty_${Date.now()}_w${toWeek}_${src.dayOfWeekNumber}_${Math.random().toString(36).substring(2, 6)}`,
      weekNumber: toWeek,
      toWeekNumber: undefined,
      createdAt: nowIso,
      updatedAt: nowIso
    }));

    // Update cache & localStorage atomically (0 extra Firestore reads)
    const deleteSet = new Set(toDeleteIds);
    const updatedList = [...all.filter(s => !deleteSet.has(s.id)), ...newRecords];
    setCachedFirestoreValue('youthDuty:schedules', updatedList, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.SCHEDULES, JSON.stringify(updatedList));

    // Commit deletes + inserts in a single Firestore batch (instead of N loops)
    try {
      const batch = writeBatch(db);
      toDeleteIds.forEach(oldId => batch.delete(doc(db, COLLECTIONS.SCHEDULES, oldId)));
      newRecords.forEach(rec => batch.set(doc(db, COLLECTIONS.SCHEDULES, rec.id), sanitize(rec), { merge: true }));
      await batch.commit();
      recordFirestoreWrite('youthDuty:schedules', toDeleteIds.length + newRecords.length);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.copyWeekSchedules');
      console.warn('Firestore copyWeekSchedules batch error:', e);
    }

    return newRecords.length;
  },

  // 3. TASK CONFIGS (TTL-cached)
  async getTaskConfigs(): Promise<YouthDutyTaskConfig[]> {
    try {
      const list = await cachedFirestoreFetch<YouthDutyTaskConfig[]>(
        'youthDuty:tasks',
        YOUTH_DUTY_TTL_MS,
        async () => {
          const snap = await getDocs(collection(db, COLLECTIONS.TASKS));
          if (!snap.empty) {
            const fresh = snap.docs
              .map(d => ({ id: d.id, ...d.data() } as YouthDutyTaskConfig))
              .sort((a, b) => a.order - b.order);
            safeLocalStorageSet(CACHE_KEYS.TASKS, JSON.stringify(fresh));
            return fresh;
          }
          return readLocalJson<YouthDutyTaskConfig[]>(CACHE_KEYS.TASKS, DEFAULT_DUTY_TASKS);
        },
        {
          fallback: () => readLocalJson<YouthDutyTaskConfig[]>(CACHE_KEYS.TASKS, DEFAULT_DUTY_TASKS)
        }
      );
      return [...list].sort((a, b) => a.order - b.order);
    } catch (e) {
      console.warn('Firestore getTaskConfigs error:', e);
      return readLocalJson<YouthDutyTaskConfig[]>(CACHE_KEYS.TASKS, DEFAULT_DUTY_TASKS);
    }
  },

  async saveTaskConfig(task: YouthDutyTaskConfig): Promise<void> {
    const isNew = !task.id || task.id.trim() === '';
    const id = isNew ? `task_${Date.now()}` : task.id;
    const record = { ...task, id };

    const base = [
      ...(getCachedFirestoreValue<YouthDutyTaskConfig[]>('youthDuty:tasks', true) ??
        readLocalJson<YouthDutyTaskConfig[]>(CACHE_KEYS.TASKS, DEFAULT_DUTY_TASKS))
    ];
    const idx = base.findIndex(t => t.id === id);
    if (idx >= 0) {
      base[idx] = record;
    } else {
      base.push(record);
    }
    setCachedFirestoreValue('youthDuty:tasks', base, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.TASKS, JSON.stringify(base));

    try {
      await setDoc(doc(db, COLLECTIONS.TASKS, id), sanitize(record), { merge: true });
      recordFirestoreWrite('youthDuty:tasks', 1);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.saveTaskConfig');
      console.warn('Firestore saveTaskConfig error:', e);
    }
  },

  async deleteTaskConfig(id: string): Promise<void> {
    const base =
      getCachedFirestoreValue<YouthDutyTaskConfig[]>('youthDuty:tasks', true) ??
      readLocalJson<YouthDutyTaskConfig[]>(CACHE_KEYS.TASKS, DEFAULT_DUTY_TASKS);
    const remaining = base.filter(t => t.id !== id);
    setCachedFirestoreValue('youthDuty:tasks', remaining, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.TASKS, JSON.stringify(remaining));

    try {
      await deleteDoc(doc(db, COLLECTIONS.TASKS, id));
      recordFirestoreWrite('youthDuty:tasks', 1);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.deleteTaskConfig');
      console.warn('Firestore deleteTaskConfig error:', e);
    }
  },

  // 4. METADATA (TTL-cached)
  async getMetadata(academicYear: string = '2026–2027'): Promise<YouthDutyMetadata> {
    try {
      return await cachedFirestoreFetch<YouthDutyMetadata>(
        'youthDuty:metadata',
        YOUTH_DUTY_TTL_MS,
        async () => {
          const snap = await getDoc(doc(db, COLLECTIONS.METADATA, 'default_meta'));
          if (snap.exists()) {
            const data = snap.data() as YouthDutyMetadata;
            safeLocalStorageSet(CACHE_KEYS.METADATA, JSON.stringify(data));
            return data;
          }
          return readLocalJson<YouthDutyMetadata>(CACHE_KEYS.METADATA, { ...DEFAULT_DUTY_METADATA, academicYear });
        },
        {
          fallback: () => readLocalJson<YouthDutyMetadata>(CACHE_KEYS.METADATA, { ...DEFAULT_DUTY_METADATA, academicYear })
        }
      );
    } catch (e) {
      console.warn('Firestore getMetadata error:', e);
      return readLocalJson<YouthDutyMetadata>(CACHE_KEYS.METADATA, { ...DEFAULT_DUTY_METADATA, academicYear });
    }
  },

  async saveMetadata(metadata: YouthDutyMetadata): Promise<void> {
    setCachedFirestoreValue('youthDuty:metadata', metadata, YOUTH_DUTY_TTL_MS);
    safeLocalStorageSet(CACHE_KEYS.METADATA, JSON.stringify(metadata));
    try {
      await setDoc(doc(db, COLLECTIONS.METADATA, 'default_meta'), sanitize(metadata), { merge: true });
      recordFirestoreWrite('youthDuty:metadata', 1);
      reportFirestoreSuccess();
    } catch (e) {
      reportFirestoreError(e, 'youthDuty.saveMetadata');
      console.warn('Firestore saveMetadata error:', e);
    }
  }
};
