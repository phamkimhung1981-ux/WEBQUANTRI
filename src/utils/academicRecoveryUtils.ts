import { ClassInfo } from '../types/homeroom';
import {
  AcademicClassificationConfig,
  AcademicEmulationConfig,
  AcademicMovementBonusRecord,
  ClassAcademicEmulationRecord
} from '../types/academicEmulation';
import {
  buildEmulationRecordId,
  computeEmulationRecord,
  getMonthForSchoolWeek,
  normalizeAcademicYear
} from '../services/academicEmulationService';

export interface AcademicBackupPayload {
  schemaVersion: 1;
  exportedAt: string;
  schoolYear: string;
  records: ClassAcademicEmulationRecord[];
  movementBonuses: AcademicMovementBonusRecord[];
  config?: AcademicEmulationConfig;
  classificationConfig?: AcademicClassificationConfig;
}

export interface ParsedRecoveryItem {
  record: ClassAcademicEmulationRecord;
  sourceLabel: string;
  matchedClassName: string;
  status: 'new' | 'identical' | 'conflict';
  existingScore?: number;
}

export interface ParsedRecoveryResult {
  kind: 'json_backup' | 'word_weekly' | 'word_monthly' | 'unknown';
  detectedWeekNumber: number | null;
  detectedMonthNumber: number | null;
  records: ClassAcademicEmulationRecord[];
  movementBonuses: AcademicMovementBonusRecord[];
  warnings: string[];
}

function normalizeClassToken(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/^lớp\s*/i, '')
    .replace(/\s+/g, '');
}

function parseIntCell(raw: string): number {
  const cleaned = String(raw || '').replace(/[^\d-]/g, '');
  const n = parseInt(cleaned, 10);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function parseFloatCell(raw: string): number | null {
  const cleaned = String(raw || '')
    .replace(/đ/gi, '')
    .replace(/,/g, '.')
    .replace(/[^0-9.-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses either a JSON backup exported by THPT Son Luong OR an HTML-based Word (.doc/.html)
 * table previously exported from AcademicTracking (weekly or monthly) or CombinedEmulation.
 * Purely read-only parser — never modifies Firestore or local state.
 */
export function parseBackupFileContent(
  rawText: string,
  classes: ClassInfo[],
  schoolYear: string,
  fallbackWeekNumber: number,
  config: AcademicEmulationConfig,
  classificationConfig?: AcademicClassificationConfig | null
): ParsedRecoveryResult {
  const normYear = normalizeAcademicYear(schoolYear);
  const warnings: string[] = [];
  const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trim();

  if (!trimmed) {
    return {
      kind: 'unknown',
      detectedWeekNumber: null,
      detectedMonthNumber: null,
      records: [],
      movementBonuses: [],
      warnings: ['Tệp tải lên rỗng hoặc không đọc được nội dung văn bản.']
    };
  }

  // 1. Try JSON backup first
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const rawRecords: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.records)
          ? parsed.records
          : [];
      const rawMovements: any[] = Array.isArray(parsed?.movementBonuses)
        ? parsed.movementBonuses
        : [];

      const validRecords: ClassAcademicEmulationRecord[] = [];
      for (const item of rawRecords) {
        if (!item || typeof item !== 'object') continue;
        const matchedCls =
          classes.find(c => c.id === item.classId) ||
          classes.find(
            c => normalizeClassToken(c.name) === normalizeClassToken(item.className || '')
          );
        if (!matchedCls) {
          warnings.push(`Bỏ qua dòng không khớp lớp trong danh mục: ${item.className || item.classId || 'N/A'}`);
          continue;
        }
        const wk = Number(item.weekNumber) || fallbackWeekNumber;
        const computed = computeEmulationRecord(
          {
            ...item,
            id: buildEmulationRecordId(normYear, wk, matchedCls.id),
            schoolYear: normYear,
            weekNumber: wk,
            classId: matchedCls.id,
            className: matchedCls.name
          },
          config,
          undefined,
          {
            preserveUpdatedAt: true,
            classificationConfig
          }
        );
        validRecords.push(computed);
      }

      const validMovements: AcademicMovementBonusRecord[] = rawMovements.filter(
        m => m && typeof m === 'object' && m.activityName && Number(m.points) > 0
      );

      return {
        kind: 'json_backup',
        detectedWeekNumber: null,
        detectedMonthNumber: null,
        records: validRecords,
        movementBonuses: validMovements,
        warnings
      };
    } catch {
      // Fall through to HTML/Word parser
    }
  }

  // 2. Parse HTML-based Word (.doc / .html) export
  if (typeof DOMParser !== 'undefined' && (trimmed.includes('<table') || trimmed.includes('<tr'))) {
    try {
      const doc = new DOMParser().parseFromString(trimmed, 'text/html');
      const fullText = (doc.body?.textContent || '').replace(/\s+/g, ' ');
      const weekMatch = fullText.match(/TUẦN\s+(\d+)/i);
      const monthMatch = fullText.match(/THÁNG\s+(\d+)/i);
      const detectedWeek = weekMatch ? Number(weekMatch[1]) : null;
      const detectedMonth = monthMatch ? Number(monthMatch[1]) : null;

      const tables = Array.from(doc.querySelectorAll('table'));
      if (tables.length === 0) {
        return {
          kind: 'unknown',
          detectedWeekNumber: detectedWeek,
          detectedMonthNumber: detectedMonth,
          records: [],
          movementBonuses: [],
          warnings: ['Không tìm thấy bảng dữ liệu HTML trong file Word này.']
        };
      }

      // Inspect primary table headers
      const primaryTable = tables[0];
      const headerText = Array.from(primaryTable.querySelectorAll('thead th, tr:first-child th, tr:first-child td'))
        .map(el => (el.textContent || '').trim().toLowerCase())
        .join(' | ');

      const classByToken = new Map<string, ClassInfo>();
      classes.forEach(c => {
        classByToken.set(normalizeClassToken(c.name), c);
      });

      // Case A: AcademicTracking Weekly Export (has "giờ học", "tốt", "khá", "ngày học tốt" or 17 columns)
      const rows = Array.from(primaryTable.querySelectorAll('tbody tr'));
      const firstBodyCells = rows[0] ? Array.from(rows[0].querySelectorAll('td, th')) : [];

      if (headerText.includes('ngày học tốt') || firstBodyCells.length >= 15) {
        const targetWeek = detectedWeek || fallbackWeekNumber;
        const parsedRecords: ClassAcademicEmulationRecord[] = [];

        for (const tr of rows) {
          const cells = Array.from(tr.querySelectorAll('td')).map(td => (td.textContent || '').trim());
          if (cells.length < 15) continue;
          const cls = classByToken.get(normalizeClassToken(cells[1]));
          if (!cls) continue;

          // Columns in handleExportEmulationWord:
          // 0:STT, 1:Lớp, 2:Tốt, 3:Khá, 4:TB, 5:Yếu, 6:Ngày tốt, 7:Tuần tốt,
          // 8:Điểm tốt, 9:Điểm kém, 10:Mất trật tự, 11:Phong trào,
          // 12:Điểm cộng, 13:Điểm trừ, 14:Tổng điểm, 15:Xếp loại, 16:Thứ hạng
          const rec = computeEmulationRecord(
            {
              id: buildEmulationRecordId(normYear, targetWeek, cls.id),
              schoolYear: normYear,
              weekNumber: targetWeek,
              monthNumber: detectedMonth || undefined,
              classId: cls.id,
              className: cls.name,
              goodLessons: parseIntCell(cells[2]),
              fairLessons: parseIntCell(cells[3]),
              avgLessons: parseIntCell(cells[4]),
              weakLessons: parseIntCell(cells[5]),
              goodDays: parseIntCell(cells[6]),
              goodWeeks: parseIntCell(cells[7]),
              goodMarks: parseIntCell(cells[8]),
              badMarks: parseIntCell(cells[9]),
              disorderlyStudents: parseIntCell(cells[10]),
              movementBonusPoints: parseIntCell(cells[11]),
              updatedAt: new Date().toISOString(),
              updatedByName: 'Khôi phục từ file Word'
            },
            config,
            undefined,
            {
              preserveUpdatedAt: true,
              classificationConfig
            }
          );
          parsedRecords.push(rec);
        }

        return {
          kind: 'word_weekly',
          detectedWeekNumber: targetWeek,
          detectedMonthNumber: detectedMonth,
          records: parsedRecords,
          movementBonuses: [],
          warnings:
            parsedRecords.length === 0
              ? ['Không trích xuất được dòng lớp hợp lệ từ bảng Word tuần.']
              : []
        };
      }

      // Case B: AcademicTracking Monthly Word Export (has columns Tuần X, Tuần Y, ...)
      const thTexts = Array.from(primaryTable.querySelectorAll('thead th')).map(th =>
        (th.textContent || '').trim()
      );
      const weekColIndices: { colIdx: number; weekNumber: number }[] = [];
      thTexts.forEach((h, idx) => {
        const m = h.match(/^Tuần\s+(\d+)/i);
        if (m) {
          weekColIndices.push({ colIdx: idx, weekNumber: Number(m[1]) });
        }
      });

      if (weekColIndices.length > 0) {
        const parsedRecords: ClassAcademicEmulationRecord[] = [];
        for (const tr of rows) {
          const cells = Array.from(tr.querySelectorAll('td')).map(td => (td.textContent || '').trim());
          if (cells.length < 4) continue;
          const cls = classByToken.get(normalizeClassToken(cells[1]));
          if (!cls) continue;

          for (const wc of weekColIndices) {
            const rawVal = cells[wc.colIdx] ?? '';
            if (!rawVal || rawVal === '--' || rawVal === '—') continue;
            const score = parseFloatCell(rawVal);
            if (score === null) continue;

            // Preserve exact total score cleanly by mapping positive as movement/bonusPoints when detail columns aren't in monthly summary
            const isPositive = score >= 0;
            parsedRecords.push({
              id: buildEmulationRecordId(normYear, wc.weekNumber, cls.id),
              schoolYear: normYear,
              weekNumber: wc.weekNumber,
              monthNumber: detectedMonth || undefined,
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
              bonusPoints: isPositive ? score : 0,
              deductionPoints: isPositive ? 0 : Math.abs(score),
              totalScore: score,
              updatedAt: new Date().toISOString(),
              updatedByName: 'Khôi phục tổng điểm từ bảng Word tháng'
            });
          }
        }

        if (parsedRecords.length > 0) {
          warnings.push(
            'Lưu ý: File Word Tháng chỉ lưu tổng điểm từng tuần (không có chi tiết số giờ Tốt/Khá/Điểm 8-10). Hệ thống giữ nguyên đúng cột Tổng điểm đạt được.'
          );
        }

        return {
          kind: 'word_monthly',
          detectedWeekNumber: null,
          detectedMonthNumber: detectedMonth,
          records: parsedRecords,
          movementBonuses: [],
          warnings
        };
      }

      // Case C: CombinedEmulation Word Export (contains "Điểm học tập" column)
      const academicColIdx = thTexts.findIndex(h => h.toLowerCase().includes('điểm học tập'));
      if (academicColIdx >= 0) {
        const targetWeek = detectedWeek || fallbackWeekNumber;
        if (!detectedWeek) {
          warnings.push(
            `File Word tổng hợp tháng không ghi số tuần cụ thể. Nếu đây là file Tháng ${detectedMonth || ''}, không thể tự chia ngược ra từng tuần — hãy chọn file Word của module Theo dõi học tập hoặc file JSON sao lưu.`
          );
          return {
            kind: 'word_monthly',
            detectedWeekNumber: null,
            detectedMonthNumber: detectedMonth,
            records: [],
            movementBonuses: [],
            warnings
          };
        }

        const parsedRecords: ClassAcademicEmulationRecord[] = [];
        for (const tr of rows) {
          const cells = Array.from(tr.querySelectorAll('td')).map(td => (td.textContent || '').trim());
          const cls = classByToken.get(normalizeClassToken(cells[1] || ''));
          if (!cls) continue;
          const score = parseFloatCell(cells[academicColIdx] || '');
          if (score === null) continue;
          const isPositive = score >= 0;
          parsedRecords.push({
            id: buildEmulationRecordId(normYear, targetWeek, cls.id),
            schoolYear: normYear,
            weekNumber: targetWeek,
            monthNumber: getMonthForSchoolWeek(targetWeek, normYear),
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
            bonusPoints: isPositive ? score : 0,
            deductionPoints: isPositive ? 0 : Math.abs(score),
            totalScore: score,
            updatedAt: new Date().toISOString(),
            updatedByName: 'Khôi phục tổng điểm từ file Word tổng hợp'
          });
        }

        return {
          kind: 'word_weekly',
          detectedWeekNumber: targetWeek,
          detectedMonthNumber: detectedMonth,
          records: parsedRecords,
          movementBonuses: [],
          warnings
        };
      }
    } catch (err) {
      return {
        kind: 'unknown',
        detectedWeekNumber: null,
        detectedMonthNumber: null,
        records: [],
        movementBonuses: [],
        warnings: [`Không thể phân tích bảng trong file Word: ${(err as Error)?.message || 'Lỗi định dạng'}`]
      };
    }
  }

  return {
    kind: 'unknown',
    detectedWeekNumber: null,
    detectedMonthNumber: null,
    records: [],
    movementBonuses: [],
    warnings: [
      'Định dạng tệp chưa được hỗ trợ trực tiếp. Vui lòng chọn tệp JSON sao lưu hoặc tệp Word (.doc/.html) xuất từ hệ thống (nếu là file .docx nhị phân, hãy mở bằng Word và Lưu thành Web Page .html hoặc Sao chép bảng).'
    ]
  };
}
