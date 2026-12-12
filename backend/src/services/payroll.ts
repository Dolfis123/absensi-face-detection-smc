/**
 * Rekap upah berdasarkan kehadiran (khusus Super Admin).
 *
 * Aturan upah (kesepakatan manajemen, dijelaskan ke petugas):
 *  - Upah per hari TETAP = upah bulanan ÷ 26 (26 hari kerja, 4 kali Off sebulan), mis. 2.500.000 ÷ 26 = Rp 96.154.
 *  - Petugas yang bertugas sepanjang periode: masuk semua hari kerja = upah bulanan penuh (berapa pun jumlah
 *    hari kerjanya: 25, 26, 27, … 30). Setiap hari TIDAK MASUK (Alfa, izin, sakit, cuti) dipotong 1 × upah per hari.
 *  - Petugas yang hanya bertugas sebagian periode (baru masuk / keluar di tengah periode): hari masuk × upah per hari.
 *  - Hanya hari masuk yang dibayar (no work no pay, PKWT Pasal 8).
 *  - Shift tambahan (dicatat Koordinator): lanjut satu shift penuh / dipanggil saat Off → + nominal penuh;
 *    lanjut sebagian shift (jamnya bertabrakan dengan shift sendiri, mis. Siang → Shift 2 = +1,5 jam) → nominal tetap (bawaan Rp 50.000).
 *    Kedua nominal diatur di Pengaturan (bawaan penuh Rp 96.154, sebagian Rp 50.000).
 *  - Potongan lain (terlambat, absen sekali, BPJS) tersedia tetapi mati secara bawaan.
 *  - Bonus kehadiran sempurna & Petugas Terbaik (penambah, nominal diatur Super Admin).
 *  - PPh 21 (TER kategori A): 0% untuk penghasilan bruto sebulan s.d. Rp 5.400.000; di atas itu ditandai untuk HRD.
 */
import { AppSetting, Role, sequelize, ShiftChangeLog } from '../models';
import type { DayRecord, Summary } from './recapService';

export interface BpjsSettings {
  enabled: boolean;
  /** Persen dari upah pokok, dipotong dari upah pekerja */
  employee: { kesehatan: number; jht: number; jp: number };
  /** Persen dari upah pokok, ditanggung perusahaan (tidak mengurangi upah) */
  company: { kesehatan: number; jht: number; jp: number; jkk: number; jkm: number };
}

/**
 * Potongan "absen sekali" (absen Masuk tetapi tidak absen Pulang):
 *  NONE = tanpa potongan uang (hanya tercatat & bonus kehadiran hilang) · HALF_DAY = ½ upah per hari per kejadian
 *  NOMINAL = nominal tetap per kejadian · ACCUMULATE = setiap N kali dalam periode → M × upah per hari
 */
export type AbsenSekaliMode = 'NONE' | 'HALF_DAY' | 'NOMINAL' | 'ACCUMULATE';

export interface PayrollSettings {
  /** Upah per hari = upah bulanan ÷ angka ini (bawaan 26) */
  dailyDivisor: number;
  /**
   * Upah shift tambahan (nominal, diatur Super Admin): fullAmount = lanjut satu shift penuh / dipanggil saat Off,
   * partialAmount = lanjut sebagian shift. (multiplier: sisa pengaturan lama, tidak dipakai lagi)
   */
  extraShift: { enabled: boolean; fullAmount: number; partialAmount: number; multiplier?: number };
  defaultWageKaryawan: number;
  defaultWageKoordinator: number;
  lateDeduction: { enabled: boolean; perCount: number; days: number };
  absenSekaliDeduction: { mode: AbsenSekaliMode; amount: number; perCount: number; days: number };
  perfectBonus: { enabled: boolean; amount: number; allowLeave: boolean };
  bestEmployee: { enabled: boolean; count: number; amounts: number[] };
  bpjs: BpjsSettings;
  /** Penanda tangan "Mengetahui" pada Daftar Pembayaran Gaji; kosong = memakai HRD di Profil Perusahaan */
  payslipSigner: { name: string; title: string };
}

/** Batas bruto sebulan yang masih kena tarif efektif PPh 21 0% (TER kategori A, PP 58/2023) */
export const PPH21_ZERO_LIMIT = 5_400_000;

export const DEFAULT_PAYROLL: PayrollSettings = {
  dailyDivisor: 26,
  extraShift: { enabled: true, fullAmount: 96_154, partialAmount: 50_000 },
  defaultWageKaryawan: 2_500_000,
  defaultWageKoordinator: 4_000_000,
  lateDeduction: { enabled: false, perCount: 5, days: 1 },
  // Bawaan: tanpa potongan uang
  absenSekaliDeduction: { mode: 'NONE', amount: 25_000, perCount: 3, days: 1 },
  perfectBonus: { enabled: true, amount: 0, allowLeave: false },
  bestEmployee: { enabled: true, count: 3, amounts: [0, 0, 0] },
  // BPJS tersedia tetapi MATI secara bawaan (gaji dibayar penuh tanpa potongan BPJS sampai diaktifkan)
  bpjs: {
    enabled: false,
    employee: { kesehatan: 1, jht: 2, jp: 1 },
    company: { kesehatan: 4, jht: 3.7, jp: 2, jkk: 0.24, jkm: 0.3 },
  },
  payslipSigner: { name: '', title: 'Direktur' },
};

const KEY = 'payrollSettings';

export async function getPayrollSettings(): Promise<PayrollSettings> {
  const row = await AppSetting.findByPk(KEY);
  if (!row) return DEFAULT_PAYROLL;
  try {
    const v = JSON.parse(row.value) as Partial<PayrollSettings>;
    return {
      ...DEFAULT_PAYROLL,
      ...v,
      extraShift: { ...DEFAULT_PAYROLL.extraShift, ...v.extraShift },
      lateDeduction: { ...DEFAULT_PAYROLL.lateDeduction, ...v.lateDeduction },
      absenSekaliDeduction: { ...DEFAULT_PAYROLL.absenSekaliDeduction, ...v.absenSekaliDeduction },
      perfectBonus: { ...DEFAULT_PAYROLL.perfectBonus, ...v.perfectBonus },
      bestEmployee: { ...DEFAULT_PAYROLL.bestEmployee, ...v.bestEmployee },
      bpjs: {
        ...DEFAULT_PAYROLL.bpjs,
        ...v.bpjs,
        employee: { ...DEFAULT_PAYROLL.bpjs.employee, ...v.bpjs?.employee },
        company: { ...DEFAULT_PAYROLL.bpjs.company, ...v.bpjs?.company },
      },
      payslipSigner: { ...DEFAULT_PAYROLL.payslipSigner, ...v.payslipSigner },
    };
  } catch {
    return DEFAULT_PAYROLL;
  }
}

export async function savePayrollSettings(next: PayrollSettings, actorId: number) {
  const before = await getPayrollSettings();
  await sequelize.transaction(async (transaction) => {
    await AppSetting.upsert({ key: KEY, value: JSON.stringify(next) }, { transaction });
    await ShiftChangeLog.create({ actorId, target: 'Pengaturan upah kehadiran', before, after: next }, { transaction });
  });
}

export interface PayInput {
  user: { id: number; fullName: string; nik: string; role: Role };
  baseWage: number;
  summary: Summary;
  days: DayRecord[];
  /** Hari kerja terjadwal sepanjang periode menurut roster (tanpa Off & libur) */
  scheduledDays?: number;
  /** Roster mencakup awal s.d. akhir periode (bukan karyawan baru / keluar di tengah periode) */
  fullPeriod?: boolean;
  /** Tanggal shift tambahan dalam periode (dobel & masuk saat Off) */
  extraShiftDates?: string[];
  /** Bagian dari extraShiftDates: dipanggil masuk saat jadwal Off */
  extraOffDates?: string[];
  /** Bagian dari extraShiftDates: lanjut sebagian shift (dibayar nominal tetap) */
  extraPartialDates?: string[];
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export interface PayRow {
  user: PayInput['user'];
  /** Upah bulanan (batas tertinggi upah yang dibayar) */
  baseWage: number;
  /** Upah per hari = upah bulanan ÷ pembagi tetap (26) */
  dailyWage: number;
  /** Hari dibayar = hari masuk (hadir) */
  paidDays: number;
  /** Hari tidak masuk (Alfa + izin + sakit + cuti) — masing-masing dipotong 1 × upah per hari */
  absentDays: number;
  /** Bertugas sepanjang periode → upah bulanan − hari tidak masuk × upah per hari */
  fullPeriod: boolean;
  /** Masuk semua hari kerja → upah bulanan penuh */
  fullMonth: boolean;
  /** Upah dari kehadiran */
  earned: number;
  /** Shift tambahan (dobel) */
  extraShifts: number;
  extraShiftDates: string[];
  /** Tanggal masuk saat jadwal Off (bagian dari extraShiftDates) */
  extraOffDates: string[];
  /** Tanggal lanjut sebagian shift (bagian dari extraShiftDates) */
  extraPartialDates: string[];
  extraShiftPay: number;
  /** Hari kerja terjadwal dalam periode (roster, tanpa Off & libur) */
  scheduledDays: number;
  /** Pembagi yang dipakai untuk upah per hari */
  divisor: number;
  workDays: number;
  present: number;
  onTime: number;
  lateCount: number;
  absenSekali: number;
  alfa: number;
  leave: { izin: number; sakit: number; cuti: number };
  offDays: number;
  breakIssues: number;
  /** Rata-rata menit absen Masuk sebelum jam mulai shift (positif = datang lebih awal); penentu bila nilai lain sama */
  avgEarlyMinutes: number | null;
  alfaDates: string[];
  lateDates: string[];
  absenSekaliDates: string[];
  /** (Slip lama) potongan mangkir dari upah pokok; aturan sekarang: hari mangkir tidak dibayar */
  deductPerDay?: number;
  deductMangkir?: number;
  /** Potongan terlambat menurut aturan (selalu dihitung); hanya mengurangi upah bila diaktifkan */
  lateUnits: number;
  lateSimulated: number;
  deductLate: number;
  /** Potongan absen sekali (0 bila mode NONE) */
  deductAbsenSekali: number;
  perfect: boolean;
  bonusPerfect: number;
  rank: number | null;
  bonusRank: number;
  totalDeduction: number;
  totalBonus: number;
  /** Upah dari kehadiran − potongan lain + bonus, sebelum BPJS & PPh */
  takeHome: number;
  /** Upah yang dibayar kurang dari separuh upah bulanan — perlu diperiksa HRD */
  heavyDeduction: boolean;
  /** Upah dari kehadiran + bonus/insentif (jumlah kotor) */
  gross: number;
  /** Iuran BPJS bagian pekerja (dipotong dari upah) */
  bpjsEmployee: { kesehatan: number; jht: number; jp: number; total: number };
  /** Iuran BPJS bagian perusahaan (tidak mengurangi upah) */
  bpjsCompany: { kesehatan: number; jht: number; jp: number; jkk: number; jkm: number; total: number };
  pph21: number;
  /** Bruto di atas batas TER 0% → PPh 21 perlu dihitung HRD */
  pph21Check: boolean;
  /** Gaji bersih yang ditransfer = takeHome − BPJS pekerja − PPh 21 */
  netPay: number;
}

/** Iuran BPJS dari upah pokok penuh (dibulatkan per komponen). */
export function bpjsOf(baseWage: number, b: BpjsSettings) {
  const pct = (p: number) => (b.enabled ? Math.round((baseWage * p) / 100) : 0);
  const e = { kesehatan: pct(b.employee.kesehatan), jht: pct(b.employee.jht), jp: pct(b.employee.jp) };
  const c = { kesehatan: pct(b.company.kesehatan), jht: pct(b.company.jht), jp: pct(b.company.jp), jkk: pct(b.company.jkk), jkm: pct(b.company.jkm) };
  return {
    employee: { ...e, total: e.kesehatan + e.jht + e.jp },
    company: { ...c, total: c.kesehatan + c.jht + c.jp + c.jkk + c.jkm },
  };
}

/** Hitung rekap upah satu bulan dari data kehadiran. Fungsi murni (tanpa database). */
export function computePayroll(inputs: PayInput[], s: PayrollSettings, shiftStart: Map<number, string> = new Map()): PayRow[] {
  const rows: PayRow[] = inputs.map(({ user, baseWage, summary, days, scheduledDays, fullPeriod: fp, extraShiftDates = [], extraOffDates = [], extraPartialDates = [] }) => {
    const early = days
      .filter((d) => d.slots.MASUK && d.shiftId !== null && shiftStart.has(d.shiftId))
      .map((d) => toMin(shiftStart.get(d.shiftId!)!) - toMin(d.slots.MASUK!.time));
    const leaveDays = summary.izin + summary.sakit + summary.cuti;
    // Tanpa data roster sepanjang periode, pakai hari kerja yang tercatat di rekap
    const sched = scheduledDays ?? summary.hariKerja + leaveDays;
    const divisor = s.dailyDivisor > 0 ? s.dailyDivisor : 26;
    const dailyWage = Math.round(baseWage / divisor);
    // Terlambat = absen Masuk berstatus Terlambat, termasuk hari "Absen Sekali" yang masuknya terlambat
    const lateDates = days.filter((d) => d.slots.MASUK?.status === 'TERLAMBAT').map((d) => d.date);
    const alfaDates = days.filter((d) => d.status === 'ALFA').map((d) => d.date);
    const absenSekaliDates = days.filter((d) => d.status === 'ABSEN_SEKALI').map((d) => d.date);
    const lateUnits = s.lateDeduction.perCount > 0 ? Math.floor(lateDates.length / s.lateDeduction.perCount) * s.lateDeduction.days : 0;
    // Hanya hari masuk yang dibayar. Bertugas sepanjang periode: upah bulanan − hari tidak masuk × upah per hari
    // (masuk semua = upah bulanan penuh, berapa pun jumlah hari kerjanya). Sebagian periode: hari masuk × upah per hari.
    const paidDays = summary.hadir;
    const absentDays = alfaDates.length + leaveDays;
    const fullPeriod = fp ?? true;
    const earned = fullPeriod ? Math.max(0, baseWage - absentDays * dailyWage) : Math.min(baseWage, paidDays * dailyWage);
    const fullMonth = fullPeriod && absentDays === 0 && paidDays > 0;
    const xs = s.extraShift ?? DEFAULT_PAYROLL.extraShift;
    const nPartial = extraPartialDates.length;
    const extraShiftPay = xs.enabled ? Math.round((extraShiftDates.length - nPartial) * (xs.fullAmount ?? 96_154) + nPartial * (xs.partialAmount ?? 50_000)) : 0;
    const perDays = (n: number) => Math.round(n * dailyWage);
    const lateSimulated = perDays(lateUnits);
    const deductLate = s.lateDeduction.enabled ? lateSimulated : 0;
    const ad = s.absenSekaliDeduction ?? DEFAULT_PAYROLL.absenSekaliDeduction;
    const nAbs = absenSekaliDates.length;
    const deductAbsenSekali =
      ad.mode === 'HALF_DAY'
        ? perDays(nAbs * 0.5)
        : ad.mode === 'NOMINAL'
          ? ad.amount * nAbs
          : ad.mode === 'ACCUMULATE' && ad.perCount > 0
            ? perDays(Math.floor(nAbs / ad.perCount) * ad.days)
            : 0;
    const perfect = summary.hariKerja > 0 && alfaDates.length === 0 && lateDates.length === 0 && absenSekaliDates.length === 0 && (s.perfectBonus.allowLeave || leaveDays === 0);
    return {
      user,
      baseWage,
      dailyWage,
      paidDays,
      absentDays,
      fullPeriod,
      fullMonth,
      earned,
      extraShifts: extraShiftDates.length,
      extraShiftDates: [...extraShiftDates].sort(),
      extraOffDates: [...extraOffDates].sort(),
      extraPartialDates: [...extraPartialDates].sort(),
      extraShiftPay,
      scheduledDays: sched,
      divisor,
      workDays: summary.hariKerja,
      present: summary.hadir,
      onTime: summary.tepatWaktu,
      lateCount: lateDates.length,
      absenSekali: absenSekaliDates.length,
      alfa: alfaDates.length,
      leave: { izin: summary.izin, sakit: summary.sakit, cuti: summary.cuti },
      offDays: summary.hariOff,
      breakIssues: summary.istirahatLebih + summary.lupaKembali,
      avgEarlyMinutes: early.length ? Math.round((early.reduce((a, b) => a + b, 0) / early.length) * 10) / 10 : null,
      alfaDates,
      lateDates,
      absenSekaliDates,
      lateUnits,
      lateSimulated,
      deductLate,
      deductAbsenSekali,
      perfect,
      bonusPerfect: s.perfectBonus.enabled && perfect ? s.perfectBonus.amount : 0,
      rank: null,
      bonusRank: 0,
      totalDeduction: 0,
      totalBonus: 0,
      takeHome: 0,
      heavyDeduction: false,
      gross: 0,
      bpjsEmployee: { kesehatan: 0, jht: 0, jp: 0, total: 0 },
      bpjsCompany: { kesehatan: 0, jht: 0, jp: 0, jkk: 0, jkm: 0, total: 0 },
      pph21: 0,
      pph21Check: false,
      netPay: 0,
    };
  });

  // Petugas Terbaik: tidak pernah mangkir dan terlambatnya belum mencapai batas potongan; urut dari yang paling disiplin
  if (s.bestEmployee.enabled && s.bestEmployee.count > 0) {
    const lateLimit = s.lateDeduction.perCount > 0 ? s.lateDeduction.perCount : Infinity;
    const ranked = rows
      .filter((r) => r.workDays > 0 && r.alfa === 0 && r.lateCount < lateLimit)
      .sort(
        (a, b) =>
          Number(b.perfect) - Number(a.perfect) ||
          a.lateCount - b.lateCount ||
          a.absenSekali - b.absenSekali ||
          a.leave.izin + a.leave.cuti - (b.leave.izin + b.leave.cuti) ||
          a.breakIssues - b.breakIssues ||
          b.onTime / b.workDays - a.onTime / a.workDays ||
          // Bila semua sama: yang rata-rata datang paling awal sebelum jam mulai shift
          (b.avgEarlyMinutes ?? -999) - (a.avgEarlyMinutes ?? -999) ||
          a.user.fullName.localeCompare(b.user.fullName),
      );
    ranked.slice(0, s.bestEmployee.count).forEach((r, i) => {
      r.rank = i + 1;
      r.bonusRank = s.bestEmployee.amounts[i] ?? 0;
    });
  }

  for (const r of rows) {
    r.totalDeduction = Math.min(r.earned, r.deductLate + (r.deductAbsenSekali ?? 0));
    r.totalBonus = r.bonusPerfect + r.bonusRank;
    r.takeHome = r.earned + r.extraShiftPay - r.totalDeduction + r.totalBonus;
    r.heavyDeduction = r.earned < r.baseWage / 2;
    r.gross = r.earned + r.extraShiftPay + r.totalBonus;
    const b = bpjsOf(r.baseWage, s.bpjs ?? DEFAULT_PAYROLL.bpjs);
    r.bpjsEmployee = b.employee;
    r.bpjsCompany = b.company;
    // Bruto PPh 21 = upah + bonus + iuran JKK/JKM/BPJS Kesehatan yang dibayar perusahaan
    const bruto = r.takeHome + b.company.jkk + b.company.jkm + b.company.kesehatan;
    r.pph21 = 0;
    r.pph21Check = bruto > PPH21_ZERO_LIMIT;
    // Tidak pernah minus (mis. mangkir sepanjang periode sementara BPJS aktif)
    r.netPay = Math.max(0, r.takeHome - r.bpjsEmployee.total - r.pph21);
  }
  return rows.sort((a, b) => a.user.fullName.localeCompare(b.user.fullName));
}

/** Lanjut sebagian shift = jam shift tambahan bertabrakan dengan shift sendiri hari itu (mis. Siang 14–21 → Shift 2 16–22.30). */
export function isPartialExtra(own: { startTime: string; endTime: string } | undefined, target: { startTime: string; endTime: string }) {
  if (!own) return false;
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  return Math.min(m(own.endTime), m(target.endTime)) - Math.max(m(own.startTime), m(target.startTime)) > 0;
}

export const rupiah = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;
