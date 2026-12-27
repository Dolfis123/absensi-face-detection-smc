import { Shift, ShiftBreak, ShiftSlot, SlotType } from '../models';
import { hhmmToMinutes, isOvernight, shiftSpan } from '../utils/time';
import { getLateTolerance } from './settings';

export type ShiftWithSlots = Shift & { slots: ShiftSlot[]; breakConfig: ShiftBreak | null };

export async function loadShifts(): Promise<Map<number, ShiftWithSlots>> {
  const shifts = (await Shift.findAll({
    include: [
      { model: ShiftSlot, as: 'slots' },
      { model: ShiftBreak, as: 'breakConfig' },
    ],
    order: [
      ['id', 'ASC'],
      [{ model: ShiftSlot, as: 'slots' }, 'sortOrder', 'ASC'],
    ],
  })) as ShiftWithSlots[];
  return new Map(shifts.map((s) => [s.id, s]));
}

/** Batas akhir slot. Absen Masuk masih diterima (status TERLAMBAT) sampai toleransi habis. */
export function slotDeadline(slot: Pick<ShiftSlot, 'type' | 'windowEnd'> & { shiftId?: number | null }, lateToleranceMin = getLateTolerance(slot.shiftId)): number {
  const end = hhmmToMinutes(slot.windowEnd);
  return slot.type === 'MASUK' ? end + lateToleranceMin : end;
}

type Hours = { startTime: string; endTime: string };
/**
 * Jendela absen dalam menit sejak 00:00 tanggal jadwal. Untuk shift yang melewati tengah malam
 * (mis. 18:00–00:00), Absen Pulang 00:00–00:30 adalah menit 1440–1470: tetap milik tanggal jadwalnya.
 */
export function slotWindow(shift: Hours, slot: Pick<ShiftSlot, 'type' | 'windowStart' | 'windowEnd'>) {
  let start = hhmmToMinutes(slot.windowStart);
  let end = hhmmToMinutes(slot.windowEnd);
  if (slot.type === 'PULANG' && isOvernight(shift) && start < shiftSpan(shift).start) start += 24 * 60;
  if (isOvernight(shift)) while (end < start) end += 24 * 60;
  return { start, end };
}
/** Batas akhir slot termasuk toleransi terlambat, dalam menit sejak 00:00 tanggal jadwal. */
export const slotCloses = (shift: Hours, slot: Pick<ShiftSlot, 'type' | 'windowStart' | 'windowEnd'> & { shiftId?: number | null }, lateToleranceMin = getLateTolerance(slot.shiftId)) =>
  slotWindow(shift, slot).end + (slot.type === 'MASUK' ? lateToleranceMin : 0);

/** Empat shift dasar; shift lain (Shift Malam & buatan sendiri) digilir sesuai jumlah orang per hari yang diatur. */
export const BASE_SHIFT_CODES = ['SHIFT_1', 'SHIFT_2', 'SHIFT_SIANG', 'SHIFT_PENUH'];
const DEFAULT_COLOR: Record<string, string> = { SHIFT_1: '#FACC15', SHIFT_2: '#1D4ED8', SHIFT_SIANG: '#0D9488', SHIFT_PENUH: '#7C3AED', SHIFT_MALAM: '#111827' };
const DEFAULT_SHORT: Record<string, string> = { SHIFT_PENUH: 'PENUH', SHIFT_SIANG: 'SIANG', SHIFT_MALAM: 'MALAM' };
/** Warna kotak & tulisan shift di jadwal. Tulisan hitam di warna terang, putih di warna gelap. */
export function shiftStyle(s: Pick<Shift, 'code' | 'color'>) {
  const fill = s.color ?? DEFAULT_COLOR[s.code] ?? '#F97316';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
  return { fill, ink: (r * 299 + g * 587 + b * 114) / 1000 >= 150 ? '#111827' : '#FFFFFF' };
}
export const shiftSymbol = (s: Pick<Shift, 'code' | 'name' | 'shortLabel'>) => (s.shortLabel || DEFAULT_SHORT[s.code] || s.name.replace(/^Shift\s*/i, 'S').slice(0, 6)).toUpperCase();

export interface SlotInput {
  type: SlotType;
  windowStart: string;
  windowEnd: string;
}

export interface BreakInput {
  enabled: boolean;
  windowStart: string;
  windowEnd: string;
  maxMinutes: number;
  toleranceMinutes: number;
}

/** Istirahat yang aktif untuk shift ini, atau null. */
export const activeBreak = (shift: ShiftWithSlots): BreakInput | null => (shift.breakConfig?.enabled ? shift.breakConfig : null);

/** Batas terakhir tap "Selesai Istirahat": gelombang terakhir mulai di windowEnd, ditambah durasi + toleransi. */
export const breakReturnDeadline = (b: BreakInput) => hhmmToMinutes(b.windowEnd) + b.maxMinutes + b.toleranceMinutes;

/**
 * Validasi aturan jam shift. Mengembalikan pesan kesalahan pertama, atau null bila valid.
 * Jam selesai ≤ jam mulai berarti selesai besoknya (mis. 18:00–00:00); Absen Masuk & istirahat tetap di hari jadwal.
 */
export function validateShiftTimes(
  shiftName: string,
  startTime: string,
  endTime: string,
  slots: SlotInput[],
  lateToleranceMin: number,
  breakCfg?: BreakInput | null,
): string | null {
  const m = hhmmToMinutes;
  const hours = { startTime, endTime };
  const span = shiftSpan(hours);
  if (startTime === endTime) return `${shiftName}: jam selesai kerja tidak boleh sama dengan jam mulai`;
  if (span.end - span.start > 16 * 60) return `${shiftName}: jam kerja lebih dari 16 jam. Periksa jam mulai dan selesai`;
  for (const s of slots) {
    const w = slotWindow(hours, s);
    if (w.end - w.start > 12 * 60) return `${shiftName}: jendela Absen ${label(s.type)} harus berakhir setelah dibuka`;
    if (w.start >= w.end) return `${shiftName}: jendela Absen ${label(s.type)} harus berakhir setelah dibuka`;
  }
  for (let i = 1; i < slots.length; i++) {
    const prev = slots[i - 1];
    const cur = slots[i];
    if (slotWindow(hours, cur).start <= slotCloses(hours, prev, lateToleranceMin)) {
      const extra = prev.type === 'MASUK' ? ` (termasuk toleransi terlambat ${lateToleranceMin} menit)` : '';
      return `${shiftName}: jendela Absen ${label(cur.type)} (${cur.windowStart}) harus dibuka setelah batas Absen ${label(prev.type)}${extra}`;
    }
  }
  const masuk = slots.find((s) => s.type === 'MASUK');
  if (masuk && slotDeadline(masuk, lateToleranceMin) >= 24 * 60) {
    return `${shiftName}: batas terlambat Absen Masuk melewati tengah malam`;
  }

  if (breakCfg?.enabled) {
    const ws = m(breakCfg.windowStart);
    const we = m(breakCfg.windowEnd);
    const returnBy = breakReturnDeadline(breakCfg);
    if (ws >= we) return `${shiftName}: rentang mulai istirahat harus berakhir setelah dibuka`;
    if (masuk && ws <= slotDeadline(masuk, lateToleranceMin)) {
      return `${shiftName}: istirahat (${breakCfg.windowStart}) harus dimulai setelah batas Absen Masuk (termasuk toleransi terlambat ${lateToleranceMin} menit)`;
    }
    const pulang = slots.find((s) => s.type === 'PULANG');
    if (pulang && returnBy >= slotWindow(hours, pulang).start) {
      return `${shiftName}: batas terakhir Selesai Istirahat (${fmt(returnBy)}, yaitu ${breakCfg.windowEnd} + ${breakCfg.maxMinutes} menit + toleransi ${breakCfg.toleranceMinutes} menit) harus sebelum Absen Pulang dibuka (${pulang.windowStart})`;
    }
    if (returnBy >= 24 * 60) return `${shiftName}: batas Selesai Istirahat melewati tengah malam`;
  }
  return null;
}

const fmt = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export type SlotResolution =
  | { ok: true; slotType: SlotType; status: 'TEPAT_WAKTU' | 'TERLAMBAT'; breakMinutes?: number }
  | { ok: false; reason: string };

/**
 * Menentukan absen yang sedang aktif untuk shift karyawan, berdasarkan menit WIT sejak 00:00 tanggal
 * jadwalnya (lewat tengah malam = 1440 ke atas, jam server) dan absen yang sudah tercatat (beserta jamnya).
 * Untuk istirahat: tap pertama = Mulai Istirahat, tap berikutnya = Selesai Istirahat.
 */
export function resolveActiveSlot(
  shift: ShiftWithSlots,
  nowMinutes: number,
  recorded: Map<SlotType, { localTime: string }>,
  // Koordinator Lapangan hanya absen Masuk & Pulang (tanpa istirahat)
  opts: { allowBreak: boolean } = { allowBreak: true },
): SlotResolution {
  // Lewat batas terlambat tanpa Absen Masuk = ALFA. Tidak bisa lagi absen apa pun hari itu
  // (Pulang / istirahat), supaya status tidak berubah menjadi "Absen Sekali".
  const masuk = shift.slots.find((s) => s.type === 'MASUK');
  if (masuk && !recorded.has('MASUK') && nowMinutes > slotDeadline(masuk)) {
    return {
      ok: false,
      reason: `Anda tidak absen masuk sampai batas terlambat ${fmt(slotDeadline(masuk))} WIT, jadi hari ini tercatat ALFA. Absen pulang tidak bisa dilakukan dan status tetap Alfa.`,
    };
  }
  for (const slot of shift.slots) {
    const { start, end } = slotWindow(shift, slot);
    if (nowMinutes < start || nowMinutes > slotCloses(shift, slot)) continue;
    if (recorded.has(slot.type)) {
      return { ok: false, reason: `Absen ${label(slot.type)} sudah tercatat sebelumnya` };
    }
    const late = nowMinutes > end;
    return { ok: true, slotType: slot.type, status: late ? 'TERLAMBAT' : 'TEPAT_WAKTU' };
  }

  const b = opts.allowBreak ? activeBreak(shift) : null;
  const started = recorded.get('ISTIRAHAT');
  const back = recorded.get('KEMBALI');
  if (b) {
    const ws = hhmmToMinutes(b.windowStart);
    const we = hhmmToMinutes(b.windowEnd);
    const returnBy = breakReturnDeadline(b);
    if (started && !back && nowMinutes <= returnBy) {
      const minutes = Math.max(0, nowMinutes - hhmmToMinutes(started.localTime));
      const over = minutes > b.maxMinutes + b.toleranceMinutes;
      return { ok: true, slotType: 'KEMBALI', status: over ? 'TERLAMBAT' : 'TEPAT_WAKTU', breakMinutes: minutes };
    }
    if (!started && nowMinutes >= ws && nowMinutes <= we) {
      return { ok: true, slotType: 'ISTIRAHAT', status: 'TEPAT_WAKTU' };
    }
    if (started && back && nowMinutes >= ws && nowMinutes <= returnBy) {
      return {
        ok: false,
        reason: `Absen istirahat hari ini sudah lengkap (mulai ${started.localTime.slice(0, 5)}, selesai ${back.localTime.slice(0, 5)})`,
      };
    }
    if (started && !back && nowMinutes > returnBy) {
      return {
        ok: false,
        reason: `Batas absen Selesai Istirahat (${fmt(returnBy)}) sudah lewat. Laporkan ke Koordinator agar dikoreksi.`,
      };
    }
  }

  const upcoming = [
    ...shift.slots.map((s) => ({ name: label(s.type), at: slotWindow(shift, s).start, start: s.windowStart, end: s.windowEnd })),
    ...(b && !started ? [{ name: label('ISTIRAHAT'), at: hhmmToMinutes(b.windowStart), start: b.windowStart, end: b.windowEnd }] : []),
  ]
    .filter((x) => x.at > nowMinutes)
    .sort((x, y) => x.at - y.at);
  if (upcoming[0]) {
    const n = upcoming[0];
    return { ok: false, reason: `Belum waktunya absen. Absen ${n.name} ${shift.name} dibuka ${n.start}–${n.end} WIT` };
  }
  return { ok: false, reason: `Seluruh jendela absensi ${shift.name} hari ini sudah ditutup` };
}

export const label = (t: SlotType) =>
  ({ MASUK: 'Masuk', ISTIRAHAT: 'Mulai Istirahat', KEMBALI: 'Selesai Istirahat', PULANG: 'Pulang' })[t];
