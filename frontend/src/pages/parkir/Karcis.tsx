import { useEffect, useState } from 'react';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { Alert, Button, Card, cx, Empty, Field, Input, Loading, Modal, Select } from '../../components/ui';
import { api, errMsg } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { addDays, fmtDate, todayWIT } from '../../lib/format';
import { HandoutRow, rupiah } from '../../lib/parking';
import { Detail, NumField, StatusPill } from './shared';

interface Range {
  from: number;
  to: number;
}
interface Options {
  date: string;
  guards: { id: number; fullName: string; shift: string | null; post: string | null; postLabel: string | null; onEntrance: boolean }[];
  posts: { code: string; area: string; name: string }[];
  next: { MOBIL: Range | null; MOTOR: Range | null };
}
const serials = (from: number | null, to: number | null) => (from === null || to === null ? null : `${from}–${to} (${to - from + 1} lembar)`);

/** Rincian satu penyerahan: nomor seri, hasil hitung, dan selisih uang. */
function HandoutInfo({ h }: { h: HandoutRow }) {
  const counted = h.cash !== null;
  return (
    <div className="space-y-0.5">
      <Detail label="Karcis mobil">{serials(h.carFrom, h.carTo)}</Detail>
      <Detail label="Karcis motor">{serials(h.motorFrom, h.motorTo)}</Detail>
      <Detail label="Modal kembalian">{h.changeCash ? rupiah(h.changeCash) : null}</Detail>
      <Detail label="Catatan">{h.note}</Detail>
      {counted && (
        <div className={cx('mt-2 rounded-lg p-2 text-sm ring-1', h.diff === 0 ? 'bg-emerald-50 text-emerald-900 ring-emerald-200' : 'bg-rose-50 text-rose-900 ring-rose-200')}>
          Terjual {h.car.sold} mobil, {h.motor.sold} motor{h.car.voided + h.motor.voided > 0 && ` · rusak/hilang ${h.car.voided + h.motor.voided}`} · kembali {h.car.back + h.motor.back} lembar
          <div>
            Uang {rupiah(h.cash!)} dari seharusnya {rupiah(h.expected)}
            {h.diff !== 0 && <b> · selisih {rupiah(h.diff!)}</b>}
          </div>
          {h.countedBy && <div className="text-xs opacity-80">Dihitung {h.countedBy}</div>}
        </div>
      )}
      <Detail label={h.status === 'DITOLAK' ? 'Alasan ditolak' : 'Catatan hitungan'}>{h.countNote}</Detail>
    </div>
  );
}

/** Penjaga pintu masuk: konfirmasi karcis yang diterima dan lihat hasil hitungannya. */
export function KarcisSaya({ onChanged }: { onChanged: () => void }) {
  const { toast } = useFeedback();
  const { data, error, reload } = useLoad(() => api.get<HandoutRow[]>('/parking/handouts/mine'));
  const [reject, setReject] = useState<HandoutRow | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  async function answer(h: HandoutRow, ok: boolean) {
    setBusy(true);
    try {
      await api.patch(`/parking/handouts/${h.id}/accept`, { ok, note: note || undefined });
      toast(ok ? 'Karcis diterima. Simpan karcis dan uang di pos Anda.' : 'Penyerahan ditolak dan dikembalikan ke penanggung jawab karcis');
      setReject(null);
      setNote('');
      reload();
      onChanged();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setBusy(false);
    }
  }
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <Loading />;
  return (
    <Card title="Karcis Saya" subtitle="Cocokkan nomor seri dengan karcis yang Anda pegang sebelum menekan Terima. Selesai jaga, serahkan sisa karcis dan semua uang ke penanggung jawab karcis.">
      {data.length === 0 ? (
        <Empty title="Belum ada karcis yang diserahkan ke Anda" />
      ) : (
        <ul className="divide-y divide-slate-100">
          {data.map((h) => (
            <li key={h.id} className="space-y-2 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold">
                  {fmtDate(h.date)} · dari {h.collectorName}
                </span>
                <StatusPill status={h.status} />
              </div>
              <HandoutInfo h={h} />
              {h.status === 'DISERAHKAN' && (
                <div className="flex gap-2">
                  <Button onClick={() => answer(h, true)} loading={busy}>
                    Terima, jumlah sesuai
                  </Button>
                  <Button variant="secondary" onClick={() => setReject(h)}>
                    Tidak sesuai
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <Modal open={!!reject} title="Karcis tidak sesuai" onClose={() => setReject(null)}>
        <div className="space-y-3">
          <Field label="Apa yang tidak sesuai?">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="mis. nomor 120–130 tidak ada" />
          </Field>
          <div className="flex justify-end">
            <Button disabled={!note.trim()} loading={busy} onClick={() => reject && answer(reject, false)}>
              Tolak Penyerahan
            </Button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}

/** Penanggung jawab karcis (dan Koordinator / Super Admin): ambil di kantor → serahkan → hitung → setor. */
export function KelolaKarcis() {
  const { user } = useAuth();
  const { toast, confirm } = useFeedback();
  const today = todayWIT();
  const list = useLoad(() => api.get<HandoutRow[]>(`/parking/handouts?from=${addDays(today, -14)}&to=${today}`));
  const opts = useLoad(() => api.get<Options>('/parking/handouts/options'));
  const [counting, setCounting] = useState<HandoutRow | null>(null);
  const [modal, setModal] = useState<'ambil' | 'serah' | 'setor' | null>(null);
  const reload = () => {
    list.reload();
    opts.reload();
  };
  if (list.error || opts.error) return <Alert>{list.error ?? opts.error}</Alert>;
  if (!list.data || !opts.data) return <Loading />;
  const rows = list.data;
  const ready = rows.filter((h) => h.status === 'DIHITUNG');
  const open = rows.filter((h) => h.status === 'DISERAHKAN' || h.status === 'DITERIMA');
  const done = rows.filter((h) => ['DISETOR', 'DITOLAK', 'BATAL'].includes(h.status));
  const next = opts.data.next;

  async function cancel(h: HandoutRow) {
    if (!(await confirm({ title: 'Batalkan penyerahan?', message: `Karcis untuk ${h.guardName} belum diterima dan akan kembali ke stok Anda.`, confirmLabel: 'Batalkan', danger: true }))) return;
    try {
      await api.patch(`/parking/handouts/${h.id}/cancel`);
      toast('Penyerahan dibatalkan');
      reload();
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  }
  const section = (title: string, subtitle: string, items: HandoutRow[], empty: string, action?: (h: HandoutRow) => JSX.Element | null) => (
    <Card title={title} subtitle={subtitle}>
      {items.length === 0 ? (
        <Empty title={empty} />
      ) : (
        <ul className="divide-y divide-slate-100">
          {items.map((h) => (
            <li key={h.id} className="space-y-2 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm">
                  <b>{h.guardName}</b> · {fmtDate(h.date)}
                  {h.postLabel && ` · ${h.postLabel}`}
                  <span className="block text-xs text-slate-500">Diserahkan {h.collectorName}</span>
                </span>
                <StatusPill status={h.status} />
              </div>
              <HandoutInfo h={h} />
              {action?.(h)}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );

  return (
    <div className="space-y-4">
      <Card title="Langkah kerja" subtitle="Ambil karcis di kantor, serahkan ke penjaga pintu masuk, hitung saat selesai jaga, lalu setor ke kantor.">
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setModal('ambil')}>
            1. Catat karcis dari kantor
          </Button>
          <Button onClick={() => setModal('serah')} disabled={!next.MOBIL && !next.MOTOR}>
            2. Serahkan ke penjaga
          </Button>
          <Button variant="success" onClick={() => setModal('setor')} disabled={ready.length === 0 || user?.role === 'SUPER_ADMIN'}>
            4. Setor ke kantor {ready.length > 0 && `(${ready.length})`}
          </Button>
        </div>
        <p className="mt-2 text-sm text-slate-600">
          Karcis berikutnya di tangan Anda: mobil {next.MOBIL ? `mulai ${next.MOBIL.from}` : 'habis'}, motor {next.MOTOR ? `mulai ${next.MOTOR.from}` : 'habis'}.
        </p>
      </Card>
      <div className="grid gap-4 xl:grid-cols-2">
        {section('3. Dipegang penjaga', 'Hitung sisa karcis dan uang saat penjaga selesai bertugas', open, 'Tidak ada karcis di penjaga', (h) => (
          <div className="flex flex-wrap items-center gap-2">
            {h.status === 'DITERIMA' && h.guardId !== user?.id && <Button onClick={() => setCounting(h)}>Hitung karcis & uang</Button>}
            {h.status === 'DITERIMA' && h.guardId === user?.id && <span className="text-xs text-slate-500">Uang Anda sendiri dihitung oleh orang lain.</span>}
            {h.status === 'DISERAHKAN' && (
              <Button variant="ghost" onClick={() => cancel(h)}>
                Batalkan
              </Button>
            )}
          </div>
        ))}
        {section('Siap disetor', 'Sudah dihitung, belum disetor ke kantor', ready, 'Belum ada hasil hitungan')}
      </div>
      {section('Riwayat 14 hari', 'Sudah disetor, ditolak, atau dibatalkan', done, 'Belum ada riwayat')}

      <AmbilModal open={modal === 'ambil'} onClose={() => setModal(null)} onSaved={reload} />
      <SerahModal open={modal === 'serah'} options={opts.data} myId={user?.id ?? 0} onClose={() => setModal(null)} onSaved={reload} />
      <SetorModal open={modal === 'setor'} rows={ready} onClose={() => setModal(null)} onSaved={reload} />
      <HitungModal row={counting} onClose={() => setCounting(null)} onSaved={reload} />
    </div>
  );
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}
/** Kirim formulir: tampilkan kesalahan server, tutup bila berhasil. */
function useSubmit(onClose: () => void, onSaved: () => void) {
  const { toast } = useFeedback();
  const [saving, setSaving] = useState(false);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setSaving(true);
    try {
      await fn();
      toast(done);
      onSaved();
      onClose();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setSaving(false);
    }
  };
  return { saving, run };
}

function AmbilModal({ open, onClose, onSaved }: ModalProps) {
  const blank = { type: 'MOBIL', serialFrom: 0, serialTo: 0, note: '' };
  const [form, setForm] = useState(blank);
  const { saving, run } = useSubmit(onClose, onSaved);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setForm(blank), [open]);
  const n = form.serialTo - form.serialFrom + 1;
  return (
    <Modal open={open} title="Karcis yang diambil dari kantor" onClose={onClose}>
      <div className="space-y-3">
        <Field label="Jenis karcis">
          <Select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            <option value="MOBIL">Mobil</option>
            <option value="MOTOR">Motor</option>
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <NumField label="Nomor seri awal" value={form.serialFrom} onChange={(v) => setForm({ ...form, serialFrom: v })} />
          <NumField label="Nomor seri akhir" value={form.serialTo} onChange={(v) => setForm({ ...form, serialTo: v })} />
        </div>
        <p className="text-sm text-slate-600">{n > 0 && form.serialTo > 0 ? `${n} lembar` : 'Isi nomor pertama dan terakhir dari bundel karcis'}</p>
        <Field label="Catatan (opsional)">
          <Input value={form.note} maxLength={300} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="mis. diserahkan oleh Ibu ..." />
        </Field>
        <Button
          className="w-full"
          loading={saving}
          disabled={n < 1 || form.serialTo === 0}
          onClick={() => run(() => api.post('/parking/tickets/batches', { ...form, note: form.note || undefined, receivedDate: todayWIT() }), `${n} karcis ${form.type.toLowerCase()} dicatat`)}
        >
          Catat
        </Button>
      </div>
    </Modal>
  );
}

function SerahModal({ open, options, myId, onClose, onSaved }: ModalProps & { options: Options; myId: number }) {
  const [guardId, setGuardId] = useState('');
  const [car, setCar] = useState<Range | null>(null);
  const [motor, setMotor] = useState<Range | null>(null);
  const [changeCash, setChangeCash] = useState(0);
  const [note, setNote] = useState('');
  const { saving, run } = useSubmit(onClose, onSaved);
  useEffect(() => {
    if (!open) return;
    // Saran: 100 lembar berikutnya
    const suggest = (r: Range | null) => r && { from: r.from, to: Math.min(r.to, r.from + 99) };
    setGuardId('');
    setCar(suggest(options.next.MOBIL));
    setMotor(suggest(options.next.MOTOR));
    setChangeCash(0);
    setNote('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const guard = options.guards.find((g) => String(g.id) === guardId);
  const block = (label: string, value: Range | null, set: (r: Range | null) => void, free: Range | null) => (
    <div className="rounded-xl p-3 ring-1 ring-slate-200">
      <label className="flex items-center gap-2 text-sm font-semibold">
        <input type="checkbox" checked={!!value} disabled={!free} onChange={(e) => set(e.target.checked && free ? { from: free.from, to: Math.min(free.to, free.from + 99) } : null)} />
        Karcis {label} {value ? `· ${Math.max(0, value.to - value.from + 1)} lembar` : free ? '' : '· stok habis'}
      </label>
      {value && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <NumField label="Nomor awal" value={value.from} onChange={(from) => set({ ...value, from })} />
          <NumField label="Nomor akhir" value={value.to} onChange={(to) => set({ ...value, to })} />
        </div>
      )}
    </div>
  );
  return (
    <Modal open={open} title="Serahkan karcis ke penjaga" onClose={onClose}>
      <div className="space-y-3">
        <Field label="Penjaga pintu masuk" hint="Yang bertugas di pintu masuk hari ini ada di urutan atas">
          <Select value={guardId} onChange={(e) => setGuardId(e.target.value)}>
            <option value="">— Pilih penjaga —</option>
            {options.guards
              .filter((g) => g.id !== myId)
              .map((g) => (
                <option key={g.id} value={g.id}>
                  {g.fullName} · {g.shift ? `${g.shift}${g.post ? `, pos ${g.post}` : ''}` : 'tidak terjadwal hari ini'}
                </option>
              ))}
          </Select>
        </Field>
        {block('mobil', car, setCar, options.next.MOBIL)}
        {block('motor', motor, setMotor, options.next.MOTOR)}
        <NumField label="Modal kembalian (Rp)" value={changeCash} onChange={setChangeCash} hint="Uang kecil yang ikut diserahkan; dikembalikan saat dihitung" />
        <Field label="Catatan (opsional)">
          <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button
          className="w-full"
          loading={saving}
          disabled={!guardId || (!car && !motor)}
          onClick={() =>
            run(
              () =>
                api.post('/parking/handouts', {
                  guardId: Number(guardId),
                  post: guard?.post ?? null,
                  carFrom: car?.from ?? null,
                  carTo: car?.to ?? null,
                  motorFrom: motor?.from ?? null,
                  motorTo: motor?.to ?? null,
                  changeCash,
                  note: note || undefined,
                }),
              `Karcis diserahkan. Minta ${guard?.fullName ?? 'penjaga'} menekan Terima di aplikasinya.`,
            )
          }
        >
          Serahkan
        </Button>
      </div>
    </Modal>
  );
}

function HitungModal({ row: h, onClose, onSaved }: { row: HandoutRow | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ carNext: 0, motorNext: 0, voidCar: 0, voidMotor: 0, cash: 0, note: '' });
  const { saving, run } = useSubmit(onClose, onSaved);
  useEffect(() => {
    if (h) setForm({ carNext: h.carFrom ?? 0, motorNext: h.motorFrom ?? 0, voidCar: 0, voidMotor: 0, cash: 0, note: '' });
  }, [h]);
  if (!h) return null;
  const sold = (from: number | null, next: number, voided: number) => (from === null ? 0 : Math.max(0, next - from - voided));
  const car = sold(h.carFrom, form.carNext, form.voidCar);
  const motor = sold(h.motorFrom, form.motorNext, form.voidMotor);
  const expected = car * h.rateCar + motor * h.rateMotor + h.changeCash;
  const diff = form.cash - expected;
  return (
    <Modal open title={`Hitung karcis & uang: ${h.guardName}`} onClose={onClose}>
      <div className="space-y-3">
        {h.carFrom !== null && (
          <div className="grid grid-cols-2 gap-2">
            <NumField label="Mobil: nomor berikutnya yang belum terpakai" value={form.carNext} onChange={(v) => setForm({ ...form, carNext: v })} hint={`Diserahkan ${h.carFrom}–${h.carTo}. Habis = ${h.carTo! + 1}`} />
            <NumField label="Mobil: rusak / hilang" value={form.voidCar} onChange={(v) => setForm({ ...form, voidCar: v })} />
          </div>
        )}
        {h.motorFrom !== null && (
          <div className="grid grid-cols-2 gap-2">
            <NumField label="Motor: nomor berikutnya yang belum terpakai" value={form.motorNext} onChange={(v) => setForm({ ...form, motorNext: v })} hint={`Diserahkan ${h.motorFrom}–${h.motorTo}. Habis = ${h.motorTo! + 1}`} />
            <NumField label="Motor: rusak / hilang" value={form.voidMotor} onChange={(v) => setForm({ ...form, voidMotor: v })} />
          </div>
        )}
        <NumField label="Semua uang yang dihitung (Rp)" value={form.cash} onChange={(v) => setForm({ ...form, cash: v })} hint={h.changeCash ? `Termasuk modal kembalian ${rupiah(h.changeCash)}` : undefined} />
        <div className={cx('rounded-lg p-3 text-sm ring-1', diff === 0 ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-amber-200')}>
          Terjual {car} mobil dan {motor} motor. Seharusnya ada {rupiah(expected)}.{diff !== 0 && <b> Selisih {rupiah(diff)}, tulis penjelasannya.</b>}
        </div>
        <Field label={diff !== 0 ? 'Penjelasan selisih (wajib)' : 'Catatan (opsional)'}>
          <Input value={form.note} maxLength={500} onChange={(e) => setForm({ ...form, note: e.target.value })} />
        </Field>
        <Button
          className="w-full"
          loading={saving}
          disabled={diff !== 0 && !form.note.trim()}
          onClick={() =>
            run(
              () => api.patch(`/parking/handouts/${h.id}/count`, { ...form, carNext: h.carFrom === null ? null : form.carNext, motorNext: h.motorFrom === null ? null : form.motorNext, note: form.note || undefined }),
              'Hitungan disimpan dan siap disetor',
            )
          }
        >
          Simpan Hitungan
        </Button>
      </div>
    </Modal>
  );
}

function SetorModal({ open, rows, onClose, onSaved }: ModalProps & { rows: HandoutRow[] }) {
  const [ids, setIds] = useState<number[]>([]);
  const [amount, setAmount] = useState(0);
  const [receiver, setReceiver] = useState('');
  const [note, setNote] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const { saving, run } = useSubmit(onClose, onSaved);
  const cashOf = (xs: number[]) => rows.filter((r) => xs.includes(r.id)).reduce((a, r) => a + Math.max(0, (r.cash ?? 0) - r.changeCash), 0);
  const pick = (xs: number[]) => {
    setIds(xs);
    setAmount(cashOf(xs));
  };
  useEffect(() => {
    if (!open) return;
    pick(rows.map((r) => r.id));
    setReceiver('');
    setNote('');
    setFile(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const chosen = rows.filter((r) => ids.includes(r.id));
  const expected = chosen.reduce((a, r) => a + r.revenue, 0);
  const diff = amount - expected;
  return (
    <Modal open={open} title="Setor uang & karcis ke kantor" onClose={onClose}>
      <div className="space-y-3">
        <div className="space-y-1">
          {rows.map((r) => (
            <label key={r.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={ids.includes(r.id)} onChange={(e) => pick(e.target.checked ? [...ids, r.id] : ids.filter((x) => x !== r.id))} />
              {r.guardName} · {fmtDate(r.date, false)} · {rupiah(r.revenue)}
              {r.diff !== 0 && <span className="text-rose-700">(selisih {rupiah(r.diff ?? 0)})</span>}
            </label>
          ))}
        </div>
        <NumField label="Uang disetor (Rp)" value={amount} onChange={setAmount} hint="Tanpa modal kembalian" />
        <div className={cx('rounded-lg p-3 text-sm ring-1', diff === 0 ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-amber-200')}>
          {chosen.reduce((a, r) => a + r.car.sold, 0)} karcis mobil dan {chosen.reduce((a, r) => a + r.motor.sold, 0)} karcis motor = {rupiah(expected)}.{diff !== 0 && <b> Selisih {rupiah(diff)}, tulis penjelasannya.</b>}
        </div>
        <Field label="Penerima di kantor">
          <Input value={receiver} maxLength={80} onChange={(e) => setReceiver(e.target.value)} />
        </Field>
        <Field label={diff !== 0 ? 'Penjelasan selisih (wajib)' : 'Catatan (opsional)'}>
          <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Field label="Foto bukti setoran" hint="Bukti yang ditandatangani penerima">
          <Input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
        <Button
          className="w-full"
          loading={saving}
          disabled={ids.length === 0 || receiver.trim().length < 2 || (diff !== 0 && !note.trim())}
          onClick={() =>
            run(() => {
              const fd = new FormData();
              fd.append('ids', ids.join(','));
              fd.append('amount', String(amount));
              fd.append('receiver', receiver);
              if (note) fd.append('note', note);
              if (file) fd.append('photo', file);
              return api.post('/parking/handouts/deposit', fd);
            }, 'Setoran tercatat dan menunggu diperiksa Koordinator / Super Admin')
          }
        >
          Setor
        </Button>
      </div>
    </Modal>
  );
}
