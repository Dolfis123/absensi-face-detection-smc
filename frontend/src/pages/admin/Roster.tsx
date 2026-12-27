import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLoad } from '../../components/attendance';
import { RosterDownloadButtons } from '../../components/RosterDownload';
import { TukarPenempatan } from '../../components/TukarPenempatan';
import { WhatsappDayButton } from '../../components/WhatsappDay';
import { Alert, Button, Card, Field, Loading, PageHeader, Select } from '../../components/ui';
import { useFeedback } from '../../components/feedback';
import { api, ApiError, errMsg, Holiday, Role, Shift } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { addDays, EMPTY_CLS, fmtDate, mondayOf, OFF_CLS, OFF_STYLE, shiftShort, shiftStyle, shortDay, todayWIT } from '../../lib/format';

interface RosterResponse {
  employees: { id: number; fullName: string; nik: string; role: Role; defaultShiftId: number | null }[];
  // shiftId null = hari Off yang sengaja ditetapkan
  schedules: { userId: number; date: string; shiftId: number | null; post: string | null; postLocked: boolean }[];
  posts: { code: string; area: string; name: string }[];
}

/** Isi satu sel roster: id shift, 'OFF' (libur pribadi), atau null (belum dijadwalkan). */
type Cell = number | 'OFF' | null;

const key = (u: number, d: string) => `${u}|${d}`;

export default function Roster() {
  const { user } = useAuth();
  const { confirm } = useFeedback();
  const today = todayWIT();
  const [weekStart, setWeekStart] = useState(mondayOf(today));
  const weekEnd = addDays(weekStart, 6);
  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const { data, error, loading, reload } = useLoad(
    () =>
      Promise.all([
        api.get<RosterResponse>(`/admin/schedules?from=${weekStart}&to=${weekEnd}`),
        api.get<Shift[]>('/shifts'),
        api.get<Holiday[]>(`/holidays?year=${weekStart.slice(0, 4)}`),
      ]),
    [weekStart],
  );
  const [draft, setDraft] = useState<Map<string, Cell>>(new Map());
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [swapping, setSwapping] = useState(false);
  const [dlWeeks, setDlWeeks] = useState(1);

  const toCell = (shiftId: number | null): Cell => (shiftId === null ? 'OFF' : shiftId);

  useEffect(() => {
    if (data) setDraft(new Map(data[0].schedules.map((s) => [key(s.userId, s.date), toCell(s.shiftId)])));
  }, [data]);

  if (loading && !data) return <Loading />;
  if (!data) return <Alert>{error}</Alert>;
  const [roster, shifts, holidays] = data;
  const choices = shifts.filter((s) => s.active !== false);
  const shown = shifts.filter((s) => s.active !== false || roster.schedules.some((x) => x.shiftId === s.id));
  const original = new Map<string, Cell>(roster.schedules.map((s) => [key(s.userId, s.date), toCell(s.shiftId)]));
  const holidaySet = new Map(holidays.map((h) => [h.date, h.name]));
  const postOf = new Map(roster.schedules.map((s) => [key(s.userId, s.date), s.post]));
  const pinned = new Set(roster.schedules.filter((s) => s.postLocked && s.post).map((s) => key(s.userId, s.date)));
  const openDates = dates.filter((d) => d >= today);
  const changes = [...draft.entries()].filter(([k, v]) => (original.get(k) ?? null) !== v);
  for (const k of original.keys()) if (!draft.has(k)) changes.push([k, null]);

  // Klik sel: kosong → Shift 1 → Shift 2 → Shift Penuh → Off → kosong
  // Jadwal Koordinator sendiri hari ini hanya bisa diubah Super Admin (aturan yang sama diperiksa server)
  const locked = (userId: number, date: string) => date < today || (date === today && user?.role !== 'SUPER_ADMIN' && userId === user?.id);
  const cycle = (userId: number, date: string) => {
    if (locked(userId, date)) return;
    const order: Cell[] = [null, ...choices.map((s) => s.id), 'OFF'];
    // Sel lama yang berisi shift nonaktif: klik pertama kembali ke kosong
    const cur = draft.get(key(userId, date)) ?? null;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    setDraft((d) => new Map(d).set(key(userId, date), next));
  };

  async function save(force = false) {
    setSaving(true);
    setMsg(null);
    try {
      const entries = changes.map(([k, v]) => {
        const [userId, date] = k.split('|');
        return { userId: Number(userId), date, shiftId: typeof v === 'number' ? v : null, off: v === 'OFF' };
      });
      await api.put('/admin/schedules', { entries, force, checkEntrances: true });
      setMsg({ kind: 'success', text: `${entries.length} perubahan roster disimpan` });
      reload();
    } catch (e) {
      const clashes = e instanceof ApiError ? (e.details?.clashes as string[] | undefined) : undefined;
      if (clashes?.length) {
        const ok = await confirm({
          title: 'Periksa dulu jadwal ini',
          message: (
            <>
              <ul className="mb-2 max-h-48 list-disc overflow-y-auto pl-4">
                {clashes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
              Tetap simpan? Keputusan ini tercatat di Riwayat perubahan.
            </>
          ),
          confirmLabel: 'Tetap Simpan',
          danger: true,
        });
        if (ok) return void save(true);
      } else setMsg({ kind: 'error', text: errMsg(e) });
    } finally {
      setSaving(false);
    }
  }

  async function fillDefault() {
    setMsg(null);
    try {
      const r = await api.post<{ created: number }>('/admin/schedules/fill-default', { from: weekStart, to: weekEnd });
      setMsg({ kind: 'success', text: `${r.created} jadwal kosong diisi dari shift default` });
      reload();
    } catch (e) {
      setMsg({ kind: 'error', text: errMsg(e) });
    }
  }

  const shiftOf = (id: number) => shifts.find((s) => s.id === id);
  const cellCls = (v: Cell) => (v === 'OFF' ? OFF_CLS : v === null ? EMPTY_CLS : '');
  const cellText = (v: Cell) => (v === 'OFF' ? 'OFF' : v === null ? '—' : shiftOf(v) ? shiftShort(shiftOf(v)!) : '?');

  // Keterangan warna di ATAS tabel supaya langsung terbaca
  const legend = (
    <div className="mb-4 space-y-2 text-xs text-slate-700">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {shown.map((s) => (
          <span key={s.id} className="flex items-center gap-1.5">
            <span className={`flex h-6 w-12 items-center justify-center rounded text-[11px] font-extrabold `} style={shiftStyle(s)}>{shiftShort(s)}</span>
            {s.name} ({s.startTime}–{s.endTime})
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className={`flex h-6 w-12 items-center justify-center rounded text-[11px] font-extrabold ${OFF_CLS}`} style={OFF_STYLE}>
            OFF
          </span>
          Off / libur pribadi (tidak dihitung Alfa)
        </span>
        <span className="flex items-center gap-1.5">
          <span className={`flex h-6 w-12 items-center justify-center rounded text-[11px] font-bold ${EMPTY_CLS}`}>—</span>
          Belum dijadwalkan
        </span>
      </div>
      {roster.posts.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
          <span className="font-semibold">Pos (kode kecil di bawah shift, digilir otomatis):</span>
          {roster.posts.map((p) => (
            <span key={p.code}>
              <b>{p.code}</b> {p.area} — {p.name}
            </span>
          ))}
          <span>
            <b>CAD</b> Cadangan
          </span>
          {pinned.size > 0 && (
            <span>
              <b>⇄</b> Pos hasil tukar, tidak ikut digilir ulang
            </span>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      <PageHeader
        title="Roster Shift Dinamis"
        subtitle={`Klik sel untuk mengganti: kosong → ${choices.map((s) => s.name).join(' → ')} → Off. Tanggal yang sudah lewat terkunci.`}
        actions={
          <>
            {user?.role === 'SUPER_ADMIN' && (
              <Link to="/app/roster-otomatis">
                <Button icon="sparkles">Roster Otomatis</Button>
              </Link>
            )}
            <Button
              variant="secondary"
              onClick={() => setSwapping(true)}
              disabled={changes.length > 0 || openDates.length === 0}
              title={changes.length > 0 ? 'Simpan dulu perubahan di tabel' : openDates.length === 0 ? 'Minggu ini sudah lewat' : 'Tukar pos atau shift dua petugas tanpa menyusun roster baru'}
            >
              ⇄ Tukar Penempatan
            </Button>
            <Button variant="secondary" onClick={() => setWeekStart(addDays(weekStart, -7))}>
              ‹ Minggu lalu
            </Button>
            <Button variant="secondary" onClick={() => setWeekStart(mondayOf(today))}>
              Minggu ini
            </Button>
            <Button variant="secondary" onClick={() => setWeekStart(addDays(weekStart, 7))}>
              Minggu depan ›
            </Button>
          </>
        }
      />
      {msg && (
        <div className="mb-3">
          <Alert kind={msg.kind}>{msg.text}</Alert>
        </div>
      )}
      <TukarPenempatan
        open={swapping}
        onClose={() => setSwapping(false)}
        onDone={(text) => {
          setSwapping(false);
          setMsg({ kind: 'success', text });
          reload();
        }}
        dates={openDates}
        employees={roster.employees}
        schedules={roster.schedules}
        posts={roster.posts}
        shifts={shifts}
      />
      <Card>
        {legend}
        <div className="-mx-4 overflow-x-auto sm:mx-0">
          <table className="min-w-full text-sm">
            <thead>
              <tr>
                <th className="sticky left-0 bg-white px-2 py-2 text-left text-xs font-semibold text-slate-500">Karyawan</th>
                {dates.map((d) => {
                  const sd = shortDay(d);
                  return (
                    <th key={d} className={`px-1 py-2 text-center text-xs ${sd.weekend ? 'text-rose-500' : 'text-slate-500'} ${d === today ? 'font-bold text-brand-600' : ''}`}>
                      {sd.day}
                      <div className="text-base">{sd.num}</div>
                      {holidaySet.has(d) && <div className="text-[10px] text-rose-500">Libur</div>}
                      <WhatsappDayButton date={d} />
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {roster.employees.map((e) => (
                <tr key={e.id} className="border-t border-slate-100">
                  <td className="sticky left-0 whitespace-nowrap bg-white px-2 py-1.5">
                    <div className="font-medium">{e.fullName}</div>
                    <div className="text-xs text-slate-400">{e.nik}{e.role === 'KOORDINATOR' && ' · Koordinator'}</div>
                  </td>
                  {dates.map((d) => {
                    const v = draft.get(key(e.id, d)) ?? null;
                    const changed = (original.get(key(e.id, d)) ?? null) !== v;
                    const past = locked(e.id, d);
                    return (
                      <td key={d} className="p-1">
                        <button
                          onClick={() => cycle(e.id, d)}
                          disabled={past}
                          style={v === 'OFF' ? OFF_STYLE : typeof v === 'number' ? shiftStyle(shiftOf(v)) : undefined}
                          className={`flex h-12 w-full min-w-[5rem] flex-col items-center justify-center rounded-md px-1 text-base font-extrabold leading-none ${cellCls(v)} ${
                            changed ? 'ring-4 ring-amber-400 ring-offset-1' : ''
                          } ${past ? 'cursor-not-allowed opacity-60' : 'hover:brightness-110'}`}
                        >
                          {cellText(v)}
                          {!changed && typeof v === 'number' && postOf.get(key(e.id, d)) && (
                            <div className="mt-1 text-[10px] font-semibold opacity-80">{postOf.get(key(e.id, d))}{pinned.has(key(e.id, d)) && ' ⇄'}</div>
                          )}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={fillDefault} title="Hari yang sudah ditandai Off atau sudah berisi shift tidak diubah">
            Isi yang kosong dari shift default
          </Button>
          <Button onClick={() => save()} loading={saving} disabled={changes.length === 0}>
            Simpan {changes.length > 0 && `(${changes.length})`}
          </Button>
        </div>
      </Card>

      <Card
        className="mt-4"
        title="Unduh Roster"
        subtitle="Untuk dibagikan ke grup WhatsApp. Berisi jadwal per minggu, jumlah orang per hari, keterangan simbol, dan rekap per karyawan."
      >
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Mulai">
            <div className="py-2 text-sm font-medium">{fmtDate(weekStart)}</div>
          </Field>
          <Field label="Lama">
            <Select value={dlWeeks} onChange={(e) => setDlWeeks(Number(e.target.value))}>
              {Array.from({ length: 14 }, (_, i) => i + 1).map((w) => (
                <option key={w} value={w}>
                  {w} minggu (s.d. {fmtDate(addDays(weekStart, w * 7 - 1), false)})
                </option>
              ))}
            </Select>
          </Field>
          <RosterDownloadButtons from={weekStart} to={addDays(weekStart, dlWeeks * 7 - 1)} />
        </div>
        {changes.length > 0 && <p className="mt-2 text-xs text-amber-700">Ada perubahan yang belum disimpan. File unduhan hanya berisi roster yang sudah disimpan.</p>}
      </Card>
    </>
  );
}
