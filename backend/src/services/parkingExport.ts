/**
 * Rekap Laporan Kendaraan (PDF & Excel) untuk rentang tanggal: ringkasan per hari (puncak keterisian,
 * total masuk/keluar dari laporan terakhir hari itu) dan rincian semua laporan.
 */
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { ParkingStatusReport } from '../models';
import type { OrgSettings } from './organization';
import { fmtLongDate } from './pdfReport';

const INK = '#111827';
const MUTED = '#4b5563';
const RULE = '#9ca3af';
const HEAD = '#e5e7eb';
const DAY = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const dayLabel = (iso: string) => `${DAY[new Date(`${iso}T00:00:00Z`).getUTCDay()]}, ${Number(iso.slice(8, 10))}/${Number(iso.slice(5, 7))}/${iso.slice(0, 4)}`;
const num = (n: number) => n.toLocaleString('id-ID');
const pct = (n: number, cap: number) => (cap ? Math.round((n / cap) * 100) : 0);

export interface ExportRow {
  r: ParkingStatusReport;
  createdBy: string;
}

export interface DaySummary {
  date: string;
  reports: number;
  carPeak: number;
  carPeakTime: string;
  motorPeak: number;
  motorPeakTime: string;
  carIn: number;
  carOut: number;
  motorIn: number;
  motorOut: number;
  capacityCar: number;
  capacityMotor: number;
}

/** Ringkasan per hari: total masuk/keluar diambil dari laporan terakhir (angka kumulatif sejak buka). */
export function summarize(rows: ExportRow[]): DaySummary[] {
  const byDay = new Map<string, ExportRow[]>();
  for (const x of rows) byDay.set(x.r.date, [...(byDay.get(x.r.date) ?? []), x]);
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => {
      const sorted = [...list].sort((a, b) => a.r.time.localeCompare(b.r.time));
      const last = sorted[sorted.length - 1].r;
      const carPeak = sorted.reduce((a, x) => (x.r.carParked > a.r.carParked ? x : a), sorted[0]).r;
      const motorPeak = sorted.reduce((a, x) => (x.r.motorParked > a.r.motorParked ? x : a), sorted[0]).r;
      return {
        date,
        reports: sorted.length,
        carPeak: carPeak.carParked,
        carPeakTime: carPeak.time,
        motorPeak: motorPeak.motorParked,
        motorPeakTime: motorPeak.time,
        carIn: last.carParked + last.carOut,
        carOut: last.carOut,
        motorIn: last.motorParked + last.motorOut,
        motorOut: last.motorOut,
        capacityCar: last.capacityCar,
        capacityMotor: last.capacityMotor,
      };
    });
}

const title = (org: OrgSettings) => `REKAP LAPORAN KENDARAAN — ${org.placeName.toUpperCase()}`;
const periodText = (from: string, to: string) => (from === to ? fmtLongDate(from) : `${fmtLongDate(from)} – ${fmtLongDate(to)}`);

// ───────────────────────────── PDF ─────────────────────────────
export function sendParkingPdf(res: Response, rows: ExportRow[], org: OrgSettings, from: string, to: string, printedBy: string, filename: string) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, info: { Title: `Rekap Laporan Kendaraan ${from} s.d. ${to}`, Author: org.companyName } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);
  const x = 28;
  const w = doc.page.width - 56;
  let y = 0;

  const cell = (t: string, cx: number, cw: number, cy: number, h: number, o: { bold?: boolean; align?: 'left' | 'right' | 'center'; fill?: string; size?: number } = {}) => {
    if (o.fill) doc.rect(cx, cy, cw, h).fill(o.fill);
    doc.rect(cx, cy, cw, h).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size ?? 7.8).fillColor(INK);
    const th = doc.heightOfString(t, { width: cw - 6 });
    doc.text(t, cx + 3, cy + Math.max(2, (h - th) / 2), { width: cw - 6, align: o.align ?? 'center', height: h - 2 });
  };
  type Col = { label: string; w: number; align?: 'left' | 'right' | 'center' };
  const table = (cols: Col[], body: string[][], foot?: string[]) => {
    const fixed = cols.reduce((a, c) => a + c.w, 0);
    const scale = w / fixed;
    const ws = cols.map((c) => c.w * scale);
    const header = () => {
      let cx = x;
      cols.forEach((c, i) => {
        cell(c.label, cx, ws[i], y, 26, { bold: true, fill: HEAD, size: 7.2 });
        cx += ws[i];
      });
      y += 26;
    };
    header();
    const line = (vals: string[], o: { bold?: boolean; fill?: string } = {}) => {
      if (y + 17 > doc.page.height - 40) {
        doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
        y = 30;
        header();
      }
      let cx = x;
      vals.forEach((v, i) => {
        cell(v, cx, ws[i], y, 17, { align: cols[i].align, ...o });
        cx += ws[i];
      });
      y += 17;
    };
    body.forEach((b) => line(b));
    if (foot) line(foot, { bold: true, fill: HEAD });
  };
  const heading = (t: string) => {
    if (y > doc.page.height - 90) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = 30;
    }
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(t, x, y);
    y = doc.y + 4;
  };

  // Judul
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(org.companyName.toUpperCase(), x, 30, { width: w, align: 'center' });
  doc.fontSize(10.5).text(title(org), x, doc.y + 1, { width: w, align: 'center' });
  doc.fontSize(9).text(`Periode: ${periodText(from, to)}`, x, doc.y + 1, { width: w, align: 'center' });
  y = doc.y + 10;

  const days = summarize(rows);
  if (!days.length) {
    doc.font('Helvetica').fontSize(10).fillColor(MUTED).text('Belum ada laporan kendaraan pada periode ini.', x, y, { width: w, align: 'center' });
  } else {
    // Angka utama
    const sum = (f: (d: DaySummary) => number) => days.reduce((a, d) => a + f(d), 0);
    const peakCar = days.reduce((a, d) => (d.carPeak > a.carPeak ? d : a), days[0]);
    const peakMotor = days.reduce((a, d) => (d.motorPeak > a.motorPeak ? d : a), days[0]);
    const boxes: [string, string][] = [
      ['Hari dilaporkan', `${days.length} hari · ${rows.length} laporan`],
      ['Total masuk (mobil + motor)', `${num(sum((d) => d.carIn + d.motorIn))} unit`],
      ['Puncak mobil terisi', `${num(peakCar.carPeak)} (${dayLabel(peakCar.date)} ${peakCar.carPeakTime.replace(':', '.')})`],
      ['Puncak motor terisi', `${num(peakMotor.motorPeak)} (${dayLabel(peakMotor.date)} ${peakMotor.motorPeakTime.replace(':', '.')})`],
    ];
    const bw = (w - 3 * 8) / 4;
    boxes.forEach(([k, v], i) => {
      const bx = x + i * (bw + 8);
      doc.roundedRect(bx, y, bw, 36, 4).lineWidth(0.7).strokeColor(RULE).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(k, bx + 8, y + 5, { width: bw - 16 });
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(v, bx + 8, y + 17, { width: bw - 16 });
    });
    y += 46;

    heading('Ringkasan per hari');
    table(
      [
        { label: 'Tanggal', w: 80, align: 'left' },
        { label: 'Jml laporan', w: 40 },
        { label: 'Puncak mobil terisi', w: 80 },
        { label: 'Puncak motor terisi', w: 80 },
        { label: 'Mobil masuk', w: 50, align: 'right' },
        { label: 'Mobil keluar', w: 50, align: 'right' },
        { label: 'Motor masuk', w: 50, align: 'right' },
        { label: 'Motor keluar', w: 50, align: 'right' },
        { label: 'Total masuk', w: 55, align: 'right' },
        { label: 'Total keluar', w: 55, align: 'right' },
      ],
      days.map((d) => [
        dayLabel(d.date),
        String(d.reports),
        `${num(d.carPeak)} (${pct(d.carPeak, d.capacityCar)}%) · ${d.carPeakTime.replace(':', '.')}`,
        `${num(d.motorPeak)} (${pct(d.motorPeak, d.capacityMotor)}%) · ${d.motorPeakTime.replace(':', '.')}`,
        num(d.carIn),
        num(d.carOut),
        num(d.motorIn),
        num(d.motorOut),
        num(d.carIn + d.motorIn),
        num(d.carOut + d.motorOut),
      ]),
      ['JUMLAH', String(rows.length), '', '', num(sum((d) => d.carIn)), num(sum((d) => d.carOut)), num(sum((d) => d.motorIn)), num(sum((d) => d.motorOut)), num(sum((d) => d.carIn + d.motorIn)), num(sum((d) => d.carOut + d.motorOut))],
    );
    y += 12;
    doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text('Masuk/keluar per hari diambil dari laporan terakhir hari itu (angka kumulatif sejak parkiran buka). Masuk = terisi + keluar.', x, y, { width: w });
    y = doc.y + 12;

    heading('Rincian semua laporan');
    table(
      [
        { label: 'Tanggal', w: 70, align: 'left' },
        { label: 'Jam', w: 34 },
        { label: 'Mobil terisi', w: 62 },
        { label: 'Mobil keluar', w: 44, align: 'right' },
        { label: 'Mobil masuk', w: 44, align: 'right' },
        { label: 'Motor terisi', w: 62 },
        { label: 'Motor keluar', w: 44, align: 'right' },
        { label: 'Motor masuk', w: 44, align: 'right' },
        { label: 'Dibuat oleh', w: 90, align: 'left' },
        { label: 'Catatan', w: 120, align: 'left' },
      ],
      rows.map(({ r, createdBy }) => [
        dayLabel(r.date),
        r.time.replace(':', '.'),
        `${num(r.carParked)}/${num(r.capacityCar)} (${pct(r.carParked, r.capacityCar)}%)`,
        num(r.carOut),
        num(r.carParked + r.carOut),
        `${num(r.motorParked)}/${num(r.capacityMotor)} (${pct(r.motorParked, r.capacityMotor)}%)`,
        num(r.motorOut),
        num(r.motorParked + r.motorOut),
        createdBy,
        r.note ?? '',
      ]),
    );
  }

  const bottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(`Disusun dari Laporan Kendaraan SMC-FaceAttend · dicetak ${fmtLongDate(new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10))} oleh ${printedBy}`, x, doc.page.height - 20, {
    width: w,
    align: 'center',
    lineBreak: false,
  });
  doc.page.margins.bottom = bottom;
  doc.end();
}

// ───────────────────────────── Excel ─────────────────────────────
export async function sendParkingXlsx(res: Response, rows: ExportRow[], org: OrgSettings, from: string, to: string, filename: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = org.companyName;
  wb.calcProperties.fullCalcOnLoad = true;
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as ExcelJS.Borders;
  const sheet = (name: string, headers: { label: string; width: number }[]) => {
    const ws = wb.addWorksheet(name, { pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    headers.forEach((h, i) => (ws.getColumn(i + 1).width = h.width));
    const t1 = ws.addRow([title(org)]);
    ws.mergeCells(t1.number, 1, t1.number, headers.length);
    t1.getCell(1).font = { bold: true, size: 12 };
    const t2 = ws.addRow([`Periode: ${periodText(from, to)}`]);
    ws.mergeCells(t2.number, 1, t2.number, headers.length);
    ws.addRow([]);
    const h = ws.addRow(headers.map((x) => x.label));
    h.eachCell((c) => {
      c.font = { bold: true, size: 9 };
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
      c.border = border;
    });
    h.height = 30;
    return { ws, first: h.number + 1 };
  };
  const finish = (r: ExcelJS.Row, n: number) => {
    for (let c = 1; c <= n; c++) r.getCell(c).border = border;
  };

  // Ringkasan harian
  const days = summarize(rows);
  const s1 = sheet('Ringkasan Harian', [
    { label: 'Tanggal', width: 16 },
    { label: 'Jml laporan', width: 10 },
    { label: 'Puncak mobil terisi', width: 12 },
    { label: 'Jam puncak mobil', width: 11 },
    { label: 'Puncak motor terisi', width: 12 },
    { label: 'Jam puncak motor', width: 11 },
    { label: 'Mobil masuk', width: 11 },
    { label: 'Mobil keluar', width: 11 },
    { label: 'Motor masuk', width: 11 },
    { label: 'Motor keluar', width: 11 },
    { label: 'Total masuk', width: 12 },
    { label: 'Total keluar', width: 12 },
  ]);
  days.forEach((d, i) => {
    const n = s1.first + i;
    const r = s1.ws.addRow([
      dayLabel(d.date),
      d.reports,
      d.carPeak,
      d.carPeakTime,
      d.motorPeak,
      d.motorPeakTime,
      d.carIn,
      d.carOut,
      d.motorIn,
      d.motorOut,
      { formula: `G${n}+I${n}`, result: d.carIn + d.motorIn },
      { formula: `H${n}+J${n}`, result: d.carOut + d.motorOut },
    ]);
    finish(r, 12);
  });
  if (days.length) {
    const last = s1.first + days.length - 1;
    const tot = s1.ws.addRow(['JUMLAH', { formula: `SUM(B${s1.first}:B${last})` }, '', '', '', '', ...['G', 'H', 'I', 'J', 'K', 'L'].map((c) => ({ formula: `SUM(${c}${s1.first}:${c}${last})` }))]);
    tot.font = { bold: true };
    finish(tot, 12);
  }
  s1.ws.addRow([]);
  s1.ws.addRow(['Masuk/keluar per hari diambil dari laporan terakhir hari itu (angka kumulatif sejak parkiran buka). Masuk = terisi + keluar.']);

  // Rincian laporan
  const s2 = sheet('Rincian Laporan', [
    { label: 'Tanggal', width: 16 },
    { label: 'Jam', width: 8 },
    { label: 'Mobil terisi', width: 10 },
    { label: 'Kapasitas mobil', width: 10 },
    { label: 'Mobil keluar', width: 10 },
    { label: 'Mobil masuk', width: 10 },
    { label: 'Motor terisi', width: 10 },
    { label: 'Kapasitas motor', width: 10 },
    { label: 'Motor keluar', width: 10 },
    { label: 'Motor masuk', width: 10 },
    { label: 'Dibuat oleh', width: 24 },
    { label: 'Catatan', width: 36 },
  ]);
  rows.forEach(({ r, createdBy }, i) => {
    const n = s2.first + i;
    const row = s2.ws.addRow([
      dayLabel(r.date),
      r.time,
      r.carParked,
      r.capacityCar,
      r.carOut,
      { formula: `C${n}+E${n}`, result: r.carParked + r.carOut },
      r.motorParked,
      r.capacityMotor,
      r.motorOut,
      { formula: `G${n}+I${n}`, result: r.motorParked + r.motorOut },
      createdBy,
      r.note ?? '',
    ]);
    finish(row, 12);
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}
