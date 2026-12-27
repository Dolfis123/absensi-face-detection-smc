import { Router } from 'express';
import { Op } from 'sequelize';
import { z } from 'zod';
import { currentUser, requireRole } from '../middleware/auth';
import { ATTENDEE_ROLES, Attendance, EmployeeSchedule, Holiday, RosterRule, SLOT_TYPES, Shift, ShiftBreak, ShiftChangeLog, ShiftMove, ShiftSlot, User, sequelize } from '../models';
import { assignPlacements, COORDINATOR_AUTO, crowdedPosts, isCoordinatorAuto, ruleClashes, shiftFits, DEFAULT_POSTS, entranceGaps, getCoordinatorPost, getCoverCoordinatorOff, getPosts, getShiftPlacements, groupsOf, loadHistory, PlacementDay, placementRules, rebalancePlacements, saveCoordinatorPost, saveCoverCoordinatorOff, savePosts, saveShiftPlacements } from '../services/placement';
import { buildWhatsappText, loadRosterData, sendRosterPdf, sendRosterXlsx } from '../services/rosterExport';
import { getDuties, saveDuties, saveDutiesLogged } from '../services/duties';
import { GenEmployee, generateBestRoster } from '../services/rosterGenerator';
import { RosterInfeasible, SolverUnavailable, solveRoster, TrustedNeed } from '../services/rosterSolver';
import { getGlobalLateTolerance, getLateTolerance, saveLateTolerance, setShiftLateTolerance } from '../services/settings';
import { BASE_SHIFT_CODES, BreakInput, loadShifts, shiftStyle, SlotInput, slotDeadline, validateShiftTimes } from '../services/shiftService';
import { ah, HttpError } from '../utils/http';
import { addDays, DATE_RE, eachDate, hhmmToMinutes, minutesToHhmm, shiftSpan, witNow } from '../utils/time';

/**
 * Perencanaan shift: roster harian & pengaturan jam shift.
 * Dipakai Super Admin dan Koordinator Lapangan; setiap perubahan jam shift tercatat
 * di riwayat beserta nama pengubahnya. Dipasang di /api/admin sebelum router admin,
 * path lain diteruskan ke router admin (khusus Super Admin).
 */
const router = Router();
router.use(requireRole('SUPER_ADMIN', 'KOORDINATOR'));
// Pengaturan Shift dan Roster Otomatis khusus Super Admin; Koordinator cukup Roster Shift + unduh/teks WA
const adminOnly = requireRole('SUPER_ADMIN');

// ─────────────── Roster shift dinamis ───────────────
const rangeQuery = z
  .object({ from: z.string().regex(DATE_RE), to: z.string().regex(DATE_RE) })
  .refine((v) => v.from <= v.to && eachDate(v.from, v.to).length <= 62, { message: 'Rentang maksimal 62 hari' });

router.get(
  '/schedules',
  ah(async (req, res) => {
    const { from, to } = rangeQuery.parse(req.query);
    const [employees, schedules, posts] = await Promise.all([
      User.findAll({ where: { role: [...ATTENDEE_ROLES], isActive: true }, order: [['fullName', 'ASC']] }),
      EmployeeSchedule.findAll({ where: { date: { [Op.between]: [from, to] } } }),
      getPosts(),
    ]);
    res.json({
      employees: employees.map((u) => ({ id: u.id, fullName: u.fullName, nik: u.nik, role: u.role, defaultShiftId: u.defaultShiftId })),
      schedules: schedules.map((s) => ({ userId: s.userId, date: s.date, shiftId: s.shiftId, post: s.post })),
      posts,
    });
  }),
);

interface RosterChange {
  userId: number;
  date: string;
  /** undefined = belum dijadwalkan, null = Off */
  from: number | null | undefined;
  to: number | null | undefined;
}

/**
 * Batas Koordinator untuk roster HARI INI, supaya Alfa / terlambat tidak bisa dihapus lewat roster:
 * tidak untuk dirinya sendiri, tidak setelah petugas absen masuk, dan tidak setelah batas absen masuk lewat.
 * Pindah ke shift yang masih bisa diabsen lewat menu Pindah Shift (tercatat). Super Admin tidak dibatasi.
 */
async function assertTodayAllowed(me: User, changes: RosterChange[], shifts: Awaited<ReturnType<typeof loadShifts>>, names: Map<number, string>) {
  const now = witNow();
  const todays = changes.filter((c) => c.date === now.date);
  if (me.role === 'SUPER_ADMIN' || todays.length === 0) return;
  if (todays.some((c) => c.userId === me.id)) {
    throw new HttpError(403, 'Jadwal Anda sendiri hari ini hanya bisa diubah oleh Super Admin');
  }
  const userIds = todays.map((c) => c.userId);
  const [masuk, moves] = await Promise.all([
    Attendance.findAll({ where: { userId: userIds, date: now.date, slotType: 'MASUK', active: true }, attributes: ['userId'] }),
    ShiftMove.findAll({ where: { userId: userIds, date: now.date }, attributes: ['userId', 'fromShiftId'] }),
  ]);
  const present = new Set(masuk.map((a) => a.userId));
  const closed = (shiftId: number) => {
    const slot = shifts.get(shiftId)?.slots.find((s) => s.type === 'MASUK');
    return !!slot && now.minutes > slotDeadline({ type: slot.type, windowEnd: slot.windowEnd, shiftId });
  };
  for (const c of todays) {
    const name = names.get(c.userId) ?? 'Petugas';
    if (present.has(c.userId)) throw new HttpError(409, `${name} sudah absen masuk hari ini. Perubahan jadwalnya hanya bisa dilakukan Super Admin.`);
    // Termasuk shift asal sebelum dipindah hari ini, supaya tidak bisa dipindah dulu lalu dijadikan Off
    const missed = [c.from, ...moves.filter((m) => m.userId === c.userId).map((m) => m.fromShiftId)].some((id) => !!id && closed(id));
    if (missed) {
      throw new HttpError(409, `Batas absen masuk ${name} hari ini sudah lewat. Pakai menu Pindah Shift, atau minta Super Admin mengubah jadwalnya.`);
    }
  }
}

router.put(
  '/schedules',
  ah(async (req, res) => {
    const { entries, force } = z
      .object({
        // true = tetap simpan walau ada anggota kelompok "tidak boleh satu shift" yang jadi satu shift
        force: z.boolean().default(false),
        entries: z
          .array(
            z.object({
              userId: z.number().int().positive(),
              date: z.string().regex(DATE_RE),
              shiftId: z.number().int().positive().nullable(),
              // true = hari Off (libur pribadi). shiftId null tanpa off = kosongkan jadwal.
              off: z.boolean().default(false),
            }),
          )
          .max(2000),
      })
      .parse(req.body);
    const today = witNow().date;
    if (entries.some((e) => e.date < today)) {
      throw new HttpError(400, 'Roster tanggal yang sudah lewat tidak dapat diubah (menjaga integritas riwayat)');
    }
    const me = currentUser(req);
    const userIds = [...new Set(entries.map((e) => e.userId))].concat(0);
    const [shifts, users, existing] = await Promise.all([
      loadShifts(),
      User.findAll({ where: { id: userIds }, attributes: ['id', 'fullName'] }),
      EmployeeSchedule.findAll({ where: { userId: userIds, date: [...new Set(entries.map((e) => e.date))] }, attributes: ['userId', 'date', 'shiftId'] }),
    ]);
    const names = new Map(users.map((u) => [u.id, u.fullName]));
    const current = new Map(existing.map((s) => [`${s.userId}|${s.date}`, s.shiftId]));
    const changes: RosterChange[] = entries
      .map((e) => ({ userId: e.userId, date: e.date, from: current.get(`${e.userId}|${e.date}`), to: e.off ? null : (e.shiftId ?? undefined) }))
      .filter((c) => c.from !== c.to);
    await assertTodayAllowed(me, changes, shifts, names);
    const label = (v: number | null | undefined) => (v === undefined ? 'kosong' : v === null ? 'Off' : (shifts.get(v)?.name ?? '?'));
    const off = changes.find((c) => typeof c.to === 'number' && shifts.get(c.to)?.active === false);
    if (off) throw new HttpError(400, `${label(off.to)} sedang nonaktif. Aktifkan dulu di Pengaturan Shift`);
    const clashes = await ruleClashes(changes.map((c) => ({ userId: c.userId, date: c.date, shiftId: c.to })), (id) => label(id));
    if (clashes.length > 0 && !force) {
      throw new HttpError(409, `Jadwal ini melanggar aturan petugas: ${clashes.slice(0, 5).join('; ')}${clashes.length > 5 ? `; dan ${clashes.length - 5} lainnya` : ''}`, { clashes });
    }

    await sequelize.transaction(async (transaction) => {
      // Perubahan oleh Koordinator tercatat di Riwayat perubahan (dilihat Super Admin)
      if ((me.role !== 'SUPER_ADMIN' && changes.length > 0) || clashes.length > 0) {
        const roster = [
          ...(me.role !== 'SUPER_ADMIN' ? changes.map((c) => `${names.get(c.userId) ?? '?'} ${c.date}: ${label(c.from)} → ${label(c.to)}`) : []),
          ...clashes.map((c) => `Tetap disimpan walau melanggar aturan: ${c}`),
        ];
        await ShiftChangeLog.create({ actorId: me.id, target: `Roster (${changes.length} perubahan)`, before: {}, after: { roster } }, { transaction });
      }
      for (const e of entries) {
        if (e.off) {
          await EmployeeSchedule.upsert({ userId: e.userId, date: e.date, shiftId: null }, { transaction });
        } else if (e.shiftId === null) {
          await EmployeeSchedule.destroy({ where: { userId: e.userId, date: e.date }, transaction });
        } else {
          await EmployeeSchedule.upsert({ userId: e.userId, date: e.date, shiftId: e.shiftId }, { transaction });
        }
      }
    });
    // Penempatan pos dihitung ulang untuk tanggal yang berubah supaya tetap lengkap & merata
    if (entries.length > 0) {
      const dates = entries.map((e) => e.date).sort();
      await rebalancePlacements(dates[0], dates[dates.length - 1]);
    }
    res.json({ updated: entries.length });
  }),
);

/** Mengisi hari yang masih kosong dengan shift default masing-masing karyawan. */
router.post(
  '/schedules/fill-default',
  ah(async (req, res) => {
    const { from, to } = rangeQuery.parse(req.body);
    const today = witNow().date;
    const dates = eachDate(from < today ? today : from, to);
    const [employees, existing, holidays] = await Promise.all([
      User.findAll({ where: { role: [...ATTENDEE_ROLES], isActive: true } }),
      EmployeeSchedule.findAll({ where: { date: { [Op.between]: [from, to] } } }),
      Holiday.findAll({ where: { date: { [Op.between]: [from, to] } } }),
    ]);
    const taken = new Set(existing.map((s) => `${s.userId}|${s.date}`));
    const holidaySet = new Set(holidays.map((h) => h.date));
    const rows = employees.flatMap((u) =>
      u.defaultShiftId
        ? dates
            .filter((d) => !holidaySet.has(d) && !taken.has(`${u.id}|${d}`))
            .map((date) => ({ userId: u.id, date, shiftId: u.defaultShiftId! }))
        : [],
    );
    await EmployeeSchedule.bulkCreate(rows);
    if (rows.length > 0) await rebalancePlacements(dates[0], dates[dates.length - 1]);
    res.json({ created: rows.length });
  }),
);

// ─────────────── Pengaturan shift & jam absensi ───────────────
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Format jam harus HH:MM');
const snapshot = (startTime: string, endTime: string, slots: SlotInput[], b: BreakInput | null) => ({
  startTime,
  endTime,
  slots: slots.map(({ type, windowStart, windowEnd }) => ({ type, windowStart, windowEnd })),
  break: b && {
    enabled: b.enabled,
    windowStart: b.windowStart,
    windowEnd: b.windowEnd,
    maxMinutes: b.maxMinutes,
    toleranceMinutes: b.toleranceMinutes,
  },
});
const breakSchema = z.object({
  enabled: z.boolean(),
  windowStart: hhmm,
  windowEnd: hhmm,
  maxMinutes: z.number().int().min(5, 'Durasi istirahat minimal 5 menit').max(240),
  toleranceMinutes: z.number().int().min(0).max(120),
});

// Nama, warna, dan singkatan shift di jadwal
const lookSchema = {
  name: z.string().trim().min(3, 'Nama shift minimal 3 huruf').max(50),
  shortLabel: z.string().trim().max(6, 'Singkatan paling panjang 6 huruf').nullable(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Warna tidak valid').transform((c) => c.toUpperCase()).nullable(),
};

/** Buat shift baru. Jendela absen dibuat otomatis (masuk 30 menit sebelum mulai, pulang 30 menit setelah selesai) lalu bisa diubah. */
router.post(
  '/shifts',
  adminOnly,
  ah(async (req, res) => {
    const body = z.object({ ...lookSchema, startTime: hhmm, endTime: hhmm }).parse(req.body);
    const shifts = await loadShifts();
    if (shifts.size >= 20) throw new HttpError(400, 'Paling banyak 20 shift. Ubah shift nonaktif yang sudah ada');
    if ([...shifts.values()].some((s) => s.name.toLowerCase() === body.name.toLowerCase())) throw new HttpError(409, `Nama "${body.name}" sudah dipakai shift lain`);
    const wrap = (m: number) => minutesToHhmm((m + 24 * 60) % (24 * 60));
    const start = hhmmToMinutes(body.startTime);
    const end = hhmmToMinutes(body.endTime);
    if (start < 30) throw new HttpError(400, 'Jam mulai paling awal 00:30');
    const slots: SlotInput[] = [
      { type: 'MASUK', windowStart: wrap(start - 30), windowEnd: body.startTime },
      { type: 'PULANG', windowStart: body.endTime, windowEnd: wrap(end + 30) },
    ];
    const late = 30;
    const problem = validateShiftTimes(body.name, body.startTime, body.endTime, slots, late, null);
    if (problem) throw new HttpError(400, problem);
    const shift = await sequelize.transaction(async (transaction) => {
      const row = await Shift.create({ ...body, code: `KHUSUS_${Date.now().toString(36).toUpperCase()}`, lateToleranceMin: late, active: true }, { transaction });
      for (const [i, s] of slots.entries()) await ShiftSlot.create({ ...s, shiftId: row.id, sortOrder: i + 1 }, { transaction });
      await ShiftBreak.create({ shiftId: row.id, enabled: false, windowStart: '12:00', windowEnd: '13:00', maxMinutes: 30, toleranceMinutes: 15 }, { transaction });
      await ShiftChangeLog.create(
        { actorId: currentUser(req).id, target: body.name, before: { notes: ['belum ada'] }, after: { notes: [`shift baru ${body.startTime}–${body.endTime}`] } },
        { transaction },
      );
      return row;
    });
    setShiftLateTolerance(shift.id, late);
    res.status(201).json({ id: shift.id });
  }),
);

router.get(
  '/shift-settings',
  adminOnly,
  ah(async (_req, res) => {
    const [shifts, logs] = await Promise.all([
      loadShifts(),
      ShiftChangeLog.findAll({
        include: [{ model: User, as: 'actor', attributes: ['id', 'fullName'] }],
        order: [['createdAt', 'DESC']],
        limit: 50,
      }),
    ]);
    res.json({ shifts: [...shifts.values()], lateToleranceMinutes: getGlobalLateTolerance(), logs });
  }),
);

router.put(
  '/shifts/:id',
  adminOnly,
  ah(async (req, res) => {
    const body = z
      .object({
        startTime: hhmm,
        endTime: hhmm,
        slots: z.array(z.object({ type: z.enum(SLOT_TYPES), windowStart: hhmm, windowEnd: hhmm })).min(1),
        break: breakSchema,
        // null = ikuti toleransi umum
        lateToleranceMin: z.number().int().min(0).max(240).nullable().optional(),
        name: lookSchema.name.optional(),
        shortLabel: lookSchema.shortLabel.optional(),
        color: lookSchema.color.optional(),
        active: z.boolean().optional(),
      })
      .parse(req.body);
    const shift = (await loadShifts()).get(Number(req.params.id));
    if (!shift) throw new HttpError(404, 'Shift tidak ditemukan');
    if (body.slots.length !== shift.slots.length || shift.slots.some((s, i) => body.slots[i].type !== s.type)) {
      throw new HttpError(400, 'Jenis dan urutan slot absen tidak boleh diubah, hanya jamnya');
    }
    const late = body.lateToleranceMin === undefined ? shift.lateToleranceMin : body.lateToleranceMin;
    const look = {
      name: body.name ?? shift.name,
      shortLabel: body.shortLabel === undefined ? shift.shortLabel : body.shortLabel || null,
      color: body.color === undefined ? shift.color : body.color,
      active: body.active ?? shift.active,
    };
    if (!look.active && shift.active) {
      if (['SHIFT_1', 'SHIFT_2'].includes(shift.code)) throw new HttpError(400, `${shift.name} adalah shift dasar roster dan tidak bisa dinonaktifkan`);
      const [ahead, fixed] = await Promise.all([
        EmployeeSchedule.count({ where: { shiftId: shift.id, date: { [Op.gte]: witNow().date } } }),
        RosterRule.count({ where: { fixedShiftId: shift.id } }),
      ]);
      if (ahead > 0) throw new HttpError(409, `${shift.name} masih dipakai di ${ahead} jadwal mulai hari ini. Ganti jadwalnya dulu`);
      if (fixed > 0) throw new HttpError(409, `${shift.name} masih menjadi shift tetap ${fixed} karyawan di Aturan Karyawan. Ganti dulu`);
    }
    if (look.name !== shift.name && (await Shift.count({ where: { name: look.name, id: { [Op.ne]: shift.id } } }))) throw new HttpError(409, `Nama "${look.name}" sudah dipakai shift lain`);
    const problem = validateShiftTimes(look.name, body.startTime, body.endTime, body.slots, late ?? getGlobalLateTolerance(), body.break);
    if (problem) throw new HttpError(400, problem);

    const before = { ...snapshot(shift.startTime, shift.endTime, shift.slots, shift.breakConfig), lateToleranceMin: shift.lateToleranceMin, name: shift.name, shortLabel: shift.shortLabel, color: shiftStyle(shift).fill, active: shift.active };
    const after = { ...snapshot(body.startTime, body.endTime, body.slots, body.break), lateToleranceMin: late, ...look, color: shiftStyle({ code: shift.code, color: look.color }).fill };
    if (JSON.stringify(before) === JSON.stringify(after)) return res.json({ changed: false });

    await sequelize.transaction(async (transaction) => {
      await shift.update({ startTime: body.startTime, endTime: body.endTime, lateToleranceMin: late, ...look }, { transaction });
      for (const [i, slot] of shift.slots.entries()) {
        await slot.update({ windowStart: body.slots[i].windowStart, windowEnd: body.slots[i].windowEnd }, { transaction });
      }
      await ShiftBreak.upsert({ shiftId: shift.id, ...body.break }, { transaction });
      await ShiftChangeLog.create({ actorId: currentUser(req).id, target: before.name, before, after }, { transaction });
    });
    setShiftLateTolerance(shift.id, late);
    res.json({ changed: true });
  }),
);

router.put(
  '/settings/late-tolerance',
  adminOnly,
  ah(async (req, res) => {
    const { minutes } = z.object({ minutes: z.number().int().min(0).max(240) }).parse(req.body);
    // Toleransi baru tidak boleh membuat jendela Masuk bertabrakan dengan slot berikutnya di shift yang memakainya
    for (const s of (await loadShifts()).values()) {
      if (s.lateToleranceMin != null) continue; // shift ini punya batas terlambat sendiri
      const problem = validateShiftTimes(s.name, s.startTime, s.endTime, s.slots, minutes, s.breakConfig);
      if (problem) throw new HttpError(400, problem);
    }
    if (minutes !== getGlobalLateTolerance()) await saveLateTolerance(minutes, currentUser(req).id);
    res.json({ lateToleranceMinutes: getGlobalLateTolerance() });
  }),
);

// ─────────────── Roster Otomatis ───────────────
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const dayList = z.array(z.number().int().min(0).max(6)).transform((xs) => [...new Set(xs)].sort());
const asDays = (v: unknown): number[] => {
  const xs = typeof v === 'string' ? JSON.parse(v) : v;
  return Array.isArray(xs) ? xs.map(Number).filter((n) => n >= 0 && n <= 6) : [];
};

async function rotationShifts() {
  const shifts = await Shift.findAll();
  const byCode = new Map(shifts.map((s) => [s.code, s]));
  const s1 = byCode.get('SHIFT_1');
  const s2 = byCode.get('SHIFT_2');
  if (!s1 || !s2) throw new HttpError(500, 'Shift 1 / Shift 2 tidak ditemukan');
  return { shifts, s1, s2, full: byCode.get('SHIFT_PENUH') ?? null, siang: byCode.get('SHIFT_SIANG')?.active ? byCode.get('SHIFT_SIANG')! : null, extras: shifts.filter((s) => s.active && !BASE_SHIFT_CODES.includes(s.code)) };
}

/** Aturan tiap karyawan; yang belum pernah diatur memakai bawaan (Koordinator → Shift Penuh). */
async function loadRules() {
  const [{ shifts, s1, s2, full, siang, extras }, users, rules, duties] = await Promise.all([
    rotationShifts(),
    User.findAll({ where: { role: [...ATTENDEE_ROLES], isActive: true }, order: [['fullName', 'ASC']] }),
    RosterRule.findAll(),
    getDuties(),
  ]);
  const byUser = new Map(rules.map((r) => [r.userId, r]));
  const rows = users.map((u) => {
    const r = byUser.get(u.id);
    return {
      userId: u.id,
      fullName: u.fullName,
      nik: u.nik,
      role: u.role,
      saved: !!r,
      fixedShiftId: r ? r.fixedShiftId : u.role === 'KOORDINATOR' ? (full?.id ?? null) : null,
      offDays: r ? asDays(r.offDays) : ALL_DAYS,
      noShift1Days: r ? asDays(r.noShift1Days) : [],
      noShift2Days: r ? asDays(r.noShift2Days) : [],
      noSiangDays: r ? asDays(r.noSiangDays) : [],
      female: r ? !!r.female : false,
      active: r ? r.active : true,
      // Belum pernah diatur: petugas perempuan tidak mendapat shift khusus (pulang tengah malam), lainnya boleh semua
      blockedShiftIds: duties.blockedShifts[u.id] ?? (r?.female ? extras.map((x) => x.id) : []),
      gateTrusted: duties.gateTrusted.includes(u.id),
      allowedPosts: duties.allowedPosts[u.id] ?? [],
    };
  });
  return { rows, shifts, s1, s2, siang, extras, duties };
}

router.get(
  '/roster/rules',
  adminOnly,
  ah(async (_req, res) => {
    const { rows, shifts, s1, s2, siang, extras } = await loadRules();
    res.json({
      rules: rows,
      shifts: shifts.map((s) => ({ id: s.id, code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime, color: s.color, shortLabel: s.shortLabel, active: s.active })),
      extraIds: extras.map((s) => s.id),
      shift1Id: s1.id,
      shift2Id: s2.id,
      siangId: siang?.id ?? null,
    });
  }),
);

router.put(
  '/roster/rules/:userId',
  adminOnly,
  ah(async (req, res) => {
    const body = z
      .object({
        fixedShiftId: z.number().int().positive().nullable(),
        offDays: dayList,
        noShift1Days: dayList,
        noShift2Days: dayList,
        noSiangDays: dayList.default([]),
        female: z.boolean().default(false),
        active: z.boolean(),
        // Shift khusus (mis. Shift Malam) yang tidak boleh untuk karyawan ini
        blockedShiftIds: z.array(z.number().int().positive()).max(30).default([]),
      })
      .parse(req.body);
    const { blockedShiftIds, ...rule } = body;
    const userId = Number(req.params.userId);
    const user = await User.findByPk(userId);
    if (!user || !(ATTENDEE_ROLES as readonly string[]).includes(user.role)) throw new HttpError(404, 'Karyawan tidak ditemukan');
    if (body.fixedShiftId !== null && !(await Shift.findByPk(body.fixedShiftId))) throw new HttpError(400, 'Shift tidak ditemukan');
    if (body.offDays.length === 0) throw new HttpError(400, 'Pilih minimal satu hari yang boleh Off');
    // Petugas perempuan tidak pernah Shift Siang
    const noSiang = body.female ? ALL_DAYS : body.noSiangDays;
    if (body.fixedShiftId === null && body.noShift1Days.some((d) => body.noShift2Days.includes(d) && noSiang.includes(d) && !body.offDays.includes(d))) {
      throw new HttpError(400, 'Ada hari yang tidak boleh Shift 1, Shift 2, maupun Shift Siang — jadikan hari itu hari Off');
    }
    await RosterRule.upsert({ userId, ...rule, noSiangDays: noSiang });
    await saveDuties({ blockedShifts: { ...(await getDuties()).blockedShifts, [userId]: [...new Set(blockedShiftIds)] } });
    res.json({ saved: true });
  }),
);

/** Membuat pratinjau roster (belum disimpan). Simpan lewat PUT /schedules. */
router.post(
  '/roster/generate',
  adminOnly,
  ah(async (req, res) => {
    const body = z
      .object({
        start: z.string().regex(DATE_RE),
        weeks: z.number().int().min(3).max(13),
        offPerWeek: z.number().int().min(1).max(2).default(1),
        // Komposisi harian: Shift 1 & Shift Siang jumlahnya tetap, sisanya Shift 2
        shift1Count: z.number().int().min(1).max(15).default(3),
        siangCount: z.number().int().min(0).max(10).default(2),
        // Shift khusus: jumlah orang per hari (id shift → orang), berlaku mulai tanggal extraFrom
        extraCounts: z.record(z.string(), z.number().int().min(0).max(5)).default({}),
        extraFrom: z.string().regex(DATE_RE).nullable().default(null),
        // SOLVER = OR-Tools (aturan pulang malam → masuk pagi wajib); LAMA = penyusun hari demi hari
        engine: z.enum(['SOLVER', 'LAMA']).default('SOLVER'),
      })
      .parse(req.body);
    if (body.start < witNow().date) throw new HttpError(400, 'Tanggal mulai tidak boleh sebelum hari ini');
    const end = addDays(body.start, body.weeks * 7 - 1);
    const { rows, shifts: allShifts, s1, s2, siang, extras, duties } = await loadRules();
    const active = rows.filter((r) => r.active);
    if (body.siangCount > 0 && !siang) throw new HttpError(400, 'Shift Siang belum ada di Pengaturan Shift');
    if (active.length === 0) throw new HttpError(400, 'Belum ada karyawan yang ikut roster otomatis');
    const [holidays, prevRows, existing] = await Promise.all([
      Holiday.findAll({ where: { date: { [Op.between]: [body.start, end] } } }),
      EmployeeSchedule.findAll({ where: { date: addDays(body.start, -1) } }),
      EmployeeSchedule.count({ where: { date: { [Op.between]: [body.start, end] }, userId: active.map((r) => r.userId) } }),
    ]);
    const [posts, { plotted, plotShift, softenHistory, coordinatorAuto, rules: placeRules, coordinatorPostOf, coordinatorIds }, start] = await Promise.all([getPosts(), placementRules(), loadHistory(body.start)]);
    softenHistory(start.history);
    // Yang hanya boleh di pos tertentu tidak mendapat shift yang tidak mengisi pos itu (mis. Shift Siang di parkiran, Shift Malam di KK)
    const fits = (userId: number, shiftId: number) => shiftFits(shiftId, placeRules.allowed?.get(userId), posts, placeRules.placements);
    const employees: GenEmployee[] = active.map((r) => ({
      id: r.userId,
      name: r.fullName,
      fixedShiftId: r.fixedShiftId,
      offDays: r.offDays,
      noShift1Days: r.noShift1Days,
      noShift2Days: r.noShift2Days,
      noSiangDays: r.female || (siang && !fits(r.userId, siang.id)) ? ALL_DAYS : r.noSiangDays,
      blockedShiftIds: [...new Set([...r.blockedShiftIds, ...extras.filter((x) => !fits(r.userId, x.id)).map((x) => x.id)])],
    }));
    const genDates = Array.from({ length: body.weeks * 7 }, (_, i) => addDays(body.start, i));
    const special = extras
      .map((x) => ({ shiftId: x.id, name: x.name, counts: genDates.map((d) => (body.extraFrom && d < body.extraFrom ? 0 : (body.extraCounts[x.id] ?? 0))) }))
      .filter((x) => x.counts.some((n) => n > 0) || active.some((r) => r.fixedShiftId === x.shiftId));
    // Jeda pulang → masuk besoknya minimal 11 jam untuk pasangan yang melibatkan shift khusus
    const rotating = [s1, s2, ...(siang ? [siang] : []), ...extras.filter((x) => special.some((k) => k.shiftId === x.id))];
    const isSpecial = (id: number) => special.some((k) => k.shiftId === id);
    const restPairs = rotating.flatMap((a) =>
      rotating.filter((b) => (isSpecial(a.id) || isSpecial(b.id)) && shiftSpan(b).start + 24 * 60 - shiftSpan(a).end < 11 * 60).map((b): [number, number] => [a.id, b.id]),
    );
    const genOpt = {
      start: body.start,
      weeks: body.weeks,
      offPerWeek: body.offPerWeek,
      shift1Count: body.shift1Count,
      siangCount: siang ? body.siangCount : 0,
      shift1Id: s1.id,
      shift2Id: s2.id,
      siangId: siang?.id ?? null,
      extras: special,
      restPairs,
      groups: duties.groups,
      holidays: new Set(holidays.map((h) => h.date)),
      prevDay: new Map(prevRows.map((s) => [s.userId, s.shiftId === null ? ('OFF' as const) : s.shiftId])),
    };
    // Berapa karyawan terpilih yang dibutuhkan pintu masuk di Shift 1 dan Shift 2
    const entrance = (shiftId: number, skip: string | null) => {
      const how = placeRules.placements?.get(shiftId);
      if (how?.mode === 'LOT') return 0;
      return posts.filter((p) => p.trusted && !p.lot && p.code !== skip && (how?.mode !== 'POSTS' || how.posts.includes(p.code))).reduce((a, p) => a + (p.capacity ?? 1), 0);
    };
    const coordPost = placeRules.coordinatorPost ?? null;
    // Koordinator yang digilir bisa mengisi satu tempat di pintu masuk; saat ia Off tempat itu harus diisi orang terpilih lain
    const coordAtEntrance = coordinatorIds.some((id) => !placeRules.allowed?.has(id) || placeRules.allowed.get(id)!.some((c) => posts.some((p) => p.code === c && p.trusted)));
    const coordSlots = coordinatorAuto ? (coordAtEntrance ? Math.min(1, entrance(s1.id, null)) : 0) : entrance(s1.id, null) - entrance(s1.id, coordPost);
    const trustedNeed: TrustedNeed | null = placeRules.trusted
      ? {
          ids: [...placeRules.trusted],
          s1: entrance(s1.id, null) - coordSlots,
          s2: entrance(s2.id, null),
          coordinatorIds,
          coordinatorSlots: coordinatorIds.length ? coordSlots : 0,
        }
      : null;
    let result: ReturnType<typeof generateBestRoster>;
    let engine = { used: body.engine, status: null as string | null, wallTime: null as number | null, note: null as string | null };
    if (body.engine === 'SOLVER') {
      try {
        const solved = await solveRoster(employees, genOpt, trustedNeed);
        result = solved.result;
        engine = { ...engine, status: solved.status, wallTime: solved.wallTime };
      } catch (e) {
        if (e instanceof RosterInfeasible) {
          throw new HttpError(400, `Roster tidak bisa disusun dengan semua aturan wajib. ${e.reasons.join(' ')}`);
        }
        if (!(e instanceof SolverUnavailable)) throw e;
        // Mesin baru belum tersedia di server → tetap jalan dengan mesin lama, beri tahu pengguna
        result = generateBestRoster(employees, genOpt);
        engine = { used: 'LAMA', status: null, wallTime: null, note: `${e.message}; memakai mesin lama.` };
      }
    } else {
      result = generateBestRoster(employees, genOpt);
    }
    // Pratinjau penempatan pos, dihitung dengan cara yang sama seperti saat roster disimpan
    if (coordinatorIds.length) {
      const cell = (id: number, d: string) => result.cells.get(id)?.get(d);
      placeRules.coordinatorOn = (d) => coordinatorIds.some((id) => typeof cell(id, d) === 'number') || !coordinatorIds.some((id) => cell(id, d) === 'OFF');
    }
    const days: PlacementDay[] = result.dates.map((date) => {
        const entries: { userId: number; shiftId: number }[] = [];
        for (const r of active) {
          const c = result.cells.get(r.userId)!.get(date);
          if (typeof c === 'number' && plotted(r.userId)) entries.push({ userId: r.userId, shiftId: plotShift(r.userId, c) });
        }
        return { date, groups: groupsOf(entries) };
      });
    const placement = assignPlacements(days, posts, start.history, start.last, placeRules);
    // Pintu masuk yang kekurangan karyawan terpilih, diringkas per pos & shift
    const gaps = entranceGaps(days, posts, placement, placeRules, [s1.id, s2.id]);
    for (const key of [...new Set(gaps.map((g) => `${g.post}|${g.shiftId}`))]) {
      const list = gaps.filter((g) => `${g.post}|${g.shiftId}` === key);
      const [post, shiftId] = key.split('|');
      const cap = posts.find((p) => p.code === post)?.capacity ?? 1;
      const dates = list.slice(0, 6).map((g) => `${Number(g.date.slice(8))}/${Number(g.date.slice(5, 7))}`).join(', ');
      result.warnings.push(
        `Pintu masuk ${post} di ${allShifts.find((s) => s.id === Number(shiftId))?.name} kekurangan petugas (butuh ${cap} orang) pada ${list.length} hari: ${dates}${list.length > 6 ? ', …' : ''}. ${placeRules.trusted ? 'Tambah karyawan terpilih di menu Petugas Khusus atau tambah jumlah orang di shift ini.' : 'Tambah jumlah orang di shift ini.'}`,
      );
    }
    const crowded = crowdedPosts(days, posts, placement, placeRules);
    for (const key of [...new Set(crowded.map((g) => `${g.post}|${g.shiftId}`))]) {
      const list = crowded.filter((g) => `${g.post}|${g.shiftId}` === key);
      const [post, shiftId] = key.split('|');
      result.warnings.push(
        `Pos ${post} di ${allShifts.find((s) => s.id === Number(shiftId))?.name} kelebihan orang pada ${list.length} hari: ${list.slice(0, 6).map((g) => `${Number(g.date.slice(8))}/${Number(g.date.slice(5, 7))}`).join(', ')}${list.length > 6 ? ', …' : ''}. Karyawan yang hanya boleh di pos itu lebih banyak dari tempatnya; pisahkan mereka lewat "Tidak boleh satu shift" di menu Petugas Khusus.`,
      );
    }
    if (!placeRules.trusted && posts.some((p) => p.trusted)) result.warnings.push('Belum ada karyawan terpilih untuk pintu masuk, jadi semua orang masih bisa ditempatkan di sana. Atur di menu Petugas Khusus.');
    if (result.violations.length > 0) {
      throw new HttpError(400, `Aturan karyawan tidak bisa dipenuhi semua: ${result.violations.slice(0, 5).join('; ')}`);
    }
    res.json({
      start: body.start,
      end,
      dates: result.dates,
      holidays: holidays.map((h) => ({ date: h.date, name: h.name })),
      rows: active.map((r) => ({
        userId: r.userId,
        fullName: r.fullName,
        role: r.role,
        cells: result.dates.map((d) => result.cells.get(r.userId)!.get(d) ?? null),
        posts: result.dates.map((d) => {
          const c = result.cells.get(r.userId)!.get(d);
          return plotted(r.userId) ? (placement.get(`${r.userId}|${d}`) ?? null) : coordinatorPostOf(typeof c === 'number' ? c : null);
        }),
      })),
      posts,
      stats: result.stats,
      daily: result.daily,
      warnings: result.warnings,
      existingSchedules: existing,
      engine,
    });
  }),
);

// ─────────────── Pos penempatan (plotting) ───────────────
router.get(
  '/roster/posts',
  adminOnly,
  ah(async (_req, res) => {
    const posts = await getPosts();
    const shifts = (await Shift.findAll({ order: [['startTime', 'ASC']] })).filter((s) => s.active);
    res.json({
      posts,
      defaults: DEFAULT_POSTS,
      // '*' = ikut digilir di semua pos
      coordinatorPost: (await isCoordinatorAuto()) ? COORDINATOR_AUTO : await getCoordinatorPost(posts),
      coverCoordinatorOff: await getCoverCoordinatorOff(),
      shifts: shifts.map((s) => ({ id: s.id, code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime })),
      placements: Object.fromEntries(await getShiftPlacements(shifts, posts)),
    });
  }),
);

router.put(
  '/roster/posts',
  adminOnly,
  ah(async (req, res) => {
    const { posts, coordinatorPost, coverCoordinatorOff, placements } = z
      .object({
        // Pos pintu yang dijaga Koordinator di pagi hari (Shift 1); null = tidak ada
        coordinatorPost: z.string().trim().toUpperCase().nullable().default(null),
        coverCoordinatorOff: z.boolean().default(true),
        placements: z.record(z.string().regex(/^\d+$/), z.object({ mode: z.enum(['GATES', 'LOT', 'POSTS']), posts: z.array(z.string().max(6)).max(10) })).optional(),
        posts: z
          .array(
            z.object({
              code: z
                .string()
                .trim()
                .toUpperCase()
                .regex(/^[A-Z0-9]{1,6}$/, 'Kode pos 1–6 huruf/angka tanpa spasi')
                .refine((c) => c !== 'CAD', 'Kode CAD dipakai untuk Cadangan'),
              area: z.string().trim().min(2, 'Nama area wajib diisi').max(60),
              name: z.string().trim().min(2, 'Nama pos wajib diisi').max(60),
              lot: z.boolean().default(false),
              capacity: z.number().int().min(1).max(5).default(1),
              trusted: z.boolean().default(false),
              closeAt: hhmm.nullable().default(null),
            }),
          )
          .min(1, 'Minimal satu pos')
          .max(10),
      })
      .parse(req.body);
    if (new Set(posts.map((p) => p.code)).size !== posts.length) throw new HttpError(400, 'Kode pos tidak boleh kembar');
    if (coordinatorPost && coordinatorPost !== COORDINATOR_AUTO && !posts.some((p) => p.code === coordinatorPost && !p.lot)) {
      throw new HttpError(400, 'Pos Koordinator harus salah satu pos pintu (bukan area parkiran)');
    }
    await savePosts(posts, currentUser(req).id);
    await saveCoordinatorPost(coordinatorPost);
    await saveCoverCoordinatorOff(coverCoordinatorOff);
    if (placements) await saveShiftPlacements(placements);
    // Roster ke depan langsung memakai daftar pos yang baru
    const today = witNow().date;
    await rebalancePlacements(today, addDays(today, 120));
    res.json({ posts, coordinatorPost });
  }),
);

// ─────────────── Petugas khusus: pintu masuk, penanggung jawab karcis, larangan satu shift ───────────────
router.get(
  '/roster/duties',
  adminOnly,
  ah(async (_req, res) => {
    const [duties, users, posts] = await Promise.all([
      getDuties(),
      User.findAll({ where: { role: [...ATTENDEE_ROLES], isActive: true }, attributes: ['id', 'fullName', 'nik', 'role'], order: [['fullName', 'ASC']] }),
      getPosts(),
    ]);
    const known = new Set(users.map((u) => u.id));
    const keep = (xs: number[]) => xs.filter((id) => known.has(id));
    res.json({
      employees: users.map((u) => ({ id: u.id, fullName: u.fullName, nik: u.nik, role: u.role })),
      gateTrusted: keep(duties.gateTrusted),
      collectors: keep(duties.collectors),
      allowedPosts: Object.fromEntries(Object.entries(duties.allowedPosts).filter(([id]) => known.has(Number(id))).map(([id, list]) => [id, list.filter((c) => posts.some((p) => p.code === c))])),
      posts: posts.map((p) => ({ code: p.code, area: p.area, name: p.name })),
      groups: duties.groups.map((g) => ({ ...g, userIds: keep(g.userIds) })),
      trustedPosts: posts.filter((p) => p.trusted && !p.lot),
    });
  }),
);

router.put(
  '/roster/duties',
  adminOnly,
  ah(async (req, res) => {
    const ids = z.array(z.number().int().positive()).max(200).transform((xs) => [...new Set(xs)]);
    const body = z
      .object({
        gateTrusted: ids,
        collectors: ids,
        // Hanya boleh di pos tertentu; daftar kosong = semua pos
        allowedPosts: z.record(z.string().regex(/^\d+$/), z.array(z.string().max(6)).max(10)).optional(),
        groups: z
          .array(z.object({ name: z.string().trim().min(1, 'Nama kelompok wajib diisi').max(40), userIds: ids.refine((xs) => xs.length >= 2, 'Tiap kelompok minimal 2 orang') }))
          .max(20),
      })
      .parse(req.body);
    const posts = await getPosts();
    const allowedPosts = body.allowedPosts ? Object.fromEntries(Object.entries(body.allowedPosts).filter(([, list]) => list.length > 0 && list.length < posts.length)) : (await getDuties()).allowedPosts;
    const unknown = body.allowedPosts && Object.values(allowedPosts).flat().find((c) => !posts.some((p) => p.code === c));
    if (unknown) throw new HttpError(400, `Pos ${unknown} tidak ada lagi. Muat ulang halaman`);
    const all = [...new Set([...Object.keys(body.allowedPosts ? allowedPosts : {}).map(Number), ...body.gateTrusted, ...body.collectors, ...body.groups.flatMap((g) => g.userIds)])];
    const found = await User.count({ where: { id: all.concat(0), role: [...ATTENDEE_ROLES] } });
    if (found !== all.length) throw new HttpError(400, 'Ada karyawan yang tidak ditemukan. Muat ulang halaman');
    // Yang hanya boleh di pintu masuk otomatis termasuk petugas terpilih (bila daftarnya sudah dipakai)
    const entranceOnly = Object.entries(allowedPosts).filter(([, list]) => list.every((c) => posts.some((p) => p.code === c && p.trusted))).map(([id]) => Number(id));
    const gateTrusted = body.gateTrusted.length ? [...new Set([...body.gateTrusted, ...entranceOnly])] : [];
    await saveDutiesLogged({ gateTrusted, collectors: body.collectors, groups: body.groups, allowedPosts }, currentUser(req).id);
    // Pos di roster ke depan langsung mengikuti daftar petugas terpilih yang baru
    const today = witNow().date;
    await rebalancePlacements(today, addDays(today, 120));
    res.json({ saved: true });
  }),
);

/** Teks jadwal harian siap tempel ke grup WhatsApp (format seperti jadwal manual manajemen). */
router.get(
  '/roster/whatsapp',
  ah(async (req, res) => {
    const date = z.string().regex(DATE_RE).parse(req.query.date);
    res.json({ text: await buildWhatsappText(date) });
  }),
);

/** Unduh roster yang sudah tersimpan (PDF / Excel) untuk dibagikan ke grup WhatsApp. */
const exportQuery = z
  .object({ from: z.string().regex(DATE_RE), to: z.string().regex(DATE_RE) })
  .refine((v) => v.from <= v.to && eachDate(v.from, v.to).length <= 98, { message: 'Rentang unduhan maksimal 14 minggu' });

router.get(
  '/roster/export.pdf',
  ah(async (req, res) => {
    const { from, to } = exportQuery.parse(req.query);
    sendRosterPdf(res, await loadRosterData(from, to), currentUser(req).fullName, `roster-shift-SMC_${from}_${to}.pdf`);
  }),
);

router.get(
  '/roster/export.xlsx',
  ah(async (req, res) => {
    const { from, to } = exportQuery.parse(req.query);
    await sendRosterXlsx(res, await loadRosterData(from, to), currentUser(req).fullName, `roster-shift-SMC_${from}_${to}.xlsx`);
  }),
);

export default router;
