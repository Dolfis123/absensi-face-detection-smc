"""
Penyusun roster dengan Google OR-Tools CP-SAT.

Berbeda dengan penyusun lama (memilih hari demi hari), solver melihat seluruh periode
sekaligus: semua aturan WAJIB pasti dipenuhi, atau solver menyatakan mustahil beserta
kelompok aturan yang bentrok. Aturan "sebaiknya" (pemerataan) dioptimalkan bersamaan.

Isi tiap sel: 'S1', 'S2', 'SG' (Shift Siang), 'FULL' (shift tetap, mis. Shift Penuh
Koordinator), 'OFF', atau None untuk hari libur nasional (tidak dijadwalkan).

Komposisi harian: Shift 1 tepat shift1Count orang, Shift Siang tepat siangCount orang
(hanya yang boleh, mis. bukan petugas perempuan), shift khusus 'X<id>' (mis. Shift Malam) sesuai
jumlah per tanggal, sisanya Shift 2. Karyawan yang shift tetapnya shift khusus itu ikut dihitung;
saat ia Off, penggantinya diambil dari karyawan yang digilir.

Kelompok "tidak boleh satu shift" wajib dipenuhi. Karyawan terpilih untuk pintu masuk diusahakan
cukup di setiap shift (kekurangannya diberi biaya besar, lalu dilaporkan backend).
"""
from __future__ import annotations

import math
from typing import Any

from ortools.sat.python import cp_model

WEEKEND = {0, 6}  # 0 = Minggu, 6 = Sabtu


def _build(req: dict[str, Any], *, short_rest: bool = True, off_cap: bool = True, staffing: bool = True, separate: bool = True, extra: bool = True):
    emps = req["employees"]
    dates = req["dates"]  # [{date, weekday, holiday}]
    off_per_week = int(req.get("offPerWeek", 1))
    n_s1 = int(req.get("shift1Count", 3))
    n_sg = int(req.get("siangCount", 0))
    prev = {int(k): v for k, v in (req.get("prevDay") or {}).items()}

    m = cp_model.CpModel()
    work = [i for i, d in enumerate(dates) if not d["holiday"]]
    wd = [d["weekday"] for d in dates]
    rot = [e for e in emps if not e["fixed"]]
    fixed = [e for e in emps if e["fixed"]]

    S1: dict = {}
    S2: dict = {}
    SG: dict = {}
    OFF: dict = {}
    FULL: dict = {}
    extras = req.get("extras") or []
    XV: dict = {x["key"]: {} for x in extras}
    for e in emps:
        eid = e["id"]
        for i in work:
            OFF[eid, i] = m.NewBoolVar(f"off_{eid}_{i}")
            if e["fixed"]:
                FULL[eid, i] = m.NewBoolVar(f"full_{eid}_{i}")
                m.AddExactlyOne([FULL[eid, i], OFF[eid, i]])
            else:
                S1[eid, i] = m.NewBoolVar(f"s1_{eid}_{i}")
                S2[eid, i] = m.NewBoolVar(f"s2_{eid}_{i}")
                SG[eid, i] = m.NewBoolVar(f"sg_{eid}_{i}")
                mine = []
                for x in extras:
                    v = m.NewBoolVar(f"{x['key']}_{eid}_{i}")
                    XV[x["key"]][eid, i] = v
                    mine.append(v)
                    if x["counts"][i] == 0 or x["key"] in (e.get("blocked") or []):
                        m.Add(v == 0)
                m.AddExactlyOne([S1[eid, i], S2[eid, i], SG[eid, i], OFF[eid, i], *mine])
                if n_sg == 0 or wd[i] in e.get("noSiangDays", []):
                    m.Add(SG[eid, i] == 0)
            # Hari Off hanya pada hari yang diperbolehkan
            if wd[i] not in e["offDays"]:
                m.Add(OFF[eid, i] == 0)
            if not e["fixed"]:
                if wd[i] in e["noShift1Days"]:
                    m.Add(S1[eid, i] == 0)
                if wd[i] in e["noShift2Days"]:
                    m.Add(S2[eid, i] == 0)

    # Minggu = potongan 7 hari dari tanggal mulai
    weeks = [list(range(w, min(w + 7, len(dates)))) for w in range(0, len(dates), 7)]
    with_off = [e for e in emps if e["offDays"]]
    for wk in weeks:
        wk_work = [i for i in wk if not dates[i]["holiday"]]
        if not wk_work:
            continue
        for e in emps:
            allowed = [i for i in wk_work if wd[i] in e["offDays"]]
            m.Add(sum(OFF[e["id"], i] for i in wk_work) == min(off_per_week, len(allowed)))
        if off_cap:
            # Jumlah orang Off per hari dibuat rata, mis. 14 orang × 1 Off ÷ 7 hari = 2
            cap = math.ceil(len(with_off) * off_per_week / len(wk_work))
            for i in wk_work:
                m.Add(sum(OFF[e["id"], i] for e in emps) <= cap)

    # Komposisi harian tetap: Shift 1 = n_s1 orang, Shift Siang = n_sg orang, sisanya Shift 2
    if staffing:
        for i in work:
            m.Add(sum(S1[e["id"], i] for e in rot) == n_s1)
            m.Add(sum(SG[e["id"], i] for e in rot) == n_sg)
            m.Add(sum(S2[e["id"], i] for e in rot) >= 1)

    penalties = []

    # Shift khusus (mis. Shift Malam 1 orang): yang shift tetapnya itu + pengganti = jumlah per hari
    for x in extras:
        holders = [e for e in fixed if e.get("fixedKey") == x["key"]]
        for i in work:
            need = x["counts"][i]
            if need == 0 or not extra:
                continue
            reserve = sum(XV[x["key"]][e["id"], i] for e in rot)
            regular = sum(FULL[e["id"], i] for e in holders)
            if len(holders) <= need:
                m.Add(reserve + regular == need)
            else:
                m.Add(reserve + regular >= need)
                penalties.append(50 * reserve)

    def on(key: str, eid: int, i: int):
        table = S1 if key == "S1" else S2 if key == "S2" else SG if key == "SG" else XV.get(key)
        return table.get((eid, i)) if table is not None else None

    # Jeda istirahat yang melibatkan shift khusus, mis. Shift Malam (pulang 00:00) lalu besok Shift 1
    for a_key, b_key in req.get("restPairs") or []:
        for e in rot:
            eid = e["id"]
            for b in range(len(dates)):
                vb = None if dates[b]["holiday"] else on(b_key, eid, b)
                if vb is None:
                    continue
                if b == 0:
                    if prev.get(eid) != a_key:
                        continue
                    va = 1
                else:
                    va = None if dates[b - 1]["holiday"] else on(a_key, eid, b - 1)
                    if va is None:
                        continue
                if b_key == "S1" and wd[b] in e["noShift2Days"]:
                    z = m.NewBoolVar(f"rx_{a_key}_{eid}_{b}")
                    m.Add(z >= va + vb - 1)
                    penalties.append(3 * z)
                elif short_rest:
                    m.Add(va + vb <= 1)

    # Kelompok yang tidak boleh satu shift di hari yang sama (termasuk yang shiftnya tetap)
    if separate:
        by_id = {e["id"]: e for e in emps}
        keys = ["S1", "S2", "SG", *XV.keys(), *sorted({e["fixedKey"] for e in fixed if e.get("fixedKey") and e["fixedKey"].startswith("F")})]
        for ids in req.get("groups") or []:
            members = [by_id[u] for u in ids if u in by_id]
            for i in work:
                for key in keys:
                    vs = [FULL[e["id"], i] if e["fixed"] else on(key, e["id"], i) for e in members if not e["fixed"] or e.get("fixedKey") == key]
                    vs = [v for v in vs if v is not None]
                    if len(vs) > 1:
                        m.Add(sum(vs) <= 1)

    # Karyawan terpilih untuk pintu masuk: cukup di Shift 1 dan Shift 2 setiap hari
    t = req.get("trusted")
    if t:
        chosen = [e["id"] for e in rot if e["id"] in set(t["ids"])]
        coord = [e["id"] for e in emps if e["id"] in set(t["coordinatorIds"])]
        for i in work:
            need1 = t["s1"]
            if coord and t["coordinatorSlots"]:
                off_all = m.NewBoolVar(f"coordoff_{i}")
                m.Add(off_all >= sum(OFF[c, i] for c in coord) - len(coord) + 1)
                need1 = need1 + t["coordinatorSlots"] * off_all
            for table, need, tag in ((S1, need1, "s1"), (S2, t["s2"], "s2")):
                short = m.NewIntVar(0, 20, f"trust_{tag}_{i}")
                m.Add(short >= need - sum(table[c, i] for c in chosen))
                penalties.append(300 * short)

    # Pulang malam (S2) lalu besok masuk pagi (S1): wajib dihindari, KECUALI besoknya memang
    # wajib Shift 1 karena aturan orang itu (mis. Apriando kuliah malam) — itu hanya dikurangi.
    exempt_count = []
    for e in rot:
        eid = e["id"]
        for a, b in zip(range(len(dates)), range(1, len(dates))):
            if dates[a]["holiday"] or dates[b]["holiday"]:
                continue
            forced_s1 = wd[b] in e["noShift2Days"]
            if forced_s1:
                z = m.NewBoolVar(f"rest_{eid}_{b}")
                m.Add(z >= S2[eid, a] + S1[eid, b] - 1)
                exempt_count.append(z)
            elif short_rest:
                m.Add(S2[eid, a] + S1[eid, b] <= 1)
        first = work[0] if work else None
        if first == 0 and prev.get(eid) == "S2":
            if wd[0] in e["noShift2Days"]:
                z = m.NewBoolVar(f"rest_{eid}_0")
                m.Add(z >= S1[eid, 0])
                exempt_count.append(z)
            elif short_rest:
                m.Add(S1[eid, 0] == 0)
    # Kasus yang dikecualikan itu risiko yang disepakati: cukup dikurangi sedikit, jangan sampai
    # orangnya tidak pernah dapat Shift 2 sama sekali
    penalties.append(3 * sum(exempt_count) if exempt_count else 0)

    # Pulang 21:00 (Shift Siang) lalu masuk 08:30 besoknya: tidak dilarang, tetapi dihindari
    siang_then_s1 = []
    for e in rot:
        eid = e["id"]
        for a, b in zip(range(len(dates)), range(1, len(dates))):
            if dates[a]["holiday"] or dates[b]["holiday"]:
                continue
            z = m.NewBoolVar(f"sgs1_{eid}_{b}")
            m.Add(z >= SG[eid, a] + S1[eid, b] - 1)
            siang_then_s1.append(z)
    if siang_then_s1:
        penalties.append(4 * sum(siang_then_s1))

    # Orang dengan batasan banyak (mis. kuliah 4 hari): di hari bebasnya tetap dapat Shift 2
    # kira-kira sama porsinya dengan karyawan lain (±60% hari kerja)
    for e in rot:
        if len(e["noShift1Days"]) + len(e["noShift2Days"]) <= 1:
            continue
        free = [i for i in work if wd[i] not in e["noShift1Days"] and wd[i] not in e["noShift2Days"]]
        if not free:
            continue
        target = round(len(free) * 6 / 7 * 0.6)
        dev = m.NewIntVar(0, len(free), f"freedev_{e['id']}")
        s2_free = sum(S2[e["id"], i] + SG[e["id"], i] for i in free)
        m.Add(dev >= s2_free - target)
        m.Add(dev >= target - s2_free)
        penalties.append(20 * dev)

    # ── Pemerataan (aturan "sebaiknya") ──
    n_days = len(work)
    group = [e for e in rot if len(e["noShift1Days"]) + len(e["noShift2Days"]) <= 1]
    if len(group) >= 2:
        c1 = {e["id"]: sum(S1[e["id"], i] for i in work) for e in group}
        hi = m.NewIntVar(0, n_days, "s1_max")
        lo = m.NewIntVar(0, n_days, "s1_min")
        for e in group:
            m.Add(hi >= c1[e["id"]])
            m.Add(lo <= c1[e["id"]])
        penalties.append(100 * (hi - lo))

    # Shift Siang dibagi rata di antara yang bebas Shift Siang (pria tanpa batasan hari)
    sg_group = [e for e in rot if not e.get("noSiangDays")]
    if n_sg > 0 and len(sg_group) >= 2:
        csg = {e["id"]: sum(SG[e["id"], i] for i in work) for e in sg_group}
        ghi = m.NewIntVar(0, n_days, "sg_max")
        glo = m.NewIntVar(0, n_days, "sg_min")
        for e in sg_group:
            m.Add(ghi >= csg[e["id"]])
            m.Add(glo <= csg[e["id"]])
        penalties.append(100 * (ghi - glo))

    # Shift khusus dibagi rata di antara yang boleh
    for x in extras:
        can = [e for e in rot if x["key"] not in (e.get("blocked") or [])]
        if len(can) < 2 or not any(x["counts"]):
            continue
        cx = {e["id"]: sum(XV[x["key"]][e["id"], i] for i in work) for e in can}
        xhi = m.NewIntVar(0, n_days, f"{x['key']}_max")
        xlo = m.NewIntVar(0, n_days, f"{x['key']}_min")
        for e in can:
            m.Add(xhi >= cx[e["id"]])
            m.Add(xlo <= cx[e["id"]])
        penalties.append(100 * (xhi - xlo))

    rotating_off = [e for e in emps if len(e["offDays"]) > 1]
    if len(rotating_off) >= 2:
        wkd = {e["id"]: sum(OFF[e["id"], i] for i in work if wd[i] in WEEKEND) for e in rotating_off}
        whi = m.NewIntVar(0, n_days, "we_max")
        wlo = m.NewIntVar(0, n_days, "we_min")
        for e in rotating_off:
            m.Add(whi >= wkd[e["id"]])
            m.Add(wlo <= wkd[e["id"]])
        penalties.append(40 * (whi - wlo))

        # Hari Off bergilir: tiap hari dalam seminggu sebanyak mungkin hanya sekali per orang
        total_off = math.ceil(len(weeks) * off_per_week / 7)
        for e in rotating_off:
            for day in range(7):
                days = [i for i in work if wd[i] == day]
                if not days:
                    continue
                ex = m.NewIntVar(0, len(days), f"wdx_{e['id']}_{day}")
                m.Add(ex >= sum(OFF[e["id"], i] for i in days) - max(1, total_off))
                penalties.append(15 * ex)

        # Teman Off berganti-ganti: dua orang sebaiknya Off bersamaan paling banyak sekali
        for x in range(len(rotating_off)):
            for y in range(x + 1, len(rotating_off)):
                a, b = rotating_off[x]["id"], rotating_off[y]["id"]
                both = []
                for i in work:
                    t = m.NewBoolVar(f"pair_{a}_{b}_{i}")
                    m.Add(t >= OFF[a, i] + OFF[b, i] - 1)
                    both.append(t)
                ex = m.NewIntVar(0, n_days, f"pairx_{a}_{b}")
                m.Add(ex >= sum(both) - 1)
                penalties.append(5 * ex)

    m.Minimize(sum(penalties))
    return m, S1, S2, SG, OFF, FULL, XV, work


def solve(req: dict[str, Any]) -> dict[str, Any]:
    time_limit = float(req.get("timeLimit", 15))
    model, S1, S2, SG, OFF, FULL, XV, work = _build(req)
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = time_limit
    solver.parameters.num_search_workers = 8
    solver.parameters.random_seed = 7
    status = solver.Solve(model)

    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {"status": "INFEASIBLE" if status == cp_model.INFEASIBLE else "UNKNOWN", "reasons": _diagnose(req, time_limit)}

    cells: dict[str, list] = {}
    for e in req["employees"]:
        eid = e["id"]
        row: list = []
        for i in range(len(req["dates"])):
            if i not in work:
                row.append(None)
            elif solver.Value(OFF[eid, i]):
                row.append("OFF")
            elif e["fixed"]:
                row.append("FULL")
            else:
                special = next((k for k, table in XV.items() if solver.Value(table[eid, i])), None)
                row.append(special or "S1" if special or solver.Value(S1[eid, i]) else "SG" if solver.Value(SG[eid, i]) else "S2")
        cells[str(eid)] = row
    return {
        "status": "OPTIMAL" if status == cp_model.OPTIMAL else "FEASIBLE",
        "objective": solver.ObjectiveValue(),
        "wallTime": round(solver.WallTime(), 2),
        "cells": cells,
    }


def _diagnose(req: dict[str, Any], time_limit: float) -> list[str]:
    """Cari kelompok aturan yang membuat roster mustahil, dengan melonggarkannya satu per satu."""
    checks = [
        ("separate", "Kelompok yang tidak boleh satu shift tidak bisa dipisah setiap hari (anggota terlalu banyak dibanding jumlah shift, atau aturan harinya memaksa shift yang sama)."),
        ("extra", "Jumlah orang di shift khusus (mis. Shift Malam) tidak bisa dipenuhi setiap hari (kurang orang yang boleh di shift itu)."),
        ("short_rest", "Aturan pulang malam → besok masuk pagi tidak bisa dipenuhi untuk semua orang di periode ini."),
        ("off_cap", "Jumlah orang Off per hari tidak bisa dibuat rata (terlalu banyak yang hanya boleh Off di hari yang sama)."),
        ("staffing", "Jumlah orang Shift 1 dan Shift Siang per hari tidak bisa dipenuhi setiap hari (kurang orang yang boleh di shift itu)."),
    ]
    reasons = []
    for flag, text in checks:
        model, *_ = _build(req, **{flag: False})
        s = cp_model.CpSolver()
        s.parameters.max_time_in_seconds = min(5.0, time_limit)
        s.parameters.num_search_workers = 8
        if s.Solve(model) in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            reasons.append(text)
    if not reasons:
        reasons.append("Aturan karyawan (hari boleh Off, tidak bisa Shift 1/2/Siang) saling bertentangan. Periksa Aturan Karyawan.")
    return reasons
