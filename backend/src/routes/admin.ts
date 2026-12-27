import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { Transaction } from 'sequelize';
import { z } from 'zod';
import { currentUser, requireRole } from '../middleware/auth';
import { getTestAccountIds, setTestAccount } from '../services/testAccounts';
import {
  Attendance,
  AuditLog,
  EmployeeSchedule,
  FaceOverrideLog,
  isAttendee,
  GeofenceSetting,
  Holiday,
  NotWorkingMark,
  SLOT_TYPES,
  Shift,
  ShiftChangeLog,
  TelegramLink,
  User,
  EmployeeExit,
  RosterRule,
  sequelize,
} from '../models';
import { applyCorrection } from '../services/correctionService';
import { cancelMark, markNotWorking } from '../services/notWorking';
import { buildRecap } from '../services/recapService';
import { enrollWithDuplicateCheck, SimilarFace } from '../services/faceEnrollment';
import { assertPinAvailable, hashPin, PIN_RE } from '../services/identity';
import { ah, HttpError } from '../utils/http';
import { addDays, DATE_RE, witNow } from '../utils/time';
import { Op } from 'sequelize';

/** Panel Super Admin. */
const router = Router();
router.use(requireRole('SUPER_ADMIN'));

// ─────────────── Data master pengguna ───────────────
const phone = z.string().trim().regex(/^(\+62|62|0)8\d{7,12}$/, 'Nomor HP/WhatsApp tidak valid');
const faceImages = z
  .array(z.string().startsWith('data:image/', 'Format foto wajah tidak valid').max(4_000_000))
  .min(3, 'Ambil minimal 3 foto wajah')
  .max(5, 'Maksimal 5 foto wajah');
// Super Admin tidak bisa dipilih: role ini hanya dibuat sekali oleh bootstrap.
const assignableRole = z.enum(['KARYAWAN', 'KOORDINATOR']);

const createUserSchema = z.object({
  fullName: z.string().trim().min(3).max(120),
  nik: z.string().trim().min(3).max(40),
  username: z.string().trim().min(4).max(50).regex(/^[a-zA-Z0-9._]+$/, 'Username hanya huruf, angka, titik, underscore'),
  password: z.string().min(8, 'Password minimal 8 karakter').max(100),
  passwordConfirm: z.string().max(100),
  role: assignableRole,
  phone,
  defaultShiftId: z.number().int().positive(),
  faceImages: faceImages.optional(),
  similarOverride: z
    .object({
      reason: z.string().trim().min(10, 'Alasan minimal 10 karakter').max(500),
      pin: z.string().regex(PIN_RE, 'PIN harus 4–6 angka'),
      // PIN untuk karyawan mirip yang belum punya PIN, dikunci dengan id karyawan
      otherPins: z.record(z.string(), z.string().regex(PIN_RE, 'PIN harus 4–6 angka')).default({}),
    })
    .optional(),
});
type SimilarOverride = NonNullable<z.infer<typeof createUserSchema>['similarOverride']>;

/**
 * Wajah mirip yang disetujui Super Admin: semua pihak wajib punya PIN unik,
 * dan persetujuan dicatat di face_override_logs.
 */
async function prepareSimilarOverride(similar: SimilarFace[], override: SimilarOverride | undefined, targetId: number | null) {
  if (similar.length === 0 || !override) return null;
  const toSet = new Map<number, string>();
  for (const s of similar) {
    if (s.user.pinHash) continue;
    const pin = override.otherPins[String(s.user.id)];
    if (!pin) throw new HttpError(400, `PIN absen untuk ${s.user.fullName} wajib diisi, karena wajahnya mirip`);
    toSet.set(s.user.id, pin);
  }
  const allNew = [override.pin, ...toSet.values()];
  if (new Set(allNew).size !== allNew.length) throw new HttpError(400, 'PIN tiap karyawan harus berbeda');
  const exclude = [...toSet.keys(), ...(targetId ? [targetId] : [])];
  for (const pin of allNew) await assertPinAvailable(pin, exclude);
  return {
    pinHash: await hashPin(override.pin),
    others: await Promise.all([...toSet].map(async ([id, pin]) => ({ id, pinHash: await hashPin(pin) }))),
  };
}

async function applySimilarOverride(
  prepared: NonNullable<Awaited<ReturnType<typeof prepareSimilarOverride>>>,
  similar: SimilarFace[],
  reason: string,
  actorId: number,
  userId: number,
  transaction: Transaction,
) {
  for (const o of prepared.others) await User.update({ pinHash: o.pinHash }, { where: { id: o.id }, transaction });
  for (const s of similar) {
    await FaceOverrideLog.create({ actorId, userId, similarUserId: s.user.id, distance: s.distance, reason }, { transaction });
  }
}

function assertPasswordConfirmed(password: string, confirm: string | undefined) {
  if (password !== confirm) throw new HttpError(400, 'Konfirmasi password tidak sama dengan password');
}

async function loadEditableUser(id: number) {
  const user = await User.findByPk(id);
  if (!user) throw new HttpError(404, 'Pengguna tidak ditemukan');
  if (user.role === 'SUPER_ADMIN') throw new HttpError(403, 'Akun Super Admin bersifat permanen dan tidak dapat diubah');
  return user;
}

async function assertShift(id: number) {
  if (!(await Shift.findByPk(id))) throw new HttpError(400, 'Shift default tidak ditemukan');
}

router.get(
  '/users',
  ah(async (_req, res) => {
    const [users, testIds, exits] = await Promise.all([User.findAll({ order: [['role', 'ASC'], ['fullName', 'ASC']] }), getTestAccountIds(), EmployeeExit.findAll()]);
    const nameOf = (id: number | null) => (id ? (users.find((x) => x.id === id)?.fullName ?? null) : null);
    res.json(
      users.map((u) => {
        const ex = exits.find((e) => e.userId === u.id);
        const replaced = exits.find((e) => e.replacedById === u.id);
        return {
          ...u.toPublic(),
          testAccount: testIds.has(u.id),
          exit: ex && !u.isActive ? { exitDate: ex.exitDate, reason: ex.reason, replacedBy: nameOf(ex.replacedById) } : null,
          replaces: replaced ? nameOf(replaced.userId) : null,
        };
      }),
    );
  }),
);

/**
 * Karyawan keluar: akun dinonaktifkan (riwayat absen, surat, upah tetap atas namanya), jadwal sesudah
 * tanggal keluar dihapus. Bila ada pengganti, jadwal mulai tanggal masuk pengganti dipindahkan beserta posnya.
 */
router.post(
  '/users/:id/exit',
  ah(async (req, res) => {
    const body = z
      .object({
        exitDate: z.string().regex(DATE_RE),
        reason: z.string().trim().min(3, 'Tulis alasan keluar').max(300),
        replacementId: z.number().int().positive().optional(),
        startDate: z.string().regex(DATE_RE).optional(),
        copyRules: z.boolean().default(false),
      })
      .parse(req.body);
    const user = await loadEditableUser(Number(req.params.id));
    if (!isAttendee(user.role)) throw new HttpError(400, 'Hanya untuk Karyawan Parkir dan Koordinator');
    if (!user.isActive) throw new HttpError(400, `${user.fullName} sudah nonaktif`);
    const today = witNow().date;
    let replacement: User | null = null;
    if (body.replacementId) {
      replacement = await User.findByPk(body.replacementId);
      if (!replacement || replacement.id === user.id || !replacement.isActive || !isAttendee(replacement.role)) throw new HttpError(400, 'Karyawan pengganti tidak valid');
    }
    const start = body.startDate ?? addDays(body.exitDate, 1);
    if (replacement && start <= body.exitDate) throw new HttpError(400, 'Tanggal mulai pengganti harus setelah tanggal keluar');
    const from = start > today ? start : today; // jadwal yang sudah lewat tidak diubah
    const moved = await sequelize.transaction(async (transaction) => {
      let n = 0;
      if (replacement) {
        const rows = await EmployeeSchedule.findAll({ where: { userId: user.id, date: { [Op.gte]: from } }, transaction });
        if (rows.length) await EmployeeSchedule.destroy({ where: { userId: replacement.id, date: rows.map((r) => r.date) }, transaction });
        for (const r of rows) await r.update({ userId: replacement.id, postLocked: false }, { transaction });
        n = rows.length;
        if (body.copyRules) {
          const rule = await RosterRule.findByPk(user.id, { transaction });
          if (rule) {
            // MariaDB mengembalikan kolom JSON sebagai teks; pastikan yang disalin berupa array
            const arr = (v: unknown) => (typeof v === 'string' ? (JSON.parse(v) as number[]) : ((v as number[] | null) ?? []));
            await RosterRule.upsert(
              { userId: replacement.id, fixedShiftId: rule.fixedShiftId, offDays: arr(rule.offDays), noShift1Days: arr(rule.noShift1Days), noShift2Days: arr(rule.noShift2Days), noSiangDays: arr(rule.noSiangDays), active: rule.active, female: false },
              { transaction },
            );
          }
        }
      }
      // Sisa jadwal sesudah tanggal keluar (yang belum lewat) dihapus supaya roster tidak menghitung orang ini
      const after = addDays(body.exitDate, 1);
      await EmployeeSchedule.destroy({ where: { userId: user.id, date: { [Op.gte]: after > today ? after : today } }, transaction });
      await user.update({ isActive: false }, { transaction });
      await EmployeeExit.upsert({ userId: user.id, exitDate: body.exitDate, reason: body.reason, replacedById: replacement?.id ?? null, createdById: currentUser(req).id }, { transaction });
      await ShiftChangeLog.create(
        {
          actorId: currentUser(req).id,
          target: `Karyawan keluar: ${user.fullName}`,
          before: { active: true },
          after: { active: false, exitDate: body.exitDate, reason: body.reason, replacedBy: replacement?.fullName ?? null, movedSchedules: n },
        },
        { transaction },
      );
      return n;
    });
    await TelegramLink.destroy({ where: { userId: user.id } });
    res.json({ moved, replacedBy: replacement?.fullName ?? null });
  }),
);

/** Tandai / lepas akun uji coba: tidak ikut laporan, rekap upah, disiplin, monitoring, dan roster yang dibagikan. */
router.put(
  '/users/:id/test-account',
  ah(async (req, res) => {
    const { test } = z.object({ test: z.boolean() }).parse(req.body);
    const user = await User.findByPk(Number(req.params.id));
    if (!user || user.role === 'SUPER_ADMIN') throw new HttpError(404, 'Pengguna tidak ditemukan');
    await setTestAccount(user.id, test);
    await ShiftChangeLog.create({ actorId: currentUser(req).id, target: `Akun uji coba: ${user.fullName}`, before: { test: !test }, after: { test } });
    res.json({ testAccount: test });
  }),
);

router.post(
  '/users',
  ah(async (req, res) => {
    const body = createUserSchema.parse(req.body);
    assertPasswordConfirmed(body.password, body.passwordConfirm);
    await assertShift(body.defaultShiftId);
    if (isAttendee(body.role) && !body.faceImages) {
      throw new HttpError(400, 'Data wajah wajib diambil untuk Karyawan Parkir');
    }
    const enrollment =
      isAttendee(body.role) && body.faceImages
        ? await enrollWithDuplicateCheck(body.faceImages, undefined, !!body.similarOverride)
        : null;
    const prepared = enrollment ? await prepareSimilarOverride(enrollment.similar, body.similarOverride, null) : null;
    const passwordHash = await bcrypt.hash(body.password, 12);
    const user = await sequelize.transaction(async (transaction) => {
      const created = await User.create(
        {
          fullName: body.fullName,
          nik: body.nik,
          username: body.username,
          passwordHash,
          role: body.role,
          phone: body.phone,
          defaultShiftId: body.defaultShiftId,
          faceEmbedding: enrollment ? { model: enrollment.model, vectors: enrollment.embeddings } : null,
          pinHash: prepared?.pinHash ?? null,
        },
        { transaction },
      );
      if (prepared && enrollment) {
        await applySimilarOverride(prepared, enrollment.similar, body.similarOverride!.reason, currentUser(req).id, created.id, transaction);
      }
      return created;
    });
    res.status(201).json({ ...user.toPublic(), warning: enrollment?.warning ?? null });
  }),
);

router.put(
  '/users/:id',
  ah(async (req, res) => {
    const body = createUserSchema
      .omit({ faceImages: true, similarOverride: true })
      .extend({
        password: z.string().min(8, 'Password minimal 8 karakter').max(100).optional().or(z.literal('')),
        passwordConfirm: z.string().max(100).optional(),
        isActive: z.boolean(),
      })
      .parse(req.body);
    if (body.password) assertPasswordConfirmed(body.password, body.passwordConfirm);
    const user = await loadEditableUser(Number(req.params.id));
    await assertShift(body.defaultShiftId);
    if (isAttendee(body.role) && !user.faceEmbedding) {
      throw new HttpError(400, 'Daftarkan data wajah terlebih dahulu sebelum menjadikan Karyawan Parkir');
    }
    // Diaktifkan kembali → catatan keluar dihapus
    if (body.isActive && !user.isActive) await EmployeeExit.destroy({ where: { userId: user.id } });
    await user.update({
      fullName: body.fullName,
      nik: body.nik,
      username: body.username,
      role: body.role,
      phone: body.phone,
      defaultShiftId: body.defaultShiftId,
      isActive: body.isActive,
      ...(body.password ? { passwordHash: await bcrypt.hash(body.password, 12) } : {}),
    });
    res.json(user.toPublic());
  }),
);

router.put(
  '/users/:id/face',
  ah(async (req, res) => {
    const { faceImages: images, similarOverride } = createUserSchema
      .pick({ similarOverride: true })
      .extend({ faceImages })
      .parse(req.body);
    const user = await loadEditableUser(Number(req.params.id));
    if (!isAttendee(user.role)) throw new HttpError(400, 'Data wajah hanya untuk Karyawan Parkir dan Koordinator');
    const enrollment = await enrollWithDuplicateCheck(images, user.id, !!similarOverride);
    const prepared = await prepareSimilarOverride(enrollment.similar, similarOverride, user.id);
    await sequelize.transaction(async (transaction) => {
      await user.update({ faceEmbedding: { model: enrollment.model, vectors: enrollment.embeddings }, ...(prepared ? { pinHash: prepared.pinHash } : {}) }, { transaction });
      if (prepared) {
        await applySimilarOverride(prepared, enrollment.similar, similarOverride!.reason, currentUser(req).id, user.id, transaction);
      }
    });
    res.json({ ...user.toPublic(), warning: enrollment.warning });
  }),
);

/** Pasang / ganti / hapus PIN absen karyawan (pin: null = hapus). */
router.put(
  '/users/:id/pin',
  ah(async (req, res) => {
    const { pin } = z.object({ pin: z.string().regex(PIN_RE, 'PIN harus 4–6 angka').nullable() }).parse(req.body);
    const user = await loadEditableUser(Number(req.params.id));
    if (!isAttendee(user.role)) throw new HttpError(400, 'PIN absen hanya untuk Karyawan Parkir dan Koordinator');
    if (pin) await assertPinAvailable(pin, [user.id]);
    await user.update({ pinHash: pin ? await hashPin(pin) : null });
    res.json(user.toPublic());
  }),
);

router.get(
  '/face-overrides',
  ah(async (_req, res) => {
    res.json(
      await FaceOverrideLog.findAll({
        include: [
          { model: User, as: 'actor', attributes: ['id', 'fullName'] },
          { model: User, as: 'user', attributes: ['id', 'fullName', 'nik'] },
          { model: User, as: 'similarUser', attributes: ['id', 'fullName', 'nik'] },
        ],
        order: [['createdAt', 'DESC']],
        limit: 100,
      }),
    );
  }),
);

router.delete(
  '/users/:id',
  ah(async (req, res) => {
    const user = await loadEditableUser(Number(req.params.id));
    const history = await Attendance.count({ where: { userId: user.id } });
    if (history > 0) {
      throw new HttpError(409, 'Pengguna memiliki riwayat absensi yang terkunci. Nonaktifkan akun alih-alih menghapus.');
    }
    await sequelize.transaction(async (transaction) => {
      await EmployeeSchedule.destroy({ where: { userId: user.id }, transaction });
      await TelegramLink.destroy({ where: { userId: user.id }, transaction });
      await user.destroy({ transaction });
    });
    res.status(204).end();
  }),
);

// ─────────────── Hari libur ───────────────
router.post(
  '/holidays',
  ah(async (req, res) => {
    const body = z.object({ date: z.string().regex(DATE_RE), name: z.string().trim().min(3).max(120) }).parse(req.body);
    res.status(201).json(await Holiday.create(body));
  }),
);

router.delete(
  '/holidays/:id',
  ah(async (req, res) => {
    const holiday = await Holiday.findByPk(Number(req.params.id));
    if (!holiday) throw new HttpError(404, 'Hari libur tidak ditemukan');
    await holiday.destroy();
    res.status(204).end();
  }),
);

// ─────────────── Geofence pos parkir ───────────────
router.get(
  '/geofence',
  ah(async (_req, res) => {
    res.json(await GeofenceSetting.findByPk(1));
  }),
);

router.put(
  '/geofence',
  ah(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(3).max(120),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        radiusMeters: z.number().min(1).max(50000),
        maxAccuracyMeters: z.number().min(1).max(50000),
      })
      .parse(req.body);
    const [geo] = await GeofenceSetting.upsert({ id: 1, ...body });
    res.json(geo);
  }),
);

// ─────────────── Koreksi darurat (audit trail) ───────────────
router.post(
  '/corrections',
  ah(async (req, res) => {
    const body = z
      .object({
        userId: z.number().int().positive(),
        date: z.string().regex(DATE_RE),
        slotType: z.enum(SLOT_TYPES),
        action: z.enum(['ADD', 'VOID']),
        time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        status: z.enum(['TEPAT_WAKTU', 'TERLAMBAT']).optional(),
        reason: z.string().trim().min(10, 'Alasan koreksi minimal 10 karakter').max(1000),
        issueId: z.number().int().positive().optional(),
      })
      .parse(req.body);
    if (body.date > witNow().date) throw new HttpError(400, 'Tidak dapat mengoreksi tanggal di masa depan');
    const log = await applyCorrection({ ...body, actor: currentUser(req) });
    res.status(201).json(log);
  }),
);

router.get(
  '/audit-logs',
  ah(async (_req, res) => {
    res.json(
      await AuditLog.findAll({
        include: [
          { model: User, as: 'actor', attributes: ['id', 'fullName'] },
          { model: User, as: 'targetUser', attributes: ['id', 'fullName', 'nik'] },
        ],
        order: [['createdAt', 'DESC']],
        limit: 300,
      }),
    );
  }),
);

// ─────────────── Tandai Tidak Bekerja (hari dihitung Alfa) ───────────────
router.get(
  '/not-working',
  ah(async (_req, res) => {
    res.json(
      await NotWorkingMark.findAll({
        include: [
          { model: User, as: 'user', attributes: ['id', 'fullName', 'nik', 'role'] },
          { model: User, as: 'createdBy', attributes: ['id', 'fullName'] },
          { model: User, as: 'cancelledBy', attributes: ['id', 'fullName'] },
        ],
        order: [['date', 'DESC'], ['id', 'DESC']],
        limit: 300,
      }),
    );
  }),
);

/** Pratinjau satu hari karyawan sebelum ditandai: jadwal, status, dan absen yang tercatat. */
router.get(
  '/not-working/day',
  ah(async (req, res) => {
    const q = z.object({ userId: z.coerce.number().int().positive(), date: z.string().regex(DATE_RE) }).parse(req.query);
    const [row] = await buildRecap(q.date, q.date, [q.userId]);
    if (!row) throw new HttpError(404, 'Karyawan tidak ditemukan');
    res.json({ user: row.user, day: row.days[0] });
  }),
);

router.post(
  '/not-working',
  ah(async (req, res) => {
    const body = z
      .object({
        userId: z.number().int().positive(),
        date: z.string().regex(DATE_RE),
        reason: z.string().trim().min(10, 'Alasan minimal 10 karakter').max(500),
      })
      .parse(req.body);
    res.status(201).json(await markNotWorking({ ...body, actor: currentUser(req) }));
  }),
);

router.patch(
  '/not-working/:id/cancel',
  ah(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(5, 'Alasan pembatalan minimal 5 karakter').max(300) }).parse(req.body);
    const r = await cancelMark({ actor: currentUser(req), id: Number(req.params.id), reason });
    res.json({ ok: true, restored: r.restored });
  }),
);

export default router;
