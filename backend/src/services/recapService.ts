import { Op } from 'sequelize';
import {
  Attendance,
  EmployeeSchedule,
  Holiday,
  LeaveRequest,
  ATTENDEE_ROLES,
  LeaveType,
  Role,
  takesBreak,
  SlotType,
  User,
} from '../models';
import { eachDate, minutesSince, witNow } from '../utils/time';
import { getBreakTrackingSince } from './settings';
import { activeBreak, breakReturnDeadline, loadShifts, slotCloses } from './shiftService';
import { getTestAccountIds } from './testAccounts';
import { activeMarks } from './notWorking';

export type DayStatus =
  | 'TEPAT_WAKTU'
  | 'TERLAMBAT'
  | 'ALFA'
  | 'IZIN'
  | 'SAKIT'
  | 'CUTI'
  | 'LIBUR'
  | 'OFF' // tidak ada jadwal di roster (belum dijadwalkan)
  | 'DAY_OFF' // hari Off yang ditetapkan di roster (libur pribadi)
  | 'BELUM' // jendela masuk belum lewat
  // Hadir tapi absennya tidak lengkap: hanya Masuk (tidak absen Pulang) atau tanpa absen Masuk
  | 'ABSEN_SEKALI';

export interface DayRecord {
  date: string;
  shiftId: number | null;
  shiftName: string | null;
  status: DayStatus;
  note: string | null;
  slots: Partial<Record<SlotType, { time: string; status: string; source: string }>>;
  /** Ringkasan istirahat bergantian hari itu; null bila tidak ada istirahat. */
  break: BreakInfo | null;
}

export interface BreakInfo {
  start: string | null; // HH:MM:SS
  end: string | null;
  minutes: number | null;
  over: boolean; // melewati durasi maksimal + toleransi
  missingReturn: boolean; // mulai istirahat tapi tidak absen kembali sampai batas
  onBreak: boolean; // hari ini, sedang istirahat
}

export interface Summary {
  /** hadir = tepatWaktu + terlambat + absenSekali */
  hadir: number;
  tepatWaktu: number;
  terlambat: number;
  absenSekali: number;
  izin: number;
  sakit: number;
  cuti: number;
  alfa: number;
  libur: number;
  /** Hari Off (libur pribadi) yang ditetapkan di roster */
  hariOff: number;
  hariKerja: number;
  istirahatLebih: number;
  lupaKembali: number;
}

export interface EmployeeRecap {
  user: { id: number; fullName: string; nik: string; phone: string; role: Role };
  summary: Summary;
  days: DayRecord[];
}

const emptySummary = (): Summary => ({
  hadir: 0,
  tepatWaktu: 0,
  terlambat: 0,
  absenSekali: 0,
  izin: 0,
  sakit: 0,
  cuti: 0,
  alfa: 0,
  libur: 0,
  hariOff: 0,
  hariKerja: 0,
  istirahatLebih: 0,
  lupaKembali: 0,
});

/**
 * Status hari kerja dari absen yang tercatat (hari yang dijadwalkan, bukan libur/izin).
 * - Masuk + Pulang (atau Pulang belum ditutup) → Tepat Waktu / Terlambat sesuai Absen Masuk
 * - Masuk tanpa Pulang setelah jendela Pulang tutup → Absen Sekali "Hanya absen masuk"
 * - Tanpa Masuk → Alfa (sejak NO_MASUK_ALFA_SINCE). Absen lain (mis. Pulang) tidak menolong:
 *   lewat batas terlambat berarti Alfa, itu risiko petugas. Sebelum tanggal itu: Absen Sekali (aturan lama).
 * - Tidak ada absen sama sekali → Alfa (bila jendela Masuk sudah lewat) / Belum
 */
/** Mulai tanggal ini, hari tanpa Absen Masuk selalu Alfa walau ada absen Pulang (riwayat sebelumnya tidak diubah). */
export const NO_MASUK_ALFA_SINCE = '2026-11-16';

export function classifyAttendance(
  atts: { slotType: SlotType; status: string }[],
  masukClosed: boolean,
  pulangClosed: boolean,
  noMasukIsAlfa = true,
): { status: DayStatus; note: string | null } {
  const masuk = atts.find((a) => a.slotType === 'MASUK');
  const pulang = atts.find((a) => a.slotType === 'PULANG');
  if (masuk) {
    if (!pulang && pulangClosed) {
      return { status: 'ABSEN_SEKALI', note: masuk.status === 'TERLAMBAT' ? 'Hanya absen masuk (masuk terlambat)' : 'Hanya absen masuk' };
    }
    return { status: masuk.status === 'TERLAMBAT' ? 'TERLAMBAT' : 'TEPAT_WAKTU', note: null };
  }
  if (atts.length > 0 && noMasukIsAlfa) {
    return masukClosed ? { status: 'ALFA', note: 'Tidak absen masuk sampai batas terlambat' } : { status: 'BELUM', note: null };
  }
  if (atts.length > 0) {
    return { status: 'ABSEN_SEKALI', note: pulang && atts.length === 1 ? 'Hanya absen pulang' : 'Tidak absen masuk' };
  }
  return masukClosed ? { status: 'ALFA', note: null } : { status: 'BELUM', note: null };
}

const toMinutes = (hhmmss: string) => Number(hhmmss.slice(0, 2)) * 60 + Number(hhmmss.slice(3, 5));

/**
 * Menyusun status kehadiran per hari. Prioritas: Libur → hari Off di roster → Izin/Sakit/Cuti (disetujui)
 * → tidak dijadwalkan → Masuk + Pulang lengkap (Tepat Waktu / Terlambat)
 * → absen tidak lengkap (Absen Sekali) → Alfa / Belum.
 */
/**
 * Rekap kehadiran. Tanpa `userIds` (laporan, monitoring, upah, disiplin): akun uji coba tidak diikutkan,
 * dan akun nonaktif hanya diikutkan bila punya jadwal kerja / absen di periode itu (mis. keluar di tengah bulan).
 */
export async function buildRecap(from: string, to: string, userIds?: number[]): Promise<EmployeeRecap[]> {
  const testIds = userIds ? new Set<number>() : await getTestAccountIds();
  const users = (
    await User.findAll({
      where: { role: [...ATTENDEE_ROLES], ...(userIds ? { id: userIds } : {}) },
      order: [['fullName', 'ASC']],
    })
  ).filter((u) => !testIds.has(u.id));
  const ids = users.map((u) => u.id);
  if (ids.length === 0) return [];

  const [shifts, schedules, attendances, leaves, holidays, marks] = await Promise.all([
    loadShifts(),
    EmployeeSchedule.findAll({ where: { userId: ids, date: { [Op.between]: [from, to] } } }),
    Attendance.findAll({ where: { userId: ids, date: { [Op.between]: [from, to] }, active: true } }),
    LeaveRequest.findAll({
      where: {
        userId: ids,
        status: 'APPROVED',
        startDate: { [Op.lte]: to },
        endDate: { [Op.gte]: from },
      },
    }),
    Holiday.findAll({ where: { date: { [Op.between]: [from, to] } } }),
    activeMarks(from, to, ids),
  ]);

  const holidayByDate = new Map(holidays.map((h) => [h.date, h.name]));
  const scheduleKey = (u: number, d: string) => `${u}|${d}`;
  const scheduleMap = new Map(schedules.map((s) => [scheduleKey(s.userId, s.date), s.shiftId]));
  const attMap = new Map<string, Attendance[]>();
  for (const a of attendances) {
    const key = scheduleKey(a.userId, a.date);
    attMap.set(key, [...(attMap.get(key) ?? []), a]);
  }
  const now = witNow();
  const dates = eachDate(from, to);
  const trackingSince = getBreakTrackingSince();

  const rows = users.map((user) => {
    const summary = emptySummary();
    const days: DayRecord[] = dates.map((date) => {
      const shiftId = scheduleMap.get(scheduleKey(user.id, date)) ?? null;
      const shift = shiftId ? shifts.get(shiftId) : undefined;
      const atts = attMap.get(scheduleKey(user.id, date)) ?? [];
      const slots: DayRecord['slots'] = {};
      for (const a of atts) slots[a.slotType] = { time: a.localTime, status: a.status, source: a.source };

      const leave = leaves.find((l) => l.userId === user.id && l.startDate <= date && l.endDate >= date);
      const base = { date, shiftId, shiftName: shift?.name ?? null, slots, break: null as BreakInfo | null };

      if (holidayByDate.has(date)) {
        summary.libur++;
        return { ...base, status: 'LIBUR', note: holidayByDate.get(date)! };
      }
      // Baris roster dengan shift kosong = hari Off yang sengaja ditetapkan (bukan Alfa).
      // Diperiksa sebelum izin/sakit/cuti: hari Off di tengah izin bukan hari kerja, jadi tidak memotong upah
      if (scheduleMap.has(scheduleKey(user.id, date)) && shiftId === null) {
        summary.hariOff++;
        return { ...base, status: 'DAY_OFF', note: 'Off (libur)' };
      }
      if (leave) {
        const key = leave.type.toLowerCase() as Lowercase<LeaveType>;
        summary[key]++;
        return { ...base, status: leave.type, note: leave.reason };
      }
      if (!shift) return { ...base, status: 'OFF', note: null };

      summary.hariKerja++;
      // Ditandai Super Admin "tidak bekerja" (absen tapi tidak bertugas) → Alfa, apa pun absennya
      const mark = marks.get(scheduleKey(user.id, date));
      if (mark) {
        summary.alfa++;
        return { ...base, status: 'ALFA', note: `Ditandai tidak bekerja: ${mark.reason}` };
      }
      const start = slots.ISTIRAHAT?.time ?? null;
      const end = slots.KEMBALI?.time ?? null;
      const b = takesBreak(user.role) ? activeBreak(shift) : null;
      if (start || end || b) {
        const returnBy = b ? breakReturnDeadline(b) : null;
        const pastReturn = date < now.date || (date === now.date && returnBy !== null && now.minutes > returnBy);
        base.break = {
          start,
          end,
          minutes: start && end ? Math.max(0, toMinutes(end) - toMinutes(start)) : null,
          over: slots.KEMBALI?.status === 'TERLAMBAT',
          missingReturn: !!start && !end && date >= trackingSince && pastReturn,
          onBreak: date === now.date && !!start && !end && !pastReturn,
        };
        if (base.break.over) summary.istirahatLebih++;
        if (base.break.missingReturn) summary.lupaKembali++;
      }
      const closedBy = (type: 'MASUK' | 'PULANG') => {
        const slot = shift.slots.find((s) => s.type === type);
        // Dihitung sejak 00:00 tanggal jadwal: Absen Pulang shift malam baru tutup besoknya (mis. 00:30)
        return !!slot && minutesSince(date, now) > slotCloses(shift, slot);
      };
      const result = classifyAttendance(
        atts.map((a) => ({ slotType: a.slotType, status: a.status })),
        closedBy('MASUK'),
        closedBy('PULANG'),
        date >= NO_MASUK_ALFA_SINCE,
      );
      if (result.status === 'TEPAT_WAKTU' || result.status === 'TERLAMBAT' || result.status === 'ABSEN_SEKALI') summary.hadir++;
      if (result.status === 'TEPAT_WAKTU') summary.tepatWaktu++;
      if (result.status === 'TERLAMBAT') summary.terlambat++;
      if (result.status === 'ABSEN_SEKALI') summary.absenSekali++;
      if (result.status === 'ALFA') summary.alfa++;
      return { ...base, ...result };
    });

    return {
      user: { id: user.id, fullName: user.fullName, nik: user.nik, phone: user.phone, role: user.role },
      summary,
      days,
      active: user.isActive,
    };
  });
  return rows
    .filter((r) => userIds || r.active || r.summary.hariKerja > 0 || r.days.some((d) => Object.keys(d.slots).length > 0))
    .map(({ active: _a, ...r }) => r);
}
