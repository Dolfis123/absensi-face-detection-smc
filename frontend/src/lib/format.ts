import { DayStatus, Role, SlotType } from './api';

export const ROLE_LABEL: Record<Role, string> = {
  SUPER_ADMIN: 'Super Admin',
  KOORDINATOR: 'Koordinator Lapangan',
  KARYAWAN: 'Karyawan Parkir',
};

export const SLOT_LABEL: Record<SlotType, string> = {
  MASUK: 'Masuk',
  ISTIRAHAT: 'Mulai Istirahat',
  KEMBALI: 'Selesai Istirahat',
  PULANG: 'Pulang',
};

/** Urutan tampilan absen dalam sehari. */
export const SLOT_ORDER: SlotType[] = ['MASUK', 'ISTIRAHAT', 'KEMBALI', 'PULANG'];

export const fmtMinutes = (m: number) => {
  if (m < 60) return `${m} menit`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} jam ${m % 60} menit` : `${h} jam`;
};

export interface StatusStyle {
  label: string;
  cls: string;
  dot: string;
}

export const STATUS_STYLE: Record<DayStatus, StatusStyle> = {
  TEPAT_WAKTU: { label: 'Tepat Waktu', cls: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/15', dot: 'bg-emerald-500' },
  TERLAMBAT: { label: 'Terlambat', cls: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20', dot: 'bg-amber-500' },
  ALFA: { label: 'Alfa', cls: 'bg-rose-50 text-rose-700 ring-1 ring-rose-600/15', dot: 'bg-rose-500' },
  IZIN: { label: 'Izin', cls: 'bg-sky-50 text-sky-700 ring-1 ring-sky-600/15', dot: 'bg-sky-500' },
  SAKIT: { label: 'Sakit', cls: 'bg-pink-50 text-pink-700 ring-1 ring-pink-600/15', dot: 'bg-pink-500' },
  CUTI: { label: 'Cuti', cls: 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-600/15', dot: 'bg-indigo-500' },
  LIBUR: { label: 'Libur', cls: 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/15', dot: 'bg-slate-500' },
  OFF: { label: 'Belum Dijadwalkan', cls: 'bg-slate-50 text-slate-500 ring-1 ring-slate-500/10', dot: 'bg-slate-300' },
  DAY_OFF: { label: 'Off', cls: 'bg-slate-600 text-white ring-1 ring-slate-700/20', dot: 'bg-white' },
  BELUM: { label: 'Belum Absen', cls: 'bg-slate-100 text-slate-600 ring-1 ring-slate-500/15', dot: 'bg-slate-400' },
  ABSEN_SEKALI: { label: 'Absen Sekali', cls: 'bg-violet-50 text-violet-700 ring-1 ring-violet-600/15', dot: 'bg-violet-500' },
};

export const REQUEST_STATUS: Record<string, StatusStyle> = {
  PENDING: { label: 'Menunggu', cls: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20', dot: 'bg-amber-500' },
  APPROVED: { label: 'Disetujui', cls: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/15', dot: 'bg-emerald-500' },
  REJECTED: { label: 'Ditolak', cls: 'bg-rose-50 text-rose-700 ring-1 ring-rose-600/15', dot: 'bg-rose-500' },
  OPEN: { label: 'Baru', cls: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20', dot: 'bg-amber-500' },
  REVIEWED: { label: 'Ditinjau', cls: 'bg-sky-50 text-sky-700 ring-1 ring-sky-600/15', dot: 'bg-sky-500' },
  ESCALATED: { label: 'Diteruskan ke Admin', cls: 'bg-violet-50 text-violet-700 ring-1 ring-violet-600/15', dot: 'bg-violet-500' },
  RESOLVED: { label: 'Selesai', cls: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/15', dot: 'bg-emerald-500' },
};

/** Sapaan sesuai jam WIT. */
export function greeting(minutes: number) {
  if (minutes < 11 * 60) return 'Selamat pagi';
  if (minutes < 15 * 60) return 'Selamat siang';
  if (minutes < 18 * 60) return 'Selamat sore';
  return 'Selamat malam';
}

const DAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

export function fmtDate(iso: string, withDay = true) {
  const d = new Date(`${iso}T00:00:00`);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  return withDay ? `${DAYS[d.getDay()]}, ${base}` : base;
}

export const shortDay = (iso: string) => {
  const d = new Date(`${iso}T00:00:00`);
  return { day: DAYS[d.getDay()], num: d.getDate(), weekend: d.getDay() === 0 };
};

/** Tanggal hari ini menurut WIT (UTC+9), independen dari zona waktu perangkat. */
export function todayWIT() {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Senin pada minggu yang sama. */
export function mondayOf(iso: string) {
  const d = new Date(`${iso}T00:00:00Z`);
  const shift = (d.getUTCDay() + 6) % 7;
  return addDays(iso, -shift);
}

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = (x: number) => (x * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(a));
}

interface ShiftLook {
  code: string;
  name: string;
  color?: string | null;
  shortLabel?: string | null;
}
/** Warna bawaan (sama dengan server: PDF, Excel). Bisa diganti di Pengaturan Shift. */
const SHIFT_COLOR: Record<string, string> = { SHIFT_1: '#FACC15', SHIFT_2: '#1D4ED8', SHIFT_SIANG: '#0D9488', SHIFT_PENUH: '#7C3AED', SHIFT_MALAM: '#111827' };
export const shiftColor = (s?: Pick<ShiftLook, 'code' | 'color'>) => s?.color ?? SHIFT_COLOR[s?.code ?? ''] ?? '#F97316';
/** Kotak shift berwarna penuh; tulisan hitam di warna terang, putih di warna gelap. */
export function shiftStyle(s?: Pick<ShiftLook, 'code' | 'color'>) {
  const fill = shiftColor(s);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
  return { backgroundColor: fill, color: (r * 299 + g * 587 + b * 114) / 1000 >= 150 ? '#111827' : '#FFFFFF' };
}
/** Jam kerja dalam menit; selesai ≤ mulai = selesai besoknya (18:00–00:00 → 1080–1440). */
export function shiftSpan(s: { startTime: string; endTime: string }) {
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const start = m(s.startTime);
  const end = m(s.endTime);
  return { start, end: end <= start ? end + 1440 : end };
}
export const OFF_CLS = 'bg-[#DC2626] text-white';
export const EMPTY_CLS = 'bg-white text-slate-400 ring-1 ring-inset ring-slate-200';
/** Garis silang putih untuk sel OFF */
export const OFF_STYLE = {
  backgroundImage:
    'linear-gradient(to top right, transparent calc(50% - 0.75px), rgba(255,255,255,.55) 50%, transparent calc(50% + 0.75px)),' +
    'linear-gradient(to top left, transparent calc(50% - 0.75px), rgba(255,255,255,.55) 50%, transparent calc(50% + 0.75px))',
};
const SHIFT_SHORT: Record<string, string> = { SHIFT_PENUH: 'PENUH', SHIFT_SIANG: 'SIANG', SHIFT_MALAM: 'MALAM' };
/** Singkatan shift untuk sel roster: S1, S2, MALAM, … */
export const shiftShort = (s: ShiftLook) => (s.shortLabel || SHIFT_SHORT[s.code] || s.name.replace(/^Shift\s*/i, 'S').slice(0, 6)).toUpperCase();
