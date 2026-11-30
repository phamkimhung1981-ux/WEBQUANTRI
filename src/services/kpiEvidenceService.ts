import {
  supabase,
  isSupabaseConfigured,
  KPI_SUPABASE_TABLES,
  extractSupabaseJsonRows,
  toIsoTimestamp,
} from '../lib/supabase';
import {
  getCachedSupabaseValue,
  setCachedSupabaseValue,
  invalidateSupabaseCache,
} from '../lib/supabaseChannel';
import {
  KpiEvidenceFile,
  ALLOWED_EVIDENCE_EXTENSIONS,
  ALLOWED_EVIDENCE_MIME_TYPES,
  MAX_EVIDENCE_FILE_SIZE,
} from '../types/kpiEvidence';
import { subscribeQuotaManager, getQuotaManagerState } from '../utils/firestoreQuotaManager';

function cleanFirestoreData<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => cleanFirestoreData(item)).filter((item) => item !== undefined) as unknown as T;
  }
  if (typeof obj === 'object') {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v !== undefined) {
        cleaned[k] = cleanFirestoreData(v);
      }
    }
    return cleaned as T;
  }
  return obj;
}

const DB_NAME = 'SonLuong_KPI_Evidence_DB';
const STORE_NAME = 'evidence_files';
const EVIDENCE_CACHE_TTL_MS = 2 * 60 * 1000;

export function toEvidenceFileSupabaseRow(fileItem: KpiEvidenceFile): Record<string, unknown> {
  const clean = cleanFirestoreData(fileItem);
  return {
    id: fileItem.id,
    form_id: fileItem.formId || '',
    criterion_id: fileItem.criterionId || '',
    file_name: fileItem.fileName || '',
    file_size: Number(fileItem.fileSize) || 0,
    mime_type: fileItem.fileType || '',
    uploaded_by: fileItem.uploadedBy || '',
    uploaded_at: toIsoTimestamp(fileItem.uploadedAt, true),
    data: clean,
  };
}

function getAliasFormId(formId: string): string {
  if (!formId) return '';
  if (formId.startsWith('draft_')) return formId.replace('draft_', 'kpif_');
  if (formId.startsWith('kpif_')) return `draft_${formId.replace('kpif_', '')}`;
  return '';
}

function invalidateEvidenceFormCache(formId?: string): void {
  if (!formId) return;
  invalidateSupabaseCache(`supabase:evidence:${formId}`);
  const alias = getAliasFormId(formId);
  if (alias) invalidateSupabaseCache(`supabase:evidence:${alias}`);
}

// IndexedDB Helper for fast local storage & offline access
function openIndexedDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || typeof indexedDB === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB không được hỗ trợ trong trình duyệt này.'));
      return;
    }
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = (event) => {
        const idb = (event.target as IDBOpenDBRequest).result;
        if (!idb.objectStoreNames.contains(STORE_NAME)) {
          const store = idb.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('formId', 'formId', { unique: false });
          store.createIndex('criterionId', 'criterionId', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB open error'));
    } catch (err) {
      reject(err);
    }
  });
}

async function saveToIndexedDB(fileItem: KpiEvidenceFile): Promise<void> {
  try {
    const idb = await openIndexedDB();
    const tx = idb.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(fileItem);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Không thể ghi vào IndexedDB:', err);
  }
}

async function removeFromIndexedDB(id: string): Promise<void> {
  try {
    const idb = await openIndexedDB();
    const tx = idb.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(id);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Không thể xóa từ IndexedDB:', err);
  }
}

async function getFromIndexedDBForForm(formId: string): Promise<KpiEvidenceFile[]> {
  try {
    const idb = await openIndexedDB();
    const tx = idb.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index('formId');
    const request = index.getAll(formId);
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as KpiEvidenceFile[]);
      request.onerror = () => reject(request.error);
    });
  } catch (err) {
    console.warn('Không thể đọc từ IndexedDB:', err);
    return [];
  }
}

export function validateEvidenceFile(file: File): { valid: boolean; error?: string } {
  if (!file) {
    return { valid: false, error: 'Tệp không tồn tại.' };
  }

  if (file.size > MAX_EVIDENCE_FILE_SIZE) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      error: `Dung lượng tệp (${sizeMB} MB) vượt quá giới hạn cho phép (10 MB). Vui lòng chọn tệp nhỏ hơn.`,
    };
  }

  const filename = file.name.toLowerCase();
  const ext = '.' + filename.split('.').pop();
  const isValidExt = ALLOWED_EVIDENCE_EXTENSIONS.includes(ext);
  const isValidMime = ALLOWED_EVIDENCE_MIME_TYPES.includes(file.type) || file.type.startsWith('image/');

  if (!isValidExt && !isValidMime) {
    return {
      valid: false,
      error: `Định dạng tệp "${ext}" không được hỗ trợ. Vui lòng tải lên tệp PDF, Word (.doc, .docx), Excel (.xls, .xlsx), PowerPoint (.ppt, .pptx) hoặc ảnh (JPG, PNG, WEBP).`,
    };
  }

  return { valid: true };
}

type EvidenceChangeListener = (formId: string) => void;
const changeListeners = new Set<EvidenceChangeListener>();

export function notifyEvidenceChanged(formId: string) {
  changeListeners.forEach((fn) => {
    try {
      fn(formId);
    } catch (e) {
      console.error('Error in evidence change listener:', e);
    }
  });
}

const DELETED_FILES_KEY = 'SonLuong_KPI_Deleted_Evidence_IDs';

export function getDeletedFileIds(): Set<string> {
  try {
    const raw = localStorage.getItem(DELETED_FILES_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch (e) {
    console.warn('Lỗi đọc danh sách tệp đã xóa từ localStorage:', e);
  }
  return new Set();
}

export function markFileAsDeleted(id: string): void {
  if (!id) return;
  const cleanId = id.trim();
  const ids = getDeletedFileIds();
  ids.add(cleanId);
  try {
    localStorage.setItem(DELETED_FILES_KEY, JSON.stringify(Array.from(ids)));
  } catch (e) {
    console.warn('Lỗi lưu tệp đã xóa vào localStorage:', e);
  }
}

export function onEvidenceChanged(fn: EvidenceChangeListener) {
  changeListeners.add(fn);
  return () => {
    changeListeners.delete(fn);
  };
}

/**
 * Lưu / tải lên tệp minh chứng KPI vào IndexedDB + Supabase
 */
export async function saveEvidenceFile(fileItem: KpiEvidenceFile): Promise<void> {
  // 1. Lưu cục bộ IndexedDB
  await saveToIndexedDB(fileItem);

  // 2. Lưu lên Supabase PostgreSQL (không còn giới hạn 1MB như Firestore)
  if (isSupabaseConfigured() && supabase) {
    try {
      const row = toEvidenceFileSupabaseRow(fileItem);
      const { error } = await supabase
        .from(KPI_SUPABASE_TABLES.EVIDENCE_FILES)
        .upsert(row, { onConflict: 'id' });
      if (error) {
        console.error('[Supabase KPI Evidence] Lỗi lưu minh chứng:', error);
      }
    } catch (err) {
      console.error('[Supabase KPI Evidence] Lỗi lưu minh chứng:', err);
    }
  }

  if (fileItem.formId) {
    invalidateEvidenceFormCache(fileItem.formId);
    notifyEvidenceChanged(fileItem.formId);
  }
}

/**
 * Chuyển formId cho minh chứng (VD từ draft_... sang kpif_...)
 */
export async function reassignEvidenceFilesFormId(
  oldFormId: string,
  newFormId: string
): Promise<void> {
  if (!oldFormId || !newFormId || oldFormId === newFormId) return;

  try {
    const idbFiles = await getFromIndexedDBForForm(oldFormId);
    for (const f of idbFiles) {
      await saveToIndexedDB({ ...f, formId: newFormId });
    }

    if (isSupabaseConfigured() && supabase) {
      const { data, error } = await supabase
        .from(KPI_SUPABASE_TABLES.EVIDENCE_FILES)
        .select('id, data')
        .eq('form_id', oldFormId);

      if (!error && Array.isArray(data) && data.length > 0) {
        const existingFiles = extractSupabaseJsonRows<KpiEvidenceFile>(data);
        const updatedRows = existingFiles.map((f) =>
          toEvidenceFileSupabaseRow({ ...f, formId: newFormId })
        );
        const { error: upsertErr } = await supabase
          .from(KPI_SUPABASE_TABLES.EVIDENCE_FILES)
          .upsert(updatedRows, { onConflict: 'id' });
        if (upsertErr) {
          console.warn('[Supabase KPI Evidence] Lỗi chuyển mã phiếu:', upsertErr);
        }
      }
    }

    invalidateEvidenceFormCache(oldFormId);
    invalidateEvidenceFormCache(newFormId);
    notifyEvidenceChanged(newFormId);
    notifyEvidenceChanged(oldFormId);
  } catch (err) {
    console.warn('Lỗi khi chuyển mã phiếu cho minh chứng:', err);
  }
}

/**
 * Xóa tệp minh chứng + ghi audit log lên Supabase
 */
export async function deleteEvidenceFile(
  id: string,
  formId?: string,
  options?: {
    isLocked?: boolean;
    currentUserId?: string;
    currentUserName?: string;
  }
): Promise<{ success: boolean; error?: string }> {
  if (!id) return { success: false, error: 'Mã tệp không hợp lệ.' };
  const cleanId = id.trim();

  if (options?.isLocked) {
    return { success: false, error: 'Phiếu KPI đã bị khóa. Không thể xóa minh chứng.' };
  }

  markFileAsDeleted(cleanId);

  try {
    await removeFromIndexedDB(cleanId);
  } catch (err) {
    console.warn(`[KPI Evidence Service] Cảnh báo khi xóa từ IndexedDB (ID=${cleanId}):`, err);
  }

  if (isSupabaseConfigured() && supabase) {
    try {
      const { error } = await supabase
        .from(KPI_SUPABASE_TABLES.EVIDENCE_FILES)
        .delete()
        .eq('id', cleanId);
      if (error) {
        console.warn(`[Supabase KPI Evidence] Lỗi xóa ID=${cleanId}:`, error);
      }
    } catch (err) {
      console.warn(`[Supabase KPI Evidence] Lỗi xóa ID=${cleanId}:`, err);
    }

    try {
      const auditId = `del_${Date.now()}_${cleanId}`;
      const deletedAt = new Date().toISOString();
      const auditPayload = {
        id: auditId,
        action: 'delete_evidence_file',
        fileId: cleanId,
        formId: formId || 'unknown',
        deletedBy: options?.currentUserId || 'system',
        deletedByName: options?.currentUserName || 'Người dùng',
        deletedAt,
      };
      await supabase.from(KPI_SUPABASE_TABLES.EVIDENCE_AUDIT_LOGS).upsert(
        {
          id: auditId,
          file_id: cleanId,
          form_id: formId || 'unknown',
          action: 'delete_evidence_file',
          deleted_by: options?.currentUserId || 'system',
          deleted_at: deletedAt,
          data: auditPayload,
        },
        { onConflict: 'id' }
      );
    } catch (e) {
      console.warn(`[Supabase KPI Evidence] Bỏ qua lỗi ghi audit log cho ID=${cleanId}:`, e);
    }
  }

  if (formId) {
    invalidateEvidenceFormCache(formId);
    notifyEvidenceChanged(formId);
  }

  return { success: true };
}

/**
 * Lấy danh sách minh chứng của một phiếu KPI (Supabase + IndexedDB)
 */
export async function getEvidenceFilesForForm(
  formId: string,
  forceRefresh: boolean = false
): Promise<KpiEvidenceFile[]> {
  if (!formId) return [];

  const deletedIds = getDeletedFileIds();
  const aliasFormId = getAliasFormId(formId);
  const formIdsToQuery = Array.from(new Set([formId, aliasFormId])).filter(Boolean);
  const cacheKey = `supabase:evidence:${formId}`;

  let remoteFiles: KpiEvidenceFile[] = [];
  const cachedRemote = !forceRefresh
    ? getCachedSupabaseValue<KpiEvidenceFile[]>(cacheKey, false)
    : undefined;

  if (cachedRemote) {
    remoteFiles = cachedRemote;
  } else if (isSupabaseConfigured() && supabase) {
    try {
      const { data, error } = await supabase
        .from(KPI_SUPABASE_TABLES.EVIDENCE_FILES)
        .select('id, data')
        .in('form_id', formIdsToQuery);
      if (error) throw error;
      remoteFiles = extractSupabaseJsonRows<KpiEvidenceFile>(data);
      setCachedSupabaseValue(cacheKey, remoteFiles, EVIDENCE_CACHE_TTL_MS);
    } catch (err) {
      console.warn('[Supabase KPI Evidence] Lỗi đọc minh chứng:', err);
      remoteFiles = getCachedSupabaseValue<KpiEvidenceFile[]>(cacheKey, true) || [];
    }
  }

  const idbFiles: KpiEvidenceFile[] = [];
  for (const fid of formIdsToQuery) {
    const files = await getFromIndexedDBForForm(fid);
    idbFiles.push(...files);
  }

  const fileMap = new Map<string, KpiEvidenceFile>();
  idbFiles.forEach((f) => {
    if (!deletedIds.has(f.id)) {
      fileMap.set(f.id, f);
    }
  });
  remoteFiles.forEach((f) => {
    if (!deletedIds.has(f.id)) {
      fileMap.set(f.id, f);
    }
  });

  return Array.from(fileMap.values()).sort(
    (a, b) => new Date(a.uploadedAt || 0).getTime() - new Date(b.uploadedAt || 0).getTime()
  );
}

export function subscribeEvidenceFilesForForm(
  formId: string,
  onUpdate: (files: KpiEvidenceFile[]) => void
): () => void {
  if (!formId) {
    onUpdate([]);
    return () => {};
  }

  let isDisposed = false;
  let lastEpoch = getQuotaManagerState().epoch;

  const sync = async (force: boolean = false) => {
    try {
      const files = await getEvidenceFilesForForm(formId, force);
      if (!isDisposed) {
        onUpdate(files);
      }
    } catch (err) {
      console.warn('Lỗi đồng bộ danh sách minh chứng KPI:', err);
      if (!isDisposed) {
        onUpdate([]);
      }
    }
  };

  void sync(false);

  const unsubLocal = onEvidenceChanged((changedFormId) => {
    if (!changedFormId || changedFormId === formId || changedFormId === getAliasFormId(formId)) {
      void sync(false);
    }
  });

  const unsubQuota = subscribeQuotaManager((state) => {
    if (state.epoch !== lastEpoch) {
      lastEpoch = state.epoch;
      invalidateEvidenceFormCache(formId);
      void sync(true);
    }
  });

  return () => {
    isDisposed = true;
    unsubLocal();
    unsubQuota();
  };
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}
