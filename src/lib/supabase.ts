import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const KPI_SUPABASE_TABLES = {
  // KPI Giáo viên (VC)
  VC_PERIODS: 'kpi_vc_periods',
  VC_GROUPS: 'kpi_vc_groups',
  VC_CRITERIA: 'kpi_vc_criteria',
  VC_FORMS: 'kpi_vc_forms',
  VC_RATING_CONFIGS: 'kpi_vc_rating_configs',
  VC_RATING_CONFIG_HISTORY: 'kpi_vc_rating_config_history',
  VC_AUDIT_LOGS: 'kpi_vc_audit_logs',

  // KPI Nhân viên (Staff)
  STAFF_PERIODS: 'kpi_staff_periods',
  STAFF_FORMS: 'kpi_staff_forms',

  // KPI Cán bộ quản lý (CBQL)
  CBQL_PERIODS: 'kpi_cbql_periods',
  CBQL_CRITERIA_GROUPS: 'kpi_cbql_criteria_groups',
  CBQL_CRITERIA: 'kpi_cbql_criteria',
  CBQL_FORMS: 'kpi_cbql_forms',
  CBQL_AUDIT_LOGS: 'kpi_cbql_audit_logs',

  // Minh chứng KPI
  EVIDENCE_FILES: 'kpi_evidence_files',
  EVIDENCE_AUDIT_LOGS: 'kpi_evidence_audit_logs',
} as const;

export type KpiSupabaseTableName =
  (typeof KPI_SUPABASE_TABLES)[keyof typeof KPI_SUPABASE_TABLES];

const PLACEHOLDER_PATTERN = /^(MY_|YOUR_|REPLACE_|PLACEHOLDER|https?:\/\/your-)/i;

function sanitizeEnvValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

export interface SupabaseConfigInfo {
  url: string;
  anonKey: string;
  isConfigured: boolean;
  hostPreview: string | null;
}

export function getSupabaseConfig(): SupabaseConfigInfo {
  const url = sanitizeEnvValue(import.meta.env.VITE_SUPABASE_URL);
  const anonKey = sanitizeEnvValue(import.meta.env.VITE_SUPABASE_ANON_KEY);

  const validUrl =
    /^https?:\/\/[a-zA-Z0-9.-]+/.test(url) && !PLACEHOLDER_PATTERN.test(url);
  const validKey = anonKey.length >= 20 && !PLACEHOLDER_PATTERN.test(anonKey);

  let hostPreview: string | null = null;
  if (validUrl) {
    try {
      hostPreview = new URL(url).host;
    } catch {
      hostPreview = null;
    }
  }

  return {
    url: validUrl ? url : '',
    anonKey: validKey ? anonKey : '',
    isConfigured: validUrl && validKey,
    hostPreview,
  };
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseConfig().isConfigured;
}

const config = getSupabaseConfig();

export const supabase: SupabaseClient | null = config.isConfigured
  ? createClient(config.url, config.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    })
  : null;

export function getSupabaseClient(): SupabaseClient {
  if (!supabase) {
    throw new Error(
      'Chưa cấu hình kết nối Supabase. Vui lòng thiết lập VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY trong Secrets / Environment Variables.'
    );
  }
  return supabase;
}

export function isSupabaseMissingTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const code = String(e.code || '');
  const msg = String(e.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist')
  );
}

/**
 * Chuẩn hóa timestamp ISO hợp lệ cho cột TIMESTAMPTZ trên PostgreSQL.
 */
export function toIsoTimestamp(value: unknown, fallbackNow = true): string | null {
  if (value === null || value === undefined || value === '') {
    return fallbackNow ? new Date().toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? (fallbackNow ? new Date().toISOString() : null) : d.toISOString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? (fallbackNow ? new Date().toISOString() : null) : value.toISOString();
  }
  if (typeof value === 'object' && value !== null) {
    const obj = value as { toDate?: () => Date; seconds?: number };
    if (typeof obj.toDate === 'function') {
      try {
        const d = obj.toDate();
        if (!Number.isNaN(d.getTime())) return d.toISOString();
      } catch {
        // ignore
      }
    }
    if (typeof obj.seconds === 'number') {
      const d = new Date(obj.seconds * 1000);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
  }
  const parsed = new Date(String(value));
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return fallbackNow ? new Date().toISOString() : null;
}

/**
 * Chuyển đổi mảng dòng trả về từ Supabase ({ id, data, ... }) về đối tượng TypeScript đầy đủ.
 */
export function extractSupabaseJsonRows<T extends { id: string }>(
  rows: Array<{ id?: string; data?: Record<string, unknown> | null }> | null | undefined
): T[] {
  if (!Array.isArray(rows)) return [];
  const result: T[] = [];
  for (const row of rows) {
    if (!row) continue;
    const payload = row.data && typeof row.data === 'object' ? row.data : {};
    const id = String(row.id || (payload as { id?: string }).id || '').trim();
    if (!id) continue;
    result.push({ ...payload, id } as T);
  }
  return result;
}

/**
 * Helper upserts chia nhỏ batch (an toàn với giới hạn payload PostgREST).
 */
export async function supabaseBatchUpsert(
  table: KpiSupabaseTableName,
  rows: Record<string, unknown>[],
  options?: { chunkSize?: number; onConflict?: string }
): Promise<void> {
  if (!rows || rows.length === 0) return;
  const client = getSupabaseClient();
  const chunkSize = options?.chunkSize ?? 100;
  const onConflict = options?.onConflict ?? 'id';

  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error } = await client.from(table).upsert(chunk, { onConflict });
    if (error) {
      throw error;
    }
  }
}

export interface SupabaseTableCheckResult {
  table: KpiSupabaseTableName;
  exists: boolean;
  rowCount: number;
  error?: string;
}

export interface SupabaseConnectionCheckResult {
  configured: boolean;
  connected: boolean;
  hostPreview: string | null;
  tables: SupabaseTableCheckResult[];
  missingTables: KpiSupabaseTableName[];
  errorMessage?: string;
}

/**
 * Kiểm tra trạng thái kết nối Supabase và sự tồn tại của 16 bảng phân hệ KPI.
 */
export async function testSupabaseKpiConnection(): Promise<SupabaseConnectionCheckResult> {
  const cfg = getSupabaseConfig();
  if (!cfg.isConfigured || !supabase) {
    return {
      configured: false,
      connected: false,
      hostPreview: null,
      tables: [],
      missingTables: [],
      errorMessage:
        'Chưa thiết lập VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY trong Secrets / Environment Variables.',
    };
  }

  const allTables = Object.values(KPI_SUPABASE_TABLES);
  const results = await Promise.all(
    allTables.map(async (table): Promise<SupabaseTableCheckResult> => {
      try {
        const { count, error } = await supabase
          .from(table)
          .select('id', { count: 'exact', head: true });
        if (error) {
          return {
            table,
            exists: !isSupabaseMissingTableError(error),
            rowCount: 0,
            error: error.message,
          };
        }
        return {
          table,
          exists: true,
          rowCount: count ?? 0,
        };
      } catch (err: any) {
        return {
          table,
          exists: false,
          rowCount: 0,
          error: err?.message || 'Lỗi kết nối',
        };
      }
    })
  );

  const missingTables = results.filter((r) => !r.exists).map((r) => r.table);
  const anyHardNetworkError = results.find(
    (r) => r.error && !isSupabaseMissingTableError({ message: r.error })
  );
  const connected = missingTables.length === 0 && !anyHardNetworkError;

  return {
    configured: true,
    connected,
    hostPreview: cfg.hostPreview,
    tables: results,
    missingTables,
    errorMessage: anyHardNetworkError
      ? anyHardNetworkError.error
      : missingTables.length > 0
      ? `Thiếu ${missingTables.length}/${allTables.length} bảng KPI trên Supabase. Vui lòng chạy file supabase/kpi_migration.sql trong SQL Editor.`
      : undefined,
  };
}
