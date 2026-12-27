import fs from 'fs';
import { Request, Router } from 'express';
import { Op, Transaction } from 'sequelize';
import { z } from 'zod';
import { currentUser } from '../middleware/auth';
import { parkingPhotoUpload } from '../middleware/upload';
import { Deposit, EmployeeSchedule, isAttendee, sequelize, Shift, TICKET_TYPES, TicketBatch, TicketHandout, TicketType, User } from '../models';
import { getDuties } from '../services/duties';
import { money, nextFree, occupied, usage } from '../services/handouts';
import type { ParkingSettings } from '../services/parking';
import { getPosts, postLabel } from '../services/placement';
import { ah, HttpError } from '../utils/http';
import { DATE_RE, eachDate, witNow } from '../utils/time';

/**
 * Alur karcis & uang pintu masuk (dipasang di /api/parking/handouts):
 *  1. Penanggung jawab karcis mengambil karcis di kantor (dicatat sebagai penerimaan stok).
 *  2. Ia menyerahkan sejumlah nomor seri ke penjaga pintu masuk; penjaga menekan "Terima" (atau menolak bila jumlahnya salah).
 *  3. Selesai jaga, sisa karcis dan uang dihitung oleh penanggung jawab karcis (bukan oleh penjaganya sendiri).
 *  4. Beberapa hitungan disetor sekaligus ke kantor sebagai satu Setoran, lalu diperiksa Koordinator / Super Admin.
 */
const router = Router();
const OPEN = ['DISERAHKAN', 'DITERIMA', 'DIHITUNG', 'DISETOR'] as const;

const isReviewer = (req: Request) => ['SUPER_ADMIN', 'KOORDINATOR'].includes(currentUser(req).role);
const canManage = async (req: Request) => isReviewer(req) || (await getDuties()).collectors.includes(currentUser(req).id);
const managers = ah(async (req, _res, next) => {
  if (!(await canManage(req))) throw new HttpError(403, 'Hanya untuk penanggung jawab karcis, Koordinator, dan Super Admin');
  next();
});

async function toJson(list: TicketHandout[]) {
  const ids = [...new Set(list.flatMap((h) => [h.guardId, h.collectorId, h.countedById ?? 0]))].concat(0);
  const [users, posts] = await Promise.all([User.findAll({ where: { id: ids }, attributes: ['id', 'fullName'] }), getPosts()]);
  const name = new Map(users.map((u) => [u.id, u.fullName]));
  return list.map((h) => ({
    ...h.toJSON(),
    guardName: name.get(h.guardId) ?? '?',
    collectorName: name.get(h.collectorId) ?? '?',
    countedBy: h.countedById ? (name.get(h.countedById) ?? '?') : null,
    postLabel: postLabel(posts, h.post),
    car: usage(h, 'MOBIL'),
    motor: usage(h, 'MOTOR'),
    ...money(h),
  }));
}

/** Peran pengguna di alur karcis (menentukan tab yang tampil). */
router.get(
  '/access',
  ah(async (req, res) => {
    const me = currentUser(req);
    const duties = await getDuties();
    const waiting = await TicketHandout.count({ where: { guardId: me.id, status: { [Op.in]: ['DISERAHKAN', 'DITERIMA'] } } });
    res.json({ manage: await canManage(req), guard: duties.gateTrusted.includes(me.id) || waiting > 0, useHandouts: duties.collectors.length > 0, waiting });
  }),
);

/** Penyerahan untuk saya sebagai penjaga pintu masuk. */
router.get(
  '/mine',
  ah(async (req, res) => {
    res.json(await toJson(await TicketHandout.findAll({ where: { guardId: currentUser(req).id }, order: [['id', 'DESC']], limit: 40 })));
  }),
);

/** Pilihan penjaga (yang bertugas di pintu masuk hari ini paling atas) dan nomor karcis berikutnya. */
router.get(
  '/options',
  managers,
  ah(async (_req, res) => {
    const date = witNow().date;
    const [duties, posts, users, schedules, batches, handouts] = await Promise.all([
      getDuties(),
      getPosts(),
      User.findAll({ where: { role: ['KARYAWAN', 'KOORDINATOR'], isActive: true }, attributes: ['id', 'fullName', 'role'], order: [['fullName', 'ASC']] }),
      EmployeeSchedule.findAll({ where: { date, shiftId: { [Op.ne]: null } }, include: [{ model: Shift, as: 'shift' }] }),
      TicketBatch.findAll(),
      TicketHandout.findAll({ where: { status: { [Op.in]: [...OPEN] } } }),
    ]);
    const sched = new Map(schedules.map((s) => [s.userId, s]));
    const entrance = new Set(posts.filter((p) => p.trusted && !p.lot).map((p) => p.code));
    const allowed = (u: User) => u.role === 'KOORDINATOR' || duties.gateTrusted.length === 0 || duties.gateTrusted.includes(u.id);
    const guards = users.filter(allowed).map((u) => {
      const s = sched.get(u.id);
      return { id: u.id, fullName: u.fullName, shift: s?.shift?.name ?? null, post: s?.post ?? null, postLabel: postLabel(posts, s?.post), onEntrance: !!s?.post && entrance.has(s.post) };
    });
    const free = (type: TicketType) =>
      nextFree(batches.filter((b) => b.type === type), handouts.map((h) => occupied(h, type)).filter((x): x is [number, number] => !!x));
    res.json({
      date,
      guards: guards.sort((a, b) => Number(b.onEntrance) - Number(a.onEntrance) || Number(!!b.shift) - Number(!!a.shift)),
      posts: posts.filter((p) => entrance.has(p.code)),
      next: { MOBIL: free('MOBIL'), MOTOR: free('MOTOR') },
    });
  }),
);

router.get(
  '/',
  managers,
  ah(async (req, res) => {
    const q = z
      .object({ from: z.string().regex(DATE_RE), to: z.string().regex(DATE_RE) })
      .refine((v) => v.from <= v.to && eachDate(v.from, v.to).length <= 62, { message: 'Rentang maksimal 62 hari' })
      .parse(req.query);
    // Yang belum selesai (belum dihitung / belum disetor) selalu ikut tampil walau di luar rentang
    const list = await TicketHandout.findAll({
      where: { [Op.or]: [{ date: { [Op.between]: [q.from, q.to] } }, { status: { [Op.in]: ['DISERAHKAN', 'DITERIMA', 'DIHITUNG'] } }] },
      order: [['id', 'DESC']],
    });
    res.json(await toJson(list));
  }),
);

const serial = z.number().int().min(0).max(99_999_999).nullable().default(null);
const note = (max: number) => z.string().trim().max(max).optional().transform((v) => v || null);

/** Nomor harus ada di satu penerimaan stok dan tidak sedang dipegang / sudah terpakai di penyerahan lain. */
async function assertSerials(type: TicketType, from: number, to: number, transaction: Transaction) {
  const label = type.toLowerCase();
  if (to < from) throw new HttpError(400, `Karcis ${label}: nomor akhir harus ≥ nomor awal`);
  // Kunci baris stok supaya dua penyerahan bersamaan tidak memakai nomor yang sama
  const batch = await TicketBatch.findOne({ where: { type, serialFrom: { [Op.lte]: from }, serialTo: { [Op.gte]: to } }, transaction, lock: transaction.LOCK.UPDATE });
  if (!batch) throw new HttpError(400, `Karcis ${label} ${from}–${to} tidak ada di stok yang diterima dari kantor. Catat dulu karcis yang diambil dari kantor.`);
  const others = await TicketHandout.findAll({ where: { status: { [Op.in]: [...OPEN] } }, transaction, lock: transaction.LOCK.UPDATE });
  for (const h of others) {
    const r = occupied(h, type);
    if (r && r[0] <= to && r[1] >= from) throw new HttpError(409, `Karcis ${label} ${from}–${to} bertumpuk dengan nomor ${r[0]}–${r[1]} yang sudah diserahkan / terpakai`);
  }
}

router.post(
  '/',
  managers,
  ah(async (req, res) => {
    const s = res.locals.parking as ParkingSettings;
    const body = z
      .object({
        guardId: z.number().int().positive(),
        post: z.string().trim().max(20).nullable().default(null),
        carFrom: serial,
        carTo: serial,
        motorFrom: serial,
        motorTo: serial,
        changeCash: z.number().int().min(0).max(100_000_000).default(0),
        note: note(300),
      })
      .parse(req.body);
    const me = currentUser(req);
    if (body.guardId === me.id) throw new HttpError(400, 'Karcis tidak bisa diserahkan ke diri sendiri. Minta penanggung jawab karcis lain atau Koordinator.');
    if (s.rateCar === 0 || s.rateMotor === 0) throw new HttpError(400, 'Tarif parkir belum diisi di Pengaturan');
    if ((body.carFrom === null) !== (body.carTo === null) || (body.motorFrom === null) !== (body.motorTo === null)) throw new HttpError(400, 'Isi nomor awal dan nomor akhir');
    if (body.carFrom === null && body.motorFrom === null) throw new HttpError(400, 'Isi nomor karcis mobil atau motor');
    const [guard, duties] = await Promise.all([User.findByPk(body.guardId), getDuties()]);
    if (!guard || !guard.isActive || !isAttendee(guard.role)) throw new HttpError(400, 'Penjaga tidak ditemukan');
    if (guard.role !== 'KOORDINATOR' && duties.gateTrusted.length > 0 && !duties.gateTrusted.includes(guard.id)) {
      throw new HttpError(403, `${guard.fullName} tidak termasuk karyawan terpilih untuk pintu masuk`);
    }
    const now = witNow();
    const h = await sequelize.transaction(async (transaction) => {
      if (body.carFrom !== null) await assertSerials('MOBIL', body.carFrom, body.carTo!, transaction);
      if (body.motorFrom !== null) await assertSerials('MOTOR', body.motorFrom, body.motorTo!, transaction);
      return TicketHandout.create({ ...body, date: now.date, collectorId: me.id, rateCar: s.rateCar, rateMotor: s.rateMotor }, { transaction });
    });
    res.status(201).json((await toJson([h]))[0]);
  }),
);

/** Ubah satu penyerahan dengan baris terkunci, supaya dua orang tidak memprosesnya bersamaan. */
async function change(id: string, fn: (h: TicketHandout, t: Transaction) => Promise<unknown>) {
  await sequelize.transaction(async (transaction) => {
    const h = await TicketHandout.findByPk(Number(id) || 0, { transaction, lock: transaction.LOCK.UPDATE });
    if (!h) throw new HttpError(404, 'Penyerahan karcis tidak ditemukan');
    await fn(h, transaction);
  });
}

router.patch(
  '/:id/accept',
  ah(async (req, res) => {
    const body = z.object({ ok: z.boolean(), note: note(300) }).refine((v) => v.ok || !!v.note, { message: 'Tulis apa yang tidak sesuai', path: ['note'] }).parse(req.body);
    await change(req.params.id, async (h, transaction) => {
      if (h.guardId !== currentUser(req).id) throw new HttpError(403, 'Hanya penjaga yang menerima karcis ini yang bisa mengonfirmasi');
      if (h.status !== 'DISERAHKAN') throw new HttpError(409, 'Penyerahan ini sudah dikonfirmasi');
      await h.update({ status: body.ok ? 'DITERIMA' : 'DITOLAK', acceptedAt: new Date(), countNote: body.ok ? null : body.note }, { transaction });
    });
    res.json({ ok: true });
  }),
);

router.patch(
  '/:id/cancel',
  managers,
  ah(async (req, res) => {
    const me = currentUser(req);
    await change(req.params.id, async (h, transaction) => {
      if (h.collectorId !== me.id && !isReviewer(req)) throw new HttpError(403, 'Hanya yang menyerahkan, Koordinator, atau Super Admin yang bisa membatalkan');
      if (h.status !== 'DISERAHKAN') throw new HttpError(409, 'Karcis sudah diterima penjaga. Hitung pengembaliannya, jangan dibatalkan.');
      await h.update({ status: 'BATAL' }, { transaction });
    });
    res.json({ ok: true });
  }),
);

/** Hitung karcis sisa & uang dari penjaga. */
router.patch(
  '/:id/count',
  managers,
  ah(async (req, res) => {
    const n = (max: number) => z.number().int().min(0).max(max);
    const body = z.object({ carNext: serial, motorNext: serial, voidCar: n(100_000).default(0), voidMotor: n(100_000).default(0), cash: n(1_000_000_000), note: note(500) }).parse(req.body);
    const me = currentUser(req);
    await change(req.params.id, async (h, transaction) => {
      if (h.guardId === me.id) throw new HttpError(403, 'Uang Anda sendiri harus dihitung oleh orang lain (penanggung jawab karcis lain, Koordinator, atau Super Admin)');
      if (h.status !== 'DITERIMA') throw new HttpError(409, h.status === 'DISERAHKAN' ? 'Penjaga belum menekan "Terima" untuk karcis ini' : 'Penyerahan ini sudah dihitung');
      const check = (label: string, from: number | null, to: number | null, next: number | null, voided: number) => {
        if (from === null || to === null) return null;
        if (next === null) throw new HttpError(400, `Isi nomor karcis ${label} berikutnya yang belum terpakai`);
        if (next < from || next > to + 1) throw new HttpError(400, `Nomor karcis ${label} berikutnya harus antara ${from} dan ${to + 1} (${to + 1} = habis)`);
        if (voided > next - from) throw new HttpError(400, `Karcis ${label} rusak/hilang lebih banyak daripada yang terpakai`);
        return next;
      };
      const carNext = check('mobil', h.carFrom, h.carTo, body.carNext, body.voidCar);
      const motorNext = check('motor', h.motorFrom, h.motorTo, body.motorNext, body.voidMotor);
      h.set({ carNext, motorNext, voidCar: carNext === null ? 0 : body.voidCar, voidMotor: motorNext === null ? 0 : body.voidMotor, cash: body.cash });
      if (money(h).diff !== 0 && !body.note) throw new HttpError(400, 'Uang tidak sama dengan yang seharusnya. Tulis penjelasannya di catatan.');
      // save(), bukan update(): update() tidak menyimpan nilai yang diisi lewat set() di atas
      h.set({ status: 'DIHITUNG', countNote: body.note, countedById: me.id, countedAt: new Date() });
      await h.save({ transaction });
    });
    res.json((await toJson([(await TicketHandout.findByPk(Number(req.params.id)))!]))[0]);
  }),
);

/** Setor beberapa hasil hitungan sekaligus ke kantor (menjadi satu Setoran yang diperiksa Koordinator / Super Admin). */
router.post(
  '/deposit',
  managers,
  parkingPhotoUpload.single('photo'),
  ah(async (req, res) => {
    const drop = () => req.file && fs.promises.unlink(req.file.path).catch(() => undefined);
    try {
      const me = currentUser(req);
      if (!isAttendee(me.role)) throw new HttpError(403, 'Setoran dicatat oleh penanggung jawab karcis atau Koordinator');
      const body = z
        .object({
          ids: z.string().regex(/^\d+(,\d+)*$/, 'Pilih minimal satu hasil hitungan').transform((v) => [...new Set(v.split(',').map(Number))]),
          amount: z.coerce.number().int().min(0).max(1_000_000_000),
          receiver: z.string().trim().min(2, 'Tulis nama penerima di kantor').max(80),
          note: note(300),
        })
        .parse(req.body);
      const id = await sequelize.transaction(async (transaction) => {
        const list = await TicketHandout.findAll({ where: { id: body.ids }, transaction, lock: transaction.LOCK.UPDATE });
        if (list.length !== body.ids.length || list.some((h) => h.status !== 'DIHITUNG')) throw new HttpError(409, 'Ada hitungan yang belum selesai atau sudah disetor. Muat ulang halaman.');
        const sum = (f: (h: TicketHandout) => number) => list.reduce((a, h) => a + f(h), 0);
        const expected = sum((h) => money(h).revenue);
        if (body.amount !== expected && !body.note) throw new HttpError(400, `Uang disetor berbeda dari hasil karcis (Rp ${expected.toLocaleString('id-ID')}). Tulis penjelasannya di catatan.`);
        const d = await Deposit.create(
          {
            userId: me.id,
            date: witNow().date,
            amount: body.amount,
            ticketCar: sum((h) => usage(h, 'MOBIL').sold),
            ticketMotor: sum((h) => usage(h, 'MOTOR').sold),
            expected,
            photoPath: req.file?.filename ?? null,
            note: `Setoran karcis pintu masuk, diterima kantor: ${body.receiver}${body.note ? `. ${body.note}` : ''}`,
            reviewNote: null,
            reviewedById: null,
            reviewedAt: null,
          },
          { transaction },
        );
        await TicketHandout.update({ status: 'DISETOR', depositId: d.id }, { where: { id: body.ids }, transaction });
        return d.id;
      });
      res.status(201).json({ id });
    } catch (e) {
      await drop();
      throw e;
    }
  }),
);

export default router;
