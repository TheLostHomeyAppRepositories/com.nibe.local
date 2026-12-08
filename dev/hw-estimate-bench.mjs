#!/usr/bin/env node
// Benchmark hot water (V40 litres) estimate models against a house water meter.
//
//   node dev/hw-estimate-bench.mjs <trace.jsonl> [--tank 175] [--mix 39] [--events] [--series out.csv]
//
// The trace is the 1-minute logger format: {t, bt6, bt7, heat, prio, hz, litres, water, flow}, t in UTC.
// The meter (water) counts ALL house water, hot and cold. It is used only to build the reference;
// no model below reads it. Method, truth definition and results: tasks/hotwater-estimate-bench.md.

import fs from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d/.test(a));
const opt = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : dflt;
};
const V = Number(opt('tank', 175));
const MIX = 40;
const TMIX = Number(opt('mix', 39));          // assumed shower/tap mix temperature for the reference
const LOSS_W = 79;                            // measured standing loss, VPB 200 (docs/hot-water-estimate.md)
const KWH_PER_V40L = 1.163e-3 * 30;           // heat in one litre of V40 at a 10 °C inlet, roughly
const LOCAL_OFFSET_H = 1;                     // Stockholm in winter
// The pump's hot water heat counter books more than the tank takes. Runs from a near-empty tank
// (state known from the sensors) read 1.64x and 1.72x; small top-ups 1.3-2.5x. See the doc.
const GAIN = Number(opt('gain', 1.6));
const TOP_DECAY_K_PER_H = 0.4;                // idle BT7 cooling measured 0.25-0.5 K/h (median 0.34): the 79 W loss
const C_KWH = 1.163e-3;                       // kWh per litre per kelvin

const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
for (const r of rows) {
    r.ms = Date.parse(r.t);
    r.local = new Date(r.ms + LOCAL_OFFSET_H * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    r.day = r.local.slice(0, 10);
}
const N = rows.length;

// ---- inlet, learned the way the app does: lowest daily BT6 minimum of PRIOR days (30 d), clamp 2..20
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

// ---- charges: runs of prio 20 (hot water), gaps of <= 5 min merged
const charges = [];
for (let i = 0; i < N; i++) {
    if (rows[i].prio !== 20) continue;
    const last = charges[charges.length - 1];
    if (last && i - last.end <= 5) last.end = i;
    else charges.push({start: i, end: i});
}
// A charge still running when the trace ends has not finished: drop it from scoring, keep it flagged.
for (const c of charges) c.complete = c.end + 3 < N && rows[c.end + 1].prio !== 20;
const inCharge = new Uint8Array(N);
for (const c of charges) for (let i = c.start; i <= c.end; i++) inCharge[i] = 1;

// ---- draws: minutes where the meter moved, gaps of <= 10 min merged (a shower with pauses is one draw)
const draws = [];
for (let i = 1; i < N; i++) {
    const dw = rows[i].water - rows[i - 1].water;
    if (dw <= 0) continue;
    const last = draws[draws.length - 1];
    if (last && i - last.end <= 10) { last.end = i; last.litres += dw; last.maxStep = Math.max(last.maxStep, dw); }
    else draws.push({start: i, end: i, litres: dw, maxStep: dw});
}
// A meter that stalls then books a lump in one minute (seen: 221 L at once after 4 h silent) has
// lost the timing of that water. Such a draw's litres are real but its minute is not.
for (const d of draws) {
    d.lumpy = d.maxStep > 25;
    d.charge = inCharge.slice(Math.max(0, d.start - 2), d.end + 1).some((x) => x);
}

// ---- reference V40, meter-driven, anchored at each charge end -------------------------------
// After a charge the tank is full and near-uniform, so V40 is known from the sensors. Each meter
// litre then takes (TMIX - inlet)/(40 - inlet) litres of V40 out of it: exactly 1 if every tap ran
// at 40 °C, 0.93 at 38 °C. Water used cold-only (toilets, machines) is counted too: that is the
// reference's main bias and the reason it is checked against charge energy below.
const v40Uniform = (r) => {
    const t = (r.bt6 + r.bt7) / 2;
    return t > MIX ? V * (t - r.tin) / (MIX - r.tin) : 0;
};
const kOf = (tin) => (TMIX - tin) / (MIX - tin);
const truth = new Float64Array(N).fill(NaN);
for (let ci = 0; ci < charges.length; ci++) {
    const c = charges[ci];
    const anchorI = Math.min(N - 1, c.end + 3);
    const stop = ci + 1 < charges.length ? charges[ci + 1].start : N;
    let v = v40Uniform(rows[anchorI]);
    c.full = v;
    truth[anchorI] = v;
    for (let i = anchorI + 1; i < stop; i++) {
        const dw = rows[i].water - rows[i - 1].water;
        const dtH = (rows[i].ms - rows[i - 1].ms) / 3600e3;
        v -= dw * kOf(rows[i].tin) + LOSS_W / 1000 * dtH / KWH_PER_V40L;
        truth[i] = Math.max(0, v);
    }
}

// ---- models ---------------------------------------------------------------------------------
const f40 = (t, tin) => (t > MIX ? (t - tin) / (MIX - tin) : 0);

// (a) today's app model, verbatim from lib/hotwater.ts usableLitres()
function linear(r) {
    const hot = Math.max(r.bt7, r.bt6), cold = Math.min(r.bt7, r.bt6), tin = r.tin;
    if (hot <= MIX) return 0;
    if (cold >= MIX) return V * ((hot + cold) / 2 - tin) / (MIX - tin);
    const above = (hot - MIX) / (hot - cold);
    return V * above * ((hot + MIX) / 2 - tin) / (MIX - tin);
}

// (b)/(c) sharp border. b = cold share of the volume (from the bottom). Above it water is at the top
// temperature, below it at the inlet. BT6 sits at volume share h6 and tells where b is:
//   theta6 = (BT6 - inlet)/(BT7 - inlet); 1 = hot, 0 = inlet.
//   theta6 1 -> 0.5 : border rising from the bottom to BT6     b = 2 h6 (1 - theta6)
//   theta6 0.5 -> 0 : border past BT6, hidden                  b = h6 + (bMax - h6) ((0.5 - theta6)/0.5)^p
// p -> 0 puts the hidden border at bMax as soon as BT6 is past mid (the plain sharp model);
// p = 1 lets BT6's settled value (how far past the front went) place it. BT7 dropping below its
// plateau moves the border to the top, reaching empty exactly at BT7 = 40 °C (no jump).
function makeSharp({h6, bMax, p, ratchet = false, plateau = true}) {
    let top = NaN, held = Infinity, wasCharging = false;
    return (r, i) => {
        const tin = r.tin, charging = inCharge[i] === 1;
        // The top plateau: highest BT7 since the charge, decaying at the standing-loss rate so a tank
        // cooling overnight is not mistaken for the border reaching the top sensor.
        const dtH = i > 0 ? (r.ms - rows[i - 1].ms) / 3600e3 : 0;
        if (charging || !Number.isFinite(top)) top = r.bt7;
        else top = Math.max(r.bt7, top - TOP_DECAY_K_PER_H * dtH);
        if (!plateau) top = r.bt7;
        const hotT = Math.max(r.bt7, r.bt6);
        if (hotT <= MIX) { held = charging ? Infinity : 0; return 0; }
        const th6 = Math.min(1, Math.max(0, (r.bt6 - tin) / (r.bt7 - tin)));
        let b = th6 >= 0.5 ? 2 * h6 * (1 - th6)
            : h6 + (bMax - h6) * Math.pow((0.5 - th6) / 0.5, p);
        // BT7 falling off its plateau: the border is reaching the top sensor.
        // Only once BT6 is past the front: with BT6 still hot a falling BT7 is cooling, not a draw.
        const d0 = 0.5;
        const drop = th6 < 0.5 && top - MIX - d0 > 0
            ? Math.min(1, Math.max(0, (top - r.bt7 - d0) / (top - MIX - d0))) : 0;
        b = b + (1 - b) * drop;
        let v = V * ((1 - b) * f40(hotT, tin) + (th6 >= 0.5 ? 0 : b * f40(r.bt6, tin)));
        if (r.bt7 <= MIX && r.bt6 <= MIX) v = 0;
        if (ratchet) {
            // A tank left alone only loses heat; it gains it only from a charge. Outside a charge the
            // estimate may not rise, which absorbs BT6 warming back up by conduction after a draw.
            if (charging) held = Infinity;
            else if (wasCharging) held = v; // the charge just ended: start from what the sensors say
            else { held = Math.min(held, v); v = held; }
        }
        wasCharging = charging;
        return v;
    };
}

function run(model) {
    const out = new Float64Array(N);
    for (let i = 0; i < N; i++) out[i] = model(rows[i], i);
    return out;
}

// ---- scoring ---------------------------------------------------------------------------------
const settleAfter = 20; // minutes after the meter stops before reading the "after" value
function drawRows() {
    const res = [];
    for (const d of draws) {
        if (d.litres < 20 || d.charge || d.lumpy) continue;
        const nextCharge = charges.find((c) => c.start > d.end);
        const a = d.start - 2, b = Math.min(N - 1, d.end + settleAfter, nextCharge ? nextCharge.start - 1 : N);
        if (b - d.end < 5) continue;
        // skip if another draw starts within the settle window (its water is not in this one)
        const next = draws.find((x) => x.start > d.end && x.start <= b);
        if (next) continue;
        const r0 = rows[a];
        const minBt6 = Math.min(...rows.slice(d.start, b + 1).map((r) => r.bt6));
        const th0 = (r0.bt6 - r0.tin) / (r0.bt7 - r0.tin);
        const th1 = (minBt6 - r0.tin) / (r0.bt7 - r0.tin);
        const kind = th0 < 0.5 ? 'hidden' : th1 < 0.5 ? 'crossing' : 'above';
        // BT6's height, measured: hot litres out of the tank when BT6 passes half way (theta 0.5).
        let h6seen = NaN;
        if (kind === 'crossing' && th0 > 0.9) {
            for (let i = d.start; i <= b; i++) {
                const th = (rows[i].bt6 - r0.tin) / (r0.bt7 - r0.tin);
                if (th < 0.5) {
                    const hot = (rows[i].water - rows[a].water) * (TMIX - r0.tin) / (r0.bt7 - r0.tin);
                    h6seen = hot / V;
                    break;
                }
            }
        }
        res.push({d, a, b, kind, h6seen, truthFall: d.litres * kOf(r0.tin), bt6: [r0.bt6, minBt6], bt7: [r0.bt7, rows[b].bt7]});
    }
    return res;
}
const DRAWS = drawRows();
function preCharge() {
    const res = [];
    for (let ci = 1; ci < charges.length; ci++) {
        const c = charges[ci], i = c.start - 1;
        if (!Number.isFinite(truth[i])) continue;
        // energy reference: counter kWh over the charge, water drawn during it
        const end = Math.min(N - 1, c.end + 3);
        const kwh = rows[end].heat - rows[c.start].heat;
        const during = rows[c.end].water - rows[c.start].water;
        if (!c.complete || during > 10) continue;
        // ENERGY REFERENCE: the run refilled the tank, so what it took is what was missing.
        // V40 before = V40 after - (kWh / GAIN) / (heat in one V40 litre).
        const tin = rows[i].tin;
        const energyRef = Math.max(0, c.full - kwh / GAIN / (C_KWH * (MIX - tin)));
        res.push({ci, i, meterRef: truth[i], truth: energyRef, full: c.full, kwh, during});
    }
    return res;
}
const PRE = preCharge();

const SWAP = args.includes('--swap');
const fitDay = (day) => (Number(day.slice(8, 10)) % 2 === 0) !== SWAP; // even local dates fit, odd hold out (--swap flips)
function score(series, split) {
    const keep = (i) => split === 'all' || (split === 'fit') === fitDay(rows[i].day);
    const fall = {crossing: [], hidden: [], above: []};
    for (const x of DRAWS) {
        if (!keep(x.a)) continue;
        fall[x.kind].push(series[x.a] - series[x.b] - x.truthFall);
    }
    const pre = PRE.filter((x) => keep(x.i)).map((x) => series[x.i] - x.truth);
    // continuous error over idle minutes with a reference
    const cont = [];
    for (let i = 0; i < N; i++) if (Number.isFinite(truth[i]) && !inCharge[i] && keep(i)) cont.push(series[i] - truth[i]);
    // charge sanity: biggest drop within a charge, and jumps at empty
    let chargeDrop = 0;
    // (a draw during a charge is a real fall, so minutes with meter flow in the last 5 are skipped)
    for (const c of charges) for (let i = c.start + 1; i <= c.end; i++)
        if (rows[i].water === rows[Math.max(0, i - 5)].water) chargeDrop = Math.max(chargeDrop, series[i - 1] - series[i]);
    let emptyJump = 0;
    for (let i = 1; i < N; i++) if (series[i] === 0 && series[i - 1] > 0) emptyJump = Math.max(emptyJump, series[i - 1]);
    let idleRise = 0;
    for (let i = 1; i < N; i++) if (!inCharge[i] && !inCharge[i - 1]) idleRise += Math.max(0, series[i] - series[i - 1]);
    return {fall, pre, cont, chargeDrop, emptyJump, idleRisePerDay: idleRise / days.length};
}
const mae = (a) => (a.length ? a.reduce((s, x) => s + Math.abs(x), 0) / a.length : NaN);
const bias = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const objective = (s) => mae(s.fall.crossing) + mae(s.pre);

// ---- fit ---------------------------------------------------------------------------------------
function fit(ratchet, pList) {
    let best = null;
    for (let h6 = 0.10; h6 <= 0.601; h6 += 0.025)
        for (let bMax = h6; bMax <= 0.901; bMax += 0.025)
            for (const p of pList) {
                const prm = {h6: +h6.toFixed(3), bMax: +bMax.toFixed(3), p, ratchet};
                const s = score(run(makeSharp(prm)), 'fit');
                const o = objective(s);
                if (!best || o < best.o) best = {o, prm};
            }
    return best.prm;
}

const models = {
    'a linear (today)': () => linear,
};
const pS = fit(false, [0.001]);
models[`b sharp border (h6 ${pS.h6}, hidden ${pS.bMax})`] = () => makeSharp(pS);
const pC = fit(false, [0.25, 0.5, 0.75, 1, 1.5, 2]);
models[`c border + BT6 settle (h6 ${pC.h6}, max ${pC.bMax}, p ${pC.p})`] = () => makeSharp(pC);
const pR = {...pS, ratchet: true};
models[`d b + no-rise ratchet`] = () => makeSharp(pR);

// ---- report ------------------------------------------------------------------------------------
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
console.log(`tank ${V} L, mix ${TMIX} °C, ${N} rows ${rows[0].local} .. ${rows[N - 1].local} local`);
console.log(`charges ${charges.length}, meter draws ${draws.length}, scored draws: ` +
    Object.entries(DRAWS.reduce((m, x) => ((m[x.kind] = (m[x.kind] ?? 0) + 1), m), {})).map(([k, v]) => `${k} ${v}`).join(', ') +
    `, pre-charge points ${PRE.length}`);
console.log('');
const series = {};
for (const [name, mk] of Object.entries(models)) series[name] = run(mk());
for (const split of ['fit', 'hold', 'all']) {
    console.log(`== ${split === 'fit' ? 'fit days (even dates)' : split === 'hold' ? 'hold-out days (odd dates)' : 'all days'}`);
    console.log('model'.padEnd(52) + 'fall MAE/bias(cross)  fall MAE(hidden)  fall MAE(above)  pre-charge MAE/bias  charge drop  empty jump  idle rise/day');
    for (const [name, s0] of Object.entries(series)) {
        const s = score(s0, split);
        console.log(name.padEnd(52) +
            `${f1(mae(s.fall.crossing))} / ${f1(bias(s.fall.crossing))}`.padEnd(22) +
            f1(mae(s.fall.hidden)).padEnd(18) + f1(mae(s.fall.above)).padEnd(17) +
            `${f1(mae(s.pre))} / ${f1(bias(s.pre))}`.padEnd(21) +
            f1(s.chargeDrop).padEnd(13) + f1(s.emptyJump).padEnd(12) + f1(s.idleRisePerDay));
    }
    console.log('');
}

if (args.includes('--events')) {
    const names = Object.keys(series);
    console.log('== draws (local time). fall = before - after (settled 20 min); truth = meter x k');
    console.log('start             min  meter  kind      BT6 before/min  BT7 before/after  h6 seen  truth  ' + names.map((n) => n.split(' ')[0]).join('/'));
    for (const x of DRAWS) {
        console.log(`${rows[x.d.start].local}  ${String(x.d.end - x.d.start + 1).padStart(3)}  ${String(x.d.litres).padStart(5)}  ${x.kind.padEnd(8)}  ` +
            `${f1(x.bt6[0])}/${f1(x.bt6[1])}`.padEnd(16) + `${f1(x.bt7[0])}/${f1(x.bt7[1])}`.padEnd(18) + (Number.isFinite(x.h6seen) ? x.h6seen.toFixed(2) : '-').padEnd(7) + f1(x.truthFall).padStart(5) + '  ' +
            names.map((n) => f1(series[n][x.a] - series[n][x.b])).join(' / '));
    }
    console.log('');
    console.log(`== before each charge. energy ref = V40 after - kWh/${GAIN}/(heat per V40 litre); meter ref = meter chain since last charge`);
    console.log('start             BT6   BT7   meter  during  kWh   meterRef energyRef  ' + names.map((n) => n.split(' ')[0]).join('/'));
    for (const x of PRE) {
        const r = rows[x.i], c = charges[x.ci], prev = charges[x.ci - 1];
        const meter = r.water - rows[prev.end].water;
        console.log(`${rows[c.start].local}  ${f1(r.bt6).padStart(4)}  ${f1(r.bt7).padStart(4)}  ${String(meter).padStart(5)}  ${String(x.during).padStart(6)}  ${f1(x.kwh).padStart(4)}  ${f1(x.meterRef).padStart(7)}  ${f1(x.truth).padStart(8)}  ` +
            names.map((n) => f1(series[n][x.i])).join(' / '));
    }
}

if (args.includes('--sanity')) {
    // where each model drops during a charge or jumps to zero
    for (const [name, s0] of Object.entries(series)) {
        const hits = [];
        for (const c of charges) for (let i = c.start + 1; i <= c.end; i++) if (s0[i - 1] - s0[i] > 8 && rows[i].water === rows[Math.max(0, i - 5)].water) hits.push(`charge ${rows[i].local} ${f1(s0[i - 1])}->${f1(s0[i])} bt6 ${rows[i].bt6} bt7 ${rows[i].bt7}`);
        for (let i = 1; i < N; i++) if (s0[i] === 0 && s0[i - 1] > 8) hits.push(`empty ${rows[i].local} ${f1(s0[i - 1])}->0 bt6 ${rows[i].bt6} bt7 ${rows[i].bt7}`);
        console.log(name); for (const h of hits.slice(0, 12)) console.log('  ' + h);
    }
}

const refsCsv = opt('refs', null);
if (refsCsv) {
    // reference points: energy reference before each run, meter reference for each crossing draw
    const lines = ['t_local,kind,litres,detail'];
    for (const x of PRE) lines.push(`${rows[x.i].local},before run (energy),${f1(x.truth)},${f1(x.kwh)} kWh`);
    for (const x of DRAWS) if (x.kind === 'crossing')
        lines.push(`${rows[x.b].local},after draw (meter),${f1(series[Object.keys(series)[0]][x.a] - x.truthFall)},${x.d.litres} L metered`);
    fs.writeFileSync(refsCsv, lines.join('\n'));
}

const csv = opt('series', null);
if (csv) {
    const names = Object.keys(series);
    const lines = ['t_local,bt6,bt7,prio,water,truth,' + names.map((n) => n.split(' ')[0]).join(',')];
    for (let i = 0; i < N; i++) {
        const r = rows[i];
        lines.push([r.local, r.bt6, r.bt7, r.prio, r.water, f1(truth[i]), ...names.map((n) => f1(series[n][i]))].join(','));
    }
    fs.writeFileSync(csv, lines.join('\n'));
}
