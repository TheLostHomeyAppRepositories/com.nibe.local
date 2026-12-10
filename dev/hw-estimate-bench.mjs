#!/usr/bin/env node
// Benchmark hot water (V40 litres) estimate models against a house water meter and run energy.
//
//   node dev/hw-estimate-bench.mjs <trace.jsonl> [--tank 175] [--mix 39] [--gain 1.6] [--front 33]
//        [--events] [--hold] [--series out.csv] [--refs out.csv] [--falls out.csv] [--pre out.csv] [--scores out.csv]
//        [--variants out.csv]
//
// The trace is the 1-minute logger format: {t, bt6, bt7, heat, prio, hz, litres, water, flow}, t in UTC.
// The meter (water) counts ALL house water, hot and cold, and the heat counter is the pump's own.
// Both are used only to build the references; no model reads either (the "learned" model reads
// the heat counter, which every owner has). Method and results: tasks/hotwater-estimate-bench.md.
//
// Scoring is leave-one-day-out: for each local day, parameters are fitted on every other day and
// that day's points are scored with them. Every number reported is a held-out number.

import fs from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d/.test(a));
const opt = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : dflt;
};
const V = Number(opt('tank', 175));
const MIX = 40;
const TMIX = Number(opt('mix', 39));          // assumed tap mix temperature for the meter reference
const LOCAL_OFFSET_H = 1;                     // Stockholm in winter
const C_KWH = 1.163e-3;                       // kWh per litre per kelvin
// The pump's hot water heat counter books more than the tank takes: 1.64x and 1.72x on runs from
// a near-empty tank whose content the sensors pin down. See the doc.
const GAIN = Number(opt('gain', 1.6));
// The hot/cold front is not a step: BT6 takes 23-37 hot litres (median 33) to go from 85 % to 15 %
// of the way between inlet and top on clean draws. Its heat below 40 °C is not V40.
const FRONT_L = Number(opt('front', 33));
const TOP_DECAY_K_PER_H = 0.4;                // idle BT7 cooling measured 0.25-0.5 K/h (median 0.34)

const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
for (const r of rows) {
    r.ms = Date.parse(r.t);
    r.local = new Date(r.ms + LOCAL_OFFSET_H * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    r.day = r.local.slice(0, 10);
}
const N = rows.length;

// ---- inlet, learned the way the app does: lowest daily BT6 minimum of PRIOR days, clamp 2..20
const dayMin = new Map();
for (const r of rows) dayMin.set(r.day, Math.min(dayMin.get(r.day) ?? Infinity, r.bt6));
const days = [...dayMin.keys()];
const inletFor = new Map();
for (const d of days) {
    const prior = days.filter((x) => x < d).map((x) => dayMin.get(x));
    const low = prior.length ? Math.min(...prior) : NaN;
    inletFor.set(d, low >= 2 && low <= 20 ? low : 10);
}
for (const r of rows) r.tin = inletFor.get(r.day);
const theta6 = (r) => Math.min(1, Math.max(0, (r.bt6 - r.tin) / (r.bt7 - r.tin)));

// ---- hot water runs: priority 20, gaps <= 5 min merged
const charges = [];
for (let i = 0; i < N; i++) {
    if (rows[i].prio !== 20) continue;
    const last = charges[charges.length - 1];
    if (last && i - last.end <= 5) last.end = i;
    else charges.push({start: i, end: i});
}
for (const c of charges) c.complete = c.end + 3 < N && rows[c.end + 1].prio !== 20;
const inCharge = new Uint8Array(N);
for (const c of charges) for (let i = c.start; i <= c.end; i++) inCharge[i] = 1;

// ---- draws: meter episodes, gaps <= 10 min merged (a shower with pauses is one draw)
const draws = [];
for (let i = 1; i < N; i++) {
    const dw = rows[i].water - rows[i - 1].water;
    if (dw <= 0) continue;
    const last = draws[draws.length - 1];
    if (last && i - last.end <= 10) { last.end = i; last.litres += dw; last.maxStep = Math.max(last.maxStep, dw); }
    else draws.push({start: i, end: i, litres: dw, maxStep: dw});
}
for (const d of draws) {
    d.lumpy = d.maxStep > 25; // the meter stalls, then books a lump: the litres are real, the minutes are not
    d.charge = inCharge.slice(Math.max(0, d.start - 2), d.end + 1).some((x) => x);
}

// ---- references -------------------------------------------------------------------------------
const f40 = (t, tin) => (t > MIX ? (t - tin) / (MIX - tin) : 0);
// V40 of a near-uniform tank, from the sensors alone (a full tank after a run).
const v40Uniform = (r) => { const t = (r.bt6 + r.bt7) / 2; return V * f40(t, r.tin); };
const kOf = (tin) => (TMIX - tin) / (MIX - tin);
// V40-equivalent heat sitting below 40 °C in a front of FRONT_L litres running inlet -> top.
const sub40 = (top, tin) => (top > MIX ? FRONT_L * (MIX - tin) / (2 * (top - tin)) : 0);

// (1) Crossing draws: meter x mix factor. Model-free: no estimate is read.
const settleAfter = 20;
const DRAWS = [];
for (const d of draws) {
    if (d.litres < 20 || d.charge || d.lumpy) continue;
    const nextCharge = charges.find((c) => c.start > d.end);
    const a = d.start - 2, b = Math.min(N - 1, d.end + settleAfter, nextCharge ? nextCharge.start - 1 : N);
    if (b - d.end < 5) continue;
    if (draws.find((x) => x.start > d.end && x.start <= b)) continue;
    const r0 = rows[a];
    const minTh = Math.min(...rows.slice(d.start, b + 1).map(theta6));
    const kind = theta6(r0) < 0.5 ? 'hidden' : minTh < 0.5 ? 'crossing' : 'above';
    DRAWS.push({d, a, b, kind, day: r0.day, truthFall: d.litres * kOf(r0.tin), bt6: [r0.bt6, Math.min(...rows.slice(d.start, b + 1).map((r) => r.bt6))], bt7: [r0.bt7, rows[b].bt7]});
}
const CROSS = DRAWS.filter((x) => x.kind === 'crossing');

// (2) Before each run: run energy, minus the front's sub-40 heat when a front is in the tank.
const PRE = [];
for (let ci = 1; ci < charges.length; ci++) {
    const c = charges[ci], i = c.start - 1;
    if (!c.complete) continue;
    const end = Math.min(N - 1, c.end + 3);
    const during = rows[c.end].water - rows[c.start].water;
    if (during > 10) continue;
    const r = rows[i], after = rows[end];
    const kwh = after.heat - rows[c.start].heat;
    const full = v40Uniform(after);
    const front = theta6(r) < 0.85 ? sub40(r.bt7, r.tin) : 0;
    const raw = full - kwh / GAIN / (C_KWH * (MIX - r.tin));
    // With BT7 below 40 nothing in the tank is V40; the heat still in it is warm, not usable.
    const ref = r.bt7 < MIX ? 0 : Math.max(0, raw - front);
    PRE.push({ci, i, day: r.day, ref, raw, front, full, kwh, empty: r.bt7 < MIX, th6: theta6(r)});
}

// ---- models ------------------------------------------------------------------------------------
// (a) today's app model, verbatim from lib/hotwater.ts usableLitres()
function linear() {
    return (r) => {
        const hot = Math.max(r.bt7, r.bt6), cold = Math.min(r.bt7, r.bt6), tin = r.tin;
        if (hot <= MIX) return 0;
        if (cold >= MIX) return V * ((hot + cold) / 2 - tin) / (MIX - tin);
        const above = (hot - MIX) / (hot - cold);
        return V * above * ((hot + MIX) / 2 - tin) / (MIX - tin);
    };
}

// (b) sharp border. b = cold share of the volume from the bottom; hot at the top temperature above.
//   theta6 1 -> 0.5 : border rising from the bottom to BT6              b = 2 h6 (1 - theta6)
//   theta6 < 0.5    : border past BT6, hidden                           b = h6 + (bh - h6) ((0.5 - theta6)/0.5)^p
//   p ~ 0 jumps straight to bh (plain sharp border); p > 0 lets BT6's settled value place the border.
//   BT7 falling off its plateau with BT6 cold: the border reaches the top, ending at 0 at BT7 = 40.
//   bh may be a function (learned per house).
function sharp({h6, bh, p = 0.001, ratchet = false, d0: d0Max = 0.5, noDrop = false}) {
    let top = NaN, held = Infinity, wasCharging = false;
    return (r, i) => {
        const tin = r.tin, charging = inCharge[i] === 1;
        const dtH = i > 0 ? (r.ms - rows[i - 1].ms) / 3600e3 : 0;
        if (charging || !Number.isFinite(top)) top = r.bt7;
        else top = Math.max(r.bt7, top - TOP_DECAY_K_PER_H * dtH);
        const hotT = Math.max(r.bt7, r.bt6);
        if (hotT <= MIX) { held = charging ? Infinity : 0; wasCharging = charging; return 0; }
        const th6 = theta6(r);
        const bHidden = typeof bh === 'function' ? bh(i) : bh;
        let b = th6 >= 0.5 ? 2 * h6 * (1 - th6) : h6 + (bHidden - h6) * Math.pow((0.5 - th6) / 0.5, p);
        // margin before a BT7 fall counts, halved for a tank topped barely above 40 so it cannot jump
        const d0 = Math.min(d0Max, Math.max(0, (top - MIX) / 2));
        const drop = !noDrop && th6 < 0.5 && top - MIX - d0 > 0
            ? Math.min(1, Math.max(0, (top - r.bt7 - d0) / (top - MIX - d0))) : 0;
        b = b + (1 - b) * drop;
        let v = V * ((1 - b) * f40(hotT, tin) + (th6 >= 0.5 ? 0 : b * f40(r.bt6, tin)));
        if (ratchet) {
            if (charging) held = Infinity;
            else if (wasCharging) held = v;
            else { held = Math.min(held, v); v = held; }
        }
        wasCharging = charging;
        return v;
    };
}

// (e) sharp border whose hidden-border share is learned per house from its own runs, causally.
//   At the start of each run with BT6 cold, the run's energy (pump counter / GAIN) says how much was
//   missing; that implies where the border was: b = 1 - V40 / (V f40(BT7)). The learned value is
//   the median of the runs seen so far, clamped to [h6 + 0.05, 0.9], starting from `start`.
//   It needs only the pump's own counter, which every owner has. Its weakness is GAIN.
function learnedBh(h6, start, minRuns = 3) {
    const at = new Float64Array(N).fill(start);
    const seen = [];
    let p = 0;
    const sorted = PRE.slice().sort((x, y) => x.i - y.i);
    for (let i = 0; i < N; i++) {
        while (p < sorted.length && charges[sorted[p].ci].end + 3 <= i) {
            const x = sorted[p++];
            const r = rows[x.i];
            if (!x.empty && x.th6 < 0.5) {
                const b = 1 - x.ref / (V * f40(r.bt7, r.tin));
                if (Number.isFinite(b)) seen.push(b);
            }
        }
        if (seen.length >= minRuns) {
            const s = seen.slice().sort((a, b) => a - b);
            const med = s[Math.floor(s.length / 2)];
            at[i] = Math.min(0.9, Math.max(h6 + 0.05, med));
        }
    }
    return (i) => at[i];
}

function run(make) {
    const m = make();
    const out = new Float64Array(N);
    for (let i = 0; i < N; i++) out[i] = m(rows[i], i);
    return out;
}

// ---- per-point errors, then leave-one-day-out ---------------------------------------------------
function points(series) {
    return {
        cross: CROSS.map((x) => ({day: x.day, model: series[x.a] - series[x.b], truth: x.truthFall})),
        pre: PRE.filter((x) => !x.empty).map((x) => ({day: x.day, model: series[x.i], truth: x.ref})),
        empty: PRE.filter((x) => x.empty).map((x) => ({day: x.day, model: series[x.i], truth: x.ref})),
    };
}
const mae = (a) => (a.length ? a.reduce((s, x) => s + Math.abs(x), 0) / a.length : NaN);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
function objective(pt, keep) {
    const c = pt.cross.filter((x) => keep(x.day)).map((x) => x.model - x.truth);
    const p = pt.pre.filter((x) => keep(x.day)).map((x) => x.model - x.truth);
    return (c.length ? mae(c) : 0) + (p.length ? mae(p) : 0);
}
// A family is a list of {prm, series, pt}. LODO: per held-out day, pick the member best on the others.
function lodo(family) {
    const held = {cross: [], pre: [], empty: [], chosen: []};
    for (const day of days) {
        let best = null;
        for (const m of family) {
            const o = objective(m.pt, (d) => d !== day);
            if (!best || o < best.o) best = {o, m};
        }
        held.cross.push(...best.m.pt.cross.filter((x) => x.day === day));
        held.pre.push(...best.m.pt.pre.filter((x) => x.day === day));
        held.empty.push(...best.m.pt.empty.filter((x) => x.day === day));
        held.chosen.push(best.m.prm);
    }
    return held;
}
function family(grid, make) {
    return grid.map((prm) => { const series = run(() => make(prm)); return {prm, series, pt: points(series)}; });
}

const grid = [];
for (let h6 = 0.20; h6 <= 0.551; h6 += 0.025)
    for (let bh = h6; bh <= 0.801; bh += 0.025) grid.push({h6: +h6.toFixed(3), bh: +bh.toFixed(3)});
const gridC = [];
for (let h6 = 0.20; h6 <= 0.551; h6 += 0.05)
    for (let bh = h6; bh <= 0.801; bh += 0.05)
        for (const p of [0.5, 1, 2]) gridC.push({h6: +h6.toFixed(3), bh: +bh.toFixed(3), p});
const gridB = [];
for (let B = 0.30; B <= 0.651; B += 0.025) gridB.push({B: +B.toFixed(3)});
const gridE = [];
for (let h6 = 0.20; h6 <= 0.551; h6 += 0.025) gridE.push({h6: +h6.toFixed(3)});

const gridF = [];
for (let h6 = 0.20; h6 <= 0.551; h6 += 0.025)
    for (let bh = 0.20; bh <= 0.801; bh += 0.025) gridF.push({h6: +h6.toFixed(3), bh: +bh.toFixed(3)});
function learnedFree(start, minRuns = 3) {
    const at = new Float64Array(N).fill(start); const seen = []; let p = 0;
    const sorted = PRE.slice().sort((x, y) => x.i - y.i);
    for (let i = 0; i < N; i++) {
        while (p < sorted.length && charges[sorted[p].ci].end + 3 <= i) {
            const x = sorted[p++]; const r = rows[x.i];
            if (!x.empty && x.th6 < 0.5) { const b = 1 - x.ref / (V * f40(r.bt7, r.tin)); if (Number.isFinite(b)) seen.push(b); }
        }
        if (seen.length >= minRuns) { const s = seen.slice().sort((a, b) => a - b); at[i] = Math.min(0.9, Math.max(0.2, s[Math.floor(s.length / 2)])); }
    }
    return (i) => at[i];
}
function holdUp(inner) {
    // During a run the shown litres never go down: the tank is being heated. Pump data only.
    let last = NaN;
    return (r, i) => {
        let v = inner(r, i);
        if (inCharge[i] && Number.isFinite(last)) v = Math.max(v, last);
        last = v; return v;
    };
}
const FAM = { // F, G, H, I: pass 3 (10 Dec), all rejected, see the doc
    'I one value + run hold': family(gridB, (prm) => holdUp(sharp({h6: prm.B, bh: prm.B}))),
    'H one value, no BT7 fall': family(gridB, (prm) => sharp({h6: prm.B, bh: prm.B, noDrop: true})),
    'F h6 + bh free': family(gridF, (prm) => sharp(prm)),
    'G bh learned free': family(gridE, (prm) => sharp({h6: prm.h6, bh: learnedFree(0.45)})),
    'a linear (today)': family([{}], () => linear()),
    'B sharp, one value': family(gridB, (prm) => sharp({h6: prm.B, bh: prm.B})),
    'b sharp, h6 + border': family(grid, (prm) => sharp(prm)),
    'c sharp + BT6 settle': family(gridC, (prm) => sharp(prm)),
    'd sharp + ratchet': family(grid, (prm) => sharp({...prm, ratchet: true})),
    'e sharp, bh learned': family(gridE, (prm) => sharp({h6: prm.h6, bh: learnedBh(prm.h6, 0.45)})),
};

// ---- report ------------------------------------------------------------------------------------
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
function fitLine(pts) {
    const n = pts.length, mx = mean(pts.map((p) => p.truth)), my = mean(pts.map((p) => p.model));
    let sxy = 0, sxx = 0, syy = 0;
    for (const p of pts) { sxy += (p.truth - mx) * (p.model - my); sxx += (p.truth - mx) ** 2; syy += (p.model - my) ** 2; }
    return {slope: sxy / sxx, r: sxy / Math.sqrt(sxx * syy), n};
}
function sanity(series) {
    let chargeDrop = 0, emptyJump = 0, idleRise = 0;
    for (const c of charges) for (let i = c.start + 1; i <= c.end; i++)
        if (rows[i].water === rows[Math.max(0, i - 5)].water) chargeDrop = Math.max(chargeDrop, series[i - 1] - series[i]);
    for (let i = 1; i < N; i++) if (series[i] === 0 && series[i - 1] > 0) emptyJump = Math.max(emptyJump, series[i - 1]);
    for (let i = 1; i < N; i++) if (!inCharge[i] && !inCharge[i - 1]) idleRise += Math.max(0, series[i] - series[i - 1]);
    return {chargeDrop, emptyJump, idleRise: idleRise / days.length};
}

console.log(`tank ${V} L, mix ${TMIX} °C, gain ${GAIN}, front ${FRONT_L} L; ${N} rows ${rows[0].local} .. ${rows[N - 1].local} local`);
console.log(`runs ${charges.length}; crossing draws ${CROSS.length}; pre-run points ${PRE.filter((x) => !x.empty).length} (+${PRE.filter((x) => x.empty).length} empty tank)`);
console.log('leave-one-day-out: each day scored with parameters fitted on the other days\n');
console.log('model'.padEnd(24) + 'cross MAE/bias  slope  r     pre-run MAE/bias  empty MAE  charge drop  empty step  idle rise/d  params chosen (h6/bh[/p])');
const RESULT = {};
for (const [name, fam] of Object.entries(FAM)) {
    const h = lodo(fam);
    const ce = h.cross.map((x) => x.model - x.truth), pe = h.pre.map((x) => x.model - x.truth);
    const fl = fitLine(h.cross);
    // sanity from the member chosen most often
    const counts = new Map();
    for (const c of h.chosen) counts.set(JSON.stringify(c), (counts.get(JSON.stringify(c)) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const member = fam.find((m) => JSON.stringify(m.prm) === top);
    const s = sanity(member.series);
    const spread = [...counts.entries()].map(([k, n]) => `${Object.values(JSON.parse(k)).join('/') || '-'}×${n}`).join(' ');
    RESULT[name] = {member, h};
    console.log(name.padEnd(24) + `${f1(mae(ce))} / ${f1(mean(ce))}`.padEnd(16) + f1(fl.slope).padEnd(7) + fl.r.toFixed(2).padEnd(6) +
        `${f1(mae(pe))} / ${f1(mean(pe))}`.padEnd(18) + f1(mae(h.empty.map((x) => x.model - x.truth))).padEnd(11) +
        f1(s.chargeDrop).padEnd(13) + f1(s.emptyJump).padEnd(12) + f1(s.idleRise).padEnd(13) + spread);
}

if (args.includes('--hold')) {
    // What the run hold (I) costs: per run, the metered water used during it, the most the held
    // litres stood above the unheld (B), how long they stood more than 10 L above, and whether
    // they agree again once the run ends.
    const b = RESULT['B sharp, one value'].member.series, h = RESULT['I one value + run hold'].member.series;
    console.log('\n== run hold vs none, per run (local). over = held minus unheld litres');
    console.log('start             min  water L  max over  min >10 L over  over 3 min after  dip unheld');
    let n = 0, hidden = 0;
    const dips = [];
    for (const c of charges) {
        const water = rows[c.end].water - rows[c.start].water;
        let maxOver = 0, minutes = 0;
        for (let i = c.start; i <= c.end; i++) {
            const over = h[i] - b[i];
            maxOver = Math.max(maxOver, over);
            if (over > 10) minutes++;
        }
        const after = Math.min(N - 1, c.end + 3);
        n++; if (maxOver > 10) hidden++;
        // the dip the hold removes: how far the unheld litres fell below the run's start, no water used
        const start = b[Math.max(0, c.start - 1)];
        let dip = 0;
        for (let i = c.start; i <= c.end; i++) dip = Math.max(dip, start - b[i]);
        if (water <= 5) dips.push(dip);
        console.log(`${rows[c.start].local}  ${String(c.end - c.start + 1).padStart(3)}  ${String(water).padStart(7)}  ${f1(maxOver).padStart(8)}  ${String(minutes).padStart(14)}  ${f1(h[after] - b[after]).padStart(16)}  ${water <= 5 ? f1(dip).padStart(10) : '         -'}`);
    }
    const d = dips.slice().sort((x, y) => x - y);
    console.log(`runs with no water used: ${d.length}; unheld dip median ${f1(d[Math.floor(d.length / 2)])} L, ${d.filter((x) => x > 5).length} over 5 L, max ${f1(d[d.length - 1])} L`);
    let worst = {fall: 0};
    for (const c of charges) for (let i = c.start + 1; i <= c.end; i++)
        if (rows[i].water === rows[Math.max(0, i - 5)].water && b[i - 1] - b[i] > worst.fall)
            worst = {fall: b[i - 1] - b[i], i, c};
    if (worst.i) {
        const c = worst.c;
        console.log(`largest one-step fall in a run with the meter still 5 min (the "charge drop" column): ${f1(worst.fall)} L at ${rows[worst.i].local}, `
            + `run ${rows[c.start].local}, water in the run ${rows[c.end].water - rows[c.start].water} L, in the 15 min before this step ${rows[worst.i].water - rows[Math.max(0, worst.i - 15)].water} L`);
    }
    console.log(`${hidden} of ${n} runs held the litres more than 10 L above the unheld value at some point`);
}

if (args.includes('--events')) {
    const names = Object.keys(RESULT);
    const tag = (n) => n.split(' ')[0];
    console.log('\n== crossing draws (local). fall = before - after; truth = meter x k (model-free). Models: most-chosen member');
    console.log('start             meter  BT6 before/min  BT7 before/after  truth  ' + names.map(tag).join(' / '));
    for (const x of CROSS)
        console.log(`${rows[x.d.start].local}  ${String(x.d.litres).padStart(5)}  ${f1(x.bt6[0])}/${f1(x.bt6[1])}`.padEnd(48) +
            `${f1(x.bt7[0])}/${f1(x.bt7[1])}`.padEnd(18) + f1(x.truthFall).padStart(5) + '  ' + names.map((n) => f1(RESULT[n].member.series[x.a] - RESULT[n].member.series[x.b])).join(' / '));
    console.log(`\n== before each run: energy ref = V40 after - kWh/${GAIN}/(heat per V40 L) - sub-40 front heat`);
    console.log('start             BT6   BT7   kWh   raw    front  ref    implied bh  ' + names.map(tag).join(' / '));
    for (const x of PRE) {
        const r = rows[x.i];
        const bImp = !x.empty && x.th6 < 0.5 ? (1 - x.ref / (V * f40(r.bt7, r.tin))).toFixed(2) : '-';
        console.log(`${rows[charges[x.ci].start].local}  ${f1(r.bt6).padStart(4)}  ${f1(r.bt7).padStart(4)}  ${f1(x.kwh).padStart(4)}  ${f1(x.raw).padStart(5)}  ${f1(x.front).padStart(5)}  ${f1(x.ref).padStart(5)}  ${bImp.padEnd(10)}  ` +
            names.map((n) => f1(RESULT[n].member.series[x.i])).join(' / '));
    }
}

const seriesCsv = opt('series', null);
if (seriesCsv) {
    const lines = ['time,bt6,bt7,run,today,sharp'];
    const a = RESULT['a linear (today)'].member.series, b = RESULT['B sharp, one value'].member.series;
    for (let i = 0; i < N; i++) {
        const r = rows[i];
        if (i % 2 && Math.abs(a[i] - a[i - 1]) < 5 && Math.abs(b[i] - b[i - 1]) < 5) continue;
        lines.push([r.local, r.bt6, r.bt7, r.prio === 20 ? 1 : 0, f1(a[i]), f1(b[i])].join(','));
    }
    fs.writeFileSync(seriesCsv, lines.join('\n'));
}
const refsCsv = opt('refs', null);
if (refsCsv) {
    // model-free reference points: energy before each run; after each crossing draw, the sensor
    // value of the full tank before it minus the metered fall
    const lines = ['t_local,kind,litres,detail'];
    for (const x of PRE) lines.push(`${rows[x.i].local},before run (energy),${f1(x.ref)},${f1(x.kwh)} kWh`);
    for (const x of CROSS) lines.push(`${rows[x.b].local},after draw (meter),${f1(Math.max(0, v40Uniform(rows[x.a]) - x.truthFall))},${x.d.litres} L metered`);
    fs.writeFileSync(refsCsv, lines.join('\n'));
}
const scoresCsv = opt('scores', null);
if (scoresCsv) {
    // held-out (leave-one-day-out) errors, as the page shows them
    const lines = ['model,crossing_fall_mae,pre_run_mae'];
    for (const [label, key] of [['Today (linear)', 'a linear (today)'], ['Sharp border', 'B sharp, one value']]) {
        const h = RESULT[key].h;
        lines.push([label, f1(mae(h.cross.map((x) => x.model - x.truth))), f1(mae(h.pre.map((x) => x.model - x.truth)))].join(','));
    }
    fs.writeFileSync(scoresCsv, lines.join('\n'));
}
const variantsCsv = opt('variants', null);
if (variantsCsv) {
    // held-out scores of every variant, with the verdict the doc gives it (pass 3)
    const rowsOut = [
        ['Today (linear)', 'a linear (today)', 'the app today'],
        ['Sharp border (B)', 'B sharp, one value', 'kept'],
        ['(F) BT6 height and hidden border apart', 'F h6 + bh free', 'no gain'],
        ['(G) hidden border learned per house', 'G bh learned free', 'no gain'],
        ['(c) gradual border from BT6', 'c sharp + BT6 settle', 'worse before a run'],
        ['(H) no BT7-fall part', 'H one value, no BT7 fall', 'no gradual empty'],
        ['(I) hold during runs', 'I one value + run hold', 'hides showers during runs'],
    ];
    const lines = ['model,crossing_fall_mae,pre_run_mae,empty_step,verdict'];
    for (const [label, key, verdict] of rowsOut) {
        const {h, member} = RESULT[key];
        lines.push([label, f1(mae(h.cross.map((x) => x.model - x.truth))), f1(mae(h.pre.map((x) => x.model - x.truth))),
            f1(sanity(member.series).emptyJump), verdict].join(','));
    }
    fs.writeFileSync(variantsCsv, lines.join('\n'));
}
const preCsv = opt('pre', null);
if (preCsv) {
    const lines = ['start,bt6,bt7,reference,today,sharp'];
    const a = RESULT['a linear (today)'].h.pre, b = RESULT['B sharp, one value'].h.pre;
    const P = PRE.filter((x) => !x.empty);
    P.forEach((x, k) => lines.push([rows[charges[x.ci].start].local, rows[x.i].bt6, rows[x.i].bt7, f1(x.ref), f1(a[k].model), f1(b[k].model)].join(',')));
    fs.writeFileSync(preCsv, lines.join('\n'));
}
const fallsCsv = opt('falls', null);
if (fallsCsv) {
    const lines = ['start,metered,truth,today,sharp'];
    const a = RESULT['a linear (today)'].h.cross, b = RESULT['B sharp, one value'].h.cross;
    CROSS.forEach((x, k) => lines.push([rows[x.d.start].local, x.d.litres, f1(x.truthFall), f1(a[k].model), f1(b[k].model)].join(',')));
    fs.writeFileSync(fallsCsv, lines.join('\n'));
}
