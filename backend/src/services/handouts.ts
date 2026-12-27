/** Perhitungan karcis & uang satu penyerahan (murni, tanpa database). */
import type { TicketHandout, TicketType } from '../models';

type Row = Pick<TicketHandout, 'carFrom' | 'carTo' | 'motorFrom' | 'motorTo' | 'carNext' | 'motorNext' | 'voidCar' | 'voidMotor' | 'rateCar' | 'rateMotor' | 'changeCash' | 'cash'>;

/** given = diserahkan, sold = terjual, voided = rusak/hilang, back = dikembalikan utuh */
export function usage(h: Row, type: TicketType) {
  const [from, to, next, voided] = type === 'MOBIL' ? [h.carFrom, h.carTo, h.carNext, h.voidCar] : [h.motorFrom, h.motorTo, h.motorNext, h.voidMotor];
  if (from === null || to === null) return { given: 0, sold: 0, voided: 0, back: 0 };
  const given = to - from + 1;
  if (next == null) return { given, sold: 0, voided: 0, back: 0 };
  const used = next - from;
  return { given, sold: used - voided, voided, back: given - used };
}

/** Hasil karcis (tanpa modal), uang yang seharusnya ada (hasil + modal), dan selisihnya. */
export function money(h: Row) {
  const revenue = usage(h, 'MOBIL').sold * h.rateCar + usage(h, 'MOTOR').sold * h.rateMotor;
  const expected = revenue + h.changeCash;
  return { revenue, expected, diff: h.cash === null ? null : h.cash - expected };
}

/** Rentang nomor yang masih "terpakai" oleh penyerahan ini; sisa yang sudah dikembalikan boleh diserahkan lagi. */
export function occupied(h: Row, type: TicketType): [number, number] | null {
  const [from, to, next] = type === 'MOBIL' ? [h.carFrom, h.carTo, h.carNext] : [h.motorFrom, h.motorTo, h.motorNext];
  if (from === null || to === null) return null;
  const end = h.cash === null || next == null ? to : next - 1;
  return end < from ? null : [from, end];
}

/** Rentang kosong pertama di antara penerimaan karcis (saran nomor awal–akhir untuk penyerahan berikutnya). */
export function nextFree(batches: { serialFrom: number; serialTo: number }[], taken: [number, number][]): { from: number; to: number } | null {
  const busy = [...taken].sort((a, b) => a[0] - b[0]);
  for (const b of [...batches].sort((x, y) => x.serialFrom - y.serialFrom)) {
    let at = b.serialFrom;
    for (const [f, t] of busy) {
      if (t < at || f > b.serialTo) continue;
      if (f > at) return { from: at, to: f - 1 };
      at = t + 1;
    }
    if (at <= b.serialTo) return { from: at, to: b.serialTo };
  }
  return null;
}
