// Maintainer tool (not shipped). Heating and hot water together, offline: does planning them as one
// (holistic) beat today's turn-taking (hot water plans, heating plans around it) on total cost?
// Reads only: the Homey's heating history and model, the hot water log, model and tank trace.
//
// Both run the real planners in a closed loop, hour by hour, on the real prices, weather and metered
// water use. The house is the fitted model, the tank the learned tank; both share one compressor:
// a slot hot water heats in, the house gets no heat from the pump.
//   sequential  hot water plans (heating's pre-heats as a price adder, as live); heating plans around
//               hot water's charges. Today's orchestrator.
//   holistic    the orchestrator also tries the next hot water charge 1, 2 or 3 h later; for each,
//               heating replans; it keeps the one with the lowest total: heating's fair cost (its
//               electricity plus any comfort it owes, planner.ts) plus hot water's electricity.
//   v3          the orchestrator shadow (lib/autopilot/orchestrator-shadow.ts): hot water plans
//               with heating's value per slot on top of the price, both allocations are scored,
//               the cheaper runs. What the shadow logs on the Homey, run closed loop.
//
//   npx tsx dev/joint-replay.mts --hist <smart-….bin> --heat-model <smart-….model.json>
//       --hw-log <autopilot-….shadow.jsonl> --trace <tank-trace.jsonl> [--scale 0.82] [--comfort 22.5]
import fs from 'node:fs';
import {History, applyJournal} from '../lib/autopilot/history';
import {modelSlotsFromHistory} from '../lib/autopilot/house';
import {simulate, ForecastSlot, PlanState} from '../lib/autopilot/planner';
import {fedValue} from '../lib/autopilot/actuator';
import {PROFILE_LIMITS, ShiftInput, livePump, planLive} from '../lib/autopilot/live';
import {orchestrate} from '../lib/autopilot/orchestrator-shadow';
import {deliveryFree, preheatSlots} from '../lib/autopilot/orchestrator';
import {hotwaterShadowStep, ChargeFacts, MAX_C} from '../lib/autopilot/hotwater-shadow';
import {HotwaterModel, KWH_PER_LITRE, chargeRate, copAt, localClock, lossAt} from '../lib/autopilot/hotwater-learner';
import {heatAt} from '../lib/autopilot/hotwater-planner';
import {SLOT_MS} from '../lib/autopilot/prices';

const arg = (n: string, f?: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : f; };
const clock = localClock('Europe/Stockholm');
const comfort = Number(arg('comfort', '22.5'));
const scale = Number(arg('scale', '0.82'));

// Heating: history slots (weather, indoor) and the fitted house.
const histPath = arg('hist')!;
const file = fs.readFileSync(histPath);
const history = History.deserialize(file)!;
if (fs.existsSync(histPath + '.journal')) applyJournal(history, fs.readFileSync(histPath + '.journal'), History.fieldCount(file));
const hslots = new Map(modelSlotsFromHistory(history).map((s) => [s.slot, s]));
const fit = JSON.parse(fs.readFileSync(arg('heat-model')!, 'utf8')).fit;
const house = fit.params;
// As live (live.ts `livePump`): the learned heat curve and emission, priced by the learned COP.
// Planned as live (live.ts `planLive`/`livePump`): the learned heat curve and emission, priced by the learned COP.
const learned = fit.pump?.supply && fit.pump.heatPerSupplyK > 0;
const shiftInput = (state: PlanState, forecast: ForecastSlot[], previous?: number[]): ShiftInput => ({house, lever: fit.lever,
    ti: state.ti, tm: state.tm, mean: comfort, gap: 0, curve: state.curve, bias: state.bias, forecast, previous,
    ...learned ? {supply: fit.pump.supply, heatPerSupplyK: fit.pump.heatPerSupplyK, cop: fit.pump.cop ?? fit.cop} : {}});
const pump = livePump(shiftInput({ti: comfort, tm: comfort, curve: 0, bias: 0}, []));
let limits: any = PROFILE_LIMITS.comfortable;

// Hot water: prices and day types from the log, the tank model, draws from the water meter.
const hwLog = arg('hw-log')!;
const lines = fs.readFileSync(hwLog, 'utf8').split('\n').flatMap((l) => { try { const r = JSON.parse(l); return r.ctx ? [r] : []; } catch { return []; } });
const price = new Map<number, number>(), dayType = new Map<number, 'working' | 'free'>(), litresAt = new Map<number, number>();
for (const r of lines) {
    const slot = Math.floor(Date.parse(r.at) / SLOT_MS);
    if (Number.isFinite(r.ctx.price)) price.set(slot, r.ctx.price);
    dayType.set(slot, r.ctx.dt === 'free' ? 'free' : 'working');
    if (Number.isFinite(r.litres)) litresAt.set(slot, r.litres);
}
const tank = lines.at(-1).ctx.tank ?? {litres: 175, inletC: 10};
const hwModel: HotwaterModel = JSON.parse(fs.readFileSync(hwLog.replace(/\.shadow\.jsonl$/, '.model.json'), 'utf8')).model;
const draw = new Map<number, number>();
{
    let prev: number | undefined;
    for (const l of fs.readFileSync(arg('trace')!, 'utf8').split('\n')) {
        let r: any; try { r = JSON.parse(l); } catch { continue; }
        if (!Number.isFinite(r?.water)) continue;
        const slot = Math.floor(Date.parse(r.t) / SLOT_MS);
        if (prev !== undefined && r.water >= prev && r.water - prev < 500) draw.set(slot, (draw.get(slot) ?? 0) + (r.water - prev) * KWH_PER_LITRE * scale);
        prev = r.water;
    }
}

// The window: whole local hours from the first metered day, leaving a day of look-ahead.
const traced = [...draw.keys()].sort((a, b) => a - b);
let first = traced[0];
while (clock(first * SLOT_MS).hour !== 0 || clock(first * SLOT_MS).minute !== 0) first++;
const H = 96;
let last = traced.at(-1)! - H;
last -= (last - first) % 4;
const forecastAt = (k: number, busy?: boolean): ForecastSlot => {
    const h = hslots.get(k)!;
    return {te: h.inputs.te, sun: h.inputs.sun, sunE: h.inputs.sunE, sunW: h.inputs.sunW, price: price.get(k)!, ...busy ? {busy} : {}};
};
// A slot missing from either log (a relaunch, a gap) takes the nearest earlier one's weather and price.
let filled = 0;
for (let k = first; k < last + H; k++) {
    if (!hslots.has(k)) { hslots.set(k, {...hslots.get(k - 1)!, slot: k}); filled++; }
    if (!price.has(k)) { price.set(k, price.get(k - 1)!); filled++; }
    if (!hslots.get(k) || !Number.isFinite(price.get(k))) { console.error(`no data before ${new Date(k * SLOT_MS).toISOString()}`); process.exit(1); }
}

const picks = {rounds: 0, shadow: 0, differ: 0, gain: 0};
type Totals = {heatKr: number; hwKr: number; hwKwh: number; heatKwh: number; starts: number; tiMin: number; tiSq: number; n: number; tankMin: number; short: number};

function run(mode: 'sequential' | 'holistic' | 'v3'): Totals {
    const t: Totals = {heatKr: 0, hwKr: 0, hwKwh: 0, heatKwh: 0, starts: 0, tiMin: Infinity, tiSq: 0, n: 0, tankMin: Infinity, short: 0};
    const h0 = hslots.get(first)!;
    let state: PlanState = {ti: h0.ti, tm: h0.ti, curve: h0.inputs.te, bias: 0};
    let stored = (litresAt.get(first) ?? 150) * KWH_PER_LITRE;
    let chargeTo: number | undefined;
    let lastHeating: number[] | undefined;
    let heatingPlan = {slot: first, biases: new Array(H).fill(0)};
    for (let k = first; k < last; k += 4) {
        const prices = new Map<number, {price: number; spot: number}>();
        for (let j = k; j < k + H; j++) prices.set(j, {price: price.get(j)!, spot: 0});
        const charging = chargeTo !== undefined;
        const out = hotwaterShadowStep({slot: k, prices, model: hwModel, tank, clock, dayType: dayType.get(k),
            now: {litres: stored / KWH_PER_LITRE, powerW: charging ? 1 : 0, largeStopC: 50, stopC: 50},
            reserveLitres: 40, maxC: MAX_C, preheat: preheatSlots(heatingPlan, [], k)} as any);
        let charges: ChargeFacts[] = 'skip' in out ? [] : out.charges;
        const heatingFor = (cs: ChargeFacts[]) => {
            const busy = deliveryFree(cs, k, H);
            return planLive(shiftInput(state, Array.from({length: H}, (_, j) => forecastAt(k + j, busy[j])), lastHeating), limits);
        };
        if (mode === 'v3' && !charging) {
            const input = {slot: k, prices, model: hwModel, tank, clock, dayType: dayType.get(k),
                now: {litres: stored / KWH_PER_LITRE, powerW: 0, largeStopC: 50, stopC: 50},
                reserveLitres: 40, maxC: MAX_C, preheat: preheatSlots(heatingPlan, [], k)} as any;
            const round = orchestrate({slot: k, input: shiftInput(state, Array.from({length: H}, (_, j) => forecastAt(k + j)), lastHeating),
                limits, trust: 0}, {slot: k, input, charges}, (ms) => new Date(ms).toISOString().slice(11, 16));
            if (!('skip' in round)) {
                picks.rounds++;
                if (round.pick === 'shadow') { picks.shadow++; picks.gain += round.today.totalKr - round.shadow.totalKr; }
                if (round.why) picks.differ++;
                if (round.pick === "shadow") charges = round.shadow.charges as ChargeFacts[];
            }
        }
        let plan = heatingFor(charges);
        if (mode === 'holistic' && charges.length && !charging && charges[0].reason !== 'reserve' && charges[0].at < (k + 12) * SLOT_MS) {
            // Try the next charge later: heating replans for each; keep the lowest total.
            const hwCost = (c: ChargeFacts) => {
                const s = Math.floor(c.at / SLOT_MS), n = Math.max(1, Math.round(c.minutes / 15));
                let p = 0; for (let j = s; j < s + n; j++) p += price.get(j) ?? c.price;
                return c.cost * (p / n) / c.price;
            };
            let best = {cs: charges, plan, total: plan.fairCost + hwCost(charges[0])};
            for (const delay of [-8, -4, 4, 8, 12]) {
                const moved = [{...charges[0], at: charges[0].at + delay * SLOT_MS}, ...charges.slice(1)];
                if (moved[0].at < k * SLOT_MS || moved[0].at >= (k + H) * SLOT_MS) continue;
                const p = heatingFor(moved);
                const total = p.fairCost + hwCost(moved[0]);
                if (total < best.total) best = {cs: moved, plan: p, total};
            }
            charges = best.cs; plan = best.plan;
        }
        lastHeating = plan.biases.slice(4);
        heatingPlan = {slot: k, biases: plan.biases};
        // Apply the hour: hot water first (it takes the compressor), then the house.
        const busy: boolean[] = [];
        for (let j = 0; j < 4; j++) {
            const slot = k + j;
            if (chargeTo === undefined && charges[0] && Math.floor(charges[0].at / SLOT_MS) === slot) {
                chargeTo = Math.min(heatAt(tank, charges[0].targetC), heatAt(tank, MAX_C)); t.starts++;
            }
            if (stored / KWH_PER_LITRE < 40 && chargeTo === undefined) { chargeTo = heatAt(tank, 50); t.starts++; }
            if (chargeTo !== undefined) {
                const q = Math.min(chargeRate(hwModel.charge!, stored) * 0.25, chargeTo - stored);
                const el = q / copAt(hwModel.charge!, 50);
                stored += q; t.hwKwh += el; t.hwKr += el * price.get(slot)!;
                if (stored >= chargeTo - 1e-6) chargeTo = undefined;
                busy.push(true);
            } else busy.push(false);
            const after = stored - lossAt(hwModel.loss!, stored) * 0.25 - (draw.get(slot) ?? 0);
            if (after < 0) t.short -= after;
            stored = Math.max(0, after);
            t.tankMin = Math.min(t.tankMin, stored / KWH_PER_LITRE);
        }
        const truth = busy.map((b, j) => forecastAt(k + j, b));
        const applied: number[] = [];
        let previous = state.bias;
        for (let j = 0; j < 4; j++) {
            const o = fedValue({real: truth[j].te, bias: plan.biases[j], previousBias: previous, comfortBias: 0,
                maxBias: limits.maxBias, maxCoastBias: limits.maxCoastBias, auto: false, thresholds: {stopHeating: 17, startCooling: 25}} as any);
            applied.push(o.bias); previous = o.bias;
        }
        const sim = simulate(house, comfort, state, truth, applied, pump);
        t.heatKr += sim.cost; t.heatKwh += sim.heat.reduce((a, b) => a + b, 0);
        for (const ti of sim.ti) { t.tiMin = Math.min(t.tiMin, ti); t.tiSq += (ti - comfort) ** 2; t.n++; }
        state = {ti: sim.ti[3], tm: sim.tm[3], curve: sim.curveEnd, bias: applied[3]};
    }
    return t;
}

const hours = (last - first) / 4;
console.log(`Joint replay ${new Date(first * SLOT_MS).toISOString()} → ${new Date(last * SLOT_MS).toISOString()} (${hours} h), comfort ${comfort} °C, draws ×${scale}, ${filled} gap slots filled.`);
const days = hours / 24;
console.log(`pump: ${'supply' in pump ? 'learned curve and COP' : 'lever, constant COP'}; per day below.`);
for (const profile of ['comfortable', 'save_some', 'save_most'] as const) for (const mode of ['sequential', 'holistic', 'v3'] as const) {
    limits = PROFILE_LIMITS[profile];
    Object.assign(picks, {rounds: 0, shadow: 0, differ: 0, gain: 0});
    const r = run(mode);
    if (mode === 'v3') console.log(`  v3 rounds ${picks.rounds}: next charge differs in ${picks.differ}, shadow kept in ${picks.shadow}, predicted gain ${(picks.gain / Math.max(1, picks.shadow)).toFixed(2)} kr per kept round`);
    console.log(`${profile.padEnd(11)} ${mode.padEnd(10)} ${((r.heatKr + r.hwKr) / days).toFixed(1)} kr/day = heating ${(r.heatKr / days).toFixed(1)} + hot water ${(r.hwKr / days).toFixed(1)} (${r.starts} starts) | heat ${(r.heatKwh / days).toFixed(0)} kWh/day | indoor min ${r.tiMin.toFixed(2)}, rms ${Math.sqrt(r.tiSq / r.n).toFixed(2)} K | tank short ${r.short.toFixed(1)} kWh`);
    continue;
    console.log(`${mode.padEnd(11)} total ${(r.heatKr + r.hwKr).toFixed(1)} kr = heating ${r.heatKr.toFixed(1)} kr + hot water ${r.hwKr.toFixed(1)} kr (${r.hwKwh.toFixed(1)} kWh el, ${r.starts} starts) | indoor min ${r.tiMin.toFixed(2)}, rms ${Math.sqrt(r.tiSq / r.n).toFixed(2)} K | tank min ${r.tankMin.toFixed(0)} L, short ${r.short.toFixed(1)} kWh`);
}
