import * as XLSX from 'xlsx';
import {
  Document,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  AlignmentType,
  BorderStyle,
  ShadingType
} from 'docx';
import {
  MonthlyCombinedRow,
  MonthlyEmulationBonus,
  MonthlyEmulationBonusLog,
  MonthlyEmulationLock,
  PeriodCombinedRow,
  SCHOOL_YEAR_MONTHS,
  SEMESTER_1_MONTHS,
  SEMESTER_2_MONTHS,
  WeeklyCombinedRow,
  WeeklyCombinedStats,
  WeeklyDisplayRange
} from '../types/combinedEmulation';
import { ClassInfo } from '../types/homeroom';
import { formatScoreDisplay, roundScore2 } from '../services/combinedEmulationService';

function formatDateTimeShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function exportMonthlyCombinedToExcel(
  rows: MonthlyCombinedRow[],
  monthNumber: number,
  schoolYear: string,
  lockInfo?: MonthlyEmulationLock | null,
  classificationRuleSummary?: string
) {
  const wb = XLSX.utils.book_new();

  const headerRows: (string | number)[][] = [
    ['TRƯỜNG THPT SƠN LƯƠNG'],
    [`KẾT QUẢ XẾP LOẠI THI ĐUA TỔNG HỢP CÁC LỚP – THÁNG ${monthNumber} (NĂM HỌC ${schoolYear})`],
    [
      `Công thức: Tổng điểm tháng = (Điểm nền nếp + Điểm học tập) / 2 + Điểm thưởng cuối tháng • Trạng thái: ${
        lockInfo?.isLocked ? 'Đã khóa tháng' : 'Đang mở'
      }`
    ],
    ...(classificationRuleSummary ? [[`Ngưỡng xếp loại áp dụng: ${classificationRuleSummary}`]] : []),
    [],
    [
      'STT',
      'Lớp',
      'Điểm nền nếp',
      'Điểm học tập',
      'Điểm bình quân',
      'Điểm thưởng',
      'Tổng điểm tháng',
      'Thứ hạng',
      'Xếp loại',
      'Lý do thưởng',
      'Ghi chú',
      'Người nhập điểm thưởng',
      'Thời gian cập nhật'
    ]
  ];

  const dataRows = rows.map((r, idx) => [
    idx + 1,
    r.className,
    r.disciplineScore,
    r.academicScore,
    r.averageBaseScore,
    r.bonusPoints,
    r.totalMonthScore,
    r.rank,
    r.classification,
    r.bonusRecord?.reason || '',
    r.bonusRecord?.note || '',
    r.bonusRecord?.enteredByName || '',
    r.bonusRecord?.updatedAt ? formatDateTimeShort(r.bonusRecord.updatedAt) : ''
  ]);

  const ws = XLSX.utils.aoa_to_sheet([...headerRows, ...dataRows]);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 10 },
    { wch: 15 },
    { wch: 15 },
    { wch: 16 },
    { wch: 14 },
    { wch: 16 },
    { wch: 10 },
    { wch: 14 },
    { wch: 28 },
    { wch: 28 },
    { wch: 22 },
    { wch: 18 }
  ];

  XLSX.utils.book_append_sheet(wb, ws, `ThiDua_Thang_${monthNumber}`);
  XLSX.writeFile(
    wb,
    `Ket_qua_thi_dua_tong_hop_Thang_${monthNumber}_${schoolYear.replace(/[^0-9]/g, '_')}.xlsx`
  );
}

export function exportPeriodCombinedToExcel(
  rows: PeriodCombinedRow[],
  periodTitle: string,
  includedMonths: number[],
  schoolYear: string,
  classificationRuleSummary?: string
) {
  const wb = XLSX.utils.book_new();

  const headerRows: (string | number)[][] = [
    ['TRƯỜNG THPT SƠN LƯƠNG'],
    [`KẾT QUẢ XẾP LOẠI THI ĐUA TỔNG HỢP CÁC LỚP – ${periodTitle.toUpperCase()} (NĂM HỌC ${schoolYear})`],
    [
      `Các tháng tính trong kỳ: ${includedMonths.map(m => `Tháng ${m}`).join(', ')} • Điểm thưởng tháng chỉ tính 1 lần theo từng tháng, không tính trùng.`
    ],
    ...(classificationRuleSummary ? [[`Ngưỡng xếp loại áp dụng: ${classificationRuleSummary}`]] : []),
    [],
    [
      'STT',
      'Lớp',
      'Điểm nền nếp (TB)',
      'Điểm học tập (TB)',
      'Điểm bình quân',
      'Tổng điểm thưởng kỳ',
      'TB điểm thưởng/tháng',
      'Tổng điểm kỳ',
      'Thứ hạng',
      'Xếp loại'
    ]
  ];

  const dataRows = rows.map((r, idx) => [
    idx + 1,
    r.className,
    r.avgDisciplineScore,
    r.avgAcademicScore,
    r.avgBaseScore,
    r.totalBonusPoints,
    r.avgBonusPointsPerMonth,
    r.totalPeriodScore,
    r.rank,
    r.classification
  ]);

  const ws1 = XLSX.utils.aoa_to_sheet([...headerRows, ...dataRows]);
  ws1['!cols'] = [
    { wch: 6 },
    { wch: 10 },
    { wch: 18 },
    { wch: 18 },
    { wch: 16 },
    { wch: 20 },
    { wch: 20 },
    { wch: 16 },
    { wch: 10 },
    { wch: 14 }
  ];
  XLSX.utils.book_append_sheet(wb, ws1, 'Tong_Hop_Ky');

  // Sheet 2: Chi tiết điểm từng tháng trong kỳ
  const detailHeader = [
    'Lớp',
    ...includedMonths.flatMap(m => [`T${m} - Nền nếp`, `T${m} - Học tập`, `T${m} - Thưởng`, `T${m} - Tổng`])
  ];
  const detailRows = rows.map(r => {
    const byMonth = new Map(r.monthlyDetails.map(d => [d.monthNumber, d]));
    return [
      r.className,
      ...includedMonths.flatMap<(string | number)>(m => {
        const d = byMonth.get(m);
        return d
          ? [d.disciplineScore, d.academicScore, d.bonusPoints, d.totalMonthScore]
          : ['', '', '', ''];
      })
    ];
  });
  const ws2 = XLSX.utils.aoa_to_sheet([detailHeader, ...detailRows]);
  XLSX.utils.book_append_sheet(wb, ws2, 'Chi_Tiet_Thang');

  XLSX.writeFile(
    wb,
    `Ket_qua_thi_dua_${periodTitle.replace(/\s+/g, '_')}_${schoolYear.replace(/[^0-9]/g, '_')}.xlsx`
  );
}

export async function exportPeriodCombinedToWord(
  rows: PeriodCombinedRow[],
  periodTitle: string,
  includedMonths: number[],
  schoolYear: string,
  signerName: string = 'BAN GIÁM HIỆU',
  classificationRuleSummary?: string
) {
  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    bottom: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    left: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    right: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' }
  };

  const makeHeaderCell = (text: string) =>
    new TableCell({
      borders: cellBorders,
      shading: { fill: 'EFF6FF', type: ShadingType.CLEAR },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [new TextRun({ text, bold: true, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const makeDataCell = (
    text: string,
    align: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.CENTER,
    bold = false
  ) =>
    new TableCell({
      borders: cellBorders,
      children: [
        new Paragraph({
          alignment: align,
          children: [new TextRun({ text, bold, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const headers = [
    'STT',
    'Lớp',
    'Nền nếp (TB)',
    'Học tập (TB)',
    'Bình quân',
    'Tổng thưởng kỳ',
    'Tổng điểm kỳ',
    'Thứ hạng',
    'Xếp loại'
  ];

  const tableRows: TableRow[] = [
    new TableRow({
      tableHeader: true,
      children: headers.map(h => makeHeaderCell(h))
    }),
    ...rows.map(
      (r, idx) =>
        new TableRow({
          children: [
            makeDataCell(String(idx + 1)),
            makeDataCell(r.className, AlignmentType.CENTER, true),
            makeDataCell(formatScoreDisplay(r.avgDisciplineScore)),
            makeDataCell(formatScoreDisplay(r.avgAcademicScore)),
            makeDataCell(formatScoreDisplay(r.avgBaseScore)),
            makeDataCell(
              r.totalBonusPoints > 0
                ? `+${formatScoreDisplay(r.totalBonusPoints)}`
                : formatScoreDisplay(r.totalBonusPoints)
            ),
            makeDataCell(formatScoreDisplay(r.totalPeriodScore), AlignmentType.CENTER, true),
            makeDataCell(String(r.rank), AlignmentType.CENTER, true),
            makeDataCell(r.classification, AlignmentType.CENTER, true)
          ]
        })
    )
  ];

  const docObj = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({
                text: 'TRƯỜNG THPT SƠN LƯƠNG',
                bold: true,
                size: 24,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 80 },
            children: [
              new TextRun({
                text: `KẾT QUẢ XẾP LOẠI THI ĐUA TỔNG HỢP CÁC LỚP – ${periodTitle.toUpperCase()}`,
                bold: true,
                size: 26,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: classificationRuleSummary ? 80 : 200 },
            children: [
              new TextRun({
                text: `Năm học ${schoolYear} • Các tháng tính trong kỳ: ${includedMonths.map(m => `Tháng ${m}`).join(', ')}`,
                italics: true,
                size: 20,
                font: 'Times New Roman'
              })
            ]
          }),
          ...(classificationRuleSummary
            ? [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { after: 200 },
                  children: [
                    new TextRun({
                      text: `Ngưỡng xếp loại: ${classificationRuleSummary}`,
                      italics: true,
                      size: 19,
                      font: 'Times New Roman'
                    })
                  ]
                })
              ]
            : []),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: tableRows
          }),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 360 },
            children: [
              new TextRun({
                text: `Xác nhận của ${signerName}`,
                bold: true,
                size: 21,
                font: 'Times New Roman'
              })
            ]
          })
        ]
      }
    ]
  });

  const blob = await Packer.toBlob(docObj);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Ket_qua_thi_dua_${periodTitle.replace(/\s+/g, '_')}_${schoolYear.replace(/[^0-9]/g, '_')}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportBonusHistoryToExcel(
  classes: ClassInfo[],
  bonuses: MonthlyEmulationBonus[],
  logs: MonthlyEmulationBonusLog[],
  schoolYear: string
) {
  const wb = XLSX.utils.book_new();

  // Sheet 1: Ma trận điểm thưởng theo tháng của từng lớp
  const matrixHeader = [
    'STT',
    'Lớp',
    ...SEMESTER_1_MONTHS.map(m => `Tháng ${m}`),
    'Tổng thưởng HK1',
    ...SEMESTER_2_MONTHS.map(m => `Tháng ${m}`),
    'Tổng thưởng HK2',
    'Tổng thưởng Cả năm'
  ];

  const bonusLookup = new Map<string, MonthlyEmulationBonus>();
  bonuses.forEach(b => {
    bonusLookup.set(`${b.classId}_${b.monthNumber}`, b);
  });

  const sortedClasses = [...classes].sort((a, b) =>
    a.name.localeCompare(b.name, 'vi', { numeric: true })
  );

  const matrixRows = sortedClasses.map((cls, idx) => {
    const hk1Vals = SEMESTER_1_MONTHS.map(m => bonusLookup.get(`${cls.id}_${m}`)?.bonusPoints || 0);
    const hk2Vals = SEMESTER_2_MONTHS.map(m => bonusLookup.get(`${cls.id}_${m}`)?.bonusPoints || 0);
    const hk1Sum = roundScore2(hk1Vals.reduce((s, v) => s + v, 0));
    const hk2Sum = roundScore2(hk2Vals.reduce((s, v) => s + v, 0));
    const yearSum = roundScore2(hk1Sum + hk2Sum);
    return [idx + 1, cls.name, ...hk1Vals, hk1Sum, ...hk2Vals, hk2Sum, yearSum];
  });

  const wsMatrix = XLSX.utils.aoa_to_sheet([
    [`LỊCH SỬ ĐIỂM THƯỞNG CUỐI THÁNG CÁC LỚP – NĂM HỌC ${schoolYear}`],
    [],
    matrixHeader,
    ...matrixRows
  ]);
  XLSX.utils.book_append_sheet(wb, wsMatrix, 'Ma_Tran_Diem_Thuong');

  // Sheet 2: Nhật ký chi tiết
  const logHeader = [
    'Thời gian',
    'Tháng',
    'Lớp',
    'Thao tác',
    'Điểm cũ',
    'Điểm mới',
    'Lý do thưởng / Mở khóa',
    'Ghi chú',
    'Người thực hiện'
  ];
  const actionLabel: Record<string, string> = {
    SET_BONUS: 'Nhập điểm thưởng',
    UPDATE_BONUS: 'Điều chỉnh điểm thưởng',
    CLEAR_BONUS: 'Xóa điểm thưởng',
    LOCK_MONTH: 'Khóa kết quả tháng',
    UNLOCK_MONTH: 'Mở khóa tháng (Quản trị)',
    RECLASSIFY_LOCKED_MONTH: 'Áp dụng ngưỡng xếp loại cho tháng đã chốt'
  };
  const logRows = logs.map(l => [
    formatDateTimeShort(l.timestamp),
    `Tháng ${l.monthNumber}`,
    l.className || 'Toàn trường',
    actionLabel[l.action] || l.action,
    l.previousBonusPoints ?? '',
    l.newBonusPoints ?? '',
    l.reason || '',
    l.note || '',
    l.performedByName
  ]);

  const wsLogs = XLSX.utils.aoa_to_sheet([logHeader, ...logRows]);
  wsLogs['!cols'] = [
    { wch: 18 },
    { wch: 10 },
    { wch: 12 },
    { wch: 24 },
    { wch: 10 },
    { wch: 10 },
    { wch: 30 },
    { wch: 28 },
    { wch: 22 }
  ];
  XLSX.utils.book_append_sheet(wb, wsLogs, 'Nhat_Ky_Diem_Thuong');

  XLSX.writeFile(
    wb,
    `Lich_su_diem_thuong_thi_dua_${schoolYear.replace(/[^0-9]/g, '_')}.xlsx`
  );
}

export async function exportMonthlyCombinedToWord(
  rows: MonthlyCombinedRow[],
  monthNumber: number,
  schoolYear: string,
  signerName: string = 'BAN GIÁM HIỆU',
  classificationRuleSummary?: string
) {
  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    bottom: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    left: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    right: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' }
  };

  const makeHeaderCell = (text: string) =>
    new TableCell({
      borders: cellBorders,
      shading: { fill: 'EFF6FF', type: ShadingType.CLEAR },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [new TextRun({ text, bold: true, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const makeDataCell = (text: string, align: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.CENTER, bold = false) =>
    new TableCell({
      borders: cellBorders,
      children: [
        new Paragraph({
          alignment: align,
          children: [new TextRun({ text, bold, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const headers = [
    'STT',
    'Lớp',
    'Điểm nền nếp',
    'Điểm học tập',
    'Điểm bình quân',
    'Điểm thưởng',
    'Tổng điểm tháng',
    'Thứ hạng',
    'Xếp loại'
  ];

  const tableRows: TableRow[] = [
    new TableRow({
      tableHeader: true,
      children: headers.map(h => makeHeaderCell(h))
    }),
    ...rows.map(
      (r, idx) =>
        new TableRow({
          children: [
            makeDataCell(String(idx + 1)),
            makeDataCell(r.className, AlignmentType.CENTER, true),
            makeDataCell(formatScoreDisplay(r.disciplineScore)),
            makeDataCell(formatScoreDisplay(r.academicScore)),
            makeDataCell(formatScoreDisplay(r.averageBaseScore)),
            makeDataCell(
              r.bonusPoints > 0
                ? `+${formatScoreDisplay(r.bonusPoints)}`
                : formatScoreDisplay(r.bonusPoints)
            ),
            makeDataCell(formatScoreDisplay(r.totalMonthScore), AlignmentType.CENTER, true),
            makeDataCell(String(r.rank), AlignmentType.CENTER, true),
            makeDataCell(r.classification, AlignmentType.CENTER, true)
          ]
        })
    )
  ];

  const docObj = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({
                text: 'TRƯỜNG THPT SƠN LƯƠNG',
                bold: true,
                size: 24,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 80 },
            children: [
              new TextRun({
                text: `KẾT QUẢ XẾP LOẠI THI ĐUA TỔNG HỢP CÁC LỚP – THÁNG ${monthNumber}`,
                bold: true,
                size: 26,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: classificationRuleSummary ? 80 : 200 },
            children: [
              new TextRun({
                text: `Năm học ${schoolYear} • Công thức: Tổng điểm tháng = (Điểm nền nếp + Điểm học tập) / 2 + Điểm thưởng cuối tháng`,
                italics: true,
                size: 20,
                font: 'Times New Roman'
              })
            ]
          }),
          ...(classificationRuleSummary
            ? [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { after: 200 },
                  children: [
                    new TextRun({
                      text: `Ngưỡng xếp loại: ${classificationRuleSummary}`,
                      italics: true,
                      size: 19,
                      font: 'Times New Roman'
                    })
                  ]
                })
              ]
            : []),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: tableRows
          }),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 360 },
            children: [
              new TextRun({
                text: `Xác nhận của ${signerName}`,
                bold: true,
                size: 21,
                font: 'Times New Roman'
              })
            ]
          })
        ]
      }
    ]
  });

  const blob = await Packer.toBlob(docObj);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Ket_qua_thi_dua_tong_hop_Thang_${monthNumber}_${schoolYear.replace(/[^0-9]/g, '_')}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}

function formatCurrentExportDate(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} (${pad(now.getHours())}:${pad(now.getMinutes())})`;
}

function getWeeklyStatusLabel(row: WeeklyCombinedRow): string {
  if (row.dataStatus === 'complete') return 'Đủ dữ liệu';
  if (row.dataStatus === 'missing_academic') return 'Chưa có điểm học tập';
  if (row.dataStatus === 'missing_discipline') return 'Chưa có điểm nền nếp';
  return 'Chưa có dữ liệu';
}

function getWeeklyMissingClassificationText(row: WeeklyCombinedRow): string {
  if (row.dataStatus === 'missing_academic') return 'Thiếu học tập';
  if (row.dataStatus === 'missing_discipline') return 'Thiếu nền nếp';
  return 'Chưa có dữ liệu';
}

export function exportWeeklyCombinedToExcel(
  rows: WeeklyCombinedRow[],
  weekRange: WeeklyDisplayRange,
  schoolYear: string,
  stats?: WeeklyCombinedStats,
  classificationRuleSummary?: string
) {
  const wb = XLSX.utils.book_new();
  const exportedAt = formatCurrentExportDate();

  const headerRows: (string | number)[][] = [
    ['TRƯỜNG THPT SƠN LƯƠNG'],
    [`BẢNG TỔNG HỢP KẾT QUẢ THI ĐUA CÁC LỚP – ${weekRange.weekLabel.toUpperCase()} (NĂM HỌC ${schoolYear})`],
    [`Thời gian áp dụng: ${weekRange.fullRangeText}`],
    [
      `Công thức: Điểm tổng hợp tuần = (Điểm nền nếp tuần + Điểm học tập tuần) / 2 (Tỷ trọng 50% – 50%, không cộng điểm thưởng cuối tháng)`
    ],
    ...(classificationRuleSummary ? [[`Ngưỡng xếp loại áp dụng: ${classificationRuleSummary}`]] : []),
    [
      `Ngày xuất báo cáo: ${exportedAt}${
        stats
          ? ` • Đã có đủ dữ liệu: ${stats.completeCount}/${stats.totalClasses} lớp • Chưa có đủ dữ liệu: ${stats.missingCount} lớp`
          : ''
      }`
    ],
    [],
    [
      'STT',
      'Lớp',
      'GVCN',
      'Điểm nền nếp tuần',
      'Số lỗi vi phạm',
      'Điểm học tập tuần',
      'Điểm bình quân',
      'Thứ hạng',
      'Xếp loại',
      'Trạng thái dữ liệu'
    ]
  ];

  const dataRows = rows.map((r, idx) => [
    idx + 1,
    r.className,
    r.homeroomTeacherName || '',
    r.disciplineScore !== null ? r.disciplineScore : 'Chưa có dữ liệu',
    r.hasDisciplineData ? r.disciplineViolationCount : '—',
    r.academicScore !== null ? r.academicScore : 'Chưa có dữ liệu',
    r.averageScore !== null ? r.averageScore : 'Chưa đủ dữ liệu',
    r.rank !== null ? r.rank : '—',
    r.classification || getWeeklyMissingClassificationText(r),
    getWeeklyStatusLabel(r)
  ]);

  const ws = XLSX.utils.aoa_to_sheet([...headerRows, ...dataRows]);
  ws['!cols'] = [
    { wch: 6 },
    { wch: 10 },
    { wch: 24 },
    { wch: 18 },
    { wch: 15 },
    { wch: 18 },
    { wch: 16 },
    { wch: 11 },
    { wch: 16 },
    { wch: 24 }
  ];

  const safeWeekPad = String(weekRange.weekNumber).padStart(2, '0');
  XLSX.utils.book_append_sheet(wb, ws, `ThiDua_Tuan_${safeWeekPad}`);
  XLSX.writeFile(
    wb,
    `Ket_qua_thi_dua_Tuan_${safeWeekPad}_${schoolYear.replace(/[^0-9]/g, '_')}.xlsx`
  );
}

export async function exportWeeklyCombinedToWord(
  rows: WeeklyCombinedRow[],
  weekRange: WeeklyDisplayRange,
  schoolYear: string,
  signerName: string = 'BAN GIÁM HIỆU',
  classificationRuleSummary?: string
) {
  const exportedAt = formatCurrentExportDate();
  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    bottom: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    left: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' },
    right: { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' }
  };

  const makeHeaderCell = (text: string) =>
    new TableCell({
      borders: cellBorders,
      shading: { fill: 'EFF6FF', type: ShadingType.CLEAR },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          children: [new TextRun({ text, bold: true, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const makeDataCell = (
    text: string,
    align: (typeof AlignmentType)[keyof typeof AlignmentType] = AlignmentType.CENTER,
    bold = false,
    italics = false
  ) =>
    new TableCell({
      borders: cellBorders,
      children: [
        new Paragraph({
          alignment: align,
          children: [new TextRun({ text, bold, italics, size: 19, font: 'Times New Roman' })]
        })
      ]
    });

  const headers = [
    'STT',
    'Lớp',
    'Điểm nền nếp tuần',
    'Điểm học tập tuần',
    'Điểm bình quân',
    'Thứ hạng',
    'Xếp loại',
    'Ghi chú'
  ];

  const tableRows: TableRow[] = [
    new TableRow({
      tableHeader: true,
      children: headers.map(h => makeHeaderCell(h))
    }),
    ...rows.map(
      (r, idx) =>
        new TableRow({
          children: [
            makeDataCell(String(idx + 1)),
            makeDataCell(r.className, AlignmentType.CENTER, true),
            makeDataCell(
              r.disciplineScore !== null ? formatScoreDisplay(r.disciplineScore) : 'Chưa có dữ liệu',
              AlignmentType.CENTER,
              false,
              r.disciplineScore === null
            ),
            makeDataCell(
              r.academicScore !== null ? formatScoreDisplay(r.academicScore) : 'Chưa có dữ liệu',
              AlignmentType.CENTER,
              false,
              r.academicScore === null
            ),
            makeDataCell(
              r.averageScore !== null ? formatScoreDisplay(r.averageScore) : 'Chưa đủ dữ liệu',
              AlignmentType.CENTER,
              r.averageScore !== null,
              r.averageScore === null
            ),
            makeDataCell(
              r.rank !== null ? String(r.rank) : '—',
              AlignmentType.CENTER,
              r.rank !== null
            ),
            makeDataCell(
              r.classification || getWeeklyMissingClassificationText(r),
              AlignmentType.CENTER,
              Boolean(r.classification),
              !r.classification
            ),
            makeDataCell(
              r.hasCompleteData
                ? `${r.disciplineViolationCount} lỗi nền nếp`
                : getWeeklyStatusLabel(r),
              AlignmentType.LEFT,
              false,
              !r.hasCompleteData
            )
          ]
        })
    )
  ];

  const docObj = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({
                text: 'TRƯỜNG THPT SƠN LƯƠNG',
                bold: true,
                size: 24,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 60 },
            children: [
              new TextRun({
                text: `KẾT QUẢ TỔNG HỢP THI ĐUA CÁC LỚP – ${weekRange.weekLabel.toUpperCase()}`,
                bold: true,
                size: 26,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 60 },
            children: [
              new TextRun({
                text: `Năm học ${schoolYear} • Thời gian: ${weekRange.fullRangeText}`,
                bold: true,
                size: 21,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: classificationRuleSummary ? 70 : 180 },
            children: [
              new TextRun({
                text: `Công thức: Điểm tổng hợp tuần = (Điểm nền nếp tuần + Điểm học tập tuần) / 2 • Ngày xuất báo cáo: ${exportedAt}`,
                italics: true,
                size: 19,
                font: 'Times New Roman'
              })
            ]
          }),
          ...(classificationRuleSummary
            ? [
                new Paragraph({
                  alignment: AlignmentType.CENTER,
                  spacing: { after: 180 },
                  children: [
                    new TextRun({
                      text: `Ngưỡng xếp loại: ${classificationRuleSummary}`,
                      italics: true,
                      size: 19,
                      font: 'Times New Roman'
                    })
                  ]
                })
              ]
            : []),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: tableRows
          }),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 320, after: 60 },
            children: [
              new TextRun({
                text: `Ngày xuất báo cáo: ${exportedAt}`,
                italics: true,
                size: 19,
                font: 'Times New Roman'
              })
            ]
          }),
          new Paragraph({
            alignment: AlignmentType.RIGHT,
            spacing: { before: 80 },
            children: [
              new TextRun({
                text: `Xác nhận của ${signerName}`,
                bold: true,
                size: 21,
                font: 'Times New Roman'
              })
            ]
          })
        ]
      }
    ]
  });

  const safeWeekPad = String(weekRange.weekNumber).padStart(2, '0');
  const blob = await Packer.toBlob(docObj);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Ket_qua_thi_dua_Tuan_${safeWeekPad}_${schoolYear.replace(/[^0-9]/g, '_')}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}

export { SCHOOL_YEAR_MONTHS };
