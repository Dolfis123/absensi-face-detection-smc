/**
 * Shift tambahan — untuk Koordinator & Super Admin. Dua jenis:
 *  - DOBEL: Daud bertugas Shift 1 (sudah absen masuk), lalu lanjut di Shift 2 karena rekan Shift 2 Alfa.
 *  - OFF  : Putri sedang jadwal Off, tetapi dipanggil masuk di Shift 2 karena banyak petugas Shift 2 yang Off.
 * Di rekap upah, tiap shift tambahan dibayar tambahan 1 × upah per hari.
 */
import { Router } from 'express';
import { Op } from 'sequelize';
import { z } from 'zod';
import { currentUser, requireRole } from '../middleware/auth';
import { ATTENDEE_ROLES, Attendance, EmployeeSchedule, ExtraShift, sequelize, ShiftMove, User } from '../models';
import { ruleClashes } from '../services/placement';
import { loadShifts, slotDeadline } from '../services/shiftService';
import { getTestAccountIds } from '../services/testAccounts';
import { ah, HttpError } from '../utils/http';
import { addDays, DATE_RE, witNow } from '../utils/time';

/** Shift tambahan & pindah shift memengaruhi upah, jadi Koordinator tidak boleh mencatat untuk dirinya sendiri. */
function assertNotSelf(me: User, userId: number) {
  if (me.role !== 'SUPER_ADMIN' && me.id === userId) {
    throw new HttpError(403, 'Anda tidak bisa mencatat shift untuk diri sendiri. Minta Super Admin yang mencatatnya.');
  }
}

const router = Router();
router.use(requireRole('SUPER_ADMIN', 'KOORDINATOR'));

/** Batas mundur pencatatan (hari) */
const BACKDATE_DAYS = 45;

/** Pilihan untuk formulir: petugas yang sudah masuk hari itu, dan petugas yang tidak/belum absen masuk. */
router.get(
  '/options',
  ah(async (req, res) => {
    const date = z.string().regex(DATE_RE).parse(req.query.date ?? witNow().date);
    const [shifts, sched, masuk, testIds] = await Promise.all([
      loadShifts(),
      EmployeeSchedule.findAll({ where: { date }, attributes: ['userId', 'shiftId'] }),
      Attendance.findAll({ where: { date, slotType: 'MASUK', active: true }, attributes: ['userId'] }),
      getTestAccountIds(),
    ]);
    const present = new Set(masuk.map((a) => a.userId));
    const users = new Map((await User.findAll({ where: { id: sched.map((s) => s.userId).concat(0) }, attributes: ['id', 'fullName', 'role', 'isActive'] })).map((u) => [u.id, u]));
    const shiftName = (id: number | null) => (id ? (shifts.get(id)?.name ?? '-') : 'Off');
    type Row = { userId: number; fullName: string; shiftId: number | null; shiftName: string };
    const rows: (Row & { present: boolean })[] = [];
    const scheduled = new Set<number>();
    for (const s of sched) {
      const u = users.get(s.userId);
      scheduled.add(s.userId);
      if (!u || !u.isActive || testIds.has(u.id) || !(ATTENDEE_ROLES as readonly string[]).includes(u.role)) continue;
      rows.push({ userId: u.id, fullName: u.fullName, shiftId: s.shiftId, shiftName: shiftName(s.shiftId), present: present.has(u.id) });
    }
    // Petugas aktif tanpa baris roster hari itu juga dianggap Off (bisa dipanggil masuk)
    const others = await User.findAll({ where: { isActive: true, role: [...ATTENDEE_ROLES] }, attributes: ['id', 'fullName'] });
    for (const u of others) {
      if (scheduled.has(u.id) || testIds.has(u.id)) continue;
      rows.push({ userId: u.id, fullName: u.fullName, shiftId: null, shiftName: 'Tidak terjadwal', present: present.has(u.id) });
    }
    rows.sort((a, b) => a.fullName.localeCompare(b.fullName));
    res.json({
      date,
      shifts: [...shifts.values()].filter((s) => s.active).map((s) => ({ id: s.id, code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime })),
      workers: rows.filter((r) => r.present).map(({ present: _p, ...r }) => r),
      absent: rows.filter((r) => !r.present && r.shiftId !== null).map(({ present: _p, ...r }) => r),
      // Sedang Off / tidak terjadwal dan belum absen → bisa dipanggil masuk
      offs: rows.filter((r) => !r.present && r.shiftId === null).map(({ present: _p, ...r }) => r),
    });
  }),
);

router.get(
  '/',
  ah(async (req, res) => {
    const today = witNow().date;
    const q = z.object({ from: z.string().regex(DATE_RE).default(addDays(today, -30)), to: z.string().regex(DATE_RE).default(today) }).parse(req.query);
    const [list, shifts] = await Promise.all([
      ExtraShift.findAll({ where: { date: { [Op.between]: [q.from, q.to] } }, order: [['date', 'DESC'], ['id', 'DESC']] }),
      loadShifts(),
    ]);
    const ids = [...new Set(list.flatMap((x) => [x.userId, x.replacesUserId ?? 0, x.createdById]))].concat(0);
    const names = new Map((await User.findAll({ where: { id: ids }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
    res.json(
      list.map((x) => ({
        id: x.id,
        date: x.date,
        userId: x.userId,
        fullName: names.get(x.userId) ?? '?',
        shiftId: x.shiftId,
        shiftName: shifts.get(x.shiftId)?.name ?? '-',
        kind: x.kind,
        replacesUserId: x.replacesUserId,
        replacesName: x.replacesUserId ? (names.get(x.replacesUserId) ?? '?') : null,
        note: x.note,
        createdBy: names.get(x.createdById) ?? '?',
        createdById: x.createdById,
        createdAt: x.createdAt,
      })),
    );
  }),
);

router.post(
  '/',
  ah(async (req, res) => {
    const body = z
      .object({
        userId: z.number().int().positive(),
        date: z.string().regex(DATE_RE),
        shiftId: z.number().int().positive(),
        replacesUserId: z.number().int().positive().nullable().optional(),
        note: z.string().trim().max(300).optional(),
      })
      .parse(req.body);
    assertNotSelf(currentUser(req), body.userId);
    const today = witNow().date;
    if (body.date > today) throw new HttpError(400, 'Tanggal shift tambahan tidak boleh di masa depan');
    if (body.date < addDays(today, -BACKDATE_DAYS)) throw new HttpError(400, `Shift tambahan hanya bisa dicatat paling lama ${BACKDATE_DAYS} hari ke belakang`);

    const [user, shifts, own, masuk] = await Promise.all([
      User.findByPk(body.userId),
      loadShifts(),
      EmployeeSchedule.findOne({ where: { userId: body.userId, date: body.date } }),
      Attendance.findOne({ where: { userId: body.userId, date: body.date, slotType: 'MASUK', active: true } }),
    ]);
    if (!user || !user.isActive || !(ATTENDEE_ROLES as readonly string[]).includes(user.role)) throw new HttpError(404, 'Petugas tidak ditemukan');
    if (!shifts.has(body.shiftId)) throw new HttpError(400, 'Shift tidak ditemukan');
    // Jenis otomatis dari roster: hari Off / tidak terjadwal → dipanggil masuk saat Off; selain itu → dobel
    const kind: 'DOBEL' | 'OFF' = !own || own.shiftId === null ? 'OFF' : 'DOBEL';
    if (kind === 'DOBEL') {
      // Dobel = sudah bertugas di shiftnya sendiri hari itu (ada absen masuk), lalu lanjut di shift lain
      if (!masuk) throw new HttpError(409, `${user.fullName} tidak tercatat absen masuk pada ${body.date}. Shift tambahan hanya untuk petugas yang sudah bertugas di shiftnya hari itu, atau yang sedang Off.`);
      if (own!.shiftId === body.shiftId) throw new HttpError(409, `${shifts.get(body.shiftId)!.name} adalah shift ${user.fullName} sendiri hari itu, bukan shift tambahan`);
    }
    if (body.replacesUserId) {
      if (body.replacesUserId === body.userId) throw new HttpError(400, 'Petugas tidak bisa menggantikan dirinya sendiri');
      const r = await User.findByPk(body.replacesUserId, { attributes: ['id'] });
      if (!r) throw new HttpError(404, 'Petugas yang digantikan tidak ditemukan');
    }
    const dup = await ExtraShift.findOne({ where: { userId: body.userId, date: body.date, shiftId: body.shiftId } });
    if (dup) throw new HttpError(409, `${user.fullName} sudah tercatat shift tambahan ${shifts.get(body.shiftId)!.name} pada tanggal itu`);

    const x = await ExtraShift.create({
      userId: body.userId,
      date: body.date,
      shiftId: body.shiftId,
      kind,
      replacesUserId: body.replacesUserId ?? null,
      note: body.note || null,
      createdById: currentUser(req).id,
    });
    res.status(201).json({ id: x.id, kind });
  }),
);

router.delete(
  '/:id',
  ah(async (req, res) => {
    const x = await ExtraShift.findByPk(z.coerce.number().int().positive().parse(req.params.id));
    if (!x) throw new HttpError(404, 'Catatan tidak ditemukan');
    const me = currentUser(req);
    if (me.role !== 'SUPER_ADMIN' && x.createdById !== me.id) throw new HttpError(403, 'Hanya pencatat atau Super Admin yang bisa menghapus');
    await x.destroy();
    res.status(204).end();
  }),
);

// ───────────────────────────── Pindah shift hari ini ─────────────────────────────
/**
 * Petugas yang terjadwal di suatu shift tetapi belum absen masuk dipindah ke shift lain HARI INI
 * (mis. Shift 1 → Shift 2 karena Shift 2 kekurangan orang). Roster hari itu diubah, sehingga petugas absen wajah
 * di shift barunya dan dibayar normal 1 × upah per hari (bukan shift tambahan).
 */
router.post(
  '/move',
  ah(async (req, res) => {
    const body = z.object({ userId: z.number().int().positive(), shiftId: z.number().int().positive(), note: z.string().trim().max(300).optional(), force: z.boolean().default(false) }).parse(req.body);
    assertNotSelf(currentUser(req), body.userId);
    const now = witNow();
    const date = now.date;
    const [user, shifts, sched, masuk] = await Promise.all([
      User.findByPk(body.userId),
      loadShifts(),
      EmployeeSchedule.findOne({ where: { userId: body.userId, date } }),
      Attendance.findOne({ where: { userId: body.userId, date, slotType: 'MASUK', active: true } }),
    ]);
    if (!user || !user.isActive || !(ATTENDEE_ROLES as readonly string[]).includes(user.role)) throw new HttpError(404, 'Petugas tidak ditemukan');
    const target = shifts.get(body.shiftId);
    if (!target) throw new HttpError(400, 'Shift tidak ditemukan');
    if (!sched || sched.shiftId === null) {
      throw new HttpError(409, `${user.fullName} sedang Off / tidak terjadwal hari ini. Gunakan "Dipanggil saat Off" supaya dibayar tambahan.`);
    }
    if (sched.shiftId === body.shiftId) throw new HttpError(409, `${user.fullName} memang sudah terjadwal di ${target.name} hari ini`);
    if (masuk) throw new HttpError(409, `${user.fullName} sudah absen masuk hari ini. Bila lanjut ke shift lain, catat sebagai shift tambahan (Dobel).`);
    // Shift tujuan harus masih bisa diabsen hari ini
    const slot = target.slots.find((s) => s.type === 'MASUK');
    if (slot && now.minutes > slotDeadline({ type: slot.type, windowEnd: slot.windowEnd, shiftId: target.id })) {
      throw new HttpError(409, `Batas absen masuk ${target.name} hari ini sudah lewat. Pindah shift tidak bisa dipakai; hubungi Super Admin untuk koreksi absensi.`);
    }
    if (!target.active) throw new HttpError(400, `${target.name} sedang nonaktif`);
    const clashes = await ruleClashes([{ userId: user.id, date, shiftId: target.id }], (id) => shifts.get(id)?.name ?? '?');
    if (clashes.length > 0 && !body.force) throw new HttpError(409, `Pindah shift ini melanggar aturan petugas: ${clashes.join('; ')}`, { clashes });
    const from = sched.shiftId;
    const move = await sequelize.transaction(async (transaction) => {
      await sched.update({ shiftId: body.shiftId, post: null, postLocked: false }, { transaction });
      return ShiftMove.create({ userId: user.id, date, fromShiftId: from, toShiftId: body.shiftId, note: body.note || null, createdById: currentUser(req).id, undoneAt: null }, { transaction });
    });
    res.status(201).json({ id: move.id, from: shifts.get(from)?.name ?? '-', to: target.name });
  }),
);

/** Batalkan pindah shift (hari yang sama, selama petugas belum absen masuk) — roster dikembalikan. */
router.post(
  '/move/:id/undo',
  ah(async (req, res) => {
    const m = await ShiftMove.findByPk(z.coerce.number().int().positive().parse(req.params.id));
    if (!m || m.undoneAt) throw new HttpError(404, 'Catatan pindah shift tidak ditemukan');
    const me = currentUser(req);
    if (me.role !== 'SUPER_ADMIN' && m.createdById !== me.id) throw new HttpError(403, 'Hanya pencatat atau Super Admin yang bisa membatalkan');
    if (m.date !== witNow().date) throw new HttpError(409, 'Pindah shift hanya bisa dibatalkan pada hari yang sama');
    const masuk = await Attendance.findOne({ where: { userId: m.userId, date: m.date, slotType: 'MASUK', active: true } });
    if (masuk) throw new HttpError(409, 'Petugas sudah absen masuk di shift barunya; tidak bisa dibatalkan');
    const sched = await EmployeeSchedule.findOne({ where: { userId: m.userId, date: m.date } });
    await sequelize.transaction(async (transaction) => {
      if (sched) await sched.update({ shiftId: m.fromShiftId, postLocked: false }, { transaction });
      await m.update({ undoneAt: new Date() }, { transaction });
    });
    res.json({ ok: true });
  }),
);

router.get(
  '/moves',
  ah(async (req, res) => {
    const today = witNow().date;
    const q = z.object({ from: z.string().regex(DATE_RE).default(addDays(today, -30)), to: z.string().regex(DATE_RE).default(today) }).parse(req.query);
    const [list, shifts] = await Promise.all([ShiftMove.findAll({ where: { date: { [Op.between]: [q.from, q.to] } }, order: [['date', 'DESC'], ['id', 'DESC']] }), loadShifts()]);
    const names = new Map((await User.findAll({ where: { id: [...new Set(list.flatMap((x) => [x.userId, x.createdById]))].concat(0) }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
    res.json(
      list.map((x) => ({
        id: x.id,
        date: x.date,
        userId: x.userId,
        fullName: names.get(x.userId) ?? '?',
        from: shifts.get(x.fromShiftId)?.name ?? '-',
        to: shifts.get(x.toShiftId)?.name ?? '-',
        note: x.note,
        createdBy: names.get(x.createdById) ?? '?',
        createdById: x.createdById,
        undone: !!x.undoneAt,
      })),
    );
  }),
);

export default router;
