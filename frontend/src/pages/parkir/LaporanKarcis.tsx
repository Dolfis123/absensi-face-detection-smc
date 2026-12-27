import { useState } from 'react';
import { useLoad } from '../../components/attendance';
import { useFeedback } from '../../components/feedback';
import { Alert, Button, Card, cx, Empty, Field, Input, Loading, StatCard, Table, Td, Th } from '../../components/ui';
import { api, downloadFile, errMsg, openProtectedFile } from '../../lib/api';
import { addDays, fmtDate, mondayOf, todayWIT } from '../../lib/format';
import { rupiah, TicketUsage } from '../../lib/parking';
import { StatusPill } from './shared';

interface Sums {
  car: TicketUsage;
  motor: TicketUsage;
  revenueCar: number;
  revenueMotor: number;
  revenue: number;
  deposited: number;
  pending: number;
  diff: number;
}
interface Line extends Sums {
  key: string;
  date: string;
  guardId: number;
  guardName: string;
  collectorName: string | null;
  source: 'PENYERAHAN' | 'LANGSUNG';
  note: string | null;
}
interface Report {
  from: string;
  to: string;
  /** false = penanggung jawab karcis, hanya bagiannya sendiri */
  full: boolean;
  currentRates: { car: number; motor: number };
  rates: { car: number[]; motor: number[] };
  stock: { type: 'MOBIL' | 'MOTOR'; opening: number | null; received: number; closing: number | null }[];
  totals: Sums;
  days: (Sums & { date: string; receivedCar: number; receivedMotor: number })[];
  guards: (Sums & { guardId: number; guardName: string; times: number })[];
  lines: Line[];
  pending: Line[];
  held: { id: number; date: string; guardName: string; car: number; motor: number; changeCash: number }[];
  deposits: { id: number; date: string; by: string; ticketCar: number; ticketMotor: number; expected: number; amount: number; status: string; reviewedBy: string | null; note: string | null; reviewNote: string | null; hasPhoto: boolean }[];
}
const n = (x: number) => x.toLocaleString('id-ID');
const pair = (a: number, b: number) => `${n(a)} / ${n(b)}`;
const Diff = ({ value }: { value: number }) => <span className={cx('font-semibold', value === 0 ? 'text-emerald-700' : 'text-rose-700')}>{rupiah(value)}</span>;

/** Laporan karcis (diambil, dipakai, sisa) dan uang (seharusnya, disetor, belum disetor, selisih) per periode. */
export function LaporanKarcis() {
  const { toast } = useFeedback();
  const today = todayWIT();
  const [range, setRange] = useState({ from: today, to: today });
  const [busy, setBusy] = useState<string | null>(null);
  const [openGuard, setOpenGuard] = useState<number | null>(null);
  const query = `from=${range.from}&to=${range.to}`;
  const { data, error, loading } = useLoad(() => api.get<Report>(`/parking/ticket-report?${query}`), [query]);

  async function download(ext: 'pdf' | 'xlsx') {
    setBusy(ext);
    try {
      await downloadFile(`/parking/ticket-report/export.${ext}?${query}`, `laporan-karcis-uang_${range.from === range.to ? range.from : `${range.from}_sd_${range.to}`}.${ext}`);
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setBusy(null);
    }
  }
  const monthStart = `${today.slice(0, 7)}-01`;
  const prevEnd = addDays(monthStart, -1);
  const quick = (label: string, from: string, to: string) => (
    <button
      key={label}
      type="button"
      onClick={() => setRange({ from, to })}
      className={cx('rounded-full border px-3 py-1 text-xs', range.from === from && range.to === to ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50')}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap gap-2">
          {quick('Hari ini', today, today)}
          {quick('Kemarin', addDays(today, -1), addDays(today, -1))}
          {quick('Minggu ini', mondayOf(today), today)}
          {quick('Bulan ini', monthStart, today)}
          {quick('Bulan lalu', `${prevEnd.slice(0, 7)}-01`, prevEnd)}
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <Field label="Dari tanggal">
            <Input type="date" value={range.from} max={today} onChange={(e) => e.target.value && setRange({ from: e.target.value, to: e.target.value > range.to ? e.target.value : range.to })} />
          </Field>
          <Field label="Sampai tanggal">
            <Input type="date" value={range.to} min={range.from} max={today} onChange={(e) => e.target.value && setRange({ from: e.target.value < range.from ? e.target.value : range.from, to: e.target.value })} />
          </Field>
          <Button icon="download" loading={busy === 'pdf'} disabled={!data} onClick={() => download('pdf')}>
            Unduh PDF
          </Button>
          <Button variant="secondary" icon="download" loading={busy === 'xlsx'} disabled={!data} onClick={() => download('xlsx')}>
            Unduh Excel
          </Button>
        </div>
      </Card>
      {error ? <Alert>{error}</Alert> : !data ? <Loading /> : <div className={cx('space-y-4', loading && 'opacity-60')}>{body(data)}</div>}
    </div>
  );

  function body(d: Report) {
    const t = d.totals;
    const [car, motor] = d.stock;
    const old = d.pending.filter((p) => p.date < d.from);
    const pendingAll = d.pending.reduce((a, p) => a + p.pending, 0);
    const rate = (used: number[], now: number) => (used.length ? used : [now]).map(rupiah).join(' / ');
    const row = (label: string, a: number, b: number, o: { money?: boolean; bold?: boolean } = {}) => {
      const f = o.money ? rupiah : n;
      return (
        <tr key={label} className={o.bold ? 'font-semibold' : ''}>
          <Td>{label}</Td>
          <Td className="text-right">{f(a)}</Td>
          <Td className="text-right">{f(b)}</Td>
          <Td className="text-right">{f(a + b)}</Td>
        </tr>
      );
    };
    const moneyRow = (label: string, value: number, node?: JSX.Element) => (
      <tr key={label}>
        <Td>{label}</Td>
        <Td />
        <Td />
        <Td className="text-right">{node ?? rupiah(value)}</Td>
      </tr>
    );
    return (
      <>
        {!d.full && <Alert kind="info">Laporan ini hanya berisi karcis dan uang yang Anda urus sendiri.</Alert>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard label="Karcis dipakai (mobil / motor)" value={pair(t.car.sold, t.motor.sold)} icon="fileText" />
          <StatCard label="Uang seharusnya" value={rupiah(t.revenue)} icon="chart" />
          <StatCard label="Sudah disetor" value={rupiah(t.deposited)} icon="check" />
          <StatCard label="Belum disetor" value={rupiah(t.pending)} icon="clock" />
        </div>
        {t.diff !== 0 && (
          <Alert>
            {t.diff < 0 ? `Uang kurang ${rupiah(-t.diff)}` : `Uang lebih ${rupiah(t.diff)}`} dibanding karcis yang dipakai. Lihat rincian per penjaga di bawah.
          </Alert>
        )}
        {d.held.length > 0 && (
          <Alert kind="info">
            Belum dihitung, jadi belum masuk angka di laporan ini: {d.held.map((h) => `${h.guardName} (${fmtDate(h.date, false)}, ${h.car} mobil, ${h.motor} motor)`).join('; ')}.
          </Alert>
        )}
        <Card title="Ringkasan" subtitle={`Tarif: mobil ${rate(d.rates.car, d.currentRates.car)}, motor ${rate(d.rates.motor, d.currentRates.motor)}. Dihitung menurut tanggal jaga, walau uangnya baru disetor besoknya.`}>
          <Table>
            <thead>
              <tr>
                <Th>Keterangan</Th>
                <Th className="text-right">Mobil</Th>
                <Th className="text-right">Motor</Th>
                <Th className="text-right">Total</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {car.opening !== null && row('Sisa sebelum periode ini', car.opening, motor.opening ?? 0)}
              {row('Diambil dari kantor', car.received, motor.received)}
              {row('Dipakai', t.car.sold, t.motor.sold, { bold: true })}
              {row('Rusak / hilang', t.car.voided, t.motor.voided)}
              {car.closing !== null && row('Sisa akhir periode', car.closing, motor.closing ?? 0)}
              {row('Uang seharusnya', t.revenueCar, t.revenueMotor, { money: true, bold: true })}
              {moneyRow('Sudah disetor ke kantor', t.deposited)}
              {moneyRow('Belum disetor', t.pending)}
              {moneyRow('Selisih (minus = uang kurang)', t.diff, <Diff value={t.diff} />)}
            </tbody>
          </Table>
        </Card>

        <Card title="Rincian per penjaga" subtitle="Klik nama untuk melihat tiap hitungannya">
          {d.guards.length === 0 ? (
            <Empty title="Belum ada karcis yang dihitung di periode ini" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Penjaga</Th>
                  <Th className="text-center">Diterima M/T</Th>
                  <Th className="text-center">Dipakai M/T</Th>
                  <Th className="text-center">Rusak M/T</Th>
                  <Th className="text-right">Uang seharusnya</Th>
                  <Th className="text-right">Disetor</Th>
                  <Th className="text-right">Belum disetor</Th>
                  <Th className="text-right">Selisih</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {d.guards.flatMap((g) => {
                  const cells = (x: Sums) => (
                    <>
                      <Td className="text-center">{pair(x.car.given, x.motor.given)}</Td>
                      <Td className="text-center">{pair(x.car.sold, x.motor.sold)}</Td>
                      <Td className="text-center">{pair(x.car.voided, x.motor.voided)}</Td>
                      <Td className="text-right">{rupiah(x.revenue)}</Td>
                      <Td className="text-right">{rupiah(x.deposited)}</Td>
                      <Td className="text-right">{rupiah(x.pending)}</Td>
                      <Td className="text-right">
                        <Diff value={x.diff} />
                      </Td>
                    </>
                  );
                  const open = openGuard === g.guardId;
                  return [
                    <tr key={g.guardId}>
                      <Td>
                        <button type="button" aria-expanded={open} className="text-left font-semibold text-brand-700 hover:underline" onClick={() => setOpenGuard(open ? null : g.guardId)}>
                          {g.guardName}
                        </button>
                        <div className="text-xs text-slate-500">{g.times}× jaga</div>
                      </Td>
                      {cells(g)}
                    </tr>,
                    ...(open ? d.lines.filter((l) => l.guardId === g.guardId) : []).map((l) => (
                      <tr key={l.key} className="bg-slate-50 text-xs">
                        <Td>
                          {fmtDate(l.date, false)}
                          <div className="text-slate-500">{l.source === 'LANGSUNG' ? 'Setor langsung' : `Dihitung ${l.collectorName ?? '?'}`}</div>
                          {l.note && <div className="text-slate-600">“{l.note}”</div>}
                        </Td>
                        {cells(l)}
                      </tr>
                    )),
                  ];
                })}
              </tbody>
            </Table>
          )}
        </Card>

        <Card title="Uang yang belum disetor" subtitle="Sudah dihitung, tetapi belum sampai ke kantor. Termasuk dari tanggal sebelum periode ini.">
          {d.pending.length === 0 ? (
            <Empty icon="check" title="Semua uang yang dihitung sudah disetor" />
          ) : (
            <>
              <ul className="divide-y divide-slate-100 text-sm">
                {d.pending.map((p) => (
                  <li key={p.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>
                      <b>{p.guardName}</b> · {fmtDate(p.date, false)}
                      <span className="block text-xs text-slate-500">Uang di {p.collectorName ?? '?'}</span>
                    </span>
                    <b>{rupiah(p.pending)}</b>
                  </li>
                ))}
              </ul>
              <p className="mt-2 border-t border-slate-200 pt-2 text-right text-sm font-semibold">
                Total {rupiah(pendingAll)}
                {old.length > 0 && <span className="block text-xs font-normal text-slate-500">termasuk {rupiah(old.reduce((a, p) => a + p.pending, 0))} dari sebelum periode ini</span>}
              </p>
            </>
          )}
        </Card>

        {d.days.length > 1 && (
          <Card title="Rincian per hari">
            <Table>
              <thead>
                <tr>
                  <Th>Tanggal</Th>
                  <Th className="text-center">Diambil M/T</Th>
                  <Th className="text-center">Dipakai M/T</Th>
                  <Th className="text-right">Uang seharusnya</Th>
                  <Th className="text-right">Disetor</Th>
                  <Th className="text-right">Belum disetor</Th>
                  <Th className="text-right">Selisih</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {d.days.map((x) => (
                  <tr key={x.date}>
                    <Td className="whitespace-nowrap">{fmtDate(x.date, false)}</Td>
                    <Td className="text-center">{pair(x.receivedCar, x.receivedMotor)}</Td>
                    <Td className="text-center">{pair(x.car.sold, x.motor.sold)}</Td>
                    <Td className="text-right">{rupiah(x.revenue)}</Td>
                    <Td className="text-right">{rupiah(x.deposited)}</Td>
                    <Td className="text-right">{rupiah(x.pending)}</Td>
                    <Td className="text-right">
                      <Diff value={x.diff} />
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        )}

        {d.deposits.length > 0 && (
          <Card title="Setoran ke kantor" subtitle="Setoran yang memuat karcis di periode ini">
            <ul className="divide-y divide-slate-100 text-sm">
              {d.deposits.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>
                    <b>{rupiah(s.amount)}</b> · {s.by} · disetor {fmtDate(s.date, false)}
                    <span className="block text-xs text-slate-500">
                      {s.ticketCar} mobil, {s.ticketMotor} motor = {rupiah(s.expected)}
                      {s.note && ` · ${s.note}`}
                    </span>
                    {s.reviewNote && <span className="block text-xs text-rose-700">{s.reviewNote}</span>}
                  </span>
                  <span className="flex items-center gap-2">
                    {s.hasPhoto && (
                      <Button variant="ghost" className="!px-2 !py-1 text-xs" onClick={() => openProtectedFile(`/parking/deposits/${s.id}/photo`)}>
                        Bukti
                      </Button>
                    )}
                    <StatusPill status={s.status} />
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </>
    );
  }
}
