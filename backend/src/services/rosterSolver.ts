/**
 * Mesin penyusun roster baru: Google OR-Tools CP-SAT di layanan Python (face-service).
 * Seluruh periode disusun sekaligus, jadi aturan wajib pasti terpenuhi atau dinyatakan mustahil.
 */
import { env } from '../config/env';
import { addDays } from '../utils/time';
import { GenCell, GenEmployee, GenOptions, GenResult, resultFromCells } from './rosterGenerator';

export class SolverUnavailable extends Error {}
export class RosterInfeasible extends Error {
  constructor(public reasons: string[]) {
    super('Roster tidak bisa disusun dengan semua aturan wajib');
  }
}

/** 'X<id>' = shift khusus (mis. Shift Malam) */
type Code = 'S1' | 'S2' | 'SG' | 'FULL' | 'OFF' | `X${number}` | null;

/** Kebutuhan karyawan terpilih di pintu masuk per hari (aturan "sebaiknya": kekurangan dilaporkan, bukan digagalkan). */
export interface TrustedNeed {
  ids: number[];
  s1: number;
  s2: number;
  /** Tambahan orang terpilih di Shift 1 saat Koordinator ini Off */
  coordinatorIds: number[];
  coordinatorSlots: number;
}
interface SolveResponse {
  status: 'OPTIMAL' | 'FEASIBLE' | 'INFEASIBLE' | 'UNKNOWN';
  cells?: Record<string, Code[]>;
  wallTime?: number;
  reasons?: string[];
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export async function solveRoster(employees: GenEmployee[], opt: Omit<GenOptions, 'seed'>, trusted: TrustedNeed | null = null): Promise<{ result: GenResult; status: string; wallTime: number }> {
  const dates = Array.from({ length: opt.weeks * 7 }, (_, i) => addDays(opt.start, i));
  const extraIds = new Set((opt.extras ?? []).map((x) => x.shiftId));
  const code = (c: number | 'OFF' | null | undefined): Code =>
    typeof c === 'number' && extraIds.has(c) ? `X${c}` : c === 'OFF' ? 'OFF' : c === opt.shift1Id ? 'S1' : c === opt.shift2Id ? 'S2' : opt.siangId !== null && c === opt.siangId ? 'SG' : typeof c === 'number' ? 'FULL' : null;
  const payload = {
    employees: employees.map((e) => ({ id: e.id, fixed: e.fixedShiftId !== null, fixedKey: e.fixedShiftId === null ? null : code(e.fixedShiftId) === 'FULL' ? `F${e.fixedShiftId}` : code(e.fixedShiftId), blocked: (e.blockedShiftIds ?? []).map((id) => `X${id}`), offDays: e.offDays, noShift1Days: e.noShift1Days, noShift2Days: e.noShift2Days, noSiangDays: e.noSiangDays })),
    dates: dates.map((date) => ({ date, weekday: weekday(date), holiday: opt.holidays.has(date) })),
    offPerWeek: opt.offPerWeek,
    shift1Count: opt.shift1Count,
    siangCount: opt.siangId !== null ? opt.siangCount : 0,
    extras: (opt.extras ?? []).map((x) => ({ key: `X${x.shiftId}`, name: x.name, counts: x.counts })),
    restPairs: (opt.restPairs ?? []).map(([a, b]) => [code(a), code(b)]),
    groups: (opt.groups ?? []).map((g) => g.userIds),
    trusted,
    prevDay: Object.fromEntries([...opt.prevDay].map(([id, c]) => [id, code(c)])),
    timeLimit: 15,
  };

  let res: Response;
  try {
    res = await fetch(`${env.faceServiceUrl}/roster/solve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new SolverUnavailable('Layanan penyusun roster tidak dapat dihubungi');
  }
  if (res.status === 503 || res.status === 404) throw new SolverUnavailable('OR-Tools belum terpasang di server');
  if (!res.ok) throw new SolverUnavailable(`Layanan penyusun roster error ${res.status}`);
  const body = (await res.json()) as SolveResponse;
  if (!body.cells) throw new RosterInfeasible(body.reasons ?? ['Solver tidak menemukan susunan dalam batas waktu']);

  const rows = new Map<number, Map<string, GenCell>>();
  for (const e of employees) {
    const row = new Map<string, GenCell>();
    (body.cells[String(e.id)] ?? []).forEach((c, i) => {
      if (c === 'OFF') row.set(dates[i], 'OFF');
      else if (c === 'S1') row.set(dates[i], opt.shift1Id);
      else if (c === 'S2') row.set(dates[i], opt.shift2Id);
      else if (c === 'SG' && opt.siangId !== null) row.set(dates[i], opt.siangId);
      else if (c?.startsWith('X')) row.set(dates[i], Number(c.slice(1)));
      else if (c === 'FULL' && e.fixedShiftId !== null) row.set(dates[i], e.fixedShiftId);
    });
    rows.set(e.id, row);
  }
  return { result: resultFromCells(employees, { ...opt, seed: 0 }, rows), status: body.status, wallTime: body.wallTime ?? 0 };
}
