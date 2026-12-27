/**
 * Mematikan Shift Siang: petugas yang sudah dijadwalkan Shift Siang dibagi ke Shift 1 dan Shift 2, sama banyak tiap
 * hari (mis. 2 orang → 1 pagi, 1 sore). Shift-nya sendiri tidak dihapus dan bisa diaktifkan lagi.
 *
 * Pembagian memilih kombinasi dengan biaya terkecil: seimbang dulu, lalu aturan hari tiap karyawan, jeda istirahat,
 * kelompok "tidak boleh satu shift", pintu masuk yang masih kurang orang terpilih, dan pemerataan pagi/sore.
 */
import { Op } from 'sequelize';
import { EmployeeSchedule, Shift, User } from '../models';
import { addDays, shiftSpan } from '../utils/time';
import { getDuties } from './duties';
import { getPosts, placementRules } from './placement';

export interface SiangMove {
  userId: number;
  fullName: string;
  date: string;
  toShiftId: number;
}
type RuleRow = { userId: number; noShift1Days: number[]; noShift2Days: number[] };

export async function planSiangSplit(siang: Shift, s1: Shift, s2: Shift, from: string, ruleRows: RuleRow[]) {
  const [rows, posts, { rules, guardShift, isCoordinator }, { groups }, shifts] = await Promise.all([
    EmployeeSchedule.findAll({ where: { date: { [Op.gte]: addDays(from, -1) } }, order: [['date', 'ASC'], ['userId', 'ASC']] }),
    getPosts(),
    placementRules(),
    getDuties(),
    Shift.findAll({ attributes: ['id', 'startTime', 'endTime'] }),
  ]);
  const spans = new Map(shifts.map((s) => [s.id, shiftSpan(s)]));
  // Jadwal berjalan: hari yang sudah dibagi langsung dipakai untuk menilai jeda hari berikutnya
  const at = new Map(rows.map((r) => [`${r.userId}|${r.date}`, r.shiftId]));
  const people = [...new Set(rows.filter((r) => r.shiftId === siang.id && r.date >= from).map((r) => r.userId))];
  const names = new Map((await User.findAll({ where: { id: people.concat(0) }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
  const ruleOf = new Map(ruleRows.map((r) => [r.userId, r]));
  // Selisih Shift 1 − Shift 2 tiap orang, supaya yang sering pagi mendapat sore dan sebaliknya
  const tilt = new Map<number, number>();
  for (const r of rows) if (r.shiftId === s1.id || r.shiftId === s2.id) tilt.set(r.userId, (tilt.get(r.userId) ?? 0) + (r.shiftId === s1.id ? 1 : -1));
  const gates = posts.filter((p) => p.trusted && !p.lot).reduce((n, p) => n + (p.capacity ?? 1), 0);

  const moves: SiangMove[] = [];
  const warnings: string[] = [];
  let lean = 0; // jumlah orang ganjil: kelebihannya bergantian ke pagi dan sore
  for (const date of [...new Set(rows.filter((r) => r.shiftId === siang.id && r.date >= from).map((r) => r.date))]) {
    const day = rows.filter((r) => r.date === date);
    const ids = day.filter((r) => r.shiftId === siang.id).map((r) => r.userId);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const problems = (id: number, target: Shift) => {
      const out: string[] = [];
      const rule = ruleOf.get(id);
      if ((target.id === s1.id ? rule?.noShift1Days : rule?.noShift2Days)?.includes(weekday)) out.push(`menurut aturannya tidak masuk ${target.name} di hari ini`);
      const span = spans.get(target.id)!;
      const prev = spans.get(at.get(`${id}|${addDays(date, -1)}`) ?? 0);
      const nextId = at.get(`${id}|${addDays(date, 1)}`) ?? 0;
      const next = nextId === siang.id ? undefined : spans.get(nextId);
      const rest = Math.min(prev ? span.start + 1440 - prev.end : Infinity, next ? next.start + 1440 - span.end : Infinity);
      if (rest < 600) out.push(`hanya punya jeda istirahat ${Math.floor(rest / 60)} jam`);
      return out;
    };
    const members = (shiftId: number) => day.filter((r) => r.shiftId !== null && r.shiftId !== siang.id && guardShift(r.userId, r.shiftId) === shiftId).map((r) => r.userId);
    const base = [members(s1.id), members(s2.id)];
    const trusted = (id: number) => isCoordinator(id) || !rules.trusted || rules.trusted.has(id);

    let best = { cost: Infinity, mask: 0 };
    for (let mask = 0; mask < 1 << ids.length; mask++) {
      const pick = [ids.filter((_, i) => mask & (1 << i)), ids.filter((_, i) => !(mask & (1 << i)))];
      const diff = pick[0].length - pick[1].length;
      let cost = Math.max(0, Math.abs(diff) - (ids.length % 2)) * 300 + (ids.length % 2 && Math.sign(diff) === Math.sign(lean) ? 5 : 0);
      [s1, s2].forEach((target, k) => {
        const all = [...base[k], ...pick[k]];
        for (const id of pick[k]) cost += problems(id, target).length * 1000 + (k === 0 ? 1 : -1) * (tilt.get(id) ?? 0);
        for (const g of groups) cost += Math.max(0, all.filter((id) => g.userIds.includes(id)).length - 1) * 800;
        cost += Math.max(0, gates - all.filter(trusted).length) * 60;
      });
      if (cost < best.cost) best = { cost, mask };
    }
    ids.forEach((id, i) => {
      const target = best.mask & (1 << i) ? s1 : s2;
      for (const p of problems(id, target)) warnings.push(`${date}: ${names.get(id) ?? '?'} ke ${target.name}, ${p}`);
      at.set(`${id}|${date}`, target.id);
      const step = target.id === s1.id ? 1 : -1;
      tilt.set(id, (tilt.get(id) ?? 0) + step);
      if (ids.length % 2) lean += step;
      moves.push({ userId: id, fullName: names.get(id) ?? '?', date, toShiftId: target.id });
    });
    for (const g of groups) {
      for (const target of [s1, s2]) {
        const same = day.filter((r) => g.userIds.includes(r.userId) && at.get(`${r.userId}|${date}`) === target.id).map((r) => r.userId);
        if (same.length > 1 && same.some((id) => ids.includes(id))) warnings.push(`${date}: ada anggota kelompok ${g.name} yang jadi satu ${target.name}`);
      }
    }
  }
  return { moves, warnings };
}
