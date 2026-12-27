import { Request, Router } from 'express';
import { Op } from 'sequelize';
import { z } from 'zod';
import { currentUser } from '../middleware/auth';
import { Deposit, TicketBatch, TicketHandout, User } from '../models';
import { getOrgSettings } from '../services/organization';
import type { ParkingSettings } from '../services/parking';
import { buildTicketReport } from '../services/ticketReport';
import { sendTicketPdf, sendTicketXlsx, TicketReportData } from '../services/ticketReportExport';
import { ah, HttpError } from '../utils/http';
import { DATE_RE, eachDate, witNow } from '../utils/time';

/** Laporan Karcis & Uang (dipasang di /api/parking/ticket-report; modul & hak akses diperiksa di routes/parking.ts). */
const router = Router();

async function load(req: Request): Promise<TicketReportData> {
  const today = witNow().date;
  const q = z.object({ from: z.string().regex(DATE_RE).default(today), to: z.string().regex(DATE_RE).default(today) }).parse(req.query);
  if (q.to < q.from) throw new HttpError(400, 'Tanggal akhir harus sesudah tanggal awal');
  if (eachDate(q.from, q.to).length > 93) throw new HttpError(400, 'Rentang paling lama 3 bulan');
  const me = currentUser(req);
  // Penanggung jawab karcis hanya melihat yang ia ambil, serahkan, hitung, atau setorkan sendiri
  const full = ['SUPER_ADMIN', 'KOORDINATOR'].includes(me.role);
  const s = req.res!.locals.parking as ParkingSettings;
  const [batches, allHandouts, allDeposits] = await Promise.all([
    TicketBatch.findAll({ where: { receivedDate: { [Op.lte]: q.to }, ...(full ? {} : { recordedById: me.id }) } }),
    TicketHandout.findAll({ where: { status: { [Op.notIn]: ['DITOLAK', 'BATAL'] } }, order: [['id', 'ASC']] }),
    Deposit.findAll({ order: [['id', 'ASC']] }),
  ]);
  const linked = new Set(allHandouts.map((h) => h.depositId));
  const myDeposits = new Set(allDeposits.filter((d) => d.userId === me.id).map((d) => d.id));
  const mine = (h: TicketHandout) => h.collectorId === me.id || h.countedById === me.id || (h.depositId !== null && myDeposits.has(h.depositId));
  const inScope = full ? allHandouts : allHandouts.filter(mine);
  const report = buildTicketReport({
    ...q,
    batches,
    handouts: allHandouts,
    deposits: allDeposits,
    rateCar: s.rateCar,
    visible: full ? undefined : { handouts: new Set(inScope.map((h) => h.id)), deposits: myDeposits },
  });
  const depositIds = new Set(inScope.filter((h) => h.date >= q.from && h.date <= q.to && h.depositId).map((h) => h.depositId));
  const deposits = allDeposits.filter((d) => depositIds.has(d.id) || (!linked.has(d.id) && d.date >= q.from && d.date <= q.to && (full || d.userId === me.id)));
  const ids = [...report.lines, ...report.pending, ...report.held].flatMap((l) => [l.guardId, l.collectorId ?? 0]).concat(deposits.flatMap((d) => [d.userId, d.reviewedById ?? 0]), 0);
  const names = new Map((await User.findAll({ where: { id: [...new Set(ids)] }, attributes: ['id', 'fullName'] })).map((u) => [u.id, u.fullName]));
  const name = (id: number | null) => (id ? (names.get(id) ?? '?') : null);
  const who = <T extends { guardId: number; collectorId?: number | null }>(l: T) => ({ ...l, guardName: name(l.guardId) ?? '?', collectorName: name(l.collectorId ?? null) });
  return {
    ...report,
    full,
    currentRates: { car: s.rateCar, motor: s.rateMotor },
    // Sisa stok hanya bermakna untuk seluruh karcis, bukan bagian satu orang
    stock: report.stock.map((x) => (full ? x : { ...x, opening: null, closing: null })),
    guards: report.guards.map(who).sort((a, b) => a.guardName.localeCompare(b.guardName, 'id')),
    lines: report.lines.map(who),
    pending: report.pending.map(who),
    held: report.held.map(who),
    deposits: deposits.map((d) => ({
      id: d.id,
      date: d.date,
      by: name(d.userId) ?? '?',
      ticketCar: d.ticketCar,
      ticketMotor: d.ticketMotor,
      expected: d.expected,
      amount: d.amount,
      status: d.status,
      reviewedBy: name(d.reviewedById),
      note: d.note,
      reviewNote: d.reviewNote,
      hasPhoto: !!d.photoPath,
    })),
  };
}
const fileName = (d: TicketReportData, ext: string) => `laporan-karcis-uang_${d.from === d.to ? d.from : `${d.from}_sd_${d.to}`}.${ext}`;

router.get('/', ah(async (req, res) => void res.json(await load(req))));
router.get(
  '/export.pdf',
  ah(async (req, res) => {
    const d = await load(req);
    sendTicketPdf(res, d, await getOrgSettings(), currentUser(req).fullName, fileName(d, 'pdf'));
  }),
);
router.get(
  '/export.xlsx',
  ah(async (req, res) => {
    const d = await load(req);
    await sendTicketXlsx(res, d, await getOrgSettings(), currentUser(req).fullName, fileName(d, 'xlsx'));
  }),
);

export default router;
