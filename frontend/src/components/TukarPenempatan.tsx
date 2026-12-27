import { useState } from 'react';
import { api, ApiError, errMsg, Role, Shift } from '../lib/api';
import { EMPTY_CLS, fmtDate, OFF_CLS, OFF_STYLE, shiftShort, shiftStyle } from '../lib/format';
import { useFeedback } from './feedback';
import { Alert, Button, cx, Field, Modal, Select } from './ui';

interface Props {
  open: boolean;
  onClose: () => void;
  onDone: (text: string) => void;
  /** Tanggal yang bisa dipilih (minggu yang sedang dibuka, mulai hari ini) */
  dates: string[];
  employees: { id: number; fullName: string; role: Role }[];
  schedules: { userId: number; date: string; shiftId: number | null; post: string | null; postLocked: boolean }[];
  posts: { code: string; area: string; name: string }[];
  shifts: Shift[];
}
type Spot = { shiftId: number | null; post: string | null };
const AUTO = '*';

/** Tukar pos / shift dua petugas, atau pindahkan satu petugas ke pos lain, tanpa menyusun roster baru. */
export function TukarPenempatan(props: Props) {
  // Isian selalu mulai kosong setiap kali dibuka
  return props.open ? <Form {...props} /> : null;
}

function Form({ onClose, onDone, dates, employees, schedules, posts, shifts }: Props) {
  const { confirm } = useFeedback();
  const [mode, setMode] = useState<'SWAP' | 'MOVE'>('SWAP');
  const [date, setDate] = useState(dates[0]);
  const [aId, setA] = useState(0);
  const [bId, setB] = useState(0);
  const [post, setPost] = useState('');
  const [autoPost, setAutoPost] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const shiftOf = (id: number | null) => shifts.find((s) => s.id === id);
  const rowOf = (id: number) => schedules.find((s) => s.userId === id && s.date === date);
  const label = (s: Spot) => (s.shiftId === null ? 'Off' : `${shiftOf(s.shiftId)?.name ?? '?'}${s.post ? ` · ${s.post}` : ''}`);
  const people = employees
    .filter((e) => rowOf(e.id))
    .sort((x, y) => (shiftOf(rowOf(x.id)!.shiftId)?.startTime ?? '99').localeCompare(shiftOf(rowOf(y.id)!.shiftId)?.startTime ?? '99') || x.fullName.localeCompare(y.fullName));
  const a = rowOf(aId);
  const b = rowOf(bId);
  // Koordinator di Shift Penuh berjaga bersama petugas Shift 1, jadi hanya posnya yang bertukar
  const group = (r: { userId: number; shiftId: number | null }) =>
    employees.find((e) => e.id === r.userId)?.role === 'KOORDINATOR' && shiftOf(r.shiftId)?.code === 'SHIFT_PENUH' ? shifts.find((s) => s.code === 'SHIFT_1')?.id : r.shiftId;
  const postOnly = !!a && !!b && group(a) === group(b);

  const reshuffle = mode === 'SWAP' && autoPost && !postOnly;

  const result: { id: number; before: Spot; after: Spot }[] =
    mode === 'SWAP'
      ? a && b
        ? [
            { id: aId, before: a, after: { shiftId: postOnly ? a.shiftId : b.shiftId, post: reshuffle ? null : b.post } },
            { id: bId, before: b, after: { shiftId: postOnly ? b.shiftId : a.shiftId, post: reshuffle ? null : a.post } },
          ]
        : []
      : a && post && post !== AUTO
        ? [{ id: aId, before: a, after: { shiftId: a.shiftId, post } }]
        : [];
  const ready = mode === 'SWAP' ? !!a && !!b : !!a && !!post;

  async function save(force = false): Promise<void> {
    setSaving(true);
    setError('');
    try {
      const r = await api.post<{ results: { fullName: string; shift: string; post: string | null }[] }>('/admin/schedules/swap', {
        date,
        userId: aId,
        ...(mode === 'SWAP' ? { withUserId: bId, autoPost: reshuffle } : { post: post === AUTO ? null : post }),
        force,
      });
      onDone(`Penempatan ${fmtDate(date)} disimpan: ${r.results.map((x) => `${x.fullName} → ${x.shift}${x.post ? ` ${x.post}` : ''}`).join(', ')}`);
    } catch (e) {
      const warnings = e instanceof ApiError ? (e.details?.clashes as string[] | undefined) : undefined;
      if (!warnings?.length) return setError(errMsg(e));
      const ok = await confirm({
        title: 'Periksa dulu',
        message: (
          <>
            <ul className="mb-2 max-h-48 list-disc overflow-y-auto pl-4">
              {warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            Tetap simpan? Keputusan ini tercatat di Riwayat perubahan.
          </>
        ),
        confirmLabel: 'Tetap Simpan',
        danger: true,
      });
      if (ok) return save(true);
    } finally {
      setSaving(false);
    }
  }

  const chip = (s: Spot) => {
    const shift = shiftOf(s.shiftId);
    return (
      <span className={cx('flex h-11 w-16 shrink-0 flex-col items-center justify-center rounded-md text-xs font-extrabold leading-none', s.shiftId === null ? OFF_CLS : !shift && EMPTY_CLS)} style={s.shiftId === null ? OFF_STYLE : shift ? shiftStyle(shift) : undefined}>
        {s.shiftId === null ? 'OFF' : shift ? shiftShort(shift) : '?'}
        {s.post && <span className="mt-1 text-[10px] font-semibold opacity-80">{s.post}</span>}
      </span>
    );
  };
  const picker = (value: number, onChange: (id: number) => void, not: number, working: boolean) => (
    <Select value={value || ''} onChange={(e) => onChange(Number(e.target.value))}>
      <option value="">Pilih petugas…</option>
      {people
        .filter((e) => e.id !== not && (!working || rowOf(e.id)!.shiftId !== null))
        .map((e) => (
          <option key={e.id} value={e.id}>
            {e.fullName} — {label(rowOf(e.id)!)}
          </option>
        ))}
    </Select>
  );

  return (
    <Modal open title="Tukar Penempatan" onClose={onClose}>
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
          {(['SWAP', 'MOVE'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => {
                setMode(m);
                setError('');
              }}
              className={cx('rounded-lg px-2 py-2 text-sm font-semibold', mode === m ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500')}
            >
              {m === 'SWAP' ? 'Tukar 2 petugas' : 'Pindah pos 1 petugas'}
            </button>
          ))}
        </div>
        <Field label="Tanggal">
          <Select
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setError('');
            }}
          >
            {dates.map((d) => (
              <option key={d} value={d}>
                {fmtDate(d)}
              </option>
            ))}
          </Select>
        </Field>
        {people.length === 0 && <Alert kind="info">Belum ada jadwal tersimpan di tanggal ini.</Alert>}
        <Field label={mode === 'SWAP' ? 'Petugas pertama' : 'Petugas'}>{picker(aId, setA, mode === 'SWAP' ? bId : 0, mode === 'MOVE')}</Field>
        {mode === 'SWAP' ? (
          <Field label="Ditukar dengan">{picker(bId, setB, aId, false)}</Field>
        ) : (
          <Field label="Pos tujuan" hint="Shiftnya tetap, hanya posnya yang berubah.">
            <Select value={post} onChange={(e) => setPost(e.target.value)}>
              <option value="">Pilih pos…</option>
              {posts
                .filter((p) => p.code !== a?.post)
                .map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.code} — {p.area} {p.name}
                  </option>
                ))}
              {a?.postLocked && <option value={AUTO}>Kembalikan ke giliran otomatis</option>}
            </Select>
          </Field>
        )}
        {mode === 'SWAP' && a && b && !postOnly && (
          <Field label="Pos setelah shift ditukar" hint={autoPost ? 'Pos petugas lain di tanggal ini bisa ikut berubah. CM dan KM diisi petugas pintu masuk lebih dulu.' : 'Masing-masing mengambil pos temannya; petugas lain tidak berubah.'}>
            <Select value={autoPost ? '1' : ''} onChange={(e) => setAutoPost(!!e.target.value)}>
              <option value="">Ikut bertukar</option>
              <option value="1">Bagi ulang pos hari itu otomatis</option>
            </Select>
          </Field>
        )}
        {result.length > 0 && (
          <div className="rounded-xl bg-slate-50 p-3">
            <p className="mb-2 text-xs font-semibold text-slate-600">{mode === 'MOVE' || postOnly ? 'Hanya pos yang berubah' : reshuffle ? 'Shift bertukar, pos dibagi ulang otomatis' : 'Shift dan pos ikut bertukar'}</p>
            <div className="space-y-2">
              {result.map((r) => (
                <div key={r.id} className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate font-medium">{employees.find((e) => e.id === r.id)?.fullName}</span>
                  {chip(r.before)}
                  <span aria-label="menjadi">→</span>
                  {chip(r.after)}
                </div>
              ))}
            </div>
          </div>
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Batal
          </Button>
          <Button onClick={() => save()} loading={saving} disabled={!ready}>
            Simpan
          </Button>
        </div>
      </div>
    </Modal>
  );
}
