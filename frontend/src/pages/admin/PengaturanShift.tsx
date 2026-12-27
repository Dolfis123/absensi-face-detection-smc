import { useEffect, useState } from 'react';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { MatikanSiang } from '../../components/MatikanSiang';
import { Icon } from '../../components/icons';
import { Alert, Avatar, Button, Card, cx, Empty, Field, Input, Loading, Modal, PageHeader } from '../../components/ui';
import { api, BreakConfig, errMsg, Shift, SlotType } from '../../lib/api';
import { shiftColor, shiftShort, shiftSpan, shiftStyle, SLOT_LABEL } from '../../lib/format';

interface SlotDraft {
  type: SlotType;
  windowStart: string;
  windowEnd: string;
}
interface ShiftDraft {
  startTime: string;
  endTime: string;
  slots: SlotDraft[];
  break: BreakConfig;
  /** null = ikuti toleransi umum */
  lateToleranceMin: number | null;
  /** Tampilan di jadwal */
  name: string;
  shortLabel: string;
  color: string;
  active: boolean;
}

const DEFAULT_BREAK: BreakConfig = { enabled: false, windowStart: '12:00', windowEnd: '14:00', maxMinutes: 60, toleranceMinutes: 15 };
interface ChangeLog {
  id: number;
  target: string;
  before: { minutes?: number } & Partial<ShiftDraft>;
  after: { minutes?: number; roster?: string[]; notes?: string[] } & Partial<ShiftDraft>;
  createdAt: string;
  actor?: { fullName: string };
}
interface SettingsResponse {
  shifts: Shift[];
  lateToleranceMinutes: number;
  logs: ChangeLog[];
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const toDraft = (s: Shift): ShiftDraft => ({
  startTime: s.startTime,
  endTime: s.endTime,
  slots: s.slots.map(({ type, windowStart, windowEnd }) => ({ type, windowStart, windowEnd })),
  break: s.breakConfig
    ? {
        enabled: s.breakConfig.enabled,
        windowStart: s.breakConfig.windowStart,
        windowEnd: s.breakConfig.windowEnd,
        maxMinutes: s.breakConfig.maxMinutes,
        toleranceMinutes: s.breakConfig.toleranceMinutes,
      }
    : DEFAULT_BREAK,
  lateToleranceMin: s.lateToleranceMin ?? null,
  name: s.name,
  shortLabel: s.shortLabel ?? shiftShort(s),
  color: shiftColor(s),
  active: s.active !== false,
});
const hhmmOf = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const fmtMinutes = (m: number) => (m % 60 === 0 && m ? `${m / 60} jam` : `${m} menit`);

/** Pratinjau jam kerja, jendela absen, dan zona terlambat pada garis waktu. */
function Timeline({ draft, tolerance }: { draft: ShiftDraft; tolerance: number }) {
  const b = draft.break.enabled ? draft.break : null;
  const breakReturnBy = b ? toMin(b.windowEnd) + b.maxMinutes + b.toleranceMinutes : 0;
  // Shift yang melewati tengah malam: jam selesai & Absen Pulang digambar di hari berikutnya (≥ 24:00)
  const span = shiftSpan(draft);
  const win = (s: SlotDraft) => {
    const start = toMin(s.windowStart) + (s.type === 'PULANG' && span.end >= 1440 && toMin(s.windowStart) < span.start ? 1440 : 0);
    let end = toMin(s.windowEnd);
    while (end < start) end += 1440;
    return { start, end };
  };
  const points = [
    span.start,
    span.end,
    ...draft.slots.flatMap((s) => [win(s).start, win(s).end]),
    ...(b ? [toMin(b.windowStart), breakReturnBy] : []),
  ];
  const lo = Math.max(0, Math.floor(Math.min(...points) / 60) * 60 - 60);
  const masuk = draft.slots.find((s) => s.type === 'MASUK');
  const hi = Math.min(span.end >= 1440 ? 48 * 60 : 24 * 60, Math.ceil(Math.max(...points, masuk ? toMin(masuk.windowEnd) + tolerance : 0) / 60) * 60 + 60);
  const pct = (m: number) => `${((m - lo) / (hi - lo)) * 100}%`;
  const width = (a: number, b: number) => `${(Math.max(0, b - a) / (hi - lo)) * 100}%`;
  const ticks: number[] = [];
  for (let t = lo; t <= hi; t += hi - lo > 12 * 60 ? 120 : 60) ticks.push(t);

  return (
    <div>
      <div className="relative h-16 rounded-xl bg-slate-50 ring-1 ring-slate-200">
        <div
          className="absolute top-2 h-3 rounded-full bg-brand-200"
          style={{ left: pct(span.start), width: width(span.start, span.end) }}
          title={`Jam kerja ${draft.startTime}–${draft.endTime}`}
        />
        {draft.slots.map((s) => (
          <div key={s.type}>
            <div
              className="absolute top-7 h-6 rounded-md bg-emerald-500"
              style={{ left: pct(win(s).start), width: width(win(s).start, win(s).end), minWidth: 4 }}
              title={`Absen ${SLOT_LABEL[s.type]} ${s.windowStart}–${s.windowEnd}`}
            />
            {s.type === 'MASUK' && tolerance > 0 && (
              <div
                className="absolute top-7 h-6 rounded-md bg-amber-400/80 [background-image:repeating-linear-gradient(45deg,transparent,transparent_4px,rgba(255,255,255,.35)_4px,rgba(255,255,255,.35)_8px)]"
                style={{ left: pct(toMin(s.windowEnd)), width: width(toMin(s.windowEnd), toMin(s.windowEnd) + tolerance) }}
                title={`Masih diterima sebagai Terlambat sampai ${tolerance} menit`}
              />
            )}
          </div>
        ))}
        {b && (
          <>
            <div
              className="absolute top-7 h-6 rounded-md bg-violet-500"
              style={{ left: pct(toMin(b.windowStart)), width: width(toMin(b.windowStart), toMin(b.windowEnd)) }}
              title={`Mulai istirahat ${b.windowStart}–${b.windowEnd}`}
            />
            <div
              className="absolute top-7 h-6 rounded-md bg-violet-300/80"
              style={{ left: pct(toMin(b.windowEnd)), width: width(toMin(b.windowEnd), breakReturnBy) }}
              title={`Batas terakhir selesai istirahat ${hhmmOf(breakReturnBy)}`}
            />
          </>
        )}
      </div>
      <div className="relative mt-1 h-4 text-[10px] text-slate-400">
        {ticks.map((t) => (
          <span key={t} className="absolute -translate-x-1/2" style={{ left: pct(t) }}>
            {String(Math.floor(t / 60) % 24).padStart(2, '0')}:00
          </span>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-full bg-brand-200" />Jam kerja</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-4 rounded bg-emerald-500" />Jendela absen (tepat waktu)</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-4 rounded bg-amber-400" />Masih diterima sebagai Terlambat</span>
        {b && (
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-4 rounded bg-violet-500" />
            Mulai istirahat
            <span className="ml-1 h-2.5 w-4 rounded bg-violet-300" />
            batas selesai istirahat
          </span>
        )}
      </div>
    </div>
  );
}

/** Pengaturan istirahat bergantian: rentang mulai, durasi maksimal, toleransi. */
function BreakEditor({ value, onChange }: { value: BreakConfig; onChange: (v: BreakConfig) => void }) {
  const set = <K extends keyof BreakConfig>(k: K, v: BreakConfig[K]) => onChange({ ...value, [k]: v });
  const returnBy = toMin(value.windowEnd) + value.maxMinutes + value.toleranceMinutes;
  return (
    <div className={cx('rounded-xl border p-4', value.enabled ? 'border-violet-200 bg-violet-50/40' : 'border-slate-200')}>
      <label className="flex cursor-pointer items-start gap-3">
        <input type="checkbox" className="mt-1 h-4 w-4 accent-violet-600" checked={value.enabled} onChange={(e) => set('enabled', e.target.checked)} />
        <span>
          <span className="block text-sm font-semibold text-slate-900">Istirahat bergantian</span>
          <span className="block text-xs text-slate-500">
            Karyawan absen <b>Mulai Istirahat</b> saat meninggalkan pos dan <b>Selesai Istirahat</b> saat kembali. Gelombang diatur sendiri di lapangan.
          </span>
        </span>
      </label>
      {value.enabled && (
        <div className="mt-4 space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Field label="Mulai paling awal">
              <Input type="time" value={value.windowStart} onChange={(e) => e.target.value && set('windowStart', e.target.value)} />
            </Field>
            <Field label="Mulai paling akhir">
              <Input type="time" value={value.windowEnd} onChange={(e) => e.target.value && set('windowEnd', e.target.value)} />
            </Field>
            <Field label="Durasi maks. (menit)">
              <Input type="number" min={5} max={240} step={5} value={value.maxMinutes} onChange={(e) => set('maxMinutes', Math.max(0, Number(e.target.value)))} />
            </Field>
            <Field label="Toleransi (menit)">
              <Input type="number" min={0} max={120} step={5} value={value.toleranceMinutes} onChange={(e) => set('toleranceMinutes', Math.max(0, Number(e.target.value)))} />
            </Field>
          </div>
          <p className="text-xs text-slate-600">
            Istirahat lebih dari <b>{value.maxMinutes + value.toleranceMinutes} menit</b> ditandai <b>Istirahat lebih</b>. Absen Selesai Istirahat diterima
            paling lambat <b>{hhmmOf(returnBy)}</b>. Lupa absen kembali dapat dibetulkan lewat menu Koreksi.
          </p>
        </div>
      )}
    </div>
  );
}

function ShiftEditor({ shift, tolerance: globalTolerance, onSaved }: { shift: Shift; tolerance: number; onSaved: () => void }) {
  const original = toDraft(shift);
  const [draft, setDraft] = useState(original);
  const tolerance = draft.lateToleranceMin ?? globalTolerance;
  const masukSlot = draft.slots.find((s) => s.type === 'MASUK');
  const [saving, setSaving] = useState(false);
  const [turnOff, setTurnOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast, confirm } = useFeedback();
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);

  useEffect(() => setDraft(toDraft(shift)), [shift]);

  const setSlot = (i: number, key: 'windowStart' | 'windowEnd', value: string) =>
    setDraft((d) => ({ ...d, slots: d.slots.map((s, j) => (j === i ? { ...s, [key]: value } : s)) }));

  async function save() {
    const ok = await confirm({
      title: `Simpan jam ${shift.name}?`,
      message: 'Jam baru langsung berlaku untuk absen berikutnya bagi semua karyawan di shift ini. Absen yang sudah tercatat tidak berubah. Beri tahu karyawan setelah menyimpan.',
      confirmLabel: 'Simpan',
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api.put(`/admin/shifts/${shift.id}`, { ...draft, shortLabel: draft.shortLabel.trim() || null });
      toast(`Jam ${shift.name} tersimpan dan langsung berlaku.`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  const hours = shiftSpan(draft);
  const workHours = (hours.end - hours.start) / 60;

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <span className="flex h-6 min-w-12 items-center justify-center rounded px-1.5 text-[11px] font-extrabold" style={shiftStyle({ code: shift.code, color: draft.color })}>
            {draft.shortLabel || shiftShort({ ...shift, name: draft.name, shortLabel: null })}
          </span>
          {shift.name}
          {!draft.active && <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-600">Nonaktif</span>}
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-500">
            {draft.slots.length + (draft.break.enabled ? 2 : 0)}x absen
          </span>
        </span>
      }
      subtitle={workHours > 0 ? `${workHours % 1 ? workHours.toFixed(1) : workHours} jam kerja${hours.end >= 1440 ? ' · selesai lewat tengah malam' : ''}` : undefined}
      actions={
        dirty ? (
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => { setDraft(original); setError(null); }}>
              Batal
            </Button>
            <Button icon="check" loading={saving} onClick={save}>
              Simpan
            </Button>
          </div>
        ) : (
          <span className="text-xs text-slate-400">Tidak ada perubahan</span>
        )
      }
    >
      <div className="space-y-5">
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-[1fr_8rem] gap-3">
          <Field label="Nama shift">
            <Input value={draft.name} maxLength={50} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label="Singkatan">
            <Input value={draft.shortLabel} maxLength={6} onChange={(e) => setDraft({ ...draft, shortLabel: e.target.value.toUpperCase() })} />
          </Field>
        </div>
        <ColorField value={draft.color} onChange={(color) => setDraft({ ...draft, color })} />
        {!['SHIFT_1', 'SHIFT_2'].includes(shift.code) && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={draft.active} onChange={(e) => (shift.code === 'SHIFT_SIANG' && original.active && !e.target.checked ? setTurnOff(true) : setDraft({ ...draft, active: e.target.checked }))} />
            Aktif (bisa dipilih di roster)
          </label>
        )}
        {shift.code === 'SHIFT_SIANG' && (
          <p className="!mt-1 text-xs text-slate-500">
            {original.active ? 'Hilangkan centang untuk mematikan: petugasnya dibagi ke Shift 1 dan Shift 2.' : 'Sedang dimatikan. Centang lalu Simpan untuk memakainya lagi di roster berikutnya.'}
          </p>
        )}
        <MatikanSiang
          open={turnOff}
          onClose={() => setTurnOff(false)}
          onDone={() => {
            setTurnOff(false);
            onSaved();
          }}
        />
        <div className="grid grid-cols-2 gap-3 sm:max-w-sm">
          <Field label="Jam mulai kerja">
            <Input type="time" value={draft.startTime} onChange={(e) => e.target.value && setDraft({ ...draft, startTime: e.target.value })} />
          </Field>
          <Field label="Jam selesai kerja">
            <Input type="time" value={draft.endTime} onChange={(e) => e.target.value && setDraft({ ...draft, endTime: e.target.value })} />
          </Field>
        </div>

        <div className="overflow-hidden rounded-xl border border-slate-200">
          <div className="grid grid-cols-[1fr_1fr_1fr] gap-3 bg-slate-50 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 sm:grid-cols-[1.2fr_1fr_1fr_1.4fr]">
            <span>Slot absen</span>
            <span>Dibuka</span>
            <span>Ditutup</span>
            <span className="hidden sm:block">Keterangan</span>
          </div>
          {draft.slots.map((s, i) => (
            <div key={s.type} className="grid grid-cols-[1fr_1fr_1fr] items-center gap-3 border-t border-slate-100 px-4 py-3 sm:grid-cols-[1.2fr_1fr_1fr_1.4fr]">
              <span className="text-sm font-medium text-slate-800">Absen {SLOT_LABEL[s.type]}</span>
              <Input type="time" value={s.windowStart} onChange={(e) => e.target.value && setSlot(i, 'windowStart', e.target.value)} />
              <Input type="time" value={s.windowEnd} onChange={(e) => e.target.value && setSlot(i, 'windowEnd', e.target.value)} />
              <span className="hidden text-xs text-slate-500 sm:block">
                {s.type === 'MASUK' && tolerance > 0
                  ? `Terlambat bila ${s.windowEnd}–${(() => {
                      const m = toMin(s.windowEnd) + tolerance;
                      return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
                    })()}`
                  : 'Hanya diterima di dalam jendela'}
              </span>
            </div>
          ))}
        </div>

        {masukSlot && (
          <LateEditor
            closeAt={masukSlot.windowEnd}
            value={draft.lateToleranceMin}
            globalTolerance={globalTolerance}
            onChange={(v) => setDraft((d) => ({ ...d, lateToleranceMin: v }))}
          />
        )}

        <BreakEditor value={draft.break} onChange={(b) => setDraft((d) => ({ ...d, break: b }))} />

        <Timeline draft={draft} tolerance={tolerance} />
      </div>
    </Card>
  );
}

const PALETTE = ['#FACC15', '#F97316', '#84CC16', '#15803D', '#0D9488', '#0EA5E9', '#1D4ED8', '#7C3AED', '#EC4899', '#92400E', '#475569', '#111827'];
/** Warna shift di jadwal: pilihan cepat + warna bebas. Merah tidak ditawarkan karena dipakai untuk OFF. */
function ColorField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Warna di jadwal">
      <div className="flex flex-wrap items-center gap-1">
        {PALETTE.map((c) => (
          <button
            key={c}
            type="button"
            title={c}
            aria-label={`Warna ${c}`}
            onClick={() => onChange(c)}
            style={{ backgroundColor: c }}
            className={cx('h-7 w-7 rounded-md', value.toUpperCase() === c && 'ring-2 ring-slate-900 ring-offset-2')}
          />
        ))}
        <input type="color" value={value} onChange={(e) => onChange(e.target.value.toUpperCase())} className="h-7 w-9 cursor-pointer" title="Warna lain" aria-label="Warna lain" />
      </div>
    </Field>
  );
}

/** Formulir shift baru; jendela absen dibuat otomatis lalu bisa diubah di kartunya. */
function NewShift({ open, used, onClose, onSaved }: { open: boolean; used: string[]; onClose: () => void; onSaved: () => void }) {
  const { toast } = useFeedback();
  const blank = { name: '', shortLabel: '', color: PALETTE.find((c) => !used.includes(c)) ?? '#F97316', startTime: '18:00', endTime: '00:00' };
  const [form, setForm] = useState(blank);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setForm(blank);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const span = shiftSpan(form);
  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api.post('/admin/shifts', { ...form, shortLabel: form.shortLabel.trim() || null });
      toast(`${form.name} dibuat. Atur jumlah orangnya di Roster Otomatis.`);
      onSaved();
      onClose();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal open={open} title="Tambah shift baru" onClose={onClose}>
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-[1fr_8rem] gap-3">
          <Field label="Nama shift">
            <Input value={form.name} maxLength={50} placeholder="mis. Shift Dini Hari" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Singkatan">
            <Input value={form.shortLabel} maxLength={6} placeholder="DINI" onChange={(e) => setForm({ ...form, shortLabel: e.target.value.toUpperCase() })} />
          </Field>
        </div>
        <ColorField value={form.color} onChange={(color) => setForm({ ...form, color })} />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Jam mulai kerja">
            <Input type="time" value={form.startTime} onChange={(e) => e.target.value && setForm({ ...form, startTime: e.target.value })} />
          </Field>
          <Field label="Jam selesai kerja">
            <Input type="time" value={form.endTime} onChange={(e) => e.target.value && setForm({ ...form, endTime: e.target.value })} />
          </Field>
        </div>
        <p className="text-xs text-slate-500">
          {(span.end - span.start) / 60} jam kerja{span.end >= 1440 ? ', selesai lewat tengah malam (dihitung ke tanggal mulai)' : ''}. Absen Masuk dibuka 30 menit sebelum mulai, Absen Pulang 30 menit setelah selesai; keduanya bisa diubah sesudah dibuat.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Batal
          </Button>
          <Button onClick={save} loading={saving} disabled={form.name.trim().length < 3}>
            Buat Shift
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Batas terlambat Absen Masuk khusus shift ini, diisi sebagai jam (mis. "09:00"); lewat dari itu Alfa. */
function LateEditor({ closeAt, value, globalTolerance, onChange }: { closeAt: string; value: number | null; globalTolerance: number; onChange: (v: number | null) => void }) {
  const own = value !== null;
  const minutes = value ?? globalTolerance;
  const until = hhmmOf(toMin(closeAt) + minutes);
  return (
    <div className={cx('rounded-xl border p-4', own ? 'border-amber-200 bg-amber-50/50' : 'border-slate-200')}>
      <p className="text-sm font-semibold text-slate-900">Batas terlambat Absen Masuk</p>
      <p className="mb-3 text-xs text-slate-500">Absen Masuk setelah {closeAt} masih diterima sebagai Terlambat sampai batas ini. Lewat dari batas = ALFA (absen pulang juga tidak bisa).</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={!own} onChange={() => onChange(null)} />
          Ikuti toleransi umum ({fmtMinutes(globalTolerance)} → sampai {hhmmOf(toMin(closeAt) + globalTolerance)})
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={own} onChange={() => onChange(minutes)} />
          Khusus shift ini, terlambat sampai jam
        </label>
        <Input
          type="time"
          className="!w-32"
          disabled={!own}
          value={until}
          onChange={(e) => {
            if (!e.target.value) return;
            onChange(Math.max(0, Math.min(240, toMin(e.target.value) - toMin(closeAt))));
          }}
        />
        {own && <span className="pb-2 text-xs text-slate-500">= {fmtMinutes(minutes)} setelah {closeAt}</span>}
      </div>
    </div>
  );
}

function ToleranceCard({ value, onSaved }: { value: number; onSaved: () => void }) {
  const [minutes, setMinutes] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast, confirm } = useFeedback();
  useEffect(() => setMinutes(value), [value]);

  async function save() {
    const ok = await confirm({
      title: 'Ubah toleransi terlambat?',
      message: `Absen Masuk akan diterima sebagai Terlambat sampai ${fmtMinutes(minutes)} setelah jendela masuk ditutup. Lewat dari itu dihitung Alfa. Berlaku untuk shift yang tidak punya batas terlambat sendiri.`,
      confirmLabel: 'Simpan',
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api.put('/admin/settings/late-tolerance', { minutes });
      toast('Toleransi terlambat tersimpan.');
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Toleransi terlambat umum" subtitle="Dipakai shift yang tidak punya batas terlambat sendiri (atur per shift di kartu masing-masing di bawah)">
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Batas terlambat (menit)">
            <Input type="number" min={0} max={240} step={5} value={minutes} onChange={(e) => setMinutes(Math.max(0, Number(e.target.value)))} className="w-32" />
          </Field>
          <div className="flex flex-wrap gap-1.5 pb-0.5">
            {[0, 30, 60, 90, 120].map((p) => (
              <button
                key={p}
                onClick={() => setMinutes(p)}
                className={cx(
                  'rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 transition',
                  minutes === p ? 'bg-brand-600 text-white ring-brand-600' : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50',
                )}
              >
                {p === 0 ? 'Tanpa toleransi' : fmtMinutes(p)}
              </button>
            ))}
          </div>
          <Button className="ml-auto" icon="check" loading={saving} disabled={minutes === value} onClick={save}>
            Simpan
          </Button>
        </div>
        <p className="text-sm text-slate-500">
          {minutes === 0
            ? 'Absen Masuk hanya diterima di dalam jendela masuk. Lewat sedikit saja langsung dihitung Alfa.'
            : `Absen Masuk setelah jendela ditutup tetap diterima dengan status Terlambat selama ${fmtMinutes(minutes)}. Lewat dari itu dihitung Alfa.`}
        </p>
      </div>
    </Card>
  );
}

function describe(log: ChangeLog) {
  if (log.after.roster) return log.after.roster.join(' · ');
  if (log.after.notes) return log.after.notes.join(' · ');
  if (log.before.minutes !== undefined) return `${fmtMinutes(log.before.minutes)} → ${fmtMinutes(log.after.minutes ?? 0)}`;
  const parts: string[] = [];
  if (log.after.name && log.before.name && log.before.name !== log.after.name) parts.push(`Nama ${log.before.name} → ${log.after.name}`);
  if (log.after.color && log.before.color && log.before.color !== log.after.color) parts.push(`Warna ${log.before.color} → ${log.after.color}`);
  if (log.after.active !== undefined && log.before.active !== undefined && log.before.active !== log.after.active) parts.push(log.after.active ? 'Diaktifkan' : 'Dinonaktifkan');
  if (log.before.startTime !== log.after.startTime || log.before.endTime !== log.after.endTime) {
    parts.push(`Jam kerja ${log.before.startTime}–${log.before.endTime} → ${log.after.startTime}–${log.after.endTime}`);
  }
  log.after.slots?.forEach((s, i) => {
    const b = log.before.slots?.[i];
    if (b && (b.windowStart !== s.windowStart || b.windowEnd !== s.windowEnd)) {
      parts.push(`${SLOT_LABEL[s.type]} ${b.windowStart}–${b.windowEnd} → ${s.windowStart}–${s.windowEnd}`);
    }
  });
  if (log.after.lateToleranceMin !== undefined && log.before.lateToleranceMin !== log.after.lateToleranceMin) {
    const t = (v?: number | null) => (v == null ? 'ikuti umum' : fmtMinutes(v));
    parts.push(`Batas terlambat ${t(log.before.lateToleranceMin)} → ${t(log.after.lateToleranceMin)}`);
  }
  const bb = log.before.break;
  const ab = log.after.break;
  if (ab && JSON.stringify(bb) !== JSON.stringify(ab)) {
    const txt = (x?: BreakConfig | null) =>
      !x || !x.enabled ? 'nonaktif' : `${x.windowStart}–${x.windowEnd}, maks. ${x.maxMinutes}+${x.toleranceMinutes} mnt`;
    parts.push(`Istirahat ${txt(bb)} → ${txt(ab)}`);
  }
  return parts.join(' · ');
}

export default function PengaturanShift() {
  const [adding, setAdding] = useState(false);
  const { data, error, loading, reload } = useLoad(() => api.get<SettingsResponse>('/admin/shift-settings'));

  return (
    <>
      <PageHeader
        title="Pengaturan Shift"
        subtitle="Atur nama, warna, jam kerja, jendela absen, dan toleransi terlambat. Perubahan langsung berlaku untuk absen berikutnya."
        actions={
          <Button icon="plus" onClick={() => setAdding(true)}>
            Tambah Shift
          </Button>
        }
      />
      <NewShift open={adding} used={(data?.shifts ?? []).map((s) => shiftColor(s).toUpperCase())} onClose={() => setAdding(false)} onSaved={reload} />
      {error && <Alert>{error}</Alert>}
      {loading && !data ? (
        <Loading />
      ) : (
        data && (
          <div className="space-y-6">
            <Alert kind="info">
              Data absen yang sudah tercatat tidak berubah. Jendela absen tidak boleh saling tumpang tindih. Shift boleh selesai lewat tengah malam
              (mis. 18:00–00:00): Absen Pulangnya tetap dihitung ke tanggal mulai shift. Absen Masuk & Pulang selalu ada; istirahat bergantian bisa diaktifkan per shift.
            </Alert>
            <ToleranceCard value={data.lateToleranceMinutes} onSaved={reload} />
            <div className="grid gap-6 xl:grid-cols-2">
              {data.shifts.map((s) => (
                <ShiftEditor key={s.id} shift={s} tolerance={data.lateToleranceMinutes} onSaved={reload} />
              ))}
            </div>
            <Card title="Riwayat perubahan" subtitle="Tercatat otomatis setiap kali jam shift atau toleransi diubah, dan saat Koordinator mengubah roster">
              {data.logs.length === 0 ? (
                <Empty icon="clock" title="Belum ada perubahan" />
              ) : (
                <ul className="divide-y divide-slate-100">
                  {data.logs.map((l) => (
                    <li key={l.id} className="flex items-start gap-3 py-3">
                      <Avatar name={l.actor?.fullName ?? '?'} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm">
                          <span className="font-semibold text-slate-900">{l.target}</span>
                          <span className="text-slate-500"> diubah oleh {l.actor?.fullName ?? '-'}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-600">{describe(l)}</div>
                      </div>
                      <span className="flex shrink-0 items-center gap-1 text-xs text-slate-400">
                        <Icon name="clock" className="h-3.5 w-3.5" />
                        {new Date(l.createdAt).toLocaleString('id-ID', { timeZone: 'Asia/Jayapura', dateStyle: 'medium', timeStyle: 'short' })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        )
      )}
    </>
  );
}
