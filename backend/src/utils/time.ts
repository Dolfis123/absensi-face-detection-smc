import { HttpError } from './http';

// Waktu Indonesia Timur (Asia/Jayapura) = UTC+9, tanpa daylight saving.
const WIT_OFFSET_MS = 9 * 60 * 60 * 1000;

export interface WitNow {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM:SS
  minutes: number; // menit sejak 00:00 WIT
  instant: Date; // waktu server sebenarnya (UTC)
}

/** Waktu server dalam WIT. Satu-satunya sumber waktu absensi (bukan jam HP). */
export function witNow(at: Date = new Date()): WitNow {
  const shifted = new Date(at.getTime() + WIT_OFFSET_MS);
  const iso = shifted.toISOString();
  return {
    date: iso.slice(0, 10),
    time: iso.slice(11, 19),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    instant: at,
  };
}

export const hhmmToMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export const minutesToHhmm = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

const DAY_MIN = 24 * 60;

/** Rentang jam kerja dalam menit sejak 00:00 tanggal jadwal. Selesai ≤ mulai = selesai besoknya (mis. 18:00–00:00 → 1080–1440). */
export function shiftSpan(s: { startTime: string; endTime: string }) {
  const start = hhmmToMinutes(s.startTime);
  const end = hhmmToMinutes(s.endTime);
  return { start, end: end <= start ? end + DAY_MIN : end };
}
export const isOvernight = (s: { startTime: string; endTime: string }) => shiftSpan(s).end >= DAY_MIN;

/** Menit yang sudah berjalan sejak 00:00 WIT tanggal `date` (besok pagi = 1440 + menit; tanggal depan = negatif). */
export const minutesSince = (date: string, now: Pick<WitNow, 'date' | 'minutes'>) =>
  ((Date.parse(`${now.date}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000) * DAY_MIN + now.minutes;

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Rentang terpanjang yang boleh diproses sekali minta (cukup untuk laporan satu tahun). */
export const MAX_RANGE_DAYS = 400;

/** Daftar tanggal from..to. Dibatasi supaya permintaan dengan rentang ekstrem tidak menghabiskan memori server. */
export function eachDate(from: string, to: string): string[] {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (Number.isNaN(days)) throw new HttpError(400, 'Tanggal tidak valid');
  if (days > MAX_RANGE_DAYS) throw new HttpError(400, `Rentang tanggal paling lama ${MAX_RANGE_DAYS} hari`);
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export function monthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

// Tahun dibatasi 1900-2099 dan bulan/hari harus masuk akal
export const DATE_RE = /^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const MONTH_RE = /^(19|20)\d{2}-(0[1-9]|1[0-2])$/;
