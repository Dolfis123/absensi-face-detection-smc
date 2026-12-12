import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireRole } from '../middleware/auth';
import { Op } from 'sequelize';
import { ATTENDEE_ROLES, EmployeeBank, EmployeeSchedule, EmployeeWage, ExtraShift, Holiday, PayrollPublication, sequelize, User } from '../models';
import { getDisciplineSettings } from '../services/discipline';
import { computePayroll, getPayrollSettings, isPartialExtra, PayrollSettings, savePayrollSettings } from '../services/payroll';
import { PayrollMeta, sendCertificatePdf, sendPayrollPdf } from '../services/payrollPdf';
import { sendPayListPdf, sendPayListXlsx } from '../services/payList';
import { fmtLongDate, fmtMonth } from '../services/pdfReport';
import { receiptsFor } from '../services/receipts';
import { getTestAccountIds } from '../services/testAccounts';
import { buildRecap } from '../services/recapService';
import { loadShifts } from '../services/shiftService';
import { ah, HttpError } from '../utils/http';
import { addDays, DATE_RE, eachDate, MONTH_RE, monthRange, witNow } from '../utils/time';

/** Rekap upah berdasarkan kehadiran — khusus Super Admin. */
const router = Router();
router.use(requireRole('SUPER_ADMIN'));

const defaultWage = (role: string, s: PayrollSettings) => (role === 'KOORDINATOR' ? s.defaultWageKoordinator : s.defaultWageKaryawan);

interface Period {
  from: string;
  to: string;
  label: string;
  /** true = rentang tanggal pilihan sendiri (bukan satu bulan kalender) */
  isRange: boolean;
}

/** Hitung satu bulan kalender. */
const monthData = (month: string) => periodData({ ...monthRange(month), label: fmtMonth(month), isRange: false });

/** Hitung satu periode: karyawan aktif + yang punya jadwal di periode itu (mis. sudah keluar di tengah periode). */
async function periodData(p: Period) {
  const { from, to } = p;
  const today = witNow().date;
  const until = to > today ? today : to;
  if (from > today) throw new HttpError(400, p.isRange ? 'Tanggal awal periode belum berjalan' : 'Bulan tersebut belum berjalan');
  const periodDays = eachDate(from, to).length;
  const [s, wages, recap, shifts, kop] = await Promise.all([getPayrollSettings(), EmployeeWage.findAll(), buildRecap(from, until), loadShifts(), getDisciplineSettings()]);
  const active = new Set((await User.findAll({ where: { isActive: true }, attributes: ['id'] })).map((u) => u.id));
  const wageOf = new Map(wages.map((w) => [w.userId, w.baseWage]));
  // Hari kerja terjadwal sepanjang periode (roster, tanpa Off & hari libur) — dasar upah per hari
  const [sched, holidays] = await Promise.all([
    EmployeeSchedule.findAll({ where: { date: { [Op.between]: [from, to] }, shiftId: { [Op.ne]: null } }, attributes: ['userId', 'date'] }),
    Holiday.findAll({ where: { date: { [Op.between]: [from, to] } }, attributes: ['date'] }),
  ]);
  const holiday = new Set(holidays.map((h) => h.date));
  const scheduled = new Map<number, number>();
  for (const x of sched) if (!holiday.has(x.date)) scheduled.set(x.userId, (scheduled.get(x.userId) ?? 0) + 1);
  // Bertugas sepanjang periode = punya roster (shift atau Off) di minggu pertama dan minggu terakhir periode
  // (sampai hari ini bila periode masih berjalan). Selain itu dianggap baru masuk / keluar di tengah periode.
  const span = await EmployeeSchedule.findAll({
    where: { date: { [Op.between]: [from, to] } },
    attributes: ['userId', [sequelize.fn('MIN', sequelize.col('date')), 'first'], [sequelize.fn('MAX', sequelize.col('date')), 'last']],
    group: ['userId'],
    raw: true,
  }) as unknown as { userId: number; first: string; last: string }[];
  const endCheck = until < to ? until : to;
  // Upah sebulan penuh (dikurangi hari tidak masuk) hanya untuk periode satu bulan penuh: per bulan, atau rentang
  // tanggal minimal 28 hari (mis. 23 Okt – 22 Nov). Rentang lebih pendek: hari masuk × upah per hari.
  const monthLong = !p.isRange || periodDays >= 28;
  const fullPeriodOf = new Map(
    span.map((x) => [x.userId, monthLong && String(x.first).slice(0, 10) <= addDays(from, 6) && String(x.last).slice(0, 10) >= addDays(endCheck, -6)]),
  );
  // Shift tambahan (dobel) yang dicatat Koordinator dalam periode
  const extras = new Map<number, string[]>();
  const extraOffs = new Map<number, string[]>();
  const extraPartials = new Map<number, string[]>();
  const extraRows = await ExtraShift.findAll({ where: { date: { [Op.between]: [from, until] } }, attributes: ['userId', 'date', 'kind', 'shiftId'] });
  // Shift sendiri hari itu (roster) untuk menentukan lanjut penuh / sebagian
  const ownSched = extraRows.length
    ? await EmployeeSchedule.findAll({ where: { [Op.or]: extraRows.map((x) => ({ userId: x.userId, date: x.date })) }, attributes: ['userId', 'date', 'shiftId'] })
    : [];
  const ownOf = new Map(ownSched.map((x) => [`${x.userId}|${x.date}`, x.shiftId]));
  const push = (m: Map<number, string[]>, u: number, d: string) => m.set(u, [...(m.get(u) ?? []), d]);
  for (const x of extraRows) {
    push(extras, x.userId, x.date);
    if (x.kind === 'OFF') push(extraOffs, x.userId, x.date);
    const own = ownOf.get(`${x.userId}|${x.date}`);
    const target = shifts.get(x.shiftId);
    if (x.kind === 'DOBEL' && target && isPartialExtra(own ? shifts.get(own) : undefined, target)) push(extraPartials, x.userId, x.date);
  }
  const inputs = recap
    .filter((r) => active.has(r.user.id) || r.summary.hariKerja > 0)
    .map((r) => ({ user: { id: r.user.id, fullName: r.user.fullName, nik: r.user.nik, role: r.user.role }, baseWage: wageOf.get(r.user.id) ?? defaultWage(r.user.role, s), summary: r.summary, days: r.days, scheduledDays: scheduled.get(r.user.id) ?? 0, fullPeriod: fullPeriodOf.get(r.user.id) ?? false, extraShiftDates: extras.get(r.user.id) ?? [], extraOffDates: extraOffs.get(r.user.id) ?? [], extraPartialDates: extraPartials.get(r.user.id) ?? [] }));
  const banks = new Map((await EmployeeBank.findAll()).map((b) => [b.userId, b]));
  const rows = computePayroll(inputs, s, new Map([...shifts.values()].map((sh) => [sh.id, sh.startTime]))).map((r) => ({
    ...r,
    bank: { name: banks.get(r.user.id)?.bankName ?? null, account: banks.get(r.user.id)?.accountNumber ?? null },
  }));
  const meta = (printedBy: string): PayrollMeta => ({
    monthLabel: p.label,
    periodKind: p.isRange ? 'RANGE' : 'MONTH',
    until: to > today ? today : null,
    settings: s,
    kop,
    printedBy,
    printedAt: today,
  });
  return { rows, settings: s, meta, until, partial: to > today, label: p.label, periodDays };
}

/** Periode pilihan sendiri dari query: ?from=YYYY-MM-DD&to=YYYY-MM-DD */
function rangeParam(q: unknown): Period {
  const v = z
    .object({ from: z.string().regex(DATE_RE, 'Tanggal awal tidak valid'), to: z.string().regex(DATE_RE, 'Tanggal akhir tidak valid') }).passthrough()
    .parse(q);
  if (v.to < v.from) throw new HttpError(400, 'Tanggal akhir harus sesudah tanggal awal');
  if (eachDate(v.from, v.to).length > 62) throw new HttpError(400, 'Rentang paling lama 62 hari');
  return { from: v.from, to: v.to, label: `${fmtLongDate(v.from)} – ${fmtLongDate(v.to)}`, isRange: true };
}
const rangeFile = (p: Period) => `${p.from}_sd_${p.to}`;

const monthParam = (v: unknown) => z.string().regex(MONTH_RE, 'Format bulan YYYY-MM').parse(v);

/** Status terbitan slip bulan ini + siapa saja yang sudah menerima (versi terbaru). */
async function publicationInfo(month: string) {
  const pub = await PayrollPublication.findOne({ where: { month } });
  if (!pub) return null;
  const rec = await receiptsFor('SLIP', [pub.id], pub.version);
  const received: Record<number, string> = {};
  for (const r of rec.values()) if (r.receivedAt) received[r.userId] = r.receivedAt.toISOString();
  return { id: pub.id, version: pub.version, publishedAt: pub.publishedAt, withdrawnAt: pub.withdrawnAt, total: pub.rows.length, received };
}

router.get(
  '/months/:month',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, settings, until, partial } = await monthData(month);
    res.json({ rows, settings, until, partial, publication: await publicationInfo(month) });
  }),
);

/**
 * Terbitkan slip ke akun petugas. Yang terlihat petugas adalah salinan saat diterbitkan.
 * Terbit ulang (mis. setelah koreksi absensi) menaikkan versi; petugas diminta konfirmasi lagi.
 */
router.post(
  '/months/:month/publish',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta, partial } = await monthData(month);
    if (partial) throw new HttpError(400, 'Slip hanya bisa diterbitkan setelah bulan selesai');
    if (!rows.length) throw new HttpError(400, 'Tidak ada data upah di bulan ini');
    const snapshot = { rows: rows as unknown[], meta: meta(currentUser(req).fullName) as unknown as Record<string, unknown> };
    const existing = await PayrollPublication.findOne({ where: { month } });
    if (existing) {
      await existing.update({ ...snapshot, version: existing.version + 1, publishedById: currentUser(req).id, publishedAt: new Date(), withdrawnAt: null });
    } else {
      await PayrollPublication.create({ month, version: 1, ...snapshot, publishedById: currentUser(req).id, publishedAt: new Date(), withdrawnAt: null });
    }
    res.json(await publicationInfo(month));
  }),
);

router.post(
  '/months/:month/withdraw',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const pub = await PayrollPublication.findOne({ where: { month } });
    if (!pub || pub.withdrawnAt) throw new HttpError(404, 'Slip bulan ini belum diterbitkan');
    await pub.update({ withdrawnAt: new Date() });
    res.json(await publicationInfo(month));
  }),
);

router.get(
  '/months/:month/pdf',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta } = await monthData(month);
    sendPayrollPdf(res, rows, meta(currentUser(req).fullName), `rekap-upah-kehadiran_${month}.pdf`, 'all');
  }),
);

router.get(
  '/months/:month/slip/:userId',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta } = await monthData(month);
    const row = rows.find((r) => r.user.id === Number(req.params.userId));
    if (!row) throw new HttpError(404, 'Karyawan tidak ditemukan di bulan ini');
    sendPayrollPdf(res, [row], meta(currentUser(req).fullName), `slip-upah_${month}_${row.user.fullName.replace(/[^\w]+/g, '-')}.pdf`, 'single');
  }),
);

/** Daftar Pembayaran Gaji (gaji pokok, insentif, potongan, BPJS, gaji bersih, rekening) — PDF untuk ditandatangani. */
router.get(
  '/months/:month/paylist.pdf',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta } = await monthData(month);
    sendPayListPdf(res, rows, meta(currentUser(req).fullName), `daftar-gaji_${month}.pdf`);
  }),
);

router.get(
  '/months/:month/paylist.xlsx',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta } = await monthData(month);
    await sendPayListXlsx(res, rows, meta(currentUser(req).fullName), `daftar-gaji_${month}.xlsx`);
  }),
);

router.get(
  '/months/:month/certificate/:userId',
  ah(async (req, res) => {
    const month = monthParam(req.params.month);
    const { rows, meta } = await monthData(month);
    const row = rows.find((r) => r.user.id === Number(req.params.userId));
    if (!row?.rank) throw new HttpError(404, 'Karyawan ini bukan Petugas Terbaik di bulan tersebut');
    sendCertificatePdf(res, row, meta(currentUser(req).fullName), `piagam_${month}_${row.user.fullName.replace(/[^\w]+/g, '-')}.pdf`);
  }),
);

// ── Rentang tanggal pilihan sendiri ──
router.get(
  '/range',
  ah(async (req, res) => {
    const { rows, settings, until, partial, label, periodDays } = await periodData(rangeParam(req.query));
    res.json({ rows, settings, until, partial, label, periodDays, publication: null });
  }),
);

router.get(
  '/range/pdf',
  ah(async (req, res) => {
    const p = rangeParam(req.query);
    const { rows, meta } = await periodData(p);
    sendPayrollPdf(res, rows, meta(currentUser(req).fullName), `rekap-upah-kehadiran_${rangeFile(p)}.pdf`, 'all');
  }),
);

router.get(
  '/range/paylist.pdf',
  ah(async (req, res) => {
    const p = rangeParam(req.query);
    const { rows, meta } = await periodData(p);
    sendPayListPdf(res, rows, meta(currentUser(req).fullName), `daftar-gaji_${rangeFile(p)}.pdf`);
  }),
);

router.get(
  '/range/paylist.xlsx',
  ah(async (req, res) => {
    const p = rangeParam(req.query);
    const { rows, meta } = await periodData(p);
    await sendPayListXlsx(res, rows, meta(currentUser(req).fullName), `daftar-gaji_${rangeFile(p)}.xlsx`);
  }),
);

router.get(
  '/range/slip/:userId',
  ah(async (req, res) => {
    const p = rangeParam(req.query);
    const { rows, meta } = await periodData(p);
    const row = rows.find((r) => r.user.id === Number(req.params.userId));
    if (!row) throw new HttpError(404, 'Karyawan tidak ditemukan di periode ini');
    sendPayrollPdf(res, [row], meta(currentUser(req).fullName), `slip-upah_${rangeFile(p)}_${row.user.fullName.replace(/[^\w]+/g, '-')}.pdf`, 'single');
  }),
);

// ── Upah pokok per karyawan ──
router.get(
  '/wages',
  ah(async (_req, res) => {
    const [s, allUsers, wages, testIds] = await Promise.all([
      getPayrollSettings(),
      User.findAll({ where: { role: [...ATTENDEE_ROLES], isActive: true }, order: [['fullName', 'ASC']] }),
      EmployeeWage.findAll(),
      getTestAccountIds(),
    ]);
    const users = allUsers.filter((u) => !testIds.has(u.id));
    const wageOf = new Map(wages.map((w) => [w.userId, w.baseWage]));
    const banks = new Map((await EmployeeBank.findAll()).map((b) => [b.userId, b]));
    res.json(
      users.map((u) => ({
        userId: u.id,
        fullName: u.fullName,
        nik: u.nik,
        role: u.role,
        baseWage: wageOf.get(u.id) ?? defaultWage(u.role, s),
        custom: wageOf.has(u.id),
        bankName: banks.get(u.id)?.bankName ?? '',
        bankAccount: banks.get(u.id)?.accountNumber ?? '',
      })),
    );
  }),
);

router.put(
  '/wages/:userId',
  ah(async (req, res) => {
    const { baseWage } = z.object({ baseWage: z.number().int().min(0).max(1_000_000_000) }).parse(req.body);
    const user = await User.findByPk(Number(req.params.userId));
    if (!user || !(ATTENDEE_ROLES as readonly string[]).includes(user.role)) throw new HttpError(404, 'Karyawan tidak ditemukan');
    await EmployeeWage.upsert({ userId: user.id, baseWage });
    res.json({ ok: true });
  }),
);

router.put(
  '/wages/:userId/bank',
  ah(async (req, res) => {
    const b = z
      .object({
        bankName: z.string().trim().max(60),
        accountNumber: z.string().trim().max(40).regex(/^[0-9 .-]*$/, 'Nomor rekening hanya angka'),
      })
      .parse(req.body);
    const user = await User.findByPk(Number(req.params.userId));
    if (!user || !(ATTENDEE_ROLES as readonly string[]).includes(user.role)) throw new HttpError(404, 'Karyawan tidak ditemukan');
    await EmployeeBank.upsert({ userId: user.id, bankName: b.bankName || null, accountNumber: b.accountNumber.replace(/\s+/g, '') || null });
    res.json({ ok: true });
  }),
);

// ── Pengaturan ──
router.get(
  '/settings',
  ah(async (_req, res) => {
    res.json(await getPayrollSettings());
  }),
);

router.put(
  '/settings',
  ah(async (req, res) => {
    const money = z.number().int().min(0).max(100_000_000);
    const pct = z.number().min(0).max(20);
    const body: PayrollSettings = z
      .object({
        dailyDivisor: z.number().int().min(1).max(31),
        extraShift: z.object({ enabled: z.boolean(), fullAmount: z.number().int().min(0).max(10_000_000), partialAmount: z.number().int().min(0).max(10_000_000) }),
        defaultWageKaryawan: money,
        defaultWageKoordinator: money,
        lateDeduction: z.object({ enabled: z.boolean(), perCount: z.number().int().min(1).max(31), days: z.number().int().min(1).max(5) }),
        absenSekaliDeduction: z.object({
          mode: z.enum(['NONE', 'HALF_DAY', 'NOMINAL', 'ACCUMULATE']),
          amount: money,
          perCount: z.number().int().min(1).max(31),
          days: z.number().int().min(1).max(5),
        }),
        perfectBonus: z.object({ enabled: z.boolean(), amount: money, allowLeave: z.boolean() }),
        bestEmployee: z.object({ enabled: z.boolean(), count: z.number().int().min(0).max(5), amounts: z.array(money).max(5) }),
        bpjs: z.object({
          enabled: z.boolean(),
          employee: z.object({ kesehatan: pct, jht: pct, jp: pct }),
          company: z.object({ kesehatan: pct, jht: pct, jp: pct, jkk: pct, jkm: pct }),
        }),
        payslipSigner: z.object({ name: z.string().trim().max(100), title: z.string().trim().max(100) }),
      })
      .parse(req.body);
    await savePayrollSettings(body, currentUser(req).id);
    res.json(body);
  }),
);

export default router;
