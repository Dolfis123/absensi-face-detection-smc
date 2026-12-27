import { useEffect, useState } from 'react';
import { api, errMsg } from '../lib/api';
import { addDays, fmtDate, todayWIT } from '../lib/format';
import { useFeedback } from './feedback';
import { Alert, Button, Field, Input, Loading, Modal } from './ui';

interface Target {
  id: number;
  name: string;
  count: number;
}
interface Plan {
  from: string;
  moves: { userId: number; fullName: string; date: string; toShiftId: number }[];
  warnings: string[];
  /** Jadwal Siang sebelum tanggal mulai yang dibiarkan */
  kept: number;
  shift1: Target;
  shift2: Target;
}

/** Matikan Shift Siang: pilih tanggal mulai, lihat pembagian petugasnya, lalu setujui. */
export function MatikanSiang({ open, ...rest }: { open: boolean; onClose: () => void; onDone: () => void }) {
  return open ? <Form {...rest} /> : null;
}

function Form({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { toast } = useFeedback();
  const tomorrow = addDays(todayWIT(), 1);
  const [from, setFrom] = useState(tomorrow);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    setPlan(null);
    setError('');
    api
      .post<Plan>('/admin/shifts/siang/off', { from, dryRun: true })
      .then((p) => live && setPlan(p))
      .catch((e) => live && setError(errMsg(e)));
    return () => {
      live = false;
    };
  }, [from]);

  async function apply() {
    setSaving(true);
    try {
      const r = await api.post<Plan>('/admin/shifts/siang/off', { from });
      toast(`Shift Siang dimatikan. ${r.shift1.count} jadwal pindah ke ${r.shift1.name}, ${r.shift2.count} ke ${r.shift2.name}.`);
      onDone();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  const dates = [...new Set(plan?.moves.map((m) => m.date) ?? [])];
  const names = (date: string, t: Target) =>
    plan!.moves
      .filter((m) => m.date === date && m.toShiftId === t.id)
      .map((m) => m.fullName)
      .join(', ') || '—';

  return (
    <Modal open title="Matikan Shift Siang" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">Petugas yang sudah dijadwalkan Shift Siang dibagi sama banyak ke Shift 1 dan Shift 2. Shift Siang tidak dihapus dan bisa diaktifkan lagi kapan saja.</p>
        <Field label="Mulai tanggal" hint="Beri jarak supaya petugas sempat tahu jam masuk barunya.">
          <Input type="date" min={tomorrow} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </Field>
        {error && <Alert>{error}</Alert>}
        {!plan && !error && <Loading />}
        {plan && (
          <>
            {plan.moves.length === 0 ? (
              <Alert kind="info">Tidak ada jadwal Shift Siang mulai tanggal ini, jadi tidak ada yang perlu dipindah.</Alert>
            ) : (
              <div className="max-h-64 overflow-y-auto rounded-xl ring-1 ring-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-50 text-slate-500">
                    <tr>
                      <th className="px-3 py-2">Tanggal</th>
                      <th className="px-3 py-2">
                        Ke {plan.shift1.name} ({plan.shift1.count})
                      </th>
                      <th className="px-3 py-2">
                        Ke {plan.shift2.name} ({plan.shift2.count})
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dates.map((d) => (
                      <tr key={d}>
                        <td className="whitespace-nowrap px-3 py-2 font-medium">{fmtDate(d, false)}</td>
                        <td className="px-3 py-2">{names(d, plan.shift1)}</td>
                        <td className="px-3 py-2">{names(d, plan.shift2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {plan.kept > 0 && <p className="text-xs text-slate-500">{plan.kept} jadwal Shift Siang sebelum tanggal ini tetap berjalan dan tetap bisa diabsen.</p>}
            {plan.warnings.length > 0 && (
              <Alert kind="info">
                Perlu diperiksa setelah disimpan:
                <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-4">
                  {plan.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Alert>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Batal
          </Button>
          <Button onClick={apply} loading={saving} disabled={!plan}>
            Matikan Shift Siang
          </Button>
        </div>
      </div>
    </Modal>
  );
}
