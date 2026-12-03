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
import { ATTENDEE_ROLES, Attendance, EmployeeSchedule, ExtraShift, User } from '../models';
import { loadShifts } from '../services/shiftService';
import { getTestAccountIds } from '../services/testAccounts';
import { ah, HttpError } from '../utils/http';
import { addDays, DATE_RE, witNow } from '../utils/time';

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
      shifts: [...shifts.values()].map((s) => ({ id: s.id, code: s.code, name: s.name, startTime: s.startTime, endTime: s.endTime })),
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
    const x = await ExtraShift.findByPk(Number(req.params.id));
    if (!x) throw new HttpError(404, 'Catatan tidak ditemukan');
    const me = currentUser(req);
    if (me.role !== 'SUPER_ADMIN' && x.createdById !== me.id) throw new HttpError(403, 'Hanya pencatat atau Super Admin yang bisa menghapus');
    await x.destroy();
    res.status(204).end();
  }),
);

export default router;
