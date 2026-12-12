/**
 * Daftar Pembayaran Gaji (PDF untuk ditandatangani & Excel untuk diolah HRD/keuangan):
 * hari kerja, hari masuk, upah per hari, upah dibayar (hari × upah per hari; hadir penuh = upah bulanan),
 * insentif (bonus kehadiran), potongan lain (terlambat/absen sekali), BPJS bagian pekerja,
 * PPh 21, gaji bersih yang ditransfer, nomor rekening, dan iuran BPJS yang ditanggung perusahaan.
 */
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { PayRow } from './payroll';
import { absenSekaliRuleText, earnedOf, type PayrollMeta } from './payrollPdf';
import { fmtLongDate } from './pdfReport';
import { signDate } from './organization';

export type PayListRow = PayRow & { bank?: { name: string | null; account: string | null } };

const INK = '#111827';
const MUTED = '#4b5563';
const RULE = '#9ca3af';
const HEAD = '#e5e7eb';

const position = (r: PayListRow, m: PayrollMeta) => (r.user.role === 'KOORDINATOR' ? m.kop.coordinatorTitle || 'Koordinator' : 'Petugas Parkir');
const num = (n: number) => (n ? Math.round(n).toLocaleString('id-ID') : '-');
const pctLabel = (p: number) => `${String(p).replace('.', ',')}%`;
const account = (r: PayListRow) => [r.bank?.name, r.bank?.account].filter(Boolean).join(' ') || '';
/** Untuk kolom sempit di PDF: nomor rekening saja (nama bank di Excel & slip) */
const accountNo = (r: PayListRow) => r.bank?.account || '';
const title = (m: PayrollMeta) => `DAFTAR PEMBAYARAN GAJI PETUGAS PARKIR ${m.kop.placeName.toUpperCase()}`;
const signer = (m: PayrollMeta) => ({
  name: m.settings.payslipSigner?.name || m.kop.hrdName || '',
  title: m.settings.payslipSigner?.title || m.kop.hrdTitle || '',
});

/** Nilai satu baris (urutan sama dengan kolom). Data slip lama tanpa BPJS dihitung 0. */
function values(r: PayListRow) {
  const be = r.bpjsEmployee ?? { kesehatan: 0, jht: 0, jp: 0, total: 0 };
  const absensi = r.totalDeduction;
  const pph = r.pph21 ?? 0;
  const totalPot = absensi + be.total + pph;
  return {
    base: earnedOf(r),
    extra: r.extraShiftPay ?? 0,
    bonus: r.totalBonus,
    gross: r.gross ?? earnedOf(r) + r.totalBonus,
    absensi,
    kes: be.kesehatan,
    jht: be.jht,
    jp: be.jp,
    pph,
    totalPot,
    net: r.netPay ?? r.takeHome,
    company: r.bpjsCompany?.total ?? 0,
  };
}
type Vals = ReturnType<typeof values>;
const KEYS: (keyof Vals)[] = ['base', 'extra', 'bonus', 'gross', 'absensi', 'kes', 'jht', 'jp', 'pph', 'totalPot', 'net', 'company'];

function columns(m: PayrollMeta) {
  const e = m.settings.bpjs?.employee ?? { kesehatan: 1, jht: 2, jp: 1 };
  return {
    kes: `BPJS Kes. ${pctLabel(e.kesehatan)}`,
    jht: `JHT ${pctLabel(e.jht)}`,
    jp: `JP ${pctLabel(e.jp)}`,
  };
}

const notes = (m: PayrollMeta, rows: PayListRow[]) => {
  const out = [
    `Upah dibayar = upah bulanan - hari tidak masuk × upah per hari (upah bulanan ÷ ${m.settings.dailyDivisor ?? 26}). Masuk semua hari kerja = upah bulanan penuh, berapa pun jumlah hari kerjanya.`,
    `Shift tambahan (dobel / dipanggil masuk saat Off, dicatat Koordinator) = lanjut satu shift penuh / dipanggil saat Off Rp ${(m.settings.extraShift?.fullAmount ?? 96_154).toLocaleString('id-ID')}, lanjut sebagian shift Rp ${(m.settings.extraShift?.partialAmount ?? 50_000).toLocaleString('id-ID')}.`,
    'Hari tidak masuk = Alfa + izin + sakit + cuti (tidak dibayar, PKWT Pasal 8). Periode kurang dari sebulan, atau petugas baru masuk / keluar di tengah periode: hari masuk × upah per hari.',
  ];
  if (m.settings.lateDeduction.enabled) out.push('Potongan lain mencakup potongan terlambat.');
  if (m.settings.absenSekaliDeduction && m.settings.absenSekaliDeduction.mode !== 'NONE') {
    out.push(`Potongan lain juga mencakup absen sekali (Masuk tanpa Pulang): ${absenSekaliRuleText(m.settings)}.`);
  }
  // Catatan BPJS & PPh 21 hanya bila BPJS aktif (selama mati tidak perlu ditulis)
  if (m.settings.bpjs?.enabled) {
    out.push('Iuran BPJS dihitung dari upah pokok penuh. Iuran yang ditanggung perusahaan tidak mengurangi gaji bersih.');
    out.push('PPh 21 tarif efektif 0% untuk penghasilan bruto sebulan s.d. Rp 5.400.000 (TER kategori A).');
  }
  if (rows.some((r) => r.pph21Check)) out.push('Ada karyawan dengan bruto di atas Rp 5.400.000: PPh 21-nya perlu dihitung HRD.');
  if (m.until) out.push(`${m.periodKind === 'RANGE' ? 'Periode' : 'Bulan'} masih berjalan: data kehadiran s.d. ${fmtLongDate(m.until)}; angka belum final.`);
  return out;
};

// ───────────────────────────── PDF ─────────────────────────────
export function sendPayListPdf(res: Response, rows: PayListRow[], m: PayrollMeta, filename: string) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, info: { Title: `Daftar Gaji ${m.monthLabel}`, Author: m.kop.companyName } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);

  const x = 28;
  const w = doc.page.width - 56;
  const lbl = columns(m);
  const cols: { key: string; label: string; w: number; align?: 'left' | 'right' | 'center'; group?: 'P' | 'Q' }[] = [
    { key: 'no', label: 'No', w: 20, align: 'center' },
    { key: 'name', label: 'Nama Pegawai', w: 98 },
    { key: 'pos', label: 'Jabatan', w: 58 },
    { key: 'base', label: 'Upah Dibayar', w: 58, align: 'right', group: 'P' },
    { key: 'extra', label: 'Shift Tambahan', w: 50, align: 'right', group: 'P' },
    { key: 'bonus', label: 'Insentif / Bonus', w: 40, align: 'right', group: 'P' },
    { key: 'gross', label: 'Jumlah Kotor', w: 54, align: 'right', group: 'P' },
    { key: 'absensi', label: 'Potongan Lain', w: 50, align: 'right', group: 'Q' },
    { key: 'kes', label: lbl.kes, w: 46, align: 'right', group: 'Q' },
    { key: 'jht', label: lbl.jht, w: 42, align: 'right', group: 'Q' },
    { key: 'jp', label: lbl.jp, w: 40, align: 'right', group: 'Q' },
    { key: 'pph', label: 'PPh 21', w: 28, align: 'right', group: 'Q' },
    { key: 'totalPot', label: 'Jumlah Potongan', w: 46, align: 'right', group: 'Q' },
    { key: 'net', label: 'Gaji Bersih', w: 56, align: 'right' },
    { key: 'acc', label: 'No. Rekening', w: 0 },
    { key: 'company', label: 'Iuran BPJS Ditanggung Perusahaan', w: 58, align: 'right' },
  ];
  // BPJS dimatikan = kolom BPJS & iuran perusahaan disembunyikan
  if (!m.settings.bpjs?.enabled) {
    for (const k of ['kes', 'jht', 'jp', 'company']) cols.splice(cols.findIndex((c) => c.key === k), 1);
    cols.splice(
      cols.findIndex((c) => c.key === 'pos') + 1,
      0,
      { key: 'workDays', label: 'Hari Kerja', w: 34, align: 'center' },
      { key: 'hadir', label: 'Hari Masuk', w: 34, align: 'center' },
      { key: 'paid', label: 'Tidak Masuk', w: 36, align: 'center' },
      { key: 'alfa', label: 'Alfa', w: 30, align: 'center' },
      { key: 'perDay', label: 'Upah / Hari', w: 50, align: 'right' },
    );
  } else {
    // BPJS aktif: kolom lebih banyak, hanya jumlah hari kerja yang ditambahkan
    cols.find((c) => c.key === 'name')!.w = 100;
    cols.find((c) => c.key === 'pos')!.w = 58;
    cols.splice(cols.findIndex((c) => c.key === 'pos') + 1, 0, { key: 'workDays', label: 'Hari Kerja', w: 34, align: 'center' });
  }
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  cols.find((c) => c.key === 'acc')!.w = w - fixed;

  // Judul
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(m.kop.companyName.toUpperCase(), x, 30, { width: w, align: 'center' });
  doc.fontSize(10.5).text(title(m), x, doc.y + 1, { width: w, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(9).text(`${m.periodKind === 'RANGE' ? 'Periode' : 'Bulan'}: ${m.monthLabel}`, x, doc.y + 1, { width: w, align: 'center' });
  let y = doc.y + 10;

  const cell = (t: string, cx: number, cw: number, cy: number, h: number, opts: { bold?: boolean; align?: 'left' | 'right' | 'center'; size?: number; fill?: string; color?: string } = {}) => {
    if (opts.fill) doc.rect(cx, cy, cw, h).fill(opts.fill);
    doc.rect(cx, cy, cw, h).lineWidth(0.5).strokeColor(RULE).stroke();
    const size = opts.size ?? 7.5;
    doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(opts.color ?? INK);
    const th = doc.heightOfString(t, { width: cw - 6 });
    doc.text(t, cx + 3, cy + Math.max(2, (h - th) / 2), { width: cw - 6, align: opts.align ?? 'left', lineBreak: true, height: h - 2 });
  };

  const header = () => {
    const h1 = 14;
    const h2 = 26;
    let cx = x;
    const groupW = (g: 'P' | 'Q') => cols.filter((c) => c.group === g).reduce((a, c) => a + c.w, 0);
    let drawnP = false;
    let drawnQ = false;
    for (const c of cols) {
      if (c.group === 'P' && !drawnP) {
        cell('PENGHASILAN', cx, groupW('P'), y, h1, { bold: true, align: 'center', fill: HEAD });
        drawnP = true;
      }
      if (c.group === 'Q' && !drawnQ) {
        cell('POTONGAN', cx, groupW('Q'), y, h1, { bold: true, align: 'center', fill: HEAD });
        drawnQ = true;
      }
      if (c.group) cell(c.label, cx, c.w, y + h1, h2, { bold: true, align: 'center', fill: HEAD, size: 7 });
      else cell(c.label, cx, c.w, y, h1 + h2, { bold: true, align: 'center', fill: HEAD, size: 7 });
      cx += c.w;
    }
    y += h1 + h2;
  };
  header();

  const totals = Object.fromEntries(KEYS.map((k) => [k, 0])) as Vals;
  rows.forEach((r, i) => {
    // Tinggi baris menyesuaikan nama / jabatan yang panjang (dibungkus ke baris berikutnya, tidak terpotong)
    doc.font('Helvetica').fontSize(7.5);
    const wrapH = (t: string, k: string) => doc.heightOfString(t, { width: cols.find((c) => c.key === k)!.w - 6 });
    const rh = Math.max(18, Math.ceil(Math.max(wrapH(r.user.fullName, 'name'), wrapH(position(r, m), 'pos'), wrapH(accountNo(r), 'acc'))) + 8);
    if (y + rh > doc.page.height - 150) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 28 });
      y = 30;
      header();
    }
    const v = values(r);
    for (const k of KEYS) totals[k] += v[k];
    let cx = x;
    for (const c of cols) {
      const t =
        c.key === 'no'
          ? String(i + 1)
          : c.key === 'name'
            ? r.user.fullName
            : c.key === 'pos'
              ? position(r, m)
              : c.key === 'acc'
                ? accountNo(r)
                : c.key === 'workDays'
                  ? String(r.scheduledDays ?? r.workDays)
                : c.key === 'hadir'
                  ? String(r.present)
                : c.key === 'paid'
                  ? String(r.absentDays ?? r.alfa)
                : c.key === 'perDay'
                  ? num(r.dailyWage)
                  : c.key === 'alfa'
                    ? String(r.alfa)
                    : num(v[c.key as keyof Vals]);
      cell(t, cx, c.w, y, rh, { align: c.align, bold: c.key === 'net', size: c.key === 'acc' ? 7 : undefined, color: c.key === 'absensi' && v.absensi ? '#b91c1c' : INK });
      cx += c.w;
    }
    y += rh;
  });
  // Baris jumlah
  let cx = x;
  const lead = cols[0].w + cols[1].w + cols[2].w;
  cell('JUMLAH', cx, lead, y, 18, { bold: true, align: 'center', fill: HEAD });
  cx += lead;
  for (const c of cols.slice(3)) {
    const t = ['acc', 'perDay', 'workDays', 'hadir', 'paid'].includes(c.key) ? '' : c.key === 'alfa' ? String(rows.reduce((a, r) => a + r.alfa, 0)) : num(totals[c.key as keyof Vals]);
    cell(t, cx, c.w, y, 18, { bold: true, align: c.align, fill: HEAD });
    cx += c.w;
  }
  y += 28;

  // Keterangan
  doc.font('Helvetica').fontSize(7.5).fillColor(MUTED);
  for (const n of notes(m, rows)) {
    doc.text(`•  ${n}`, x, y, { width: w * 0.62 });
    y = doc.y + 1;
  }

  // Tanda tangan
  const sg = signer(m);
  const sy = Math.max(y + 10, Math.min(doc.page.height - 120, y + 10));
  // Hanya penanda tangan "Mengetahui" (kolom "Dibuat oleh" ditiadakan)
  doc.font('Helvetica').fontSize(9).fillColor(INK).text(signDate(m.kop, fmtLongDate(m.printedAt)), x, sy, { width: 220 });
  doc.text('Mengetahui,', x, doc.y + 1, { width: 220 });
  doc.text(m.kop.companyName, x, doc.y + 1, { width: 220 });
  doc.font('Helvetica-Bold').text(sg.name || '(.................................)', x, sy + 72, { width: 220, underline: !!sg.name });
  doc.font('Helvetica').text(sg.title, x, doc.y + 1, { width: 220 });

  // Margin bawah dinolkan sementara supaya catatan kaki tidak memicu halaman kosong baru
  const bottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(
    `Disusun dari absensi online SMC-FaceAttend · dicetak ${fmtLongDate(m.printedAt)} oleh ${m.printedBy}`,
    x,
    doc.page.height - 20,
    { width: w, align: 'center', lineBreak: false },
  );
  doc.page.margins.bottom = bottom;
  doc.end();
}

// ───────────────────────────── Excel ─────────────────────────────
export async function sendPayListXlsx(res: Response, rows: PayListRow[], m: PayrollMeta, filename: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = m.kop.companyName;
  // Rumus jumlah dihitung ulang saat file dibuka di Excel
  wb.calcProperties.fullCalcOnLoad = true;
  const ws = wb.addWorksheet('Daftar Gaji', { pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  const lbl = columns(m);
  const bpjsOn = !!m.settings.bpjs?.enabled;

  // Kolom mengikuti pengaturan: BPJS & iuran perusahaan hanya bila BPJS aktif
  type Col = { key: string; label: string; width: number; group?: 'P' | 'Q'; money?: boolean };
  const cols: Col[] = [
    { key: 'no', label: 'No', width: 5 },
    { key: 'name', label: 'Nama Pegawai', width: 30 },
    { key: 'pos', label: 'Jabatan', width: 18 },
    { key: 'workDays', label: 'Hari Kerja', width: 9 },
    { key: 'hadir', label: 'Hari Masuk', width: 9 },
    { key: 'paid', label: 'Tidak Masuk', width: 9 },
    { key: 'alfa', label: 'Alfa', width: 7 },
    { key: 'perDay', label: 'Upah / Hari', width: 13, money: true },
    { key: 'base', label: 'Upah Dibayar', width: 14, group: 'P', money: true },
    { key: 'extra', label: 'Shift Tambahan', width: 13, group: 'P', money: true },
    { key: 'bonus', label: 'Insentif / Bonus', width: 13, group: 'P', money: true },
    { key: 'gross', label: 'Jumlah Kotor', width: 14, group: 'P', money: true },
    { key: 'absensi', label: 'Potongan Lain', width: 14, group: 'Q', money: true },
    ...(bpjsOn
      ? [
          { key: 'kes', label: lbl.kes, width: 13, group: 'Q' as const, money: true },
          { key: 'jht', label: lbl.jht, width: 12, group: 'Q' as const, money: true },
          { key: 'jp', label: lbl.jp, width: 12, group: 'Q' as const, money: true },
        ]
      : []),
    { key: 'pph', label: 'PPh 21', width: 10, group: 'Q', money: true },
    { key: 'totalPot', label: 'Jumlah Potongan', width: 14, group: 'Q', money: true },
    { key: 'net', label: 'Gaji Bersih', width: 15, money: true },
    { key: 'acc', label: 'No. Rekening', width: 24 },
    ...(bpjsOn ? [{ key: 'company', label: 'Iuran BPJS Ditanggung Perusahaan', width: 16, money: true }] : []),
  ];
  const last = cols.length;
  const idx = (k: string) => cols.findIndex((c) => c.key === k) + 1;
  cols.forEach((c, i) => (ws.getColumn(i + 1).width = c.width));
  const L = (k: string) => ws.getColumn(idx(k)).letter;

  const titleRow = (text: string, size: number) => {
    const r = ws.addRow([text]);
    ws.mergeCells(r.number, 1, r.number, last);
    r.getCell(1).font = { bold: true, size };
    r.getCell(1).alignment = { horizontal: 'center' };
  };
  titleRow(m.kop.companyName.toUpperCase(), 13);
  titleRow(title(m), 11);
  titleRow(`${m.periodKind === 'RANGE' ? 'Periode' : 'Bulan'}: ${m.monthLabel}`, 10);
  ws.addRow([]);

  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as ExcelJS.Borders;
  const h1 = ws.addRow(cols.map((c) => (c.group === 'P' ? 'PENGHASILAN' : c.group === 'Q' ? 'POTONGAN' : c.label)));
  const h2 = ws.addRow(cols.map((c) => (c.group ? c.label : '')));
  cols.forEach((c, i) => {
    if (!c.group) ws.mergeCells(h1.number, i + 1, h2.number, i + 1);
  });
  for (const g of ['P', 'Q'] as const) {
    const ix = cols.map((c, i) => (c.group === g ? i + 1 : 0)).filter(Boolean);
    ws.mergeCells(h1.number, ix[0], h1.number, ix[ix.length - 1]);
  }
  for (const r of [h1, h2]) {
    r.height = r === h2 ? 30 : 18;
    for (let c = 1; c <= last; c++) {
      const cell = r.getCell(c);
      cell.font = { bold: true, size: 9 };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
      cell.border = border;
    }
  }

  const first = h2.number + 1;
  const NUMFMT = '#,##0;-#,##0;"-"';
  const potKeys = cols.filter((c) => c.group === 'Q' && c.key !== 'totalPot').map((c) => c.key);
  rows.forEach((r, i) => {
    const v = values(r);
    const n = first + i;
    const val = (k: string): ExcelJS.CellValue => {
      switch (k) {
        case 'no': return i + 1;
        case 'name': return r.user.fullName;
        case 'pos': return position(r, m);
        case 'perDay': return r.dailyWage;
        case 'paid': return r.absentDays ?? r.alfa;
        case 'alfa': return r.alfa;
        case 'workDays': return r.scheduledDays ?? r.workDays;
        case 'hadir': return r.present;
        case 'acc': return account(r);
        case 'gross': return { formula: `${L('base')}${n}+${L('extra')}${n}+${L('bonus')}${n}`, result: v.gross };
        case 'totalPot': return { formula: potKeys.map((p) => `${L(p)}${n}`).join('+'), result: v.totalPot };
        case 'net': return { formula: `MAX(0,${L('gross')}${n}-${L('totalPot')}${n})`, result: v.net };
        default: return v[k as keyof Vals];
      }
    };
    const row = ws.addRow(cols.map((c) => val(c.key)));
    cols.forEach((c, ci) => {
      const cell = row.getCell(ci + 1);
      cell.border = border;
      cell.font = { size: 10, bold: c.key === 'net' };
      if (c.money) cell.numFmt = NUMFMT;
      if (c.key === 'acc') cell.numFmt = '@';
      if (['no', 'alfa', 'workDays', 'hadir', 'paid'].includes(c.key)) cell.alignment = { horizontal: 'center' };
    });
  });
  const lastData = first + rows.length - 1;
  const tot = ws.addRow(['JUMLAH']);
  ws.mergeCells(tot.number, 1, tot.number, 3);
  cols.forEach((c, ci) => {
    if (ci < 3 || ['acc', 'perDay', 'workDays', 'hadir', 'paid'].includes(c.key)) return;
    tot.getCell(ci + 1).value = rows.length ? { formula: `SUM(${L(c.key)}${first}:${L(c.key)}${lastData})` } : 0;
  });
  for (let c = 1; c <= last; c++) {
    const cell = tot.getCell(c);
    cell.border = border;
    cell.font = { bold: true, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
    if (cols[c - 1].money) cell.numFmt = NUMFMT;
  }
  tot.getCell(1).alignment = { horizontal: 'center' };

  ws.addRow([]);
  for (const n of notes(m, rows)) {
    const r = ws.addRow([`• ${n}`]);
    ws.mergeCells(r.number, 1, r.number, Math.min(last, 12));
    r.getCell(1).font = { size: 9, italic: true, color: { argb: 'FF4B5563' } };
  }
  ws.addRow([]);
  const sg = signer(m);
  ws.addRow(['', 'Mengetahui,']);
  ws.addRow(['', m.kop.companyName]);
  ws.addRow([]);
  ws.addRow([]);
  ws.addRow([]);
  const nm = ws.addRow(['', sg.name || '(.................................)']);
  nm.getCell(2).font = { bold: true, underline: !!sg.name };
  ws.addRow(['', sg.title]);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}
