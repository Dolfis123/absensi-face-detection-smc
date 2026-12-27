/**
 * Laporan Karcis & Uang: karcis diambil dari kantor, dipakai, sisa, uang seharusnya, disetor, belum disetor, dan selisih.
 * Karcis & uang dihitung per TANGGAL JAGA (bukan tanggal setor), jadi uang yang baru disetor besoknya tetap masuk hari jaganya.
 * Murni (tanpa database) supaya mudah diuji.
 */
import type { Deposit, TicketBatch, TicketHandout, TicketType } from '../models';
import { eachDate } from '../utils/time';
import { money, usage } from './handouts';

export interface TicketCount {
  given: number;
  sold: number;
  voided: number;
  back: number;
}
export interface MoneySum {
  /** Karcis dipakai × tarif */
  revenue: number;
  /** Uang yang sudah sampai kantor */
  deposited: number;
  /** Sudah dihitung, belum disetor */
  pending: number;
  /** deposited + pending − revenue; minus = uang kurang */
  diff: number;
}
export interface Line extends MoneySum {
  key: string;
  date: string;
  guardId: number;
  collectorId: number | null;
  /** LANGSUNG = penjaga menyetor sendiri tanpa penyerahan karcis */
  source: 'PENYERAHAN' | 'LANGSUNG';
  car: TicketCount;
  motor: TicketCount;
  revenueCar: number;
  revenueMotor: number;
  rateCar: number;
  rateMotor: number;
  note: string | null;
}
export interface Totals extends MoneySum {
  car: TicketCount;
  motor: TicketCount;
  revenueCar: number;
  revenueMotor: number;
}
type Input = {
  from: string;
  to: string;
  batches: Pick<TicketBatch, 'type' | 'serialFrom' | 'serialTo' | 'receivedDate'>[];
  /** Semua penyerahan yang sah (bukan ditolak / dibatalkan) */
  handouts: TicketHandout[];
  deposits: Deposit[];
  /** Tarif sekarang, hanya untuk memecah setoran langsung menjadi mobil & motor */
  rateCar: number;
  /** Batasi ke penyerahan / setoran langsung tertentu; selisih setoran gabungan tetap dihitung dari data lengkap */
  visible?: { handouts: Set<number>; deposits: Set<number> };
};

const zero = (): TicketCount => ({ given: 0, sold: 0, voided: 0, back: 0 });
const addCount = (a: TicketCount, b: TicketCount): TicketCount => ({ given: a.given + b.given, sold: a.sold + b.sold, voided: a.voided + b.voided, back: a.back + b.back });

export function total(lines: Line[]): Totals {
  const sum = (f: (l: Line) => number) => lines.reduce((a, l) => a + f(l), 0);
  return {
    car: lines.reduce((a, l) => addCount(a, l.car), zero()),
    motor: lines.reduce((a, l) => addCount(a, l.motor), zero()),
    revenueCar: sum((l) => l.revenueCar),
    revenueMotor: sum((l) => l.revenueMotor),
    revenue: sum((l) => l.revenue),
    deposited: sum((l) => l.deposited),
    pending: sum((l) => l.pending),
    diff: sum((l) => l.diff),
  };
}

/** Uang hasil karcis yang dihitung, tanpa modal kembalian. */
const net = (h: TicketHandout) => (h.cash ?? 0) - h.changeCash;

/** Satu baris per hitungan penjaga (atau setoran langsung). */
export function buildLines(handouts: TicketHandout[], deposits: Deposit[], rateCar: number): Line[] {
  const byDeposit = new Map<number, TicketHandout[]>();
  for (const h of handouts) if (h.depositId) byDeposit.set(h.depositId, [...(byDeposit.get(h.depositId) ?? []), h]);
  // Bila yang disetor berbeda dari hasil hitungan, bedanya dicatat sekali di hitungan terakhir setoran itu
  const adjust = new Map<number, number>();
  for (const d of deposits) {
    const list = byDeposit.get(d.id);
    if (!list) continue;
    const last = list.reduce((a, h) => (h.date > a.date || (h.date === a.date && h.id > a.id) ? h : a));
    adjust.set(last.id, d.amount - list.reduce((a, h) => a + net(h), 0));
  }
  const lines: Line[] = handouts
    .filter((h) => h.cash !== null)
    .map((h) => {
      const car = usage(h, 'MOBIL');
      const motor = usage(h, 'MOTOR');
      const { revenue } = money(h);
      const deposited = h.status === 'DISETOR' ? net(h) + (adjust.get(h.id) ?? 0) : 0;
      const pending = h.status === 'DIHITUNG' ? net(h) : 0;
      return {
        key: `H${h.id}`,
        date: h.date,
        guardId: h.guardId,
        collectorId: h.countedById ?? h.collectorId,
        source: 'PENYERAHAN',
        car,
        motor,
        revenueCar: car.sold * h.rateCar,
        revenueMotor: motor.sold * h.rateMotor,
        rateCar: h.rateCar,
        rateMotor: h.rateMotor,
        revenue,
        deposited,
        pending,
        diff: deposited + pending - revenue,
        note: h.countNote,
      };
    });
  for (const d of deposits) {
    if (byDeposit.has(d.id)) continue;
    const revenueCar = Math.min(d.expected, d.ticketCar * rateCar);
    const revenueMotor = d.expected - revenueCar;
    lines.push({
      key: `D${d.id}`,
      date: d.date,
      guardId: d.userId,
      collectorId: null,
      source: 'LANGSUNG',
      car: { ...zero(), given: d.ticketCar, sold: d.ticketCar },
      motor: { ...zero(), given: d.ticketMotor, sold: d.ticketMotor },
      revenueCar,
      revenueMotor,
      rateCar,
      rateMotor: d.ticketMotor ? Math.round(revenueMotor / d.ticketMotor) : 0,
      revenue: d.expected,
      deposited: d.amount,
      pending: 0,
      diff: d.amount - d.expected,
      note: d.note,
    });
  }
  return lines.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key, 'en', { numeric: true }));
}

export function buildTicketReport({ from, to, batches, handouts, deposits, rateCar, visible }: Input) {
  const all = buildLines(handouts, deposits, rateCar).filter((l) => !visible || (l.source === 'PENYERAHAN' ? visible.handouts : visible.deposits).has(Number(l.key.slice(1))));
  const lines = all.filter((l) => l.date >= from && l.date <= to);
  const gone = (l: Line, type: TicketType) => (type === 'MOBIL' ? l.car.sold + l.car.voided : l.motor.sold + l.motor.voided);
  const stock = (['MOBIL', 'MOTOR'] as const).map((type) => {
    const got = (keep: (date: string) => boolean) => batches.filter((b) => b.type === type && keep(b.receivedDate)).reduce((a, b) => a + b.serialTo - b.serialFrom + 1, 0);
    const used = (keep: (date: string) => boolean) => all.filter((l) => keep(l.date)).reduce((a, l) => a + gone(l, type), 0);
    const opening = got((d) => d < from) - used((d) => d < from);
    const received = got((d) => d >= from && d <= to);
    return { type, opening, received, closing: opening + received - used((d) => d >= from && d <= to) };
  });
  const group = <K>(key: (l: Line) => K) => {
    const m = new Map<K, Line[]>();
    for (const l of lines) m.set(key(l), [...(m.get(key(l)) ?? []), l]);
    return m;
  };
  const byDate = group((l) => l.date);
  const days = eachDate(from, to)
    .map((date) => ({
      date,
      receivedCar: batches.filter((b) => b.type === 'MOBIL' && b.receivedDate === date).reduce((a, b) => a + b.serialTo - b.serialFrom + 1, 0),
      receivedMotor: batches.filter((b) => b.type === 'MOTOR' && b.receivedDate === date).reduce((a, b) => a + b.serialTo - b.serialFrom + 1, 0),
      ...total(byDate.get(date) ?? []),
    }))
    .filter((d) => byDate.has(d.date) || d.receivedCar || d.receivedMotor);
  const guards = [...group((l) => l.guardId)].map(([guardId, list]) => ({ guardId, times: list.length, ...total(list) }));
  // Masih di tangan orang: belum dihitung (di penjaga) dan belum disetor (di penanggung jawab), termasuk dari sebelum periode ini
  const pending = all.filter((l) => l.pending !== 0 && l.date <= to);
  const held = handouts.filter((h) => h.cash === null && h.date <= to && (!visible || visible.handouts.has(h.id)));
  return {
    from,
    to,
    rates: { car: [...new Set(lines.filter((l) => l.car.sold).map((l) => l.rateCar))], motor: [...new Set(lines.filter((l) => l.motor.sold).map((l) => l.rateMotor))] },
    stock,
    totals: total(lines),
    days,
    guards,
    lines,
    pending,
    held: held.map((h) => ({ id: h.id, date: h.date, guardId: h.guardId, collectorId: h.collectorId, car: usage(h, 'MOBIL').given, motor: usage(h, 'MOTOR').given, changeCash: h.changeCash })),
  };
}
