/**
 * Penempatan (plotting) petugas ke pos jaga, digilir supaya setiap orang merata di semua pos.
 *
 * - Daftar pos disimpan di app_settings (bisa diubah Super Admin/Koordinator).
 * - Setiap hari, petugas satu shift mengisi pos pintu: pos bertanda "petugas terpilih" (pintu masuk) dulu,
 *   lalu sesuai urutan daftar; orang ke-2 dst. mengisi pos yang jumlah orangnya > 1; kelebihannya ke
 *   area parkiran (pos lot), TIDAK ada Cadangan. Koordinator menjaga satu pos tetap, atau ikut digilir
 *   bersama petugas Shift 1 (COORDINATOR_AUTO).
 * - Pos "petugas terpilih" hanya untuk karyawan yang ditandai di menu Petugas Khusus. Bila yang terpilih
 *   kurang, pos itu dibiarkan kosong (diperingatkan), bukan diisi orang lain.
 * - Karyawan dengan "pos yang boleh" (menu Petugas Khusus) TIDAK PERNAH ditempatkan di pos lain. Bila tempatnya
 *   penuh, ia menjadi orang tambahan di pos yang boleh.
 * - Petugas perempuan hanya di pos pintu (tidak di area parkiran).
 * - Tiap shift punya cara penempatan sendiri (bisa diubah): pos pintu, area parkiran saja (bawaan Shift
 *   Siang), atau pos khusus (bawaan Shift Malam: Pintu Keluar Kasuari).
 * - Pembagian memilih kombinasi dengan "biaya" terkecil: makin sering seseorang di pos itu,
 *   makin mahal; berada di pos yang sama dengan kemarin juga dihindari.
 */
import { Op } from 'sequelize';
import { AppSetting, EmployeeSchedule, RosterRule, Shift, ShiftChangeLog, User, sequelize } from '../models';
import { addDays } from '../utils/time';
import { clashesAfter, getDuties } from './duties';

export interface Post {
  code: string;
  area: string;
  name: string;
  /** Area parkiran (lot): bisa diisi banyak orang sekaligus; bukan untuk petugas perempuan */
  lot?: boolean;
  /** Jumlah orang per shift di pos pintu ini (bawaan 1) */
  capacity?: number;
  /** Hanya karyawan terpilih (memegang uang & karcis), mis. pintu masuk */
  trusted?: boolean;
  /** Pos ditutup jam ini (HH:MM), mis. "22:00"; null = buka terus */
  closeAt?: string | null;
}
/** Cara penempatan petugas satu shift: GATES = pos pintu, LOT = area parkiran, POSTS = pos tertentu. */
export interface ShiftPlacement {
  mode: 'GATES' | 'LOT' | 'POSTS';
  posts: string[];
}
export const RESERVE: Post = { code: 'CAD', area: 'Cadangan', name: 'Cadangan (bantu pos ramai & gantikan saat istirahat)' };

const POSTS_KEY = 'rosterPosts';
const COORD_POST_KEY = 'rosterCoordinatorPost';
/** Bawaan: Pintu Masuk Kasuari (KM) dijaga Koordinator di pagi hari */
export const DEFAULT_COORDINATOR_POST = 'KM';
/** Nilai pengaturan pos Koordinator: ikut digilir di semua pos bersama petugas Shift 1 */
export const COORDINATOR_AUTO = '*';
export const DEFAULT_POSTS: Post[] = [
  { code: 'CK', area: 'Lobi Cendrawasih', name: 'Pintu Keluar', closeAt: '22:00' },
  { code: 'CM', area: 'Lobi Cendrawasih', name: 'Pintu Masuk', trusted: true },
  { code: 'KK', area: 'Lobi Kasuari — Area Parkiran', name: 'Pintu Keluar' },
  { code: 'KM', area: 'Lobi Kasuari — Area Parkiran', name: 'Pintu Masuk', trusted: true },
  { code: 'KL', area: 'Lobi Kasuari — Area Parkiran', name: 'Area Parkiran Lot', lot: true },
];

/** Daftar lama belum punya tanda lot / petugas terpilih / jam tutup: kenali dari kode & namanya. */
const withDefaults = (p: Post): Post => {
  const lot = p.lot ?? (p.code === 'KL' || /\blot\b/i.test(p.name));
  return {
    ...p,
    lot,
    capacity: lot ? 1 : Math.max(1, p.capacity ?? 1),
    trusted: !lot && (p.trusted ?? /pintu masuk/i.test(p.name)),
    closeAt: p.closeAt === undefined ? (p.code === 'CK' ? '22:00' : null) : p.closeAt,
  };
};

export async function getPosts(): Promise<Post[]> {
  const row = await AppSetting.findByPk(POSTS_KEY);
  if (!row) return DEFAULT_POSTS.map(withDefaults);
  try {
    const list = JSON.parse(row.value) as Post[];
    return Array.isArray(list) ? list.map(withDefaults) : DEFAULT_POSTS.map(withDefaults);
  } catch {
    return DEFAULT_POSTS.map(withDefaults);
  }
}

/**
 * Pos pintu yang dijaga Koordinator selama Shift 1 (pagi). Petugas Shift 1 tidak ditempatkan di pos itu;
 * Shift 2 tetap mengisinya. Hari Koordinator Off, pos itu kosong di pagi hari. null = tidak ada.
 */
export async function getCoordinatorPost(posts?: Post[]): Promise<string | null> {
  const list = posts ?? (await getPosts());
  const row = await AppSetting.findByPk(COORD_POST_KEY);
  const code = row ? (row.value === '' ? null : row.value) : DEFAULT_COORDINATOR_POST;
  // Hanya berlaku bila pos itu masih ada dan merupakan pos pintu (bukan area parkiran)
  return code && list.some((p) => p.code === code && !p.lot) ? code : null;
}

export const isCoordinatorAuto = async () => (await AppSetting.findByPk(COORD_POST_KEY))?.value === COORDINATOR_AUTO;

export async function saveCoordinatorPost(code: string | null) {
  await AppSetting.upsert({ key: COORD_POST_KEY, value: code ?? '' });
}

const COORD_COVER_KEY = 'rosterCoordinatorOffCover';
/** Saat Koordinator Off, pos paginya diisi petugas Shift 1 (bawaan ya: pintu masuk tidak boleh kosong). */
export async function getCoverCoordinatorOff(): Promise<boolean> {
  return (await AppSetting.findByPk(COORD_COVER_KEY))?.value !== '0';
}
export const saveCoverCoordinatorOff = (on: boolean) => AppSetting.upsert({ key: COORD_COVER_KEY, value: on ? '1' : '0' });

const SHIFT_PLACEMENT_KEY = 'rosterShiftPlacement';
/** Cara penempatan tiap shift (id shift → cara); yang belum diatur memakai bawaan menurut jenis shift. */
export async function getShiftPlacements(shifts: Pick<Shift, 'id' | 'code'>[], posts: Post[]): Promise<Map<number, ShiftPlacement>> {
  const row = await AppSetting.findByPk(SHIFT_PLACEMENT_KEY);
  let saved: Record<string, ShiftPlacement> = {};
  try {
    saved = row ? (JSON.parse(row.value) as Record<string, ShiftPlacement>) : {};
  } catch {
    /* pakai bawaan */
  }
  const codes = new Set(posts.map((p) => p.code));
  return new Map(
    shifts.map((s) => {
      const v: ShiftPlacement = saved[s.id] ?? (s.code === 'SHIFT_SIANG' ? { mode: 'LOT', posts: [] } : s.code === 'SHIFT_MALAM' ? { mode: 'POSTS', posts: ['KK'] } : { mode: 'GATES', posts: [] });
      const list = v.posts.filter((c) => codes.has(c));
      return [s.id, v.mode === 'POSTS' && list.length === 0 ? { mode: 'GATES', posts: [] } : { mode: v.mode, posts: list }];
    }),
  );
}
/** Shift yang tidak dikirim (sedang nonaktif) tetap menyimpan pengaturannya untuk saat diaktifkan lagi. */
export async function saveShiftPlacements(v: Record<string, ShiftPlacement>) {
  const row = await AppSetting.findByPk(SHIFT_PLACEMENT_KEY);
  let saved: Record<string, ShiftPlacement> = {};
  try {
    saved = row ? (JSON.parse(row.value) as Record<string, ShiftPlacement>) : {};
  } catch {
    /* isian lama rusak: mulai baru */
  }
  await AppSetting.upsert({ key: SHIFT_PLACEMENT_KEY, value: JSON.stringify({ ...saved, ...v }) });
}

export async function savePosts(posts: Post[], actorId: number) {
  const before = await getPosts();
  await sequelize.transaction(async (transaction) => {
    await AppSetting.upsert({ key: POSTS_KEY, value: JSON.stringify(posts) }, { transaction });
    await ShiftChangeLog.create({ actorId, target: 'Pos penempatan', before: { posts: before }, after: { posts } }, { transaction });
  });
}

/** Label lengkap untuk ditampilkan, mis. "Lobi Cendrawasih — Pintu Keluar". */
export function postLabel(posts: Post[], code: string | null | undefined): string | null {
  if (!code) return null;
  const p = code === RESERVE.code ? RESERVE : posts.find((x) => x.code === code);
  return p ? (p === RESERVE ? 'Cadangan' : `${p.area} — ${p.name}`) : code;
}

export type History = Map<number, Map<string, number>>;

export interface GroupRules {
  /** Petugas perempuan: hanya pos pintu */
  female: Set<number>;
  /** Seluruh kelompok ke area parkiran (mis. Shift Siang) */
  lotOnly?: boolean;
  /** Hanya pos ini yang diisi (mis. Shift Malam: Pintu Keluar Kasuari); sisanya ke area parkiran */
  only?: string[];
  /** Karyawan terpilih untuk pos `trusted`; null = belum ada yang ditandai, aturan belum berlaku */
  trusted?: Set<number> | null;
  /** Pos pintu yang tidak diisi kelompok ini (mis. dijaga Koordinator di pagi hari) */
  skip?: string | null;
  /** Karyawan yang hanya boleh di pos tertentu (id → kode pos) */
  allowed?: Map<number, string[]>;
  /** Pos yang sudah ditetapkan lewat Tukar Penempatan (id → kode pos); orangnya tidak digilir lagi */
  pinned?: Map<number, string>;
}

/**
 * Membagi pos untuk satu kelompok (orang satu shift di satu hari) dengan biaya total terkecil.
 * Pos pintu diisi dulu (lihat `gateSlots`), kelebihannya ke pos lot (boleh banyak orang).
 * Pencarian lengkap memakai DP bitmask (kelompok kecil, ≤ ±15 orang), jadi hasilnya optimal dan deterministik.
 */
/**
 * Urutan pengisian pos pintu: putaran pertama satu orang per pos (pos petugas terpilih lebih dulu), putaran
 * berikutnya menambah orang di pos yang kapasitasnya > 1. Pos terpilih hanya sebanyak orang terpilih yang ada.
 */
export function gateSlots(people: number[], posts: Post[], rules: GroupRules): string[] {
  const active = rules.trusted ?? null;
  const gates = posts.filter((p) => !p.lot && p.code !== rules.skip && (!rules.only || rules.only.includes(p.code)));
  const needsTrusted = (p: Post) => !!p.trusted && active !== null;
  const entrance = new Set(posts.filter((p) => p.trusted && !p.lot).map((p) => p.code));
  const canEntrance = (id: number) => !rules.allowed?.has(id) || rules.allowed.get(id)!.some((c) => entrance.has(c));
  let trustedLeft = active ? people.filter((id) => active.has(id) && canEntrance(id)).length : 0;
  const slots: string[] = [];
  for (let round = 1; round <= Math.max(1, ...gates.map((p) => p.capacity ?? 1)); round++) {
    const open = gates.filter((p) => (p.capacity ?? 1) >= round);
    for (const p of [...open.filter((x) => x.trusted), ...open.filter((x) => !x.trusted)]) {
      if (slots.length >= people.length) return slots;
      if (needsTrusted(p)) {
        if (trustedLeft === 0) continue;
        trustedLeft--;
      }
      slots.push(p.code);
    }
  }
  return slots;
}

export function assignGroup(people: number[], posts: Post[], history: History, last: Map<number, string | null>, rules: GroupRules = { female: new Set() }): Map<number, string> {
  // Yang tidak kebagian pos yang boleh baginya menjadi orang tambahan di sana; sisanya dibagi ulang tanpa dia
  const added = new Map<number, string>(people.filter((p) => rules.pinned?.has(p)).map((p) => [p, rules.pinned!.get(p)!]));
  let rest = people.filter((p) => !added.has(p));
  if (added.size) {
    // Tempat yang sudah diisi hasil tukar tidak dibagikan lagi
    const used = (code: string) => [...added.values()].filter((c) => c === code).length;
    posts = posts.map((p) => (p.lot ? p : { ...p, capacity: (p.capacity ?? 1) - used(p.code) })).filter((p) => p.lot || p.capacity! > 0);
  }
  for (;;) {
    const out = divideGroup(rest, posts, history, last, rules);
    const stuck = rest.find((p) => rules.allowed?.has(p) && !rules.allowed.get(p)!.includes(out.get(p)!));
    if (stuck === undefined) return new Map([...out, ...added]);
    const crowd = (code: string) => [...out.entries(), ...added.entries()].filter(([p, c]) => p !== stuck && c === code).length + (rules.skip === code ? 1 : 0);
    const score = (code: string) => crowd(code) * 1000 + (history.get(stuck)?.get(code) ?? 0) * 10 + (last.get(stuck) === code ? 6 : 0);
    added.set(stuck, [...rules.allowed!.get(stuck)!].sort((a, b) => score(a) - score(b))[0]);
    rest = rest.filter((p) => p !== stuck);
  }
}

function divideGroup(people: number[], posts: Post[], history: History, last: Map<number, string | null>, rules: GroupRules): Map<number, string> {
  const n = people.length;
  const lots = posts.filter((p) => p.lot).map((p) => p.code);
  const extra = (k: number) => (lots.length ? lots[k % lots.length] : RESERVE.code);
  const gates = rules.lotOnly && lots.length ? [] : gateSlots(people, posts, rules);
  // Diurutkan supaya slot yang sama berdampingan (syarat pemangkasan slot identik di bawah)
  const slots = [...gates.sort(), ...Array.from({ length: n - gates.length }, (_, k) => extra(k)).sort()];
  const trustedPosts = new Set(rules.trusted ? posts.filter((p) => p.trusted && !p.lot).map((p) => p.code) : []);
  const isLot = (slot: string) => slot === RESERVE.code || lots.includes(slot);
  const cost = (p: number, slot: string) =>
    (rules.allowed?.has(p) && !rules.allowed.get(p)!.includes(slot) ? 10_000_000 : 0) + // hanya di pos yang boleh
    (trustedPosts.has(slot) && !rules.trusted!.has(p) ? 100_000 : 0) + // pintu masuk hanya petugas terpilih
    (rules.female.has(p) && isLot(slot) ? 1000 : 0) + // perempuan tidak di area parkiran
    (history.get(p)?.get(slot) ?? 0) * 10 +
    (last.get(p) === slot ? 6 : 0) +
    ((p * 31 + slot.charCodeAt(0) * 7 + (slot.charCodeAt(1) || 0)) % 13) / 100;
  // dp[mask] = biaya minimum menempatkan orang 0..popcount(mask)-1 pada slot di mask
  const size = 1 << n;
  const dp = new Float64Array(size).fill(Infinity);
  const choice = new Int8Array(size).fill(-1);
  dp[0] = 0;
  for (let mask = 0; mask < size; mask++) {
    if (dp[mask] === Infinity) continue;
    let i = 0;
    for (let m = mask; m; m &= m - 1) i++;
    if (i >= n) continue;
    for (let s = 0; s < n; s++) {
      if (mask & (1 << s)) continue;
      // Slot identik (mis. beberapa orang di pos lot yang sama): cukup isi yang pertama yang masih kosong
      if (s > 0 && slots[s] === slots[s - 1] && !(mask & (1 << (s - 1)))) continue;
      const next = mask | (1 << s);
      const c = dp[mask] + cost(people[i], slots[s]);
      if (c < dp[next]) {
        dp[next] = c;
        choice[next] = s;
      }
    }
  }
  const out = new Map<number, string>();
  let mask = size - 1;
  for (let i = n - 1; i >= 0; i--) {
    const s = choice[mask];
    out.set(people[i], slots[s]);
    mask &= ~(1 << s);
  }
  return out;
}

export interface PlacementDay {
  date: string;
  /** Kelompok per shift: daftar userId yang diplot (tanpa koordinator) */
  groups: { shiftId: number; ids: number[] }[];
}

export interface PlacementRules {
  female: Set<number>;
  /** Cara penempatan tiap shift; shift yang tidak ada di sini = pos pintu */
  placements?: Map<number, ShiftPlacement>;
  /** Karyawan terpilih untuk pos bertanda `trusted`; null = belum diatur */
  trusted?: Set<number> | null;
  /** Koordinator bekerja di tanggal ini? false = posnya diisi petugas Shift 1. Tanpa fungsi = selalu bekerja. */
  coordinatorOn?: (date: string) => boolean;
  /** Shift pagi tempat Koordinator menjaga pos `coordinatorPost` */
  shift1Id?: number | null;
  coordinatorPost?: string | null;
  /** Karyawan yang hanya boleh di pos tertentu (id → kode pos) */
  allowed?: Map<number, string[]>;
  /** Pos hasil Tukar Penempatan: `${userId}|${date}` → kode pos */
  pinned?: Map<string, string>;
  /** Pos Koordinator di tanggal ini bila ditukar; undefined = pos biasanya */
  coordinatorPostOn?: (date: string) => string | undefined;
}

function groupRulesFor(rules: PlacementRules, shiftId: number, date: string): GroupRules {
  const how = rules.placements?.get(shiftId);
  const coordinatorGuards = rules.shift1Id != null && shiftId === rules.shift1Id && (rules.coordinatorOn?.(date) ?? true);
  return {
    female: rules.female,
    lotOnly: how?.mode === 'LOT',
    only: how?.mode === 'POSTS' ? how.posts : undefined,
    skip: coordinatorGuards ? (rules.coordinatorPostOn?.(date) ?? rules.coordinatorPost ?? null) : null,
    trusted: rules.trusted ?? null,
    allowed: rules.allowed,
  };
}

export interface PostGap {
  date: string;
  shiftId: number;
  post: string;
  missing: number;
}
/** Pos petugas terpilih (pintu masuk) yang kekurangan orang, untuk peringatan di Roster Otomatis. */
export function entranceGaps(days: PlacementDay[], posts: Post[], placement: Map<string, string>, rules: PlacementRules, shiftIds: number[]): PostGap[] {
  const out: PostGap[] = [];
  for (const day of days) {
    for (const g of day.groups) {
      if (!shiftIds.includes(g.shiftId)) continue;
      const r = groupRulesFor(rules, g.shiftId, day.date);
      if (r.lotOnly) continue;
      for (const p of posts.filter((x) => x.trusted && !x.lot && x.code !== r.skip && (!r.only || r.only.includes(x.code)))) {
        const have = g.ids.filter((id) => placement.get(`${id}|${day.date}`) === p.code).length;
        if (have < (p.capacity ?? 1)) out.push({ date: day.date, shiftId: g.shiftId, post: p.code, missing: (p.capacity ?? 1) - have });
      }
    }
  }
  return out;
}

/** Pos pintu yang terisi lebih dari jatahnya karena yang hanya boleh di sana terlalu banyak dalam satu shift. */
export function crowdedPosts(days: PlacementDay[], posts: Post[], placement: Map<string, string>, rules: PlacementRules): PostGap[] {
  const out: PostGap[] = [];
  for (const day of days) {
    for (const g of day.groups) {
      const skip = groupRulesFor(rules, g.shiftId, day.date).skip;
      for (const p of posts.filter((x) => !x.lot)) {
        const extra = g.ids.filter((id) => placement.get(`${id}|${day.date}`) === p.code).length + (skip === p.code ? 1 : 0) - (p.capacity ?? 1);
        if (extra > 0) out.push({ date: day.date, shiftId: g.shiftId, post: p.code, missing: extra });
      }
    }
  }
  return out;
}

/** Apakah shift ini punya pos yang boleh untuk orang itu? (mis. Shift Malam hanya KK: tidak untuk yang hanya boleh CM/KM) */
export function shiftFits(shiftId: number, allowed: string[] | undefined, posts: Post[], placements?: Map<number, ShiftPlacement>) {
  if (!allowed) return true;
  const how = placements?.get(shiftId);
  if (how?.mode === 'POSTS') return how.posts.some((c) => allowed.includes(c));
  if (how?.mode === 'LOT' && posts.some((p) => p.lot)) return posts.some((p) => p.lot && allowed.includes(p.code));
  return true;
}

/** Pelanggaran akibat perubahan jadwal manual: kelompok satu shift, atau shift yang tidak punya pos yang boleh untuk orangnya. */
export async function ruleClashes(changes: { userId: number; date: string; shiftId: number | null | undefined }[], shiftName: (id: number) => string) {
  const [groups, posts, { rules }] = await Promise.all([clashesAfter(changes, shiftName), getPosts(), placementRules()]);
  const wrong = changes.filter((c) => typeof c.shiftId === 'number' && !shiftFits(c.shiftId, rules.allowed?.get(c.userId), posts, rules.placements));
  if (!wrong.length) return groups;
  const names = new Map((await User.findAll({ where: { id: [...new Set(wrong.map((c) => c.userId))] }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
  return [...groups, ...wrong.map((c) => `${c.date}: ${names.get(c.userId) ?? '?'} hanya boleh di pos ${rules.allowed!.get(c.userId)!.join(' / ')}, sedangkan ${shiftName(c.shiftId as number)} tidak mengisi pos itu`)];
}

/** Membagi pos untuk beberapa hari berurutan; riwayat ikut diperbarui hari demi hari. */
export function assignPlacements(days: PlacementDay[], posts: Post[], history: History, last: Map<number, string | null>, rules: PlacementRules) {
  const result = new Map<string, string>(); // `${userId}|${date}` → kode pos
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  for (const day of sorted) {
    const today = new Map<number, string | null>();
    for (const group of day.groups) {
      const people = [...group.ids].sort((a, b) => a - b);
      const pinned = new Map(people.filter((p) => rules.pinned?.has(`${p}|${day.date}`)).map((p) => [p, rules.pinned!.get(`${p}|${day.date}`)!]));
      for (const [p, code] of assignGroup(people, posts, history, last, { ...groupRulesFor(rules, group.shiftId, day.date), pinned })) {
        result.set(`${p}|${day.date}`, code);
        const h = history.get(p) ?? new Map<string, number>();
        h.set(code, (h.get(code) ?? 0) + 1);
        history.set(p, h);
        today.set(p, code);
      }
    }
    // Yang tidak bekerja hari ini (Off) mulai "segar" lagi besoknya
    for (const p of last.keys()) if (!today.has(p)) last.set(p, null);
    for (const [p, code] of today) last.set(p, code);
  }
  return result;
}

const HISTORY_DAYS = 56;

/** Riwayat pos 8 minggu sebelum `from` + pos terakhir tiap orang, sebagai titik awal penggiliran. */
export async function loadHistory(from: string) {
  const rows = await EmployeeSchedule.findAll({
    where: { date: { [Op.between]: [addDays(from, -HISTORY_DAYS), addDays(from, -1)] }, post: { [Op.ne]: null } },
    order: [['date', 'ASC']],
  });
  const history: History = new Map();
  const last = new Map<number, string | null>();
  const yesterday = addDays(from, -1);
  for (const r of rows) {
    const h = history.get(r.userId) ?? new Map<string, number>();
    h.set(r.post!, (h.get(r.post!) ?? 0) + 1);
    history.set(r.userId, h);
    if (r.date === yesterday) last.set(r.userId, r.post);
  }
  return { history, last };
}

/** Siapa saja yang tidak diplot (koordinator), petugas perempuan, petugas terpilih, dan cara penempatan tiap shift. */
export async function placementRules() {
  const posts = await getPosts();
  const [coordinators, women, shifts, coordinatorPost, duties, cover, auto] = await Promise.all([
    User.findAll({ where: { role: 'KOORDINATOR', isActive: true }, attributes: ['id'] }),
    RosterRule.findAll({ where: { female: true }, attributes: ['userId'] }),
    Shift.findAll({ attributes: ['id', 'code'] }),
    getCoordinatorPost(posts),
    getDuties(),
    getCoverCoordinatorOff(),
    isCoordinatorAuto(),
  ]);
  const shift1 = shifts.find((s) => s.code === 'SHIFT_1');
  const skip = new Set(coordinators.map((u) => u.id));
  const full = shifts.find((s) => s.code === 'SHIFT_PENUH');
  const codes = new Set(posts.map((p) => p.code));
  const allowed = new Map(
    Object.entries(duties.allowedPosts)
      .map(([id, list]): [number, string[]] => [Number(id), list.filter((c) => codes.has(c))])
      .filter(([, list]) => list.length > 0),
  );
  // Koordinator dan yang hanya boleh di pintu masuk otomatis termasuk petugas terpilih
  const entranceOnly = [...allowed].filter(([, list]) => list.every((c) => posts.some((p) => p.code === c && p.trusted))).map(([id]) => id);
  const trusted = duties.gateTrusted.length ? new Set([...duties.gateTrusted, ...entranceOnly, ...(auto ? skip : [])]) : null;
  return {
    plotted: (userId: number) => auto || !skip.has(userId),
    /** Koordinator ikut digilir di semua pos */
    coordinatorAuto: auto,
    /** Koordinator di Shift Penuh dihitung sebagai penjaga pagi (Shift 1), baik posnya tetap maupun bergilir */
    guardShift: (userId: number, shiftId: number) => (skip.has(userId) && shiftId === full?.id && shift1 ? shift1.id : shiftId),
    isCoordinator: (userId: number) => skip.has(userId),
    /** Shift tempat orang ini ikut dibagi posnya: Koordinator di Shift Penuh berjaga bersama petugas Shift 1 */
    plotShift: (userId: number, shiftId: number) => (auto && skip.has(userId) && shiftId === full?.id && shift1 ? shift1.id : shiftId),
    /** Koordinator baru mulai digilir: riwayat panjang di satu pos dibatasi supaya pos itu tidak dihindari berbulan-bulan */
    softenHistory: (history: History) => {
      if (auto) for (const id of skip) for (const [code, n] of history.get(id) ?? []) history.get(id)!.set(code, Math.min(n, 7));
    },
    /** Koordinator yang jadwalnya menentukan pos pagi; kosong = aturan "saat Koordinator Off" tidak dipakai */
    coordinatorIds: cover && coordinators.length > 0 ? coordinators.map((u) => u.id) : [],
    /** Pos Koordinator pada hari ia bekerja (dicatat di roster supaya tampil di PDF & teks WhatsApp) */
    coordinatorPostOf: (shiftId: number | null) => (shiftId !== null ? coordinatorPost : null),
    rules: { female: new Set(women.map((r) => r.userId)), placements: await getShiftPlacements(shifts, posts), trusted, allowed, shift1Id: shift1?.id ?? null, coordinatorPost } as PlacementRules,
  };
}

/** Kelompokkan jadwal satu hari per shift (urut id shift supaya hasil stabil). */
export function groupsOf(entries: { userId: number; shiftId: number }[]) {
  const by = new Map<number, number[]>();
  for (const e of entries) by.set(e.shiftId, [...(by.get(e.shiftId) ?? []), e.userId]);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([shiftId, ids]) => ({ shiftId, ids }));
}

export interface PlannedRow {
  userId: number;
  date: string;
  shiftId: number | null;
  post: string | null;
  postLocked: boolean;
}

/** Menghitung pos untuk baris jadwal pada rentang tanggal, tanpa menyimpan. `rows` = jadwal sesudah perubahan. */
async function planPlacements(from: string, rows: PlannedRow[]) {
  const schedules = rows;
  const [posts, { plotted, plotShift, softenHistory, isCoordinator, rules, coordinatorPostOf, coordinatorIds }, start] = await Promise.all([
    getPosts(),
    placementRules(),
    loadHistory(from),
  ]);
  softenHistory(start.history);
  const byDate = new Map<string, { userId: number; shiftId: number }[]>();
  for (const s of schedules) {
    if (s.shiftId === null || !plotted(s.userId)) continue;
    byDate.set(s.date, [...(byDate.get(s.date) ?? []), { userId: s.userId, shiftId: plotShift(s.userId, s.shiftId) }]);
  }
  if (coordinatorIds.length) {
    // Hanya hari yang Koordinator-nya jelas Off (ada barisnya) yang diisi Shift 1
    const off = new Set(schedules.filter((s) => coordinatorIds.includes(s.userId) && s.shiftId === null).map((s) => s.date));
    const on = new Set(schedules.filter((s) => coordinatorIds.includes(s.userId) && s.shiftId !== null).map((s) => s.date));
    rules.coordinatorOn = (date) => on.has(date) || !off.has(date);
  }
  // Pos hasil tukar dipertahankan selama posnya masih ada dan masih boleh untuk orangnya
  const pinned = new Map(
    schedules
      .filter((s) => s.postLocked && s.shiftId !== null && s.post && posts.some((p) => p.code === s.post) && (rules.allowed?.get(s.userId)?.includes(s.post) ?? true))
      .map((s) => [`${s.userId}|${s.date}`, s.post!]),
  );
  rules.pinned = pinned;
  const coordPins = new Map(schedules.filter((s) => isCoordinator(s.userId) && !plotted(s.userId) && pinned.has(`${s.userId}|${s.date}`)).map((s) => [s.date, s.post!]));
  rules.coordinatorPostOn = (date) => coordPins.get(date);
  const days: PlacementDay[] = [...byDate].map(([date, entries]) => ({ date, groups: groupsOf(entries) }));
  const result = assignPlacements(days, posts, start.history, start.last, rules);
  return (s: PlannedRow) => {
    const k = `${s.userId}|${s.date}`;
    return pinned.get(k) ?? (plotted(s.userId) ? (result.get(k) ?? null) : coordinatorPostOf(s.shiftId));
  };
}

/** Hitung ulang penempatan untuk roster tersimpan pada rentang tanggal (dipanggil setiap roster berubah). */
export async function rebalancePlacements(from: string, to: string) {
  const schedules = await EmployeeSchedule.findAll({ where: { date: { [Op.between]: [from, to] } } });
  const postOf = await planPlacements(from, schedules);
  await sequelize.transaction(async (transaction) => {
    for (const s of schedules) {
      const post = postOf(s);
      if (s.post !== post) await s.update({ post }, { transaction });
    }
  });
}

/** Pintu masuk di Shift 1 / Shift 2 yang tadinya terisi lalu berkurang di bawah kebutuhannya. */
export async function lostEntrances(before: PlannedRow[], after: PlannedRow[]): Promise<string[]> {
  const [posts, { guardShift }, shifts] = await Promise.all([getPosts(), placementRules(), Shift.findAll({ where: { code: ['SHIFT_1', 'SHIFT_2'] }, attributes: ['id', 'name'] })]);
  const count = (rows: PlannedRow[], date: string, shiftId: number, post: string) => rows.filter((r) => r.date === date && r.post === post && r.shiftId !== null && guardShift(r.userId, r.shiftId) === shiftId).length;
  const out: string[] = [];
  for (const date of [...new Set(before.map((r) => r.date))].sort()) {
    for (const s of shifts) {
      for (const p of posts.filter((x) => x.trusted && !x.lot)) {
        const now = count(after, date, s.id, p.code);
        if (now < count(before, date, s.id, p.code) && now < (p.capacity ?? 1)) {
          out.push(`${date}: pintu masuk ${p.code} di ${s.name} ${now === 0 ? 'menjadi kosong' : `tinggal ${now} dari ${p.capacity} orang`}`);
        }
      }
    }
  }
  return out;
}

/** Perkiraan sebelum roster disimpan: pintu masuk mana yang akan kosong akibat perubahan shift ini. */
export async function entrancesLostBy(changes: { userId: number; date: string; shiftId: number | null | undefined }[]): Promise<string[]> {
  if (!changes.length) return [];
  const dates = changes.map((c) => c.date).sort();
  const [from, to] = [dates[0], dates[dates.length - 1]];
  const before = (await EmployeeSchedule.findAll({ where: { date: { [Op.between]: [from, to] } } })).map((s): PlannedRow => ({ userId: s.userId, date: s.date, shiftId: s.shiftId, post: s.post, postLocked: !!s.postLocked }));
  const next = new Map(before.map((r) => [`${r.userId}|${r.date}`, r]));
  for (const c of changes) {
    if (c.shiftId === undefined) next.delete(`${c.userId}|${c.date}`);
    else next.set(`${c.userId}|${c.date}`, { userId: c.userId, date: c.date, shiftId: c.shiftId, post: null, postLocked: false });
  }
  const rows = [...next.values()];
  const postOf = await planPlacements(from, rows);
  return lostEntrances(before.filter((r) => dates.includes(r.date)), rows.map((r) => ({ ...r, post: postOf(r) })));
}
