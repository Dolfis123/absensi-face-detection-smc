/**
 * Daftar surat peringatan / panggilan yang sudah dibuat (PDF & Excel) — untuk arsip dan laporan.
 */
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import { DisciplineSettings, LETTER_TITLE } from './discipline';
import { fmtLongDate } from './pdfReport';

const INK = '#111827';
const MUTED = '#4b5563';
const RULE = '#9ca3af';
const HEAD = '#e5e7eb';

export interface LetterListRow {
  number: string;
  type: keyof typeof LETTER_TITLE;
  letterDate: string;
  employee: string;
  nik: string;
  alfaDates: string[];
  reportDate: string | null;
  reportTime: string | null;
  reportPlace: string | null;
  voided: boolean;
  voidReason: string | null;
  receivedAt: string | null;
  createdBy: string;
}

const short = (iso: string) => `${Number(iso.slice(8, 10))}/${Number(iso.slice(5, 7))}`;
const dates = (r: LetterListRow) => r.alfaDates.map(short).join(', ');
const report = (r: LetterListRow) => (r.reportDate ? `${fmtLongDate(r.reportDate)}${r.reportTime ? ` ${r.reportTime.replace(':', '.')}` : ''}${r.reportPlace ? ` · ${r.reportPlace}` : ''}` : '-');
const status = (r: LetterListRow) => (r.voided ? `Dibatalkan${r.voidReason ? `: ${r.voidReason}` : ''}` : 'Berlaku');
const received = (r: LetterListRow) => (r.receivedAt ? `Diterima ${r.receivedAt}` : 'Belum');
const periodText = (from: string, to: string) => (from === to ? fmtLongDate(from) : `${fmtLongDate(from)} – ${fmtLongDate(to)}`);

export function sendLetterListPdf(res: Response, rows: LetterListRow[], s: DisciplineSettings, from: string, to: string, printedBy: string, filename: string) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, info: { Title: `Daftar Surat Disiplin ${from} s.d. ${to}`, Author: s.companyName } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);
  const x = 28;
  const w = doc.page.width - 56;
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(s.companyName.toUpperCase(), x, 30, { width: w, align: 'center' });
  doc.fontSize(10.5).text('DAFTAR SURAT PERINGATAN & PANGGILAN', x, doc.y + 1, { width: w, align: 'center' });
  doc.fontSize(9).text(`Periode: ${periodText(from, to)}`, x, doc.y + 1, { width: w, align: 'center' });
  let y = doc.y + 8;

  // Jumlah per jenis (surat berlaku)
  const active = rows.filter((r) => !r.voided);
  const counts = (Object.keys(LETTER_TITLE) as (keyof typeof LETTER_TITLE)[]).map((t) => [LETTER_TITLE[t], active.filter((r) => r.type === t).length] as const).filter(([, n]) => n > 0);
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(
    `${active.length} surat berlaku${rows.length > active.length ? `, ${rows.length - active.length} dibatalkan` : ''}${counts.length ? ` · ${counts.map(([t, n]) => `${t}: ${n}`).join(' · ')}` : ''}`,
    x,
    y,
    { width: w, align: 'center' },
  );
  y = doc.y + 8;

  const cols: { label: string; w: number; align?: 'left' | 'center' }[] = [
    { label: 'No', w: 22, align: 'center' },
    { label: 'Nomor surat', w: 118 },
    { label: 'Jenis', w: 96 },
    { label: 'Tanggal surat', w: 72, align: 'center' },
    { label: 'Karyawan', w: 110 },
    { label: 'Tanggal mangkir', w: 110 },
    { label: 'Menghadap', w: 100 },
    { label: 'Status', w: 70 },
    { label: 'Tanda terima', w: 0 },
  ];
  cols[cols.length - 1].w = w - cols.reduce((a, c) => a + c.w, 0);
  const cell = (t: string, cx: number, cw: number, cy: number, h: number, o: { bold?: boolean; fill?: string; align?: 'left' | 'center'; color?: string } = {}) => {
    if (o.fill) doc.rect(cx, cy, cw, h).fill(o.fill);
    doc.rect(cx, cy, cw, h).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5).fillColor(o.color ?? INK);
    const th = doc.heightOfString(t, { width: cw - 6 });
    doc.text(t, cx + 3, cy + Math.max(2, (h - th) / 2), { width: cw - 6, align: o.align ?? 'left', height: h - 2 });
  };
  const header = () => {
    let cx = x;
    for (const c of cols) {
      cell(c.label, cx, c.w, y, 20, { bold: true, fill: HEAD, align: 'center' });
      cx += c.w;
    }
    y += 20;
  };
  header();
  if (!rows.length) {
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Belum ada surat pada periode ini.', x, y + 8, { width: w, align: 'center' });
  }
  rows.forEach((r, i) => {
    const vals = [String(i + 1), r.number, LETTER_TITLE[r.type], fmtLongDate(r.letterDate), `${r.employee}\n${r.nik}`, dates(r), report(r), status(r), received(r)];
    doc.font('Helvetica').fontSize(7.5);
    const h = Math.max(20, ...vals.map((v, ci) => doc.heightOfString(v, { width: cols[ci].w - 6 }) + 8));
    if (y + h > doc.page.height - 40) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = 30;
      header();
    }
    let cx = x;
    vals.forEach((v, ci) => {
      cell(v, cx, cols[ci].w, y, h, { align: cols[ci].align, color: ci === 7 && r.voided ? '#b91c1c' : INK });
      cx += cols[ci].w;
    });
    y += h;
  });

  const bottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(`Disusun dari SMC-FaceAttend · dicetak oleh ${printedBy}`, x, doc.page.height - 20, { width: w, align: 'center', lineBreak: false });
  doc.page.margins.bottom = bottom;
  doc.end();
}

export async function sendLetterListXlsx(res: Response, rows: LetterListRow[], s: DisciplineSettings, from: string, to: string, filename: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = s.companyName;
  const ws = wb.addWorksheet('Daftar Surat', { pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  const headers: [string, number][] = [
    ['No', 5],
    ['Nomor surat', 28],
    ['Jenis', 24],
    ['Tanggal surat', 16],
    ['Karyawan', 28],
    ['NIK', 20],
    ['Tanggal mangkir', 30],
    ['Menghadap', 30],
    ['Status', 14],
    ['Alasan dibatalkan', 28],
    ['Tanda terima petugas', 22],
    ['Dibuat oleh', 22],
  ];
  headers.forEach(([, wd], i) => (ws.getColumn(i + 1).width = wd));
  const t = ws.addRow([`${s.companyName.toUpperCase()} — DAFTAR SURAT PERINGATAN & PANGGILAN`]);
  ws.mergeCells(t.number, 1, t.number, headers.length);
  t.getCell(1).font = { bold: true, size: 12 };
  const p = ws.addRow([`Periode: ${periodText(from, to)}`]);
  ws.mergeCells(p.number, 1, p.number, headers.length);
  ws.addRow([]);
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as ExcelJS.Borders;
  const h = ws.addRow(headers.map(([l]) => l));
  h.eachCell((c) => {
    c.font = { bold: true, size: 9 };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
    c.border = border;
  });
  rows.forEach((r, i) => {
    const row = ws.addRow([
      i + 1,
      r.number,
      LETTER_TITLE[r.type],
      fmtLongDate(r.letterDate),
      r.employee,
      r.nik,
      dates(r),
      report(r),
      r.voided ? 'Dibatalkan' : 'Berlaku',
      r.voidReason ?? '',
      r.receivedAt ?? 'Belum',
      r.createdBy,
    ]);
    row.eachCell((c) => {
      c.border = border;
      c.alignment = { vertical: 'top', wrapText: true };
    });
    row.getCell(6).numFmt = '@';
  });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}
