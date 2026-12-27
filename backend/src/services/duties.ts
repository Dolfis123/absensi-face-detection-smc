/**
 * Penugasan khusus yang diatur Super Admin dari menu Petugas Khusus:
 *  - gateTrusted : karyawan yang boleh ditempatkan di pos bertanda "petugas terpilih" (pintu masuk, memegang uang & karcis)
 *  - collectors  : penanggung jawab karcis (ambil karcis di kantor, serahkan ke penjaga, hitung & setor uang)
 *  - groups      : kelompok yang anggotanya tidak boleh satu shift di hari yang sama
 *  - blockedShifts : shift khusus (di luar Shift 1/Siang/2) yang tidak boleh diberikan ke karyawan tertentu
 *  - allowedPosts : karyawan yang hanya boleh di pos tertentu (id → kode pos), mis. hanya CM & KM; tidak ada = semua pos
 *
 * Disimpan di app_settings, jadi tidak menyentuh tabel users / data wajah.
 */
import type { Transaction } from 'sequelize';
import { AppSetting, EmployeeSchedule, sequelize, ShiftChangeLog, User } from '../models';

export interface SeparateGroup {
  name: string;
  userIds: number[];
}
export interface Duties {
  gateTrusted: number[];
  collectors: number[];
  groups: SeparateGroup[];
  blockedShifts: Record<string, number[]>;
  allowedPosts: Record<string, string[]>;
}
const KEY = 'rosterDuties';
export const EMPTY_DUTIES: Duties = { gateTrusted: [], collectors: [], groups: [], blockedShifts: {}, allowedPosts: {} };

export async function getDuties(): Promise<Duties> {
  const row = await AppSetting.findByPk(KEY);
  if (!row) return EMPTY_DUTIES;
  try {
    return { ...EMPTY_DUTIES, ...(JSON.parse(row.value) as Partial<Duties>) };
  } catch {
    return EMPTY_DUTIES;
  }
}

export async function saveDuties(patch: Partial<Duties>, transaction?: Transaction) {
  const next = { ...(await getDuties()), ...patch };
  await AppSetting.upsert({ key: KEY, value: JSON.stringify(next) }, { transaction });
  return next;
}

type DutyLists = Pick<Duties, 'gateTrusted' | 'collectors' | 'groups' | 'allowedPosts'>;
/** Simpan daftar petugas terpilih, penanggung jawab karcis, dan kelompok; dicatat di Riwayat perubahan. */
export async function saveDutiesLogged(patch: DutyLists, actorId: number) {
  const before = await getDuties();
  const ids = [...before.gateTrusted, ...before.collectors, ...before.groups.flatMap((g) => g.userIds), ...patch.gateTrusted, ...patch.collectors, ...patch.groups.flatMap((g) => g.userIds), ...Object.keys({ ...before.allowedPosts, ...patch.allowedPosts }).map(Number)];
  const names = new Map((await User.findAll({ where: { id: [...new Set(ids)].concat(0) }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
  const list = (xs: number[]) => xs.map((id) => names.get(id) ?? `#${id}`).join(', ') || '-';
  const text = (d: DutyLists) => [
    `Pintu masuk: ${list(d.gateTrusted)}`,
    `Penanggung jawab karcis: ${list(d.collectors)}`,
    `Tidak boleh satu shift: ${d.groups.map((g) => `${g.name} (${list(g.userIds)})`).join('; ') || '-'}`,
    `Hanya di pos tertentu: ${Object.entries(d.allowedPosts).map(([id, codes]) => `${names.get(Number(id)) ?? `#${id}`} (${codes.join(', ')})`).join('; ') || '-'}`,
  ];
  await sequelize.transaction(async (transaction) => {
    await saveDuties(patch, transaction);
    await ShiftChangeLog.create({ actorId, target: 'Petugas khusus', before: { notes: text(before) }, after: { notes: text(patch) } }, { transaction });
  });
}

export interface GroupClash {
  date: string;
  shiftId: number;
  group: string;
  userIds: number[];
}
/** Anggota kelompok yang mendapat shift sama di hari yang sama. */
export function findClashes(entries: { userId: number; date: string; shiftId: number | null }[], groups: SeparateGroup[]): GroupClash[] {
  const out: GroupClash[] = [];
  for (const g of groups) {
    const members = new Set(g.userIds);
    const by = new Map<string, { date: string; shiftId: number; userIds: number[] }>();
    for (const e of entries) {
      if (e.shiftId === null || !members.has(e.userId)) continue;
      const k = `${e.date}|${e.shiftId}`;
      const x = by.get(k) ?? { date: e.date, shiftId: e.shiftId, userIds: [] };
      if (!x.userIds.includes(e.userId)) x.userIds.push(e.userId);
      by.set(k, x);
    }
    for (const x of by.values()) if (x.userIds.length > 1) out.push({ ...x, group: g.name });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Bentrok yang DITIMBULKAN perubahan jadwal (bentrok lama yang tidak disentuh tidak ikut dilaporkan).
 * Mengembalikan kalimat siap tampil.
 */
export async function clashesAfter(
  changes: { userId: number; date: string; shiftId: number | null | undefined }[],
  shiftName: (id: number) => string,
): Promise<string[]> {
  const { groups } = await getDuties();
  if (groups.length === 0 || changes.length === 0) return [];
  const dates = [...new Set(changes.map((c) => c.date))];
  const members = [...new Set(groups.flatMap((g) => g.userIds))];
  const [rows, users] = await Promise.all([
    EmployeeSchedule.findAll({ where: { date: dates, userId: members.concat(0) }, attributes: ['userId', 'date', 'shiftId'] }),
    User.findAll({ where: { id: members.concat(0) }, attributes: ['id', 'fullName'] }),
  ]);
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  const next = new Map(rows.map((r) => [`${r.userId}|${r.date}`, { userId: r.userId, date: r.date, shiftId: r.shiftId as number | null }]));
  const touched = new Set<string>();
  for (const c of changes) {
    const k = `${c.userId}|${c.date}`;
    touched.add(k);
    if (c.shiftId === undefined) next.delete(k);
    else next.set(k, { userId: c.userId, date: c.date, shiftId: c.shiftId });
  }
  return findClashes([...next.values()], groups)
    .filter((c) => c.userIds.some((u) => touched.has(`${u}|${c.date}`)))
    .map((c) => `${c.date}: ${c.userIds.map((u) => names.get(u) ?? '?').join(' & ')} sama-sama ${shiftName(c.shiftId)} (kelompok ${c.group})`);
}
