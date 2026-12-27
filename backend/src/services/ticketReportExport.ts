/** Unduhan Laporan Karcis & Uang (PDF & Excel) dengan kolom tanda tangan penyetor dan penerima di kantor. */
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { OrgSettings } from './organization';
import { fmtLongDate } from './pdfReport';
import type { buildTicketReport } from './ticketReport';

type Report = ReturnType<typeof buildTicketReport>;
type Named<T> = T & { guardName: string; collectorName: string | null };
export interface TicketReportData extends Omit<Report, 'stock' | 'guards' | 'lines' | 'pending' | 'held'> {
  full: boolean;
  currentRates: { car: number; motor: number };
  stock: { type: 'MOBIL' | 'MOTOR'; opening: number | null; received: number; closing: number | null }[];
  guards: Named<Report['guards'][number]>[];
  lines: Named<Report['lines'][number]>[];
  pending: Named<Report['pending'][number]>[];
  held: Named<Report['held'][number]>[];
  deposits: {
    id: number;
    date: string;
    by: string;
    ticketCar: number;
    ticketMotor: number;
    expected: number;
    amount: number;
    status: string;
    reviewedBy: string | null;
    note: string | null;
    reviewNote: string | null;
    hasPhoto: boolean;
  }[];
}

const INK = '#111827';
const MUTED = '#4b5563';
const RULE = '#9ca3af';
const HEAD = '#e5e7eb';
const num = (n: number) => n.toLocaleString('id-ID');
const rp = (n: number) => `${n < 0 ? '-' : ''}Rp ${num(Math.abs(n))}`;
const day = (d: string) => `${Number(d.slice(8))}/${Number(d.slice(5, 7))}/${d.slice(0, 4)}`;
const STATUS: Record<string, string> = { MENUNGGU: 'Menunggu diperiksa', DITERIMA: 'Diterima', SELISIH: 'Ada selisih' };
const TITLE = 'LAPORAN KARCIS & UANG PARKIR';
const period = (d: TicketReportData) => (d.from === d.to ? fmtLongDate(d.from) : `${fmtLongDate(d.from)} – ${fmtLongDate(d.to)}`);
const rateText = (used: number[], now: number) => (used.length ? used : [now]).map(rp).join(' / ');

/** Tabel ringkasan [keterangan, mobil, motor, total]; null = tidak berlaku. Dipakai PDF dan Excel. */
function summary(d: TicketReportData): { label: string; car: number | null; motor: number | null; total: number | null; money?: boolean; bold?: boolean }[] {
  const [c, m] = d.stock;
  const t = d.totals;
  const two = (label: string, car: number, motor: number, o: { money?: boolean; bold?: boolean } = {}) => ({ label, car, motor, total: car + motor, ...o });
  const one = (label: string, total: number, o: { bold?: boolean } = {}) => ({ label, car: null, motor: null, total, money: true, ...o });
  return [
    ...(d.full ? [two('Sisa karcis sebelum periode ini', c.opening!, m.opening!)] : []),
    two('Karcis diambil dari kantor', c.received, m.received),
    two('Karcis dipakai', t.car.sold, t.motor.sold, { bold: true }),
    two('Karcis rusak / hilang', t.car.voided, t.motor.voided),
    ...(d.full ? [two('Sisa karcis akhir periode', c.closing!, m.closing!)] : []),
    two('Uang seharusnya (dipakai × tarif)', t.revenueCar, t.revenueMotor, { money: true, bold: true }),
    one('Uang sudah disetor ke kantor', t.deposited),
    one('Uang belum disetor', t.pending),
    one('Selisih (minus = uang kurang)', t.diff, { bold: true }),
  ];
}
function warnings(d: TicketReportData) {
  const out: string[] = [];
  if (d.held.length) out.push(`${num(d.held.reduce((a, h) => a + h.car + h.motor, 0))} karcis masih dipegang ${d.held.length} penjaga dan belum dihitung, jadi belum masuk angka dipakai dan uang.`);
  const old = d.pending.filter((p) => p.date < d.from);
  if (old.length) out.push(`Di luar periode ini masih ada ${rp(old.reduce((a, p) => a + p.pending, 0))} dari tanggal sebelumnya yang belum disetor.`);
  return out;
}

// ───────────────────────────── PDF ─────────────────────────────
export function sendTicketPdf(res: Response, d: TicketReportData, org: OrgSettings, printedBy: string, filename: string) {
  const opt = { size: 'A4', layout: 'landscape', margin: 28 } as const;
  const doc = new PDFDocument({ ...opt, bufferPages: true, info: { Title: `Laporan Karcis & Uang ${d.from} s.d. ${d.to}`, Author: org.companyName } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);
  const x = 28;
  const w = doc.page.width - 56;
  const bottom = doc.page.height - 36;
  let y = 30;
  const need = (h: number) => {
    if (y + h <= bottom) return false;
    doc.addPage(opt);
    y = 30;
    return true;
  };
  type Col = { label: string; w: number; align?: 'left' | 'right' | 'center' };
  const table = (cols: Col[], body: { v: string[]; bold?: boolean; red?: boolean }[], width = w) => {
    const scale = width / cols.reduce((a, c) => a + c.w, 0);
    const row = (vals: string[], o: { bold?: boolean; fill?: string; red?: boolean; head?: boolean }) => {
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.head ? 7.2 : 8);
      const h = Math.max(o.head ? 24 : 16, ...vals.map((v, i) => doc.heightOfString(v || ' ', { width: cols[i].w * scale - 6 }) + 6));
      if (!o.head && need(h)) row(cols.map((c) => c.label), { bold: true, fill: HEAD, head: true });
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.head ? 7.2 : 8);
      let cx = x;
      vals.forEach((v, i) => {
        const cw = cols[i].w * scale;
        if (o.fill) doc.rect(cx, y, cw, h).fill(o.fill);
        doc.rect(cx, y, cw, h).lineWidth(0.5).strokeColor(RULE).stroke();
        const th = doc.heightOfString(v || ' ', { width: cw - 6 });
        doc.fillColor(o.red && i === vals.length - 1 ? '#b91c1c' : INK).text(v, cx + 3, y + (h - th) / 2 + 0.5, { width: cw - 6, align: o.head ? 'center' : (cols[i].align ?? 'right') });
        cx += cw;
      });
      y += h;
    };
    need(60);
    row(cols.map((c) => c.label), { bold: true, fill: HEAD, head: true });
    body.forEach((b) => row(b.v, { bold: b.bold, red: b.red, fill: b.bold && b.v[0] === 'JUMLAH' ? HEAD : undefined }));
    y += 12;
  };
  const heading = (t: string) => {
    need(80);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(t, x, y, { width: w });
    y = doc.y + 4;
  };

  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(org.companyName.toUpperCase(), x, y, { width: w, align: 'center' });
  doc.fontSize(11).text(`${TITLE} — ${org.placeName.toUpperCase()}`, { width: w, align: 'center' });
  doc.fontSize(9).text(`Periode: ${period(d)}`, { width: w, align: 'center' });
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(MUTED)
    .text(`Tarif: mobil ${rateText(d.rates.car, d.currentRates.car)}, motor ${rateText(d.rates.motor, d.currentRates.motor)}${d.full ? '' : ` · hanya karcis yang diurus ${printedBy}`}`, { width: w, align: 'center' });
  y = doc.y + 10;

  heading('1. Ringkasan');
  const cell = (n: number | null, money?: boolean) => (n === null ? '' : money ? rp(n) : num(n));
  table(
    [{ label: 'Keterangan', w: 220, align: 'left' }, { label: 'Mobil', w: 100 }, { label: 'Motor', w: 100 }, { label: 'Total', w: 110 }],
    summary(d).map((r) => ({ v: [r.label, cell(r.car, r.money), cell(r.motor, r.money), cell(r.total, r.money)], bold: r.bold, red: r.label.startsWith('Selisih') && r.total !== 0 })),
    w * 0.75,
  );
  y -= 6;
  for (const t of warnings(d)) {
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#92400e').text(`Perhatian: ${t}`, x, y, { width: w });
    y = doc.y + 3;
  }
  y += 6;

  const moneyCols: Col[] = [{ label: 'Uang seharusnya', w: 74 }, { label: 'Sudah disetor', w: 74 }, { label: 'Belum disetor', w: 70 }, { label: 'Selisih', w: 64 }];
  const moneyVals = (t: { revenue: number; deposited: number; pending: number; diff: number }) => [rp(t.revenue), rp(t.deposited), rp(t.pending), rp(t.diff)];
  const t = d.totals;
  heading('2. Rincian per penjaga');
  if (!d.guards.length) {
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Belum ada karcis yang dihitung pada periode ini.', x, y);
    y = doc.y + 12;
  } else {
    const pair = (a: number, b: number) => `${num(a)} / ${num(b)}`;
    const vals = (g: typeof t) => [pair(g.car.given, g.motor.given), pair(g.car.sold, g.motor.sold), pair(g.car.voided, g.motor.voided), pair(g.car.back, g.motor.back), ...moneyVals(g)];
    table(
      [{ label: 'Penjaga', w: 120, align: 'left' }, { label: 'Kali jaga', w: 32 }, { label: 'Diterima (mobil / motor)', w: 66 }, { label: 'Dipakai (mobil / motor)', w: 66 }, { label: 'Rusak/hilang (mobil / motor)', w: 62 }, { label: 'Kembali (mobil / motor)', w: 62 }, ...moneyCols],
      [...d.guards.map((g) => ({ v: [g.guardName, num(g.times), ...vals(g)], red: g.diff !== 0 })), { v: ['JUMLAH', num(d.lines.length), ...vals(t)], bold: true, red: t.diff !== 0 }],
    );
  }
  if (d.pending.length) {
    heading('3. Uang yang belum disetor');
    table(
      [{ label: 'Tanggal jaga', w: 70, align: 'left' }, { label: 'Penjaga', w: 150, align: 'left' }, { label: 'Dipegang / dihitung oleh', w: 150, align: 'left' }, { label: 'Uang', w: 90 }],
      [...d.pending.map((p) => ({ v: [day(p.date), p.guardName, p.collectorName ?? '', rp(p.pending)] })), { v: ['JUMLAH', '', '', rp(d.pending.reduce((a, p) => a + p.pending, 0))], bold: true }],
      w * 0.75,
    );
  }
  if (d.days.length > 1) {
    heading(`${d.pending.length ? 4 : 3}. Rincian per hari`);
    table(
      [{ label: 'Tanggal', w: 60, align: 'left' }, { label: 'Diambil mobil', w: 48 }, { label: 'Diambil motor', w: 48 }, { label: 'Dipakai mobil', w: 48 }, { label: 'Dipakai motor', w: 48 }, { label: 'Rusak / hilang', w: 44 }, ...moneyCols],
      [
        ...d.days.map((r) => ({ v: [day(r.date), num(r.receivedCar), num(r.receivedMotor), num(r.car.sold), num(r.motor.sold), num(r.car.voided + r.motor.voided), ...moneyVals(r)], red: r.diff !== 0 })),
        { v: ['JUMLAH', num(d.stock[0].received), num(d.stock[1].received), num(t.car.sold), num(t.motor.sold), num(t.car.voided + t.motor.voided), ...moneyVals(t)], bold: true, red: t.diff !== 0 },
      ],
    );
  }
  if (d.deposits.length) {
    heading('Daftar setoran ke kantor');
    table(
      [{ label: 'Tgl setor', w: 56, align: 'left' }, { label: 'Penyetor', w: 100, align: 'left' }, { label: 'Karcis mobil', w: 42 }, { label: 'Karcis motor', w: 42 }, { label: 'Seharusnya', w: 70 }, { label: 'Disetor', w: 70 }, { label: 'Pemeriksaan', w: 90, align: 'left' }, { label: 'Catatan', w: 190, align: 'left' }],
      d.deposits.map((s) => ({ v: [day(s.date), s.by, num(s.ticketCar), num(s.ticketMotor), rp(s.expected), rp(s.amount), `${STATUS[s.status] ?? s.status}${s.reviewedBy ? ` (${s.reviewedBy})` : ''}`, [s.note, s.reviewNote].filter(Boolean).join(' · ')] })),
    );
  }

  // Tanda tangan
  need(100);
  y += 4;
  const now = fmtLongDate(new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10));
  doc.font('Helvetica').fontSize(9).fillColor(INK).text(`${org.signCity}, ${now}`, x, y, { width: w, align: 'right' });
  y = doc.y + 6;
  ['Yang menyetor', 'Yang menerima di kantor', 'Mengetahui'].forEach((label, i) => {
    const sw = w / 3;
    doc.font('Helvetica').fontSize(9).text(label, x + i * sw, y, { width: sw, align: 'center' });
    doc.text('( ........................................ )', x + i * sw, y + 52, { width: sw, align: 'center' });
  });

  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(`SMC-FaceAttend · dicetak ${now} oleh ${printedBy} · halaman ${i + 1} dari ${pages.count}`, x, doc.page.height - 20, { width: w, align: 'center', lineBreak: false });
  }
  doc.end();
}

// ───────────────────────────── Excel ─────────────────────────────
export async function sendTicketXlsx(res: Response, d: TicketReportData, org: OrgSettings, printedBy: string, filename: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = org.companyName;
  wb.calcProperties.fullCalcOnLoad = true;
  const thin = { style: 'thin' } as const;
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const RP = '"Rp" #,##0;[Red]-"Rp" #,##0';
  type Col = { label: string; width: number; fmt?: string };
  const sheet = (name: string, cols: Col[]) => {
    const ws = wb.addWorksheet(name, { pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    cols.forEach((c, i) => (ws.getColumn(i + 1).width = c.width));
    [`${TITLE} — ${org.placeName.toUpperCase()}`, `Periode: ${period(d)}`].forEach((t, i) => {
      const r = ws.addRow([t]);
      ws.mergeCells(r.number, 1, r.number, cols.length);
      r.getCell(1).font = { bold: i === 0, size: i === 0 ? 12 : 10 };
    });
    ws.addRow([]);
    const h = ws.addRow(cols.map((c) => c.label));
    h.height = 32;
    h.eachCell((c) => {
      c.font = { bold: true, size: 9 };
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
      c.border = border;
    });
    const add = (vals: ExcelJS.CellValue[], o: { bold?: boolean; fmt?: string } = {}) => {
      const r = ws.addRow(vals);
      cols.forEach((c, i) => {
        const cell = r.getCell(i + 1);
        cell.border = border;
        const fmt = o.fmt ?? c.fmt;
        if (fmt && i > 0) cell.numFmt = fmt;
        if (o.bold) cell.font = { bold: true };
      });
      return r;
    };
    const first = h.number + 1;
    /** Baris JUMLAH dengan rumus untuk kolom yang diberikan (huruf → nilai) */
    const sum = (n: number, letters: Record<string, number>) => {
      if (!n) return;
      add(
        cols.map((_, i) => {
          const L = String.fromCharCode(65 + i);
          return i === 0 ? 'JUMLAH' : L in letters ? { formula: `SUM(${L}${first}:${L}${first + n - 1})`, result: letters[L] } : '';
        }),
        { bold: true },
      );
    };
    return { ws, add, sum, first };
  };
  const N = '#,##0';
  const t = d.totals;

  const a = sheet('Ringkasan', [{ label: 'Keterangan', width: 38 }, { label: 'Mobil', width: 18 }, { label: 'Motor', width: 18 }, { label: 'Total', width: 20 }]);
  summary(d).forEach((r) => a.add([r.label, r.car, r.motor, r.car === null ? r.total : { formula: `B${a.ws.rowCount + 1}+C${a.ws.rowCount + 1}`, result: r.total ?? 0 }], { bold: r.bold, fmt: r.money ? RP : N }));
  a.ws.addRow([]);
  a.ws.addRow([`Tarif: mobil ${rateText(d.rates.car, d.currentRates.car)}, motor ${rateText(d.rates.motor, d.currentRates.motor)}`]);
  if (!d.full) a.ws.addRow([`Hanya karcis yang diurus ${printedBy}`]);
  warnings(d).forEach((x) => a.ws.addRow([`Perhatian: ${x}`]));
  a.ws.addRow([]);
  a.ws.addRow(['Yang menyetor', '', 'Yang menerima di kantor']);
  [0, 1, 2].forEach(() => a.ws.addRow([]));
  a.ws.addRow(['( .............................. )', '', '( .............................. )']);

  const cnt = (label: string): Col => ({ label, width: 11, fmt: N });
  const uang: Col[] = ['Uang seharusnya', 'Sudah disetor', 'Belum disetor', 'Selisih'].map((label) => ({ label, width: 16, fmt: RP }));
  const counts = [cnt('Mobil diterima'), cnt('Mobil dipakai'), cnt('Mobil rusak/hilang'), cnt('Mobil kembali'), cnt('Motor diterima'), cnt('Motor dipakai'), cnt('Motor rusak/hilang'), cnt('Motor kembali')];
  const vals = (g: typeof t) => [g.car.given, g.car.sold, g.car.voided, g.car.back, g.motor.given, g.motor.sold, g.motor.voided, g.motor.back, g.revenue, g.deposited, g.pending];
  const letters = (from: number, nums: number[]) => Object.fromEntries(nums.map((v, i) => [String.fromCharCode(65 + from + i), v]));

  const g = sheet('Per Penjaga', [{ label: 'Penjaga', width: 28 }, cnt('Kali jaga'), ...counts, ...uang]);
  d.guards.forEach((r) => {
    const n = g.ws.rowCount + 1;
    g.add([r.guardName, r.times, ...vals(r), { formula: `L${n}+M${n}-K${n}`, result: r.diff }]);
  });
  g.sum(d.guards.length, letters(1, [d.lines.length, ...vals(t), t.diff]));

  const h = sheet('Per Hari', [{ label: 'Tanggal', width: 14 }, cnt('Diambil mobil'), cnt('Diambil motor'), cnt('Dipakai mobil'), cnt('Dipakai motor'), cnt('Rusak/hilang'), ...uang]);
  d.days.forEach((r) => {
    const n = h.ws.rowCount + 1;
    h.add([day(r.date), r.receivedCar, r.receivedMotor, r.car.sold, r.motor.sold, r.car.voided + r.motor.voided, r.revenue, r.deposited, r.pending, { formula: `H${n}+I${n}-G${n}`, result: r.diff }]);
  });
  h.sum(d.days.length, letters(1, [d.stock[0].received, d.stock[1].received, t.car.sold, t.motor.sold, t.car.voided + t.motor.voided, t.revenue, t.deposited, t.pending, t.diff]));

  const l = sheet('Rincian Hitungan', [{ label: 'Tanggal jaga', width: 14 }, { label: 'Penjaga', width: 26 }, { label: 'Dihitung oleh', width: 26 }, ...counts, ...uang, { label: 'Catatan', width: 40 }]);
  d.lines.forEach((r) => {
    const n = l.ws.rowCount + 1;
    l.add([day(r.date), r.guardName, r.collectorName ?? 'Setor langsung', ...vals(r), { formula: `M${n}+N${n}-L${n}`, result: r.diff }, r.note ?? '']);
  });
  l.sum(d.lines.length, letters(3, [...vals(t), t.diff]));

  const p = sheet('Belum Disetor', [{ label: 'Tanggal jaga', width: 14 }, { label: 'Penjaga', width: 26 }, { label: 'Dihitung oleh', width: 26 }, { label: 'Uang', width: 18, fmt: RP }]);
  d.pending.forEach((r) => p.add([day(r.date), r.guardName, r.collectorName ?? '', r.pending]));
  p.sum(d.pending.length, { D: d.pending.reduce((x, r) => x + r.pending, 0) });

  const s = sheet('Setoran', [{ label: 'Tanggal setor', width: 14 }, { label: 'Penyetor', width: 26 }, cnt('Karcis mobil'), cnt('Karcis motor'), { label: 'Seharusnya', width: 16, fmt: RP }, { label: 'Disetor', width: 16, fmt: RP }, { label: 'Selisih', width: 16, fmt: RP }, { label: 'Pemeriksaan', width: 20 }, { label: 'Diperiksa oleh', width: 24 }, { label: 'Catatan', width: 60 }]);
  d.deposits.forEach((r) => {
    const n = s.ws.rowCount + 1;
    s.add([day(r.date), r.by, r.ticketCar, r.ticketMotor, r.expected, r.amount, { formula: `F${n}-E${n}`, result: r.amount - r.expected }, STATUS[r.status] ?? r.status, r.reviewedBy ?? '', [r.note, r.reviewNote].filter(Boolean).join(' · ')]);
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}
