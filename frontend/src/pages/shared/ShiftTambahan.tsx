import { useEffect, useState } from 'react';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { Alert, Button, Card, Empty, Field, Input, Loading, PageHeader, PersonCell, Select, Table, Td, Th } from '../../components/ui';
import { api, ApiError, errMsg } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { addDays, fmtDate, shiftSpan, todayWIT } from '../../lib/format';

interface Person {
  userId: number;
  fullName: string;
  shiftId: number | null;
  shiftName: string;
}
interface Options {
  date: string;
  shifts: { id: number; code: string; name: string; startTime: string; endTime: string }[];
  workers: Person[];
  absent: Person[];
  offs: Person[];
}
interface Entry {
  id: number;
  date: string;
  userId: number;
  fullName: string;
  shiftName: string;
  kind: 'DOBEL' | 'OFF';
  replacesName: string | null;
  note: string | null;
  createdBy: string;
  createdById: number;
}
interface Move {
  id: number;
  date: string;
  fullName: string;
  from: string;
  to: string;
  note: string | null;
  createdBy: string;
  createdById: number;
  undone: boolean;
}
type Kind = 'DOBEL' | 'OFF' | 'PINDAH';

/**
 * Shift tambahan, dibayar tambahan sesuai nominal di Pengaturan Upah (penuh / sebagian):
 *  - Dobel: sudah bertugas di shiftnya lalu lanjut di shift lain (mis. menggantikan rekan yang Alfa).
 *  - Dipanggil saat Off: sedang jadwal Off tetapi dipanggil masuk di suatu shift.
 * Plus "Pindah shift hari ini": petugas yang belum absen dipindah ke shift lain (roster hari ini diubah,
 * petugas absen wajah di shift barunya, dibayar normal — bukan tambahan).
 */
export default function ShiftTambahan() {
  const { toast, confirm } = useFeedback();
  const { user } = useAuth();
  const today = todayWIT();
  const [date, setDate] = useState(today);
  const [kind, setKind] = useState<Kind>('DOBEL');
  const [userId, setUserId] = useState('');
  const [shiftId, setShiftId] = useState('');
  const [replacesUserId, setReplacesUserId] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  // Pindah shift hanya untuk hari ini
  const day = kind === 'PINDAH' ? today : date;
  const opts = useLoad(() => api.get<Options>(`/extra-shifts/options?date=${day}`), [day]);
  const list = useLoad(() => api.get<Entry[]>(`/extra-shifts?from=${addDays(today, -45)}&to=${today}`));
  const moves = useLoad(() => api.get<Move[]>(`/extra-shifts/moves?from=${addDays(today, -30)}&to=${today}`));

  // Pilih otomatis shift tambahan = shift rekan yang digantikan
  useEffect(() => {
    const r = opts.data?.absent.find((a) => String(a.userId) === replacesUserId);
    if (r?.shiftId) setShiftId(String(r.shiftId));
  }, [replacesUserId, opts.data]);
  useEffect(() => {
    setUserId('');
    setReplacesUserId('');
    setShiftId('');
  }, [date]);
  useEffect(() => {
    setUserId('');
    setShiftId('');
    setReplacesUserId('');
  }, [kind]);

  // Pindah: petugas yang terjadwal di suatu shift hari ini tetapi belum absen masuk
  // Koordinator tidak bisa mencatat untuk dirinya sendiri (aturan yang sama diperiksa server)
  const people = (kind === 'DOBEL' ? opts.data?.workers : kind === 'OFF' ? opts.data?.offs : opts.data?.absent)?.filter(
    (w) => user?.role === 'SUPER_ADMIN' || w.userId !== user?.id,
  );
  const worker = people?.find((w) => String(w.userId) === userId);
  // Dobel yang jamnya bertabrakan dengan shift sendiri = lanjut sebagian shift (dibayar nominal tetap, mis. Rp 50.000)
  const own = opts.data?.shifts.find((s) => s.id === worker?.shiftId);
  const tgt = opts.data?.shifts.find((s) => String(s.id) === shiftId);
  const partial = kind === 'DOBEL' && !!own && !!tgt && Math.min(shiftSpan(own).end, shiftSpan(tgt).end) - Math.max(shiftSpan(own).start, shiftSpan(tgt).start) > 0;
  const extraHours = own && tgt ? Math.max(0, shiftSpan(tgt).end - Math.max(shiftSpan(own).end, shiftSpan(tgt).start)) / 60 : 0;
  // Shift tambahan tidak boleh sama dengan shift petugas itu sendiri hari itu
  useEffect(() => {
    if (worker && shiftId === String(worker.shiftId)) setShiftId('');
  }, [worker, shiftId]);

  async function save(force = false) {
    if (!userId || !shiftId) return toast('Pilih petugas dan shiftnya', 'error');
    setSaving(true);
    try {
      if (kind === 'PINDAH') {
        const r = await api.post<{ from: string; to: string }>('/extra-shifts/move', { userId: Number(userId), shiftId: Number(shiftId), note: note || undefined, force });
        toast(`${worker?.fullName ?? ''} dipindah ${r.from} → ${r.to} hari ini. Ia bisa langsung absen di ${r.to}.`);
        setUserId('');
        setShiftId('');
        setNote('');
        moves.reload();
        opts.reload();
        return;
      }
      await api.post('/extra-shifts', {
        userId: Number(userId),
        date,
        shiftId: Number(shiftId),
        replacesUserId: replacesUserId ? Number(replacesUserId) : null,
        note: note || undefined,
      });
      toast(`${kind === 'OFF' ? 'Panggilan masuk saat Off' : 'Shift tambahan'} ${worker?.fullName ?? ''} dicatat`);
      setUserId('');
      setReplacesUserId('');
      setShiftId('');
      setNote('');
      list.reload();
    } catch (e) {
      const clashes = e instanceof ApiError ? (e.details?.clashes as string[] | undefined) : undefined;
      if (clashes?.length) {
        const ok = await confirm({ title: 'Pindah shift ini melanggar aturan petugas', message: `${clashes.join('; ')}. Tetap pindahkan?`, confirmLabel: 'Tetap Pindahkan', danger: true });
        if (ok) return void save(true);
      } else toast(errMsg(e), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function undo(m: Move) {
    if (!(await confirm({ title: 'Batalkan pindah shift?', message: `${m.fullName} dikembalikan ke ${m.from} hari ini.`, confirmLabel: 'Batalkan pindah' }))) return;
    try {
      await api.post(`/extra-shifts/move/${m.id}/undo`);
      toast('Pindah shift dibatalkan');
      moves.reload();
      opts.reload();
    } catch (err) {
      toast(errMsg(err), 'error');
    }
  }

  async function remove(e: Entry) {
    if (!(await confirm({ title: 'Hapus shift tambahan?', message: `${e.fullName} · ${e.shiftName} · ${fmtDate(e.date, false)}. Upah tambahannya ikut hilang dari rekap.`, confirmLabel: 'Hapus', danger: true }))) return;
    try {
      await api.del(`/extra-shifts/${e.id}`);
      toast('Shift tambahan dihapus');
      list.reload();
    } catch (err) {
      toast(errMsg(err), 'error');
    }
  }

  return (
    <>
      <PageHeader
        title="Shift Tambahan & Pindah Shift"
        subtitle="Dobel / dipanggil saat Off dibayar tambahan sesuai nominal di Pengaturan Upah. Pindah shift hari ini: petugas absen di shift barunya, dibayar normal."
      />

      <div className="grid gap-4 lg:grid-cols-[380px_1fr]">
        <Card title={kind === 'PINDAH' ? 'Pindah shift hari ini' : 'Catat shift tambahan'}>
          {opts.loading && !opts.data ? (
            <Loading />
          ) : !opts.data ? (
            <Alert>{opts.error}</Alert>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['DOBEL', 'Dobel', 'Sudah jaga shiftnya, lanjut shift lain'],
                    ['OFF', 'Dipanggil saat Off', 'Jadwalnya Off, dipanggil masuk'],
                    ['PINDAH', 'Pindah shift', 'Hari ini, belum absen, pindah ke shift lain'],
                  ] as const
                ).map(([k, label, hint]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setKind(k)}
                    className={`rounded-lg border p-2.5 text-left text-sm transition ${kind === k ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500' : 'border-slate-200 hover:bg-slate-50'}`}
                  >
                    <span className="block font-semibold">{label}</span>
                    <span className="block text-xs text-slate-500">{hint}</span>
                  </button>
                ))}
              </div>
              {kind === 'PINDAH' ? (
                <Field label="Tanggal">
                  <Input value={`Hari ini · ${fmtDate(today, false)}`} disabled />
                </Field>
              ) : (
                <Field label="Tanggal">
                  <Input type="date" value={date} max={today} min={addDays(today, -45)} onChange={(e) => e.target.value && setDate(e.target.value)} />
                </Field>
              )}
              {kind !== 'PINDAH' && (
              <Field label="Menggantikan (rekan yang tidak masuk)" hint="Boleh dikosongkan bila bukan menggantikan orang tertentu">
                <Select value={replacesUserId} onChange={(e) => setReplacesUserId(e.target.value)}>
                  <option value="">— Tidak menggantikan siapa pun —</option>
                  {opts.data.absent.map((a) => (
                    <option key={a.userId} value={a.userId}>
                      {a.fullName} · {a.shiftName}
                    </option>
                  ))}
                </Select>
              </Field>
              )}
              <Field
                label={kind === 'DOBEL' ? 'Petugas yang lanjut bertugas' : kind === 'OFF' ? 'Petugas yang dipanggil masuk' : 'Petugas yang dipindah'}
                hint={
                  kind === 'DOBEL'
                    ? 'Hanya petugas yang sudah absen masuk di shiftnya hari itu'
                    : kind === 'OFF'
                      ? 'Petugas yang jadwalnya Off (atau tidak terjadwal) hari itu'
                      : 'Petugas yang terjadwal hari ini tetapi belum absen masuk'
                }
              >
                <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
                  <option value="">— Pilih petugas —</option>
                  {(people ?? [])
                    .filter((w) => String(w.userId) !== replacesUserId)
                    .map((w) => (
                      <option key={w.userId} value={w.userId}>
                        {w.fullName} · {kind === 'DOBEL' ? `sudah bertugas ${w.shiftName}` : kind === 'PINDAH' ? `terjadwal ${w.shiftName}` : w.shiftName}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field label={kind === 'PINDAH' ? 'Pindah ke shift' : 'Shift tambahan'}>
                <Select value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
                  <option value="">— Pilih shift —</option>
                  {opts.data.shifts
                    .filter((s) => s.id !== worker?.shiftId)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.startTime}–{s.endTime}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field label="Catatan (opsional)">
                <Input
                  value={note}
                  maxLength={300}
                  placeholder={kind === 'PINDAH' ? 'Mis. Shift 2 kekurangan orang' : 'Mis. Fredrik Alfa, Daud lanjut jaga KM'}
                  onChange={(e) => setNote(e.target.value)}
                />
              </Field>
              {worker && shiftId && (
                <Alert kind="info">
                  {kind === 'PINDAH' ? (
                    <>
                      Roster {worker.fullName} hari ini diubah dari {worker.shiftName} ke shift yang dipilih. Ia <b>absen wajah di shift barunya</b> dan dibayar{' '}
                      <b>normal 1 × upah per hari</b> (bukan tambahan).
                    </>
                  ) : kind === 'DOBEL' && partial ? (
                    <>
                      {worker.fullName} hanya <b>lanjut sebagian shift</b> (± {String(extraHours).replace('.', ',')} jam, {own?.name} sampai {own?.endTime} → {tgt?.name} sampai {tgt?.endTime}): dibayar{' '}
                      <b>tambahan upah lanjut sebagian shift</b> (nominal diatur di Pengaturan Upah, bawaan Rp 50.000).
                    </>
                  ) : kind === 'DOBEL' ? (
                    <>
                      {worker.fullName} dibayar untuk {fmtDate(date, false)}: {worker.shiftName} + <b>tambahan upah satu shift penuh</b> (nominal di Pengaturan Upah, bawaan Rp 96.154).
                    </>
                  ) : (
                    <>
                      {worker.fullName} sedang Off pada {fmtDate(date, false)} dan dipanggil masuk: dibayar <b>tambahan upah satu shift penuh</b> (nominal di Pengaturan Upah, bawaan Rp 96.154).
                    </>
                  )}
                </Alert>
              )}
              <Button className="w-full" icon="plus" loading={saving} disabled={!userId || !shiftId} onClick={() => save()}>
                {kind === 'PINDAH' ? 'Pindahkan Shift Hari Ini' : 'Simpan Shift Tambahan'}
              </Button>
              {(people ?? []).length === 0 && (
                <p className="text-xs text-amber-700">
                  {kind === 'DOBEL'
                    ? 'Belum ada petugas yang absen masuk pada tanggal ini.'
                    : kind === 'OFF'
                      ? 'Tidak ada petugas yang Off pada tanggal ini.'
                      : 'Semua petugas yang terjadwal hari ini sudah absen masuk.'}
                </p>
              )}
              {kind === 'PINDAH' && (
                <p className="text-xs text-slate-500">
                  Lakukan sebelum batas absen masuk shift tujuan lewat. Petugas yang sedang Off: pakai "Dipanggil saat Off". Yang sudah absen masuk lalu lanjut: pakai "Dobel".
                </p>
              )}
              {kind === 'OFF' && (
                <p className="text-xs text-slate-500">Petugas yang dipanggil saat Off tidak absen lewat wajah (jadwalnya Off). Pastikan ia benar-benar bertugas sebelum dicatat.</p>
              )}
            </div>
          )}
        </Card>

        <Card title="Riwayat 45 hari terakhir" subtitle="Masuk otomatis ke Rekap Upah, slip, dan Daftar Gaji">
          {list.loading && !list.data ? (
            <Loading />
          ) : !list.data ? (
            <Alert>{list.error}</Alert>
          ) : list.data.length === 0 ? (
            <Empty title="Belum ada shift tambahan" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Tanggal</Th>
                  <Th>Petugas</Th>
                  <Th>Jenis</Th>
                  <Th>Shift tambahan</Th>
                  <Th>Menggantikan</Th>
                  <Th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {list.data.map((e) => (
                  <tr key={e.id}>
                    <Td className="whitespace-nowrap">{fmtDate(e.date, false)}</Td>
                    <Td>
                      <PersonCell name={e.fullName} sub={e.note ?? `dicatat ${e.createdBy}`} />
                    </Td>
                    <Td className="whitespace-nowrap">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${e.kind === 'OFF' ? 'bg-violet-100 text-violet-800' : 'bg-sky-100 text-sky-800'}`}>
                        {e.kind === 'OFF' ? 'Saat Off' : 'Dobel'}
                      </span>
                    </Td>
                    <Td className="whitespace-nowrap">{e.shiftName}</Td>
                    <Td>{e.replacesName ?? '—'}</Td>
                    <Td>
                      {(user?.role === 'SUPER_ADMIN' || user?.id === e.createdById) && (
                        <Button variant="ghost" className="!px-2 !py-1 text-xs text-rose-700" onClick={() => remove(e)}>
                          Hapus
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card title="Riwayat pindah shift (30 hari)" subtitle="Bisa dibatalkan pada hari yang sama selama petugas belum absen" className="lg:col-start-2">
          {moves.loading && !moves.data ? (
            <Loading />
          ) : !moves.data ? (
            <Alert>{moves.error}</Alert>
          ) : moves.data.length === 0 ? (
            <Empty title="Belum ada pindah shift" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Tanggal</Th>
                  <Th>Petugas</Th>
                  <Th>Dari → ke</Th>
                  <Th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {moves.data.map((m) => (
                  <tr key={m.id} className={m.undone ? 'opacity-50' : ''}>
                    <Td className="whitespace-nowrap">{fmtDate(m.date, false)}</Td>
                    <Td>
                      <PersonCell name={m.fullName} sub={m.note ?? `dipindah ${m.createdBy}`} />
                    </Td>
                    <Td className="whitespace-nowrap">
                      {m.from} → {m.to}
                      {m.undone && <span className="ml-1 text-xs text-slate-500">(dibatalkan)</span>}
                    </Td>
                    <Td>
                      {!m.undone && m.date === today && (user?.role === 'SUPER_ADMIN' || user?.id === m.createdById) && (
                        <Button variant="ghost" className="!px-2 !py-1 text-xs" onClick={() => undo(m)}>
                          Batalkan
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </div>
    </>
  );
}
