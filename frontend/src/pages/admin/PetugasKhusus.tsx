import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { Alert, Button, Card, cx, Empty, Field, Input, Loading, PageHeader, Table, Td, Th } from '../../components/ui';
import { api, errMsg, Role } from '../../lib/api';

interface Group {
  name: string;
  userIds: number[];
}
interface Duties {
  gateTrusted: number[];
  collectors: number[];
  groups: Group[];
  /** Hanya boleh di pos ini; tidak ada / kosong = semua pos */
  allowedPosts: Record<string, string[]>;
}
interface DutiesResponse extends Duties {
  employees: { id: number; fullName: string; nik: string; role: Role }[];
  posts: { code: string; area: string; name: string }[];
  trustedPosts: { code: string; area: string; name: string; capacity?: number }[];
}
const toggle = (xs: number[], id: number) => (xs.includes(id) ? xs.filter((x) => x !== id) : [...xs, id]);

/** Siapa yang boleh di pintu masuk, siapa penanggung jawab karcis, dan siapa yang tidak boleh satu shift. */
export default function PetugasKhusus() {
  const { toast } = useFeedback();
  const { data, error, loading, reload } = useLoad(() => api.get<DutiesResponse>('/admin/roster/duties'));
  const [draft, setDraft] = useState<Duties | null>(null);
  const [saving, setSaving] = useState(false);
  const saved = useMemo<Duties>(() => ({ gateTrusted: data?.gateTrusted ?? [], collectors: data?.collectors ?? [], groups: data?.groups ?? [], allowedPosts: data?.allowedPosts ?? {} }), [data]);
  if (loading && !data) return <Loading />;
  if (!data) return <Alert>{error}</Alert>;
  const v = draft ?? saved;
  const set = (patch: Partial<Duties>) => setDraft({ ...v, ...patch });
  const setGroup = (i: number, patch: Partial<Group>) => set({ groups: v.groups.map((g, j) => (j === i ? { ...g, ...patch } : g)) });
  const allCodes = data.posts.map((p) => p.code);
  const postsOf = (id: number) => (v.allowedPosts[id]?.length ? v.allowedPosts[id] : allCodes);
  const togglePost = (id: number, code: string) => {
    const now = postsOf(id);
    const next = allCodes.filter((c) => (c === code ? !now.includes(c) : now.includes(c)));
    if (next.length === 0) return toast('Minimal satu pos harus dipilih', 'error');
    set({ allowedPosts: { ...v.allowedPosts, [id]: next.length === allCodes.length ? [] : next } });
  };
  const small = v.groups.find((g) => g.userIds.length < 2 || !g.name.trim());

  async function save() {
    setSaving(true);
    try {
      await api.put('/admin/roster/duties', v);
      toast('Petugas khusus disimpan. Pos di roster ke depan sudah disesuaikan.');
      setDraft(null);
      reload();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Petugas Khusus"
        subtitle="Tentukan siapa yang boleh menjaga pintu masuk, siapa yang mengurus karcis & uang, dan siapa yang tidak boleh satu shift."
        actions={
          <div className="flex gap-2">
            {draft && (
              <Button variant="secondary" onClick={() => setDraft(null)}>
                Batal
              </Button>
            )}
            <Button icon="check" onClick={save} loading={saving} disabled={!draft || !!small}>
              Simpan
            </Button>
          </div>
        }
      />
      <Card
        className="mb-4"
        title="Pos yang boleh dijaga"
        subtitle="Klik pos untuk mematikan atau menyalakannya. Karyawan tidak akan pernah ditempatkan di pos yang dimatikan, dan tidak mendapat shift yang tidak punya pos untuknya."
      >
        <div className="divide-y divide-slate-100">
          {data.employees.map((e) => {
            const now = postsOf(e.id);
            return (
              <div key={e.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
                <div className="w-full text-sm font-medium sm:w-56">
                  {e.fullName}
                  {e.role === 'KOORDINATOR' && <span className="font-normal text-slate-500"> (Koordinator)</span>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {data.posts.map((p) => {
                    const on = now.includes(p.code);
                    return (
                      <button
                        key={p.code}
                        type="button"
                        aria-pressed={on}
                        aria-label={`${e.fullName} boleh di ${p.code}`}
                        title={`${p.area} — ${p.name}`}
                        onClick={() => togglePost(e.id, p.code)}
                        className={cx('rounded-lg px-3 py-1.5 text-xs font-semibold ring-1 transition', on ? 'bg-brand-600 text-white ring-brand-600' : 'bg-white text-slate-400 line-through ring-slate-200 hover:bg-slate-50')}
                      >
                        {p.code}
                      </button>
                    );
                  })}
                </div>
                <span className="text-xs text-slate-500">{now.length === allCodes.length ? 'Semua pos' : `Hanya ${now.join(' / ')}`}</span>
              </div>
            );
          })}
        </div>
        <p className="mt-3 text-xs text-slate-500">
          {data.posts.map((p) => `${p.code} = ${p.name} ${p.area.replace(/\s*—.*$/, '').replace(/^Lobi\s+/i, '')}`).join(' · ')}. Pilihan untuk Koordinator berlaku bila posnya diatur bergilir di Roster Otomatis.
        </p>
      </Card>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Pintu masuk & karcis" subtitle="Centang karyawan yang dipercaya. Pintu keluar dan area parkiran tetap boleh diisi semua karyawan.">
          <Table>
            <thead>
              <tr>
                <Th>Karyawan</Th>
                <Th className="text-center">Boleh jaga pintu masuk</Th>
                <Th className="text-center">Penanggung jawab karcis</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {data.employees.map((e) => (
                <tr key={e.id}>
                  <Td className="font-medium">{e.fullName}</Td>
                  <Td className="text-center">
                    {e.role === 'KOORDINATOR' ? (
                      <span className="text-xs text-slate-500">Koordinator, selalu boleh</span>
                    ) : (
                      <input type="checkbox" className="h-5 w-5" aria-label={`${e.fullName} boleh jaga pintu masuk`} checked={v.gateTrusted.includes(e.id)} onChange={() => set({ gateTrusted: toggle(v.gateTrusted, e.id) })} />
                    )}
                  </Td>
                  <Td className="text-center">
                    <input type="checkbox" className="h-5 w-5" aria-label={`${e.fullName} penanggung jawab karcis`} checked={v.collectors.includes(e.id)} onChange={() => set({ collectors: toggle(v.collectors, e.id) })} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="mt-3 space-y-2 text-sm text-slate-600">
            <p>
              <b>Pintu masuk:</b> {data.trustedPosts.length ? data.trustedPosts.map((p) => `${p.name} ${p.area.replace(/\s*—.*$/, '')} (${p.code}, ${p.capacity ?? 1} orang)`).join(', ') : 'belum ada pos bertanda "Hanya petugas terpilih"'}. Jumlah orang per pintu diatur di{' '}
              <Link className="font-semibold text-brand-700 underline" to="/app/roster-otomatis">
                Roster Otomatis → Pos Penempatan
              </Link>
              .
            </p>
            <p>
              <b>Penanggung jawab karcis</b> mengambil karcis di kantor, menyerahkannya ke penjaga pintu masuk, lalu menghitung sisa karcis dan uang untuk disetor ke kantor.
            </p>
            {v.gateTrusted.length === 0 && <Alert kind="info">Belum ada yang dicentang untuk pintu masuk, jadi sementara semua karyawan masih bisa ditempatkan di sana.</Alert>}
          </div>
        </Card>

        <Card
          title="Tidak boleh satu shift"
          subtitle="Anggota satu kelompok tidak pernah dijadwalkan di shift yang sama pada hari yang sama, supaya peran penting terbagi."
          actions={
            <Button variant="secondary" icon="plus" disabled={v.groups.length >= 20} onClick={() => set({ groups: [...v.groups, { name: `Kelompok ${v.groups.length + 1}`, userIds: [] }] })}>
              Tambah Kelompok
            </Button>
          }
        >
          {v.groups.length === 0 ? (
            <Empty icon="users" title="Belum ada kelompok" />
          ) : (
            <div className="space-y-4">
              {v.groups.map((g, i) => (
                <div key={i} className="rounded-xl p-3 ring-1 ring-slate-200">
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <Field label="Nama kelompok">
                        <Input value={g.name} maxLength={40} onChange={(e) => setGroup(i, { name: e.target.value })} />
                      </Field>
                    </div>
                    <Button variant="ghost" onClick={() => set({ groups: v.groups.filter((_, j) => j !== i) })}>
                      Hapus
                    </Button>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {data.employees.map((e) => {
                      const on = g.userIds.includes(e.id);
                      return (
                        <button
                          key={e.id}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setGroup(i, { userIds: toggle(g.userIds, e.id) })}
                          className={cx('rounded-lg px-2.5 py-1.5 text-xs font-semibold ring-1 transition', on ? 'bg-brand-600 text-white ring-brand-600' : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50')}
                        >
                          {e.fullName}
                        </button>
                      );
                    })}
                  </div>
                  {g.userIds.length < 2 && <p className="mt-2 text-xs text-amber-700">Pilih minimal 2 orang.</p>}
                  {g.userIds.length > 3 && <p className="mt-2 text-xs text-amber-700">Makin banyak anggota makin sulit dipisah: setiap hari tiap anggota yang masuk butuh shift berbeda.</p>}
                </div>
              ))}
            </div>
          )}
          <p className="mt-3 text-xs text-slate-500">Berlaku saat menyusun Roster Otomatis berikutnya. Bila roster diubah manual dan melanggar, sistem memberi peringatan sebelum menyimpan.</p>
        </Card>
      </div>
    </>
  );
}
