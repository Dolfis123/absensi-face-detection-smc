import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { RosterDownloadButtons } from '../../components/RosterDownload';
import { Alert, Badge, Button, Card, cx, Field, Input, Loading, Modal, PageHeader, Select, Table, Td, Th } from '../../components/ui';
import { api, errMsg, Role } from '../../lib/api';
import { addDays, EMPTY_CLS, fmtDate, mondayOf, OFF_CLS, OFF_STYLE, shiftShort, shiftStyle, shortDay, todayWIT } from '../../lib/format';

interface Rule {
  userId: number;
  fullName: string;
  nik: string;
  role: Role;
  saved: boolean;
  fixedShiftId: number | null;
  offDays: number[];
  noShift1Days: number[];
  noShift2Days: number[];
  noSiangDays: number[];
  female: boolean;
  active: boolean;
  /** Shift khusus (mis. Shift Malam) yang tidak boleh untuk orang ini */
  blockedShiftIds: number[];
  gateTrusted: boolean;
  allowedPosts: string[];
}
interface RulesResponse {
  rules: Rule[];
  shifts: { id: number; code: string; name: string; startTime: string; endTime: string; color: string | null; shortLabel: string | null; active: boolean }[];
  /** Shift khusus aktif di luar Shift 1/Siang/2/Penuh */
  extraIds: number[];
  shift1Id: number;
  shift2Id: number;
  siangId: number | null;
}
type Cell = number | 'OFF' | null;
interface Post {
  code: string;
  area: string;
  name: string;
  lot?: boolean;
  capacity?: number;
  trusted?: boolean;
  closeAt?: string | null;
}
type Placement = { mode: 'GATES' | 'LOT' | 'POSTS'; posts: string[] };
interface PostsResponse {
  posts: Post[];
  defaults: Post[];
  coordinatorPost: string | null;
  coverCoordinatorOff: boolean;
  shifts: { id: number; code: string; name: string; startTime: string; endTime: string }[];
  placements: Record<string, Placement>;
}
interface Preview {
  start: string;
  end: string;
  dates: string[];
  holidays: { date: string; name: string }[];
  rows: { userId: number; fullName: string; role: Role; cells: Cell[]; posts: (string | null)[] }[];
  posts: Post[];
  stats: {
    userId: number;
    name: string;
    shift1: number;
    shift2: number;
    siang: number;
    extra: Record<string, number>;
    fixed: number;
    off: number;
    weekendOff: number;
    shortRest: number;
    offByWeekday: number[];
    maxSameMate: number;
  }[];
  daily: { date: string; shift1: number; shift2: number; siang: number; extra: Record<string, number>; fixed: number; off: number }[];
  warnings: string[];
  existingSchedules: number;
  engine: { used: 'SOLVER' | 'LAMA'; status: string | null; wallTime: number | null; note: string | null };
}

/**
 * 7 minggu = periode terpendek yang paling rata untuk 1 hari Off per minggu: setiap orang mendapat 7 hari Off
 * sehingga Off-nya bisa bergilir ke semua hari Senin–Minggu, Off Sabtu/Minggu sama banyak, dan jumlah
 * Shift 1 / Shift 2 antar karyawan selisih paling banyak 1 hari.
 */
const RECOMMENDED_WEEKS = 7;
/** Penarikan karcis dimulai: saran tanggal mulai shift khusus (bisa diubah di formulir) */
const TICKET_START = '2027-01-01';

// Urutan Senin → Minggu (angka hari: 0 = Minggu)
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const DAY_SHORT = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const daysText = (xs: number[]) => (xs.length === 7 ? 'Semua hari' : xs.length === 0 ? '—' : WEEK.filter((d) => xs.includes(d)).map((d) => DAY_SHORT[d]).join(', '));
/** Hari yang TIDAK boleh Off (kebalikan dari "boleh Off") — lebih mudah dibaca bila hanya 1–3 hari */
const noOffDays = (offDays: number[]) => WEEK.filter((d) => !offDays.includes(d));
const offText = (offDays: number[]) =>
  offDays.length === 7 ? 'Semua hari' : offDays.length >= 4 ? `Semua hari, kecuali ${daysText(noOffDays(offDays))}` : `Hanya ${daysText(offDays)}`;

function DayToggles({ value, onChange, tone }: { value: number[]; onChange: (v: number[]) => void; tone: string }) {
  return (
    <div className="flex flex-wrap gap-1">
      {WEEK.map((d) => {
        const on = value.includes(d);
        return (
          <button
            key={d}
            type="button"
            onClick={() => onChange(on ? value.filter((x) => x !== d) : [...value, d])}
            className={cx('h-8 w-11 rounded-lg text-xs font-semibold ring-1 transition', on ? tone : 'bg-white text-slate-500 ring-slate-200 hover:ring-slate-300')}
          >
            {DAY_SHORT[d]}
          </button>
        );
      })}
    </div>
  );
}

/** Daftar pos penempatan (plotting). Urutan = prioritas: bila petugas kurang, pos paling bawah yang dikosongkan. */
function PostsEditor({ onSaved }: { onSaved: () => void }) {
  const { toast } = useFeedback();
  const { data, reload } = useLoad(() => api.get<PostsResponse>('/admin/roster/posts'));
  const [draft, setDraft] = useState<Post[] | null>(null);
  const [coordDraft, setCoordDraft] = useState<string | null | undefined>(undefined);
  const [coverDraft, setCoverDraft] = useState<boolean | null>(null);
  const [placeDraft, setPlaceDraft] = useState<Record<string, Placement> | null>(null);
  const [saving, setSaving] = useState(false);
  const list = draft ?? data?.posts ?? [];
  const coordPost = coordDraft !== undefined ? coordDraft : (data?.coordinatorPost ?? null);
  const gates = list.filter((p) => !p.lot && p.code);
  const cover = coverDraft ?? data?.coverCoordinatorOff ?? true;
  const places = placeDraft ?? data?.placements ?? {};
  const dirty = !!draft || coordDraft !== undefined || coverDraft !== null || !!placeDraft;
  const setPlace = (id: number, v: Placement) => setPlaceDraft({ ...places, [id]: v });
  const set = (i: number, patch: Partial<Post>) => setDraft(list.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  async function save() {
    setSaving(true);
    try {
      const empty = data?.shifts.find((s) => places[s.id]?.mode === 'POSTS' && !places[s.id].posts.some((c) => list.some((p) => p.code === c)));
      if (empty) return toast(`Pilih minimal satu pos khusus untuk ${empty.name}`, 'error');
      await api.put('/admin/roster/posts', {
        posts: list.map((p) => ({ ...p, capacity: p.lot ? 1 : (p.capacity ?? 1), trusted: !p.lot && !!p.trusted, closeAt: p.closeAt || null })),
        coordinatorPost: coordPost === '*' || (coordPost && gates.some((g) => g.code === coordPost)) ? coordPost : null,
        coverCoordinatorOff: cover,
        placements: places,
      });
      toast('Pos penempatan disimpan. Roster ke depan sudah dibagi ulang.');
      setDraft(null);
      setCoordDraft(undefined);
      setCoverDraft(null);
      setPlaceDraft(null);
      reload();
      onSaved();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card
      className="mt-4"
      title="Pos Penempatan (Plotting)"
      subtitle="Atur jumlah orang tiap pos pintu, pos yang hanya boleh diisi petugas terpilih (pintu masuk, memegang uang), dan jam tutupnya. Pos petugas terpilih diisi lebih dulu, lalu sesuai urutan daftar: bila petugas kurang, pos paling bawah dikosongkan. Kelebihan orang dan petugas Shift Siang ditempatkan di pos bertanda Area Parkiran (lot). Tidak ada Cadangan. Petugas perempuan hanya di pos pintu."
    >
      <div className="space-y-2">
        {list.map((p, i) => (
          <div key={i} className="rounded-xl p-2 ring-1 ring-slate-200">
          <div className="grid grid-cols-[4.5rem_1fr_1fr_auto_auto] items-center gap-2">
            <Input value={p.code} maxLength={6} onChange={(e) => set(i, { code: e.target.value.toUpperCase() })} placeholder="Kode" />
            <Input value={p.area} onChange={(e) => set(i, { area: e.target.value })} placeholder="Area, mis. Lobi Cendrawasih" />
            <Input value={p.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="Pos, mis. Pintu Keluar" />
            <label className="flex items-center gap-1 whitespace-nowrap text-xs text-slate-600" title="Area parkiran: bisa diisi banyak orang, bukan untuk petugas perempuan">
              <input type="checkbox" checked={!!p.lot} onChange={(e) => set(i, { lot: e.target.checked })} />
              Area parkiran
            </label>
            <Button variant="ghost" onClick={() => setDraft(list.filter((_, j) => j !== i))} disabled={list.length <= 1} title="Hapus pos">
              ✕
            </Button>
          </div>
          {!p.lot && (
            <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-600">
              <label className="flex items-center gap-1.5">
                Jumlah orang per shift
                <Select className="!w-20 !py-1 text-xs" value={p.capacity ?? 1} onChange={(e) => set(i, { capacity: Number(e.target.value) })}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="flex items-center gap-1.5" title="Daftar orangnya diatur di menu Petugas Khusus">
                <input type="checkbox" checked={!!p.trusted} onChange={(e) => set(i, { trusted: e.target.checked })} />
                Hanya petugas terpilih (uang & karcis)
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={!!p.closeAt} onChange={(e) => set(i, { closeAt: e.target.checked ? '22:00' : null })} />
                Tutup jam
                <Input type="time" className="!w-28 !py-1 text-xs" disabled={!p.closeAt} value={p.closeAt ?? ''} onChange={(e) => e.target.value && set(i, { closeAt: e.target.value })} />
              </label>
            </div>
          )}
          </div>
        ))}
      </div>
      <div className="mt-4 rounded-xl bg-slate-50 p-3">
        <Field
          label="Pos yang dijaga Koordinator di pagi hari (Shift 1)"
          hint={
            coordPost === '*'
              ? 'Koordinator ikut digilir bersama petugas Shift 1, jadi posnya berganti-ganti. Ia menjaganya sampai Shift 2 masuk. Pos yang boleh untuknya diatur di menu Petugas Khusus.'
              : 'Petugas Shift 1 tidak ditempatkan di pos ini; Koordinator menjaganya sampai Shift 2 masuk (boleh ditukar dengan petugas Shift Siang). Shift 2 tetap mengisinya.'
          }
        >
          <Select value={coordPost ?? ''} onChange={(e) => setCoordDraft(e.target.value || null)}>
            <option value="">Tidak ada — Koordinator tidak menjaga pos</option>
            <option value="*">Bergilir di semua pos (tidak tetap)</option>
            {gates.map((p) => (
              <option key={p.code} value={p.code}>
                Tetap di {p.code} — {p.area} {p.name}
              </option>
            ))}
          </Select>
        </Field>
        {coordPost && coordPost !== '*' && (
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={cover} onChange={(e) => setCoverDraft(e.target.checked)} />
            Saat Koordinator Off, pos ini diisi petugas Shift 1 (kalau tidak dicentang: kosong sampai Shift 2 masuk)
          </label>
        )}
      </div>
      <div className="mt-4 rounded-xl bg-slate-50 p-3">
        <p className="text-sm font-semibold">Penempatan tiap shift</p>
        <p className="mb-2 text-xs text-slate-500">Contoh: Shift Malam hanya menjaga pintu keluar Kasuari (KK), Shift Siang membantu area parkiran.</p>
        <div className="space-y-2">
          {(data?.shifts ?? []).map((s) => {
            const v = places[s.id] ?? { mode: 'GATES' as const, posts: [] };
            return (
              <div key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="w-44 font-medium">
                  {s.name} <span className="text-xs font-normal text-slate-500">{s.startTime}–{s.endTime}</span>
                </span>
                <Select className="!w-64" value={v.mode} onChange={(e) => setPlace(s.id, { mode: e.target.value as Placement['mode'], posts: v.posts })}>
                  <option value="GATES">Semua pos pintu, sisanya parkiran</option>
                  <option value="LOT">Area parkiran saja</option>
                  <option value="POSTS">Pos khusus…</option>
                </Select>
                {v.mode === 'POSTS' &&
                  gates.map((p) => (
                    <label key={p.code} className="flex items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={v.posts.includes(p.code)}
                        onChange={(e) => setPlace(s.id, { mode: 'POSTS', posts: e.target.checked ? [...v.posts, p.code] : v.posts.filter((c) => c !== p.code) })}
                      />
                      {p.code}
                    </label>
                  ))}
              </div>
            );
          })}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-between gap-2">
        <div className="flex gap-2">
          <Button variant="secondary" icon="plus" onClick={() => setDraft([...list, { code: '', area: list.at(-1)?.area ?? '', name: '' }])} disabled={list.length >= 10}>
            Tambah Pos
          </Button>
          {data && (
            <Button variant="ghost" onClick={() => setDraft(data.defaults)}>
              Kembalikan ke bawaan
            </Button>
          )}
        </div>
        <Button onClick={save} loading={saving} disabled={!dirty}>
          Simpan Pos
        </Button>
      </div>
    </Card>
  );
}

export default function RosterOtomatis() {
  const { toast, confirm } = useFeedback();
  const today = todayWIT();
  const { data, error, loading, reload } = useLoad(() => api.get<RulesResponse>('/admin/roster/rules'));
  const [editing, setEditing] = useState<Rule | null>(null);
  const [savingRule, setSavingRule] = useState(false);

  const nextMonday = mondayOf(today) === today ? today : addDays(mondayOf(today), 7);
  const [start, setStart] = useState(nextMonday);
  const [weeks, setWeeks] = useState(RECOMMENDED_WEEKS);
  const [shift1Pick, setShift1Count] = useState<number | null>(null);
  const [siangCount, setSiangCount] = useState(2);
  const [extraCounts, setExtraCounts] = useState<Record<number, number>>({});
  const [extraFrom, setExtraFrom] = useState(TICKET_START > today ? TICKET_START : '');
  const [engine, setEngine] = useState<'SOLVER' | 'LAMA'>('SOLVER');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [generating, setGenerating] = useState(false);
  const [applying, setApplying] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ from: string; to: string } | null>(null);

  useEffect(() => setPreview(null), [start, weeks, shift1Pick, siangCount, engine, extraCounts, extraFrom]);

  if (loading && !data) return <Loading />;
  if (!data) return <Alert>{error}</Alert>;
  // Tanpa Shift Siang, 2 orangnya dibagi: 1 menambah Shift 1, 1 menambah Shift 2 (sisanya otomatis Shift 2)
  const shift1Count = shift1Pick ?? (data.siangId ? 3 : 4);
  const shiftById = new Map(data.shifts.map((s) => [s.id, s]));
  const extras = data.shifts.filter((s) => data.extraIds.includes(s.id));
  // Bawaan: Shift Malam 1 orang per hari, shift buatan sendiri 0
  const extraCount = (s: { id: number; code: string }) => extraCounts[s.id] ?? (s.code === 'SHIFT_MALAM' ? 1 : 0);
  const shiftName = (id: number | null) => (id === null ? (data.siangId ? 'Digilir Shift 1 / Siang / 2' : 'Digilir Shift 1 / Shift 2') : (shiftById.get(id)?.name ?? '?'));

  async function saveRule() {
    if (!editing) return;
    setSavingRule(true);
    try {
      const { userId, fixedShiftId, offDays, noShift1Days, noShift2Days, noSiangDays, female, active, blockedShiftIds } = editing;
      await api.put(`/admin/roster/rules/${userId}`, { fixedShiftId, offDays, noShift1Days, noShift2Days, noSiangDays, female, active, blockedShiftIds });
      toast(`Aturan ${editing.fullName} disimpan`);
      setEditing(null);
      setPreview(null);
      reload();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setSavingRule(false);
    }
  }

  async function generate() {
    setGenerating(true);
    setGenError(null);
    try {
      setPreview(await api.post<Preview>('/admin/roster/generate', { start, weeks, shift1Count, siangCount: data!.siangId ? siangCount : 0, engine, extraCounts: Object.fromEntries(extras.map((s) => [s.id, extraCount(s)])), extraFrom: extraFrom || null }));
    } catch (e) {
      setGenError(errMsg(e));
    } finally {
      setGenerating(false);
    }
  }

  async function apply() {
    if (!preview || !data) return;
    const ok = await confirm({
      title: 'Simpan roster otomatis?',
      message: (
        <>
          Roster {fmtDate(preview.start, false)} – {fmtDate(preview.end, false)} untuk {preview.rows.length} orang akan disimpan.
          {preview.existingSchedules > 0 && (
            <>
              {' '}
              <b>{preview.existingSchedules} jadwal yang sudah ada di rentang ini akan ditimpa.</b>
            </>
          )}{' '}
          Setelah disimpan, Anda masih bisa mengubah sel tertentu di halaman Roster Shift.
        </>
      ),
      confirmLabel: 'Simpan ke Roster',
    });
    if (!ok) return;
    setApplying(true);
    try {
      const holidays = new Set(preview.holidays.map((h) => h.date));
      const entries = preview.rows.flatMap((r) =>
        preview.dates
          .map((date, i) => ({ date, v: r.cells[i] }))
          .filter(({ date, v }) => !holidays.has(date) && v !== null && date >= today)
          .map(({ date, v }) => ({ userId: r.userId, date, shiftId: typeof v === 'number' ? v : null, off: v === 'OFF' })),
      );
      await api.put('/admin/schedules', { entries });
      toast(`${entries.length} jadwal tersimpan ke Roster Shift`);
      setSaved({ from: preview.start, to: preview.end });
      setPreview(null);
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setApplying(false);
    }
  }

  const cellCls = (v: Cell) => (v === 'OFF' ? OFF_CLS : v === null ? EMPTY_CLS : '');
  const cellText = (v: Cell) => (v === 'OFF' ? 'Off' : v === data.shift1Id ? '1' : v === data.shift2Id ? '2' : v !== null && v === data.siangId ? 'Si' : v === null ? '·' : shiftById.get(v)?.code === 'SHIFT_PENUH' ? 'P' : shiftById.get(v) ? shiftShort(shiftById.get(v)!).slice(0, 3) : '?');

  return (
    <>
      <PageHeader
        title="Roster Otomatis"
        subtitle="Buat roster beberapa minggu sekaligus (disarankan 7 minggu). Shift dan hari Off dibagi rata sesuai aturan tiap karyawan."
        actions={
          <>
            <Link to="/app/petugas-khusus">
              <Button variant="secondary" icon="userCheck">
                Petugas Khusus
              </Button>
            </Link>
            <Link to="/app/roster">
              <Button variant="secondary" icon="calendar">
                Buka Roster Shift
              </Button>
            </Link>
          </>
        }
      />

      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          className="xl:col-span-3"
          title="1. Aturan Karyawan"
          subtitle="Disimpan permanen dan dipakai untuk setiap periode berikutnya. Klik Ubah untuk mengatur."
        >
          <Table>
            <thead>
              <tr>
                <Th>Karyawan</Th>
                <Th>Shift</Th>
                <Th>Boleh Off</Th>
                <Th>Batasan</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {data.rules.map((r) => (
                <tr key={r.userId} className={r.active ? '' : 'opacity-50'}>
                  <Td>
                    <div className="font-medium">{r.fullName}</div>
                    <div className="text-xs text-slate-400">
                      {r.role === 'KOORDINATOR' ? 'Koordinator' : r.nik}
                      {!r.active && ' · tidak ikut roster otomatis'}
                    </div>
                    {!r.saved && <Badge className="mt-1 bg-amber-100 text-amber-800">Aturan bawaan (belum diatur)</Badge>}
                  </Td>
                  <Td className="text-sm">{shiftName(r.fixedShiftId)}</Td>
                  <Td className="text-sm">
                    {offText(r.offDays)}
                    {r.offDays.length >= 4 && r.offDays.length < 7 && <div className="text-xs font-medium text-rose-700">Tidak boleh Off: {daysText(noOffDays(r.offDays))}</div>}
                  </Td>
                  <Td className="text-xs">
                    {r.allowedPosts.length > 0 && <div className="font-medium text-brand-700">Hanya pos {r.allowedPosts.join(' / ')}</div>}
                    {r.gateTrusted && <div className="font-medium text-emerald-700">Boleh pintu masuk</div>}
                    {r.fixedShiftId === null && r.blockedShiftIds.some((id) => data.extraIds.includes(id)) && (
                      <div className="text-slate-600">Tidak {r.blockedShiftIds.filter((id) => data.extraIds.includes(id)).map((id) => shiftById.get(id)?.name).join(', ')}</div>
                    )}
                    {r.female && <div className="font-medium text-pink-700">Perempuan: pos pintu saja, tanpa Shift Siang</div>}
                    {r.noShift1Days.length > 0 && <div className="text-sky-700">Tidak Shift 1: {daysText(r.noShift1Days)}</div>}
                    {r.noShift2Days.length > 0 && <div className="text-violet-700">Tidak Shift 2: {daysText(r.noShift2Days)}</div>}
                    {!r.female && r.noSiangDays.length > 0 && <div className="text-teal-700">Tidak Shift Siang: {daysText(r.noSiangDays)}</div>}
                    {r.noShift1Days.length + r.noShift2Days.length + r.noSiangDays.length === 0 && !r.female && !r.gateTrusted && r.allowedPosts.length === 0 && <span className="text-slate-400">—</span>}
                  </Td>
                  <Td>
                    <Button variant="ghost" onClick={() => setEditing({ ...r })}>
                      Ubah
                    </Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>

        <Card className="xl:col-span-2" title="2. Buat Roster" subtitle="Hasilnya berupa pratinjau dulu, belum tersimpan.">
          <div className="space-y-4">
            <Field label="Mulai tanggal" hint="Disarankan hari Senin supaya hitungan per minggu rapi">
              <input
                type="date"
                min={today}
                value={start}
                onChange={(e) => setStart(e.target.value)}
                className="block w-full rounded-lg border-slate-300 text-sm shadow-sm focus:border-brand-500 focus:ring-brand-500"
              />
            </Field>
            <Field label="Lama periode" hint="7 minggu: setiap orang Off bergilir di semua hari Senin–Minggu dan pembagian shift paling rata">
              <Select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>
                {Array.from({ length: 11 }, (_, i) => i + 3).map((w) => (
                  <option key={w} value={w}>
                    {w} minggu{w === RECOMMENDED_WEEKS ? ' — disarankan (paling rata)' : ''}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Mesin penyusun" hint="Mesin baru menjamin semua aturan wajib, termasuk tidak ada pulang malam lalu besok masuk pagi. Pilih Lama untuk membandingkan">
              <Select value={engine} onChange={(e) => setEngine(e.target.value as 'SOLVER' | 'LAMA')}>
                <option value="SOLVER">Baru (OR-Tools) — disarankan</option>
                <option value="LAMA">Lama (hari demi hari)</option>
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Petugas Shift 1 per hari" hint="Di luar Koordinator">
                <Select value={shift1Count} onChange={(e) => setShift1Count(Number(e.target.value))}>
                  {[2, 3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n} orang
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Shift Siang per hari" hint={data.siangId ? '14.00–21.00, khusus pria' : 'Nyalakan lagi di Pengaturan Shift'}>
                <Select value={data.siangId ? siangCount : 0} disabled={!data.siangId} onChange={(e) => setSiangCount(Number(e.target.value))}>
                  {[0, 1, 2, 3, 4].map((n) => (
                    <option key={n} value={n}>
                      {n === 0 ? (data.siangId ? 'Tanpa Shift Siang' : 'Dimatikan') : `${n} orang`}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            {extras.length > 0 && (
              <div className="space-y-2 rounded-xl bg-slate-50 p-3">
                <p className="text-sm font-semibold">Shift khusus</p>
                {extras.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="flex items-center gap-2">
                      <span className="flex h-6 w-14 items-center justify-center rounded text-[10px] font-extrabold" style={shiftStyle(s)}>
                        {shiftShort(s)}
                      </span>
                      {s.startTime}–{s.endTime}
                    </span>
                    <Select className="!w-28" value={extraCount(s)} onChange={(e) => setExtraCounts({ ...extraCounts, [s.id]: Number(e.target.value) })}>
                      {[0, 1, 2, 3, 4, 5].map((n) => (
                        <option key={n} value={n}>
                          {n} orang
                        </option>
                      ))}
                    </Select>
                  </div>
                ))}
                <Field label="Shift khusus mulai tanggal" hint="Sebelum tanggal ini tidak dijadwalkan. Kosongkan bila berlaku sejak awal periode. Bila orangnya tetap, atur di Aturan Karyawan (Selalu Shift Malam); saat ia Off, sistem memilih penggantinya.">
                  <Input type="date" value={extraFrom} onChange={(e) => setExtraFrom(e.target.value)} />
                </Field>
              </div>
            )}
            <p className="text-xs text-slate-500">
              Periode: {fmtDate(start, false)} – {fmtDate(addDays(start, weeks * 7 - 1), false)} · 1 hari Off per orang per minggu · sisanya
              Shift 2 · Hari libur nasional dilewati.
            </p>
            {genError && <Alert>{genError}</Alert>}
            <Button className="w-full" onClick={generate} loading={generating}>
              Buat Pratinjau Roster
            </Button>
          </div>
        </Card>
      </div>

      {saved && !preview && (
        <Card
          className="mt-4"
          title="Roster tersimpan — siap dibagikan"
          subtitle={`${fmtDate(saved.from, false)} – ${fmtDate(saved.to, false)}. Unduh lalu kirim ke grup WhatsApp. Aturan internal karyawan tidak ikut dicetak.`}
          actions={<RosterDownloadButtons from={saved.from} to={saved.to} />}
        >
          <p className="text-sm text-slate-600">
            File berisi satu halaman per minggu (jadwal, jumlah orang per hari, dan keterangan semua simbol) serta rekap Shift 1, Shift 2, Shift Penuh, dan
            hari Off tiap karyawan. Jadwal juga bisa diunduh kapan saja dari halaman Roster Shift.
          </p>
        </Card>
      )}

      {preview && (
        <>
          <Card
            className="mt-4"
            title="3. Pratinjau Roster"
            subtitle={`${fmtDate(preview.start, false)} – ${fmtDate(preview.end, false)} · 1 = Shift 1, ${data.siangId ? 'Si = Shift Siang, ' : ''}2 = Shift 2, P = Shift Penuh, ${extras.map((s) => `${shiftShort(s).slice(0, 3)} = ${s.name}, `).join('')}Off = libur pribadi`}
            actions={
              <div className="flex gap-2">
                <Button variant="secondary" onClick={generate} loading={generating}>
                  Buat Ulang
                </Button>
                <Button variant="success" icon="check" onClick={apply} loading={applying}>
                  Simpan ke Roster
                </Button>
              </div>
            }
          >
            <div className="mb-3">
              <Alert kind={preview.engine.note ? 'error' : 'info'}>
                {preview.engine.used === 'SOLVER' ? (
                  <>
                    Disusun dengan <b>mesin baru (OR-Tools)</b>
                    {preview.engine.wallTime !== null && ` dalam ${preview.engine.wallTime} detik`}
                    {preview.engine.status === 'OPTIMAL' ? ' · hasil paling rata' : ''}. Tidak ada petugas yang pulang malam lalu besok masuk pagi, kecuali
                    pada hari yang diwajibkan aturannya sendiri (mis. kuliah).
                  </>
                ) : (
                  <>
                    Disusun dengan <b>mesin lama</b>. {preview.engine.note ?? 'Pulang malam lalu masuk pagi hanya dihindari, belum dilarang — cek kolom terakhir tabel pemerataan.'}
                  </>
                )}
              </Alert>
            </div>
            <div className="mb-3">
              <Alert kind="success">
                Semua aturan karyawan terpenuhi (sudah dicek sistem per tanggal):
                <ul className="mt-1 list-disc pl-4">
                  {data.rules
                    .filter((r) => r.active && (r.fixedShiftId !== null || r.offDays.length < 7 || r.noShift1Days.length || r.noShift2Days.length || r.noSiangDays.length || r.female))
                    .map((r) => (
                      <li key={r.userId}>
                        <b>{r.fullName}</b>:{' '}
                        {[
                          r.fixedShiftId !== null && `selalu ${shiftName(r.fixedShiftId)}`,
                          r.offDays.length < 7 && (r.offDays.length >= 4 ? `tidak boleh Off ${daysText(noOffDays(r.offDays))}` : `Off hanya ${daysText(r.offDays)}`),
                          r.noShift1Days.length > 0 && `${daysText(r.noShift1Days)} tidak Shift 1`,
                          r.noShift2Days.length > 0 && `${daysText(r.noShift2Days)} tidak Shift 2`,
                          r.female && 'perempuan: tidak Shift Siang, tidak di area parkiran',
                          !r.female && r.noSiangDays.length > 0 && `${daysText(r.noSiangDays)} tidak Shift Siang`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </li>
                    ))}
                </ul>
              </Alert>
            </div>
            {preview.warnings.length > 0 && (
              <div className="mb-3">
                <Alert kind="info">
                  <ul className="list-disc pl-4">
                    {preview.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </Alert>
              </div>
            )}
            <div className="-mx-4 overflow-x-auto sm:mx-0">
              <table className="text-xs">
                <thead>
                  <tr>
                    <th className="sticky left-0 z-10 bg-white px-2 py-1 text-left font-semibold text-slate-500">Karyawan</th>
                    {preview.dates.map((d) => {
                      const sd = shortDay(d);
                      const monday = new Date(`${d}T00:00:00Z`).getUTCDay() === 1;
                      return (
                        <th key={d} className={cx('px-0.5 py-1 text-center font-medium', sd.weekend ? 'text-rose-500' : 'text-slate-500', monday && 'border-l border-slate-200')}>
                          <div>{sd.day.slice(0, 2)}</div>
                          <div className="text-sm">{sd.num}</div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.userId}>
                      <td className="sticky left-0 z-10 whitespace-nowrap bg-white px-2 py-0.5 font-medium">{r.fullName}</td>
                      {r.cells.map((v, i) => {
                        const post = r.posts[i];
                        const monday = new Date(`${preview.dates[i]}T00:00:00Z`).getUTCDay() === 1;
                        return (
                          <td key={i} className={cx('p-0.5', monday && 'border-l border-slate-200')}>
                            <div style={v === 'OFF' ? OFF_STYLE : typeof v === 'number' ? shiftStyle(shiftById.get(v)) : undefined} className={cx('flex h-9 w-8 flex-col items-center justify-center rounded font-extrabold leading-none', cellCls(v))}>
                              {cellText(v)}
                              {post && <span className="mt-0.5 text-[9px] font-medium opacity-75">{post}</span>}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  <tr className="border-t border-slate-200 text-slate-500">
                    <td className="sticky left-0 bg-white px-2 py-1">Jumlah Shift 1{data.siangId && ' / Siang'} / Shift 2{extras.map((s) => ` / ${s.name}`).join('')}</td>
                    {preview.daily.map((d) => (
                      <td key={d.date} className="p-0.5 text-center text-[10px] leading-tight">
                        {[d.shift1, ...(data.siangId ? [d.siang] : []), d.shift2, ...extras.map((s) => d.extra[s.id] ?? 0)].join('/')}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </Card>

          {preview.posts.length > 0 && (
            <Card
              className="mt-4"
              title="Pemerataan Penempatan (Plotting)"
              subtitle="Berapa hari tiap petugas di setiap pos. Digilir otomatis: tidak di pos yang sama dua hari berturut-turut. Koordinator tidak diplot."
            >
              <Table>
                <thead>
                  <tr>
                    <Th>Petugas</Th>
                    {[...preview.posts, ...(preview.rows.some((r) => r.posts.includes('CAD')) ? [{ code: 'CAD', area: '', name: 'Cadangan' }] : [])].map((p) => (
                      <Th key={p.code} className="text-center">
                        <div>{p.code}</div>
                        <div className="text-[10px] font-normal normal-case">{p.name}</div>
                      </Th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {preview.rows
                    .filter((r) => r.posts.some(Boolean))
                    .map((r) => (
                      <tr key={r.userId}>
                        <Td className="font-medium">{r.fullName}</Td>
                        {[...preview.posts.map((p) => p.code), ...(preview.rows.some((x) => x.posts.includes('CAD')) ? ['CAD'] : [])].map((code) => (
                          <Td key={code} className="text-center">
                            {r.posts.filter((x) => x === code).length || '—'}
                          </Td>
                        ))}
                      </tr>
                    ))}
                </tbody>
              </Table>
              <p className="mt-2 text-xs text-slate-500">
                {preview.posts.map((p) => `${p.code} = ${p.area} — ${p.name}${p.lot ? ' (area parkiran)' : ''}`).join(' · ')}
              </p>
            </Card>
          )}

          <Card className="mt-4" title="Pemerataan per Karyawan" subtitle="Cek apakah pembagian sudah adil sebelum disimpan">
            <Table>
              <thead>
                <tr>
                  <Th>Karyawan</Th>
                  <Th className="text-center">Shift 1</Th>
                  {data.siangId && <Th className="text-center">Shift Siang</Th>}
                  <Th className="text-center">Shift 2</Th>
                  {extras.map((x) => (
                    <Th key={x.id} className="text-center">
                      {x.name}
                    </Th>
                  ))}
                  <Th className="text-center">Shift tetap</Th>
                  <Th className="text-center">Off</Th>
                  <Th className="text-center">Off Sabtu/Minggu</Th>
                  <Th>Hari Off</Th>
                  <Th className="text-center">Off bareng orang yang sama</Th>
                  <Th className="text-center">Pulang malam → masuk pagi</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {preview.stats.map((s) => (
                  <tr key={s.userId}>
                    <Td className="font-medium">{s.name}</Td>
                    <Td className="text-center">{s.shift1 || '—'}</Td>
                    {data.siangId && <Td className="text-center">{s.siang || '—'}</Td>}
                    <Td className="text-center">{s.shift2 || '—'}</Td>
                    {extras.map((x) => (
                      <Td key={x.id} className="text-center">
                        {s.extra[x.id] || '—'}
                      </Td>
                    ))}
                    <Td className="text-center">{s.fixed || '—'}</Td>
                    <Td className="text-center">{s.off}</Td>
                    <Td className="text-center">{s.weekendOff}</Td>
                    <Td className="whitespace-nowrap text-xs">
                      {WEEK.filter((d) => s.offByWeekday[d]).map((d) => (
                        <span key={d} className={cx('mr-1', s.offByWeekday[d] > 1 && 'font-semibold text-amber-700')}>
                          {DAY_SHORT[d]}
                          {s.offByWeekday[d] > 1 && `×${s.offByWeekday[d]}`}
                        </span>
                      ))}
                    </Td>
                    <Td className="text-center">{s.maxSameMate > 0 ? `maks ${s.maxSameMate}×` : '—'}</Td>
                    <Td className="text-center">{s.shortRest > 0 ? <Badge className="bg-amber-100 text-amber-800">{s.shortRest}×</Badge> : '—'}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        </>
      )}

      <PostsEditor onSaved={() => setPreview(null)} />

      <Modal open={!!editing} title={editing ? `Aturan: ${editing.fullName}` : ''} onClose={() => setEditing(null)}>
        {editing && (
          <div className="space-y-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={editing.active} onChange={(e) => setEditing({ ...editing, active: e.target.checked })} />
              Ikut dibuatkan roster otomatis
            </label>
            <Field label="Shift">
              <Select
                value={editing.fixedShiftId ?? ''}
                onChange={(e) => setEditing({ ...editing, fixedShiftId: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">{data.siangId ? 'Digilir Shift 1 / Shift Siang / Shift 2 (bergantian)' : 'Digilir Shift 1 / Shift 2 (bergantian)'}</option>
                {data.shifts.filter((s) => s.active || s.id === editing.fixedShiftId).map((s) => (
                  <option key={s.id} value={s.id}>
                    Selalu {s.name} ({s.startTime}–{s.endTime})
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Hari yang boleh jadi hari Off"
              hint={`Menyala = boleh Off. Matikan hari yang TIDAK boleh Off (mis. Putri: Minggu). Nyalakan satu hari saja bila Off-nya selalu tetap (mis. Koordinator: Senin).${
                editing.offDays.length > 0 && editing.offDays.length < 7 ? ` Sekarang: ${offText(editing.offDays)}.` : ''
              }`}
            >
              <DayToggles value={editing.offDays} onChange={(v) => setEditing({ ...editing, offDays: v })} tone="bg-slate-600 text-white ring-slate-600" />
            </Field>
            {editing.fixedShiftId === null && (
              <>
                <Field label="Tidak bisa Shift 1 (pagi) pada hari" hint="Contoh: ibadah Minggu pagi">
                  <DayToggles value={editing.noShift1Days} onChange={(v) => setEditing({ ...editing, noShift1Days: v })} tone="bg-sky-600 text-white ring-sky-600" />
                </Field>
                <Field label="Tidak bisa Shift 2 (sore–malam) pada hari" hint="Contoh: kuliah malam Senin, Selasa, Rabu, Jumat">
                  <DayToggles value={editing.noShift2Days} onChange={(v) => setEditing({ ...editing, noShift2Days: v })} tone="bg-violet-600 text-white ring-violet-600" />
                </Field>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5" checked={editing.female} onChange={(e) => setEditing({ ...editing, female: e.target.checked })} />
                  <span>
                    Petugas perempuan
                    <span className="block text-xs text-slate-500">Tidak pernah Shift Siang dan hanya ditempatkan di pos pintu (tidak di area parkiran).</span>
                  </span>
                </label>
                {data.siangId && !editing.female && (
                  <Field label="Tidak bisa Shift Siang (14.00–21.00) pada hari" hint="Contoh: kuliah malam Senin, Selasa, Rabu, Jumat">
                    <DayToggles value={editing.noSiangDays} onChange={(v) => setEditing({ ...editing, noSiangDays: v })} tone="bg-teal-600 text-white ring-teal-600" />
                  </Field>
                )}
                {extras.length > 0 && (
                  <Field label="Shift khusus yang boleh" hint="Hilangkan centang bila orang ini tidak boleh mendapat giliran di shift itu">
                    <div className="flex flex-wrap gap-4 text-sm">
                      {extras.map((s) => (
                        <label key={s.id} className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={!editing.blockedShiftIds.includes(s.id)}
                            onChange={(e) => setEditing({ ...editing, blockedShiftIds: e.target.checked ? editing.blockedShiftIds.filter((x) => x !== s.id) : [...editing.blockedShiftIds, s.id] })}
                          />
                          {s.name} ({s.startTime}–{s.endTime})
                        </label>
                      ))}
                    </div>
                  </Field>
                )}
              </>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setEditing(null)}>
                Batal
              </Button>
              <Button onClick={saveRule} loading={savingRule}>
                Simpan Aturan
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
