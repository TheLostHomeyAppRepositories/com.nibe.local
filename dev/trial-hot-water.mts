// Maintainer tool (not shipped). The hot water trial: three strategies on the same real water use.
// Reads only: the hot water log the app writes on the Homey (…shadow.jsonl, with its …model.json).
//
//   A measured  what ran (Autopilot's planner), from the log: the pump's power while charging
//               times the slot's price.
//   A simulated the live planner (`autopilotCharge`) driving the simulated tank: how far the tank
//               simulation is from A measured is the error bar on B and C.
//   B           night heating plus top-ups (hotwater-strategies.ts `nightTopUpPolicy`).
//   C           the owner's last Flow (`flowPolicy`): under 50 L, a cheap hour by its rules.
//
// Draws come from the log: each slot's fall in stored heat, plus the heat a running charge put in
// (from the heat counter, `tankHeatIn`), less the standing loss. The forecast the policies plan on
// is the model's profile, never the real draw. The model file is today's, so early days are planned
// with a profile learned partly after them (a small look-ahead on the forecast only).
//
//   npx tsx dev/trial-hot-water.mts <log url or file> [--from 2026-11-21] [--flow-stop 50] [--json out.json]
import fs from 'node:fs';
import {HotwaterModel, KWH_PER_LITRE, localClock, profileFor, tankHeatIn, DayType} from '../lib/autopilot/hotwater-learner';
import {autopilotCharge, MAX_C} from '../lib/autopilot/hotwater-shadow';
import {plannedHours} from '../lib/autopilot/hotwater-planner';
import {SimSlot, SimTank, flowPolicy, nightTopUpPolicy, simulate, Policy, DayResult} from '../lib/autopilot/hotwater-strategies';
import {SLOT_MS} from '../lib/autopilot/prices';
import {TRIAL_FROM, trialArm} from '../lib/autopilot/hotwater-trial';

const arg = (name: string, fallback?: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : fallback;
};
const source = process.argv[2];
if (!source) { console.error('usage: npx tsx dev/trial-hot-water.mts <log> [--from YYYY-MM-DD] [--flow-stop 50]'); process.exit(1); }
const read = async (p: string) => /^https?:/.test(p) ? Buffer.from(await (await fetch(p)).arrayBuffer()).toString('utf8') : fs.readFileSync(p, 'utf8');
const text = await read(source);
const modelText = await read(source.replace(/\.shadow\.jsonl$/, '.model.json'));
const model: HotwaterModel = JSON.parse(modelText).model;
if (!model?.charge || !model.loss) { console.error('the model has no charge or loss yet'); process.exit(1); }
const tz = arg('tz', 'Europe/Stockholm')!;
const clock = localClock(tz);
const from = arg('from', '2026-11-21')!;
const flowStop = Number(arg('flow-stop', '50'));

type Line = {at: string; litres?: number; produced?: number; ctx?: {price?: number; powerW?: number; dt?: DayType; reserve?: number; maxC?: number; tank?: {litres: number; inletC: number}}};
const lines: Line[] = text.split('\n').flatMap((l) => { try { const r = JSON.parse(l); return r.at && r.ctx ? [r] : []; } catch { return []; } });
const rows = lines.filter((r) => clock(Date.parse(r.at)).date >= from && Number.isFinite(r.litres) && Number.isFinite(r.ctx?.price));
if (rows.length < 96) { console.error(`only ${rows.length} usable slots from ${from}`); process.exit(1); }
const tank = rows.at(-1)!.ctx!.tank ?? {litres: 175, inletC: 10};
const sim: SimTank = {tank, charge: model.charge, loss: model.loss, reserveLitres: rows.at(-1)!.ctx!.reserve ?? 40, maxC: rows.at(-1)!.ctx!.maxC ?? MAX_C};

// Slots, and each slot's real draw. A gap (a missing line) is carried as no draw: rare, and flagged.
const slots: SimSlot[] = [];
const measured = new Map<string, {el: number; cost: number}>();
let gaps = 0;
for (let i = 0; i < rows.length; i++) {
    const r = rows[i], at = Date.parse(r.at), c = clock(at);
    const next = rows[i + 1];
    let draw = 0;
    if (next && Date.parse(next.at) === at + SLOT_MS) {
        const s0 = r.litres! * KWH_PER_LITRE, s1 = next.litres! * KWH_PER_LITRE;
        const produced = Number.isFinite(next.produced) && Number.isFinite(r.produced) ? Math.max(0, next.produced! - r.produced!) : 0;
        const heatIn = tankHeatIn(produced, 0.25, (s0 + s1) / 2, model.charge);
        const loss = (model.loss.base + model.loss.perKwh * s0) * 0.25;
        draw = s0 + heatIn - loss - s1;
    } else if (next) gaps++;
    slots.push({at, price: r.ctx!.price!, draw, hour: c.hour, date: c.date, dayType: r.ctx!.dt === 'free' ? 'free' : 'working'});
    const m = measured.get(c.date) ?? {el: 0, cost: 0};
    const el = (r.ctx!.powerW ?? 0) * 0.25 / 1000;
    m.el += el; m.cost += el * r.ctx!.price!;
    measured.set(c.date, m);
}

// With --trace (the per-minute tank trace, TEMP(tank trace)): each slot's draw is the house water
// meter's litres in it, as 40 °C litres of heat (KWH_PER_LITRE). The meter counts cold water too,
// so the size is calibrated below like any other draw; the timing is the meter's, to the minute.
const tracePath = arg('trace');
const meteredByDay = new Map<string, number>();
if (tracePath) {
    const meter = new Map<number, number>();
    let prev: {slot: number; water: number} | undefined;
    for (const l of fs.readFileSync(tracePath, 'utf8').split('\n')) {
        let r: any; try { r = JSON.parse(l); } catch { continue; }
        if (!Number.isFinite(r?.water)) continue;
        const slot = Math.floor(Date.parse(r.t) / SLOT_MS);
        if (prev && r.water >= prev.water && r.water - prev.water < 500) meter.set(slot, (meter.get(slot) ?? 0) + r.water - prev.water);
        prev = {slot, water: r.water};
    }
    const first = Math.min(...meter.keys()), last = Math.max(...meter.keys());
    const kept = slots.filter((s) => s.at / SLOT_MS > first && s.at / SLOT_MS < last);
    slots.length = 0;
    for (const s of kept) {
        const l = meter.get(s.at / SLOT_MS) ?? 0;
        s.draw = l * KWH_PER_LITRE;
        meteredByDay.set(s.date, (meteredByDay.get(s.date) ?? 0) + l);
        slots.push(s);
    }
    console.log(`Draws from the water meter: ${kept.length} slots, ${(kept.reduce((a, s) => a + s.draw, 0) / KWH_PER_LITRE).toFixed(0)} L metered.`);
}

// Each slot's raw draw is the litres estimate's change, which wobbles both ways. Clamping each at
// zero would count every downward wobble as water used: per day the clamped draws are scaled to the
// day's heat balance (the unclamped sum), so the day's total is what the tank really gave out and
// the shape is where it went.
if (!tracePath) {
    const byDay = new Map<string, number[]>();
    slots.forEach((s, i) => (byDay.get(s.date) ?? byDay.set(s.date, []).get(s.date)!).push(i));
    for (const idx of byDay.values()) {
        const raw = idx.reduce((a, i) => a + slots[i].draw, 0);
        const clamped = idx.reduce((a, i) => a + Math.max(0, slots[i].draw), 0);
        const scale = clamped > 0 ? Math.max(0, raw) / clamped : 0;
        for (const i of idx) slots[i].draw = Math.max(0, slots[i].draw) * scale;
    }
}

// The forecast every policy plans on: the model's profile for the slot's day type, blended toward P80.
const hourly = new Map<string, number[]>();
const forecast = (k: number) => {
    const s = slots[k];
    const p = profileFor(model, s.dayType);
    if (!p) return 0;
    const key = s.dayType;
    const byHour = hourly.get(key) ?? hourly.set(key, plannedHours(p)).get(key)!;
    return byHour[s.hour] * 0.25;
};

// A simulated: the live planner on the simulated tank, with the live start cap (3 a day until 30 Nov).
const prices = new Map(slots.map((s) => [s.at / SLOT_MS, {price: s.price, spot: 0}]));
const capped = (cap: number, p: Policy): Policy => {
    const starts = new Map<string, number>();
    return (v) => {
        const d = p(v);
        if (!d) return d;
        const date = v.slots[v.k].date, n = starts.get(date) ?? 0;
        if (!d.rescue && n >= cap) return undefined;
        starts.set(date, n + 1);
        return d;
    };
};
const planner: Policy = ({k, slots: ss, stored, sim: t}) => {
    const s = ss[k];
    const e = autopilotCharge({slot: s.at / SLOT_MS, prices, model, tank: t.tank, clock, dayType: s.dayType,
        now: {litres: stored / KWH_PER_LITRE, powerW: 0}, reserveLitres: t.reserveLitres, maxC: t.maxC} as any);
    return 'skip' in e ? undefined : {targetC: e.targetC!, rescue: e.reason === 'reserve'};
};

const firstRow = rows.find((r) => Date.parse(r.at) === slots[0].at) ?? rows[0];
const start = firstRow.litres! * KWH_PER_LITRE;
const dates = [...measured.keys()].filter((d) => slots.filter((s) => s.date === d).length >= 92);
// Calibration: neither the litres estimate nor the heat counter measures the water used, so the
// draws are scaled once, until the planner on the simulated tank uses the electricity A really
// used over the whole period. B and C are then judged against A simulated, day by day on the same
// draws (paired), so an error in the draws' size hits all three alike.
const base = slots.map((s) => s.draw);
// Each day starts from the real tank at its first slot (the log's litres), so a day is judged on its
// own decisions, not on where an earlier simulated day left the tank. The policy still sees the
// rest of the period (tomorrow's prices) as live would.
const realAt = new Map(rows.map((r) => [Date.parse(r.at), r.litres! * KWH_PER_LITRE]));
const daily = process.argv.includes('--daily');
const run = (p: Policy, scale: number) => {
    slots.forEach((s, i) => { s.draw = base[i] * scale; });
    // Continuous (default): one start for the whole period, so the tank estimate is used once.
    if (!daily) return new Map(simulate(slots, start, sim, p, forecast).map((d) => [d.date, d]));
    const out = new Map<string, DayResult>();
    const days = [...new Set(slots.map((s) => s.date))];
    for (const d of days) {
        const k0 = slots.findIndex((s) => s.date === d);
        const day = simulate(slots.slice(k0), realAt.get(slots[k0].at) ?? start, sim, p, (k) => forecast(k + k0))
            .find((r) => r.date === d);
        if (day) out.set(d, day);
    }
    return out;
};
const measuredEl = dates.reduce((a, d) => a + measured.get(d)!.el, 0);
let scale = 1;
for (let i = 0; i < 8; i++) {
    const el = dates.reduce((a, d) => a + (run(capped(3, planner), scale).get(d)?.el ?? 0), 0);
    if (!(el > 0)) break;
    scale *= measuredEl / el;
}
console.log(`Draws scaled ×${scale.toFixed(2)} so A simulated uses A's measured ${measuredEl.toFixed(1)} kWh.`);
const results = {
    aSim: run(capped(3, planner), scale),
    b: run(capped(8, nightTopUpPolicy()), scale),
    c: run(flowPolicy(flowStop), scale),
};

const f = (v: number, d = 1) => v.toFixed(d).padStart(6);
const cell = (r?: DayResult) => r ? `${f(r.cost)} kr ${f(r.el)} kWh ${String(r.starts).padStart(2)} st ${f(r.minLitres, 0)} L${r.unmet > 0.05 ? ` ${r.unmet.toFixed(1)} short` : ''}` : '';
console.log(`Trial from ${from}: ${slots.length} slots, ${gaps} gaps. Tank ${tank.litres} L, minimum ${sim.reserveLitres} L, Flow stop ${flowStop} °C.`);
console.log(`date        A measured           | A simulated                     | B night + top-ups               | C your Flow`);
const sum = {a: 0, aSim: 0, b: 0, c: 0, aEl: 0, aSimEl: 0, bEl: 0, cEl: 0, aShort: 0, bShort: 0, cShort: 0, aStarts: 0, bStarts: 0, cStarts: 0};
for (const d of dates) {
    const m = measured.get(d)!, a = results.aSim.get(d), b = results.b.get(d), c = results.c.get(d);
    console.log(`${d}  ${f(m.cost)} kr ${f(m.el)} kWh | ${cell(a)} | ${cell(b)} | ${cell(c)}`);
    sum.a += m.cost; sum.aEl += m.el; sum.aSim += a?.cost ?? 0; sum.aSimEl += a?.el ?? 0;
    sum.b += b?.cost ?? 0; sum.bEl += b?.el ?? 0; sum.c += c?.cost ?? 0; sum.cEl += c?.el ?? 0;
    sum.aShort += a?.unmet ?? 0; sum.bShort += b?.unmet ?? 0; sum.cShort += c?.unmet ?? 0;
    sum.aStarts += a?.starts ?? 0; sum.bStarts += b?.starts ?? 0; sum.cStarts += c?.starts ?? 0;
}
console.log(`total       ${f(sum.a)} kr ${f(sum.aEl)} kWh | ${f(sum.aSim)} kr ${f(sum.aSimEl)} kWh | ${f(sum.b)} kr ${f(sum.bEl)} kWh | ${f(sum.c)} kr ${f(sum.cEl)} kWh`);
// Water not delivered, made up at the period's mean price and the tank's COP: what a strategy that
// leaves the tank empty would really have cost to give the same water.
const meanPrice = slots.reduce((a, s) => a + s.price, 0) / slots.length;
const fair = (cost: number, short: number) => cost + short / model.charge.cop * meanPrice;
console.log(`starts      A sim ${sum.aStarts}, B ${sum.bStarts}, C ${sum.cStarts}`);
console.log(`not delivered (kWh heat)  A sim ${sum.aShort.toFixed(1)}, B ${sum.bShort.toFixed(1)}, C ${sum.cShort.toFixed(1)}`);
console.log(`with the shortfall made up  A sim ${fair(sum.aSim, sum.aShort).toFixed(1)} kr, B ${fair(sum.b, sum.bShort).toFixed(1)} kr, C ${fair(sum.c, sum.cShort).toFixed(1)} kr`);
if (process.argv.includes('--draws')) {
    const byDay = new Map<string, {draw: number; produced: number; minL: number; maxL: number}>();
    for (let i = 0; i < rows.length; i++) {
        const d = slots[i].date, b = byDay.get(d) ?? {draw: 0, produced: 0, minL: Infinity, maxL: 0};
        b.draw += slots[i].draw; b.minL = Math.min(b.minL, rows[i].litres!); b.maxL = Math.max(b.maxL, rows[i].litres!);
        const n = rows[i + 1];
        if (n && Number.isFinite(n.produced) && Number.isFinite(rows[i].produced)) b.produced += Math.max(0, n.produced! - rows[i].produced!);
        byDay.set(d, b);
    }
    for (const [d, b] of byDay) console.log(d, 'draw', b.draw.toFixed(1), 'kWh heat; counter', b.produced.toFixed(1), '; litres', b.minL.toFixed(0), '–', b.maxL.toFixed(0));
}
const out = arg('json');
const r2 = (v: number | undefined, d = 2) => v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 10 ** d) / 10 ** d;
const pack = (x?: DayResult) => x && {kr: r2(x.cost), kWh: r2(x.el), starts: x.starts, minLitres: r2(x.minLitres, 0), short: r2(x.unmet), rescues: x.rescues};
if (out) fs.writeFileSync(out, JSON.stringify({from, scale: r2(scale, 3), meanPrice: r2(slots.reduce((a, s) => a + s.price, 0) / slots.length, 3), cop: model.charge.cop,
    days: dates.map((d) => ({date: d, inControl: trialArm(TRIAL_FROM, d, (x) => slots.find((s) => s.date === x)?.dayType ?? 'working'), metered: r2(meteredByDay.get(d), 0), measured: {kr: r2(measured.get(d)!.cost), kWh: r2(measured.get(d)!.el)},
        a: pack(results.aSim.get(d)), b: pack(results.b.get(d)), c: pack(results.c.get(d))}))}, null, 1));
