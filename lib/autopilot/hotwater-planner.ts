/** Hot water planner: when to charge the tank and how hot, over the prices that are known. Pure.
 *
 *  A dynamic programme over 15-minute slots. The state is the heat stored in the tank and whether
 *  a charge is running; a charge, once started, runs until it stops, because the pump will not
 *  end one early (697 = 0 does not stop a charge in progress). So a plan is a set of runs, and
 *  each run's target temperature is the tank temperature its stored heat reaches: that is what
 *  the Large stop (62) is set to before the run starts.
 *
 *  Draws come from the learned profile, planned halfway between the mean and the 80th percentile
 *  (`drawsFor`), loss and COP from the learned models. Settled by a back-test: a margin above the reserve
 *  kept the tank hot for nothing, and replanning every slot without a smallest charge turned
 *  forecast error into many short charges at peak prices. Only the next
 *  action is ever taken; the plan is redone every slot. */

import {ChargeModel, DayProfile, KWH_PER_LITRE, StandingLoss, copAt, lossAt, runRate} from './hotwater-learner';

export const SLOT_H = 0.25;
/** kWh of resolution in stored heat. */
const STEP_KWH = 0.1;
/** Per kWh of heat below the floor: large enough that only an impossible plan pays it. */
export const SHORTFALL_KR_PER_KWH = 50;
/** Per charge started: keeps a plan from splitting one charge into many for a few öre. */
export const START_KR = 1;
/** Smallest charge worth starting, kWh heat, unless the reserve is already breached. */
export const MIN_CHARGE_KWH = 4;
/** Smallest run that heats the tank to the top, kWh heat: under the minimum charge only because
 *  the tank has no room for more. Less is topping up a full tank's standing loss, never worth a
 *  start (2026-11-19: 0.1 kWh starts at a full tank without such a floor). */
export const MIN_FULL_RUN_KWH = 1;

export interface TankSpec {
    /** Water volume, litres. */
    litres: number;
    /** Cold-water inlet, °C. */
    inletC: number;
}

export interface PlanSlot {
    /** Heat that must be stored when the slot starts, kWh: the hot water somebody comes home to
     *  after Away. A run in the slot itself would cover the slot's draw on paper only. */
    ready?: number;
    /** Price per kWh of electricity bought in this slot. */
    price: number;
    /** Expected export (surplus) in this slot, kW, if known. */
    surplusKw?: number;
    /** What an exported kWh earns in this slot; defaults to 0. */
    exportPrice?: number;
    /** Draw planned for this slot, kWh heat. */
    draw: number;
    /** The orchestrator's reserved slots: no charge may start here.
     *  The safety net's charge starts anyway. */
    reserved?: boolean;
    /** The orchestrator's price on top of each kWh charged in this slot (orchestrator.ts
     *  `preheatAdders`): it moves the plan, never the costs it reports. */
    adder?: number;
}

export interface PlanInput {
    slots: PlanSlot[];
    /** Heat stored now, kWh (litres of 40 °C water × KWH_PER_LITRE): what the draws can use. */
    stored: number;
    /** The tank's heat above the inlet now, kWh (`tankHeat`), when both sensors read. A lukewarm
     *  tank holds more than its usable litres say; a run heats that water too, so the share above
     *  `stored` counts as soon as a run starts, and the run is as short as the pump's. */
    heat?: number;
    /** A charge is running now (it will run on until it reaches the Large stop). */
    charging: boolean;
    /** The Large stop in force now, °C: where a running charge ends. */
    runningTargetC?: number;
    tank: TankSpec;
    charge: ChargeModel;
    loss: StandingLoss;
    /** Heat that must always be left, kWh: the owner's "always keep at least" setting
     *  (`reserveKwh(DEFAULT_RESERVE_LITRES)` by default; 0 = off, the pump's own start
     *  temperature is then the only safety net). */
    reserve: number;
    /** The first slot the reserve holds in; 0 when undefined. While Away nobody needs it, so it
     *  holds from the return. */
    reserveFrom?: number;
    /** The first slot the water is under 40 °C in if nothing heats before it. From there `stored`
     *  is warm water nobody can shower in, all of it at once: a run heats on from it, but it covers
     *  no draw, no reserve and no return. The standing loss alone never shows it (150 L
     *  planned for the day, and 0 L eleven minutes later as the whole tank passed 40 °C). Only up to
     *  the first run: the plan after that run sees the next time. */
    coldFrom?: number;
    /** Tank top now, °C. While it is at least `minC` the reserve counts as still there, whatever
     *  the estimate says: after a big draw the estimate keeps falling for hours as the tank
     *  settles, with no water drawn (measured 2026-11-08: 71 → 52 L in 3 h, top 52 → 49 °C),
     *  and a floor that trusted it would buy a charge at any price for nothing. */
    topC?: number;
    /** Lowest and highest charge target, °C (derived, not asked). */
    minC: number;
    maxC: number;
    /** Smallest charge worth starting; MIN_CHARGE_KWH by default. */
    minChargeKwh?: number;
    /** Per kWh of heat below the floor, kr; SHORTFALL_KR_PER_KWH by default. */
    shortfallKrPerKwh?: number;
    /** The last plan had a charge starting in this slot. If this plan still charges within
     *  `DUE_SLOTS`, it starts now: a replan that keeps pushing a due charge back, because the
     *  draws it waits for are late, ends up charging after them (2026-11-15). */
    due?: boolean;
    /** Forecast error as a price (off when undefined). `overrun` is the mean heat, kWh, a draw runs
     *  over its forecast by (the evening's `dailyP80 − daily`). An overrun at a draw slot that the
     *  stored heat cannot cover is bought at that slot's price instead of the cheapest slot within
     *  RISK_HORIZON_H before it; the plan pays the price gap per kWh of heat times the expected
     *  overrun left uncovered, E[max(0, X − spare)] = overrun × exp(−spare / overrun) for an
     *  exponential X. Where no earlier slot is cheaper it costs nothing. Candidate 2026-11-28, off
     *  until tuned on real evenings. */
    risk?: {overrun: number};
    /** Nobody is home at the horizon's end (Away): heat left then is worth nothing, since it only
     *  cools until somebody is back. Valued as usual, a plan with no use in it still bought a small
     *  run in its last slot, every day of a trip. */
    awayAtEnd?: boolean;
}

/** How far back a cheaper slot counts as where a rescued kWh could have been bought, hours. */
export const RISK_HORIZON_H = 12;

/** How far a due charge may have moved and still start on time. */
export const DUE_SLOTS = 4;

export interface PlannedCharge {
    /** Slot index into `slots`. */
    start: number;
    /** First slot after the run. */
    end: number;
    targetC: number;
    heat: number;
    electricity: number;
    cost: number;
    /** Share of the run's electricity bought at the export price. */
    surplusShare: number;
}

export interface Plan {
    charges: PlannedCharge[];
    /** Stored heat at the start of each slot and after the last. */
    stored: number[];
    cost: number;
    /** kWh heat below the floor anywhere in the plan; > 0 means it could not be helped. */
    shortfall: number;
    /** Start a charge in the first slot. */
    startNow: boolean;
    /** That start is the safety net, not the price: the tank is under the reserve and its top
     *  does not vouch for it. */
    rescue: boolean;
    /** The earlier plan's runs under these inputs, for the log (plan-change.ts): what they would cost
     *  over this plan (undefined: refused). */
    before?: {costsMore?: number};
    /** The first run was put off while electricity is expensive (hotwater-comfort.ts `wait`): `now` when it
     *  would have started in this slot, `use` when it is at the last moment before the expected use. */
    waits?: {now?: true; use?: true};
}

/** kWh of heat in the tank when all of it is at `c` °C. */
export function heatAt(tank: TankSpec, c: number): number {
    return tank.litres * Math.max(0, c - tank.inletC) * 4.186 / 3600;
}

/** The tank's heat above the inlet from its two sensors, kWh: the mean of the charge sensor (BT6)
 *  and the top (BT7) over the whole volume. Undefined without both. */
export function tankHeat(tank: TankSpec, top: number | undefined, charge: number | undefined): number | undefined {
    if (top === undefined || charge === undefined || !Number.isFinite(top) || !Number.isFinite(charge)) return undefined;
    return heatAt(tank, (top + charge) / 2);
}

/** Tank temperature that holds `kwh` evenly. */
export function tempOf(tank: TankSpec, kwh: number): number {
    return tank.inletC + kwh * 3600 / 4.186 / tank.litres;
}

/** Share of the way from the mean draw to the 80th percentile that a plan counts on. */
export const DRAW_QUANTILE_BLEND = 0.5;

/** Per local hour, the draw a day is planned with: the hours give the shape, the day totals the
 *  amount. The hours alone over-forecast twice over. Each hour's draw is clipped at 0, so reading
 *  noise only ever adds (measured 2026-11-13: hourly means summing to 21.8 kWh against a 13.9 kWh
 *  mean day). And a busy-day figure per hour, summed, plans a day busy in every hour at once
 *  (42 kWh against a 21.4 kWh busy day). So the mean hours are scaled to the mean day, and the
 *  hours' busy-day excess to the busy day's: the planned day is `daily + blend × (dailyP80 −
 *  daily)`, placed where draws happen and leaning to the hours that vary. Unchanged when the
 *  day totals are unknown. */
export function plannedHours(p: DayProfile, blend = DRAW_QUANTILE_BLEND): number[] {
    const mean = p.hours.map((v) => Number.isFinite(v) ? Math.max(0, v) : 0);
    const excess = p.p80.map((v, h) => Number.isFinite(v) ? Math.max(0, v - mean[h]) : 0);
    const sum = (xs: number[]) => xs.reduce((s, v) => s + v, 0);
    const meanSum = sum(mean), excessSum = sum(excess);
    const meanScale = Number.isFinite(p.daily) && meanSum > 0 ? Math.max(0, p.daily) / meanSum : 1;
    const busy = Number.isFinite(p.daily) && Number.isFinite(p.dailyP80) ? Math.max(0, p.dailyP80 - p.daily) : NaN;
    const excessScale = Number.isFinite(busy) ? (excessSum > 0 ? busy / excessSum : 0) : 1;
    return mean.map((v, h) => v * meanScale + blend * excess[h] * excessScale);
}

/** The draw to plan for over a horizon. With `quarters` (each slot's quarter of its local hour,
 *  0–3) the hour's whole draw lands in its first slot: a shower takes 100 L in ten minutes, and a
 *  plan that spreads it over the hour lets the tank run down to the last litre just before it
 *  (2026-11-15: the 10:45 charge was still ahead when 170 L went at 10:00). A horizon that starts
 *  mid-hour keeps the part of that hour still to come. Without `quarters`, a quarter per slot. */
export function drawsFor(profiles: (DayProfile | undefined)[], hours: number[], blend = DRAW_QUANTILE_BLEND,
    quarters?: number[]): number[] {
    const planned = new Map<DayProfile, number[]>();
    return hours.map((h, k) => {
        const p = profiles[k];
        if (!p) return 0;
        let byHour = planned.get(p);
        if (!byHour) planned.set(p, byHour = plannedHours(p, blend));
        if (!quarters) return byHour[h] * SLOT_H;
        const q = Math.max(0, Math.min(3, quarters[k] ?? 0));
        if (k === 0) return byHour[h] * (4 - q) * SLOT_H;
        return q === 0 ? byHour[h] : 0;
    });
}

/** Effective price of a kWh of electricity: surplus first, then the grid. */
function effective(slot: PlanSlot, kw: number): {price: number; surplus: number} {
    const surplus = kw > 0 ? Math.min(1, Math.max(0, slot.surplusKw ?? 0) / kw) : 0;
    return {price: surplus * (slot.exportPrice ?? 0) + (1 - surplus) * slot.price, surplus};
}

export function plan(input: PlanInput): Plan {
    const {slots, tank, charge, loss, reserve} = input;
    const shortPrice = input.shortfallKrPerKwh ?? SHORTFALL_KR_PER_KWH;
    // Under the reserve: charge now at any price (the owner's safety net), unless a hot top
    // vouches for the water (see `topC`) and the estimate is only settling.
    const vouched = input.topC !== undefined && input.topC >= input.minC;
    const reserveFrom = input.reserveFrom ?? 0;
    const rescue = !input.charging && reserveFrom <= 0 && input.stored < reserve && !vouched;
    const n = slots.length;
    // Heat in the tank the litres do not show (`heat`): it counts once a run starts. A running
    // charge has it already.
    // With no litres at all the whole tank is under 40 °C already: all of its heat, cooling as it stands.
    const allCold = !input.charging && !(input.stored > 0) && (input.heat ?? 0) > 0;
    const held = allCold ? input.heat! : Math.max(0, input.stored);
    const hidden = Math.max(0, (input.heat ?? 0) - held);
    const top = heatAt(tank, input.maxC);
    const levels = Math.max(2, Math.round(top / STEP_KWH) + 1);
    /** Heat a slot of charging adds from `kwh` stored, and the electricity it takes: at the tank's
     *  own rate, which falls as it fills, so a plan runs as long as a real charge does. */
    const step = (kwh: number, cap: number) => {
        const full = runRate(charge, kwh) * SLOT_H;
        const q = Math.max(0, Math.min(full, cap - kwh));
        const el = charge.kw !== undefined ? charge.kw * SLOT_H * (full > 0 ? q / full : 0)
            : q / copAt(charge, tempOf(tank, kwh + q));
        return {q, el};
    };
    const minRunHeat = heatAt(tank, input.minC);
    const minRun = input.minChargeKwh ?? MIN_CHARGE_KWH;

    const floorAt = (k: number) => k >= reserveFrom ? reserve : 0;
    const coldFrom = input.charging ? undefined : allCold ? 0 : input.coldFrom;
    // Before the first run there is heat the litres do not show, or water about to go under 40 °C.
    const early = !input.charging && (hidden > 0 || coldFrom !== undefined);
    /** The part of `kwh` a draw can use in slot k; `h`: no run yet. */
    const usable = (k: number, kwh: number, h: boolean) => h && coldFrom !== undefined && k >= coldFrom ? 0 : kwh;
    // Price gap of buying a kWh of heat at slot k rather than in the cheapest slot RISK_HORIZON_H before
    // it (electricity per kWh heat at the plan's COP): what an unforecast draw at k costs when it
    // forces a rescue there. Zero where no earlier slot is cheaper, and only draw slots can overrun.
    const lookback = Math.round(RISK_HORIZON_H / SLOT_H), mean = input.risk?.overrun ?? 0;
    const gap = new Float64Array(n);
    if (mean > 0) {
        for (let k = 0; k < n; k++) {
            if (slots[k].draw <= 0) continue;
            let cheapest = slots[k].price;
            for (let j = Math.max(0, k - lookback); j < k; j++) cheapest = Math.min(cheapest, slots[j].price);
            gap[k] = Math.max(0, slots[k].price - cheapest) / Math.max(1, charge.cop);
        }
    }
    /** Expected cost of an overrun at slot k, with `level` kWh stored when its draw comes. */
    const overrunCost = (k: number, level: number) =>
        gap[k] > 0 ? gap[k] * mean * Math.exp(-Math.max(0, level - slots[k].draw - floorAt(k)) / mean) : 0;

    // Water under 40 °C counts too: the next run heats on from it. Worth nothing, it bought a run in the last slot.
    // Heat left at the end is worth what it would cost to make at the horizon's typical price.
    const meanPrice = slots.reduce((s, x) => s + x.price, 0) / Math.max(1, n);
    const terminal = (kwh: number) => input.awayAtEnd ? 0 : -kwh * meanPrice / Math.max(1, charge.cop) * 0.9;

    // V[k][c][s]: cost from slot k on, c = charging (0/1), s = stored level; layer 2 is not charging
    // and no run yet: the `hidden` heat still to count, and the water still to go cold (`coldFrom`). Read between levels
    // by interpolation, so a slot's standing loss (a few hundredths of a kWh) is not rounded away
    // and the forward pass, which follows the real stored heat, sees the same values.
    const INF = Number.POSITIVE_INFINITY;
    const values: Float64Array[] = new Array(n + 1);
    const LAYERS = 3;
    values[n] = new Float64Array(LAYERS * levels);
    for (let s = 0; s < levels; s++) values[n][s] = values[n][levels + s] = values[n][2 * levels + s] = terminal(s * STEP_KWH);
    const value = (v: Float64Array, c: number, kwh: number) => {
        const x = Math.max(0, Math.min(levels - 1, kwh / STEP_KWH)), lo = Math.floor(x), hi = Math.min(levels - 1, lo + 1);
        return v[c * levels + lo] + (v[c * levels + hi] - v[c * levels + lo]) * (x - lo);
    };
    const kw = charge.kw ?? charge.heatPerHour / Math.max(1, charge.cop);
    /** Heat a draw takes below the floor (all of an unmet draw when the floor is 0). Standing
     *  loss is left out: a tank resting at the floor is not worth a charge at any price to
     *  replace a few hundredths of a kWh, and the rescue handles one that is really under it. */
    const below = (k: number, kwh: number, draw: number) => Math.max(0, Math.min(kwh, floorAt(k)) - (kwh - draw));
    /** The reserve lost in the slot the water goes under 40 °C. */
    const chilled = (k: number, kwh: number, h: boolean) => h && !allCold && k === coldFrom ? Math.min(kwh, floorAt(k)) * shortPrice : 0;
    /** The price of being short of what must be ready when the slot starts. While a run is on, the
     *  heat includes lukewarm water: it is ready only at the lowest target. */
    const unready = (slot: PlanSlot, kwh: number, heating: boolean) => slot.ready === undefined ? 0
        : Math.max(0, (heating ? Math.max(slot.ready, minRunHeat) : slot.ready) - kwh) * shortPrice;
    /** Cost of each choice in slot k from stored heat `kwh`, with or without a charge running.
     *  `h`: no run yet, so a run started now heats from `kwh + hidden`, and `kwh` may be too cold to use. */
    const choices = (k: number, c: number, kwh: number, cap = top, h = false) => {
        const slot = slots[k], v = values[k + 1];
        const lost = lossAt(loss, kwh) * SLOT_H, warm = usable(k, kwh, h);
        const idleAfter = Math.max(0, kwh - slot.draw - lost);
        const idle = unready(slot, warm, false) + below(k, warm, slot.draw) * shortPrice + chilled(k, kwh, h) + overrunCost(k, warm) + value(v, h ? 2 : 0, idleAfter);
        const from = h ? Math.min(cap, kwh + hidden) : kwh;
        let heat = INF, q = 0, el = 0;
        if ((c === 1 || !slot.reserved || (k === 0 && rescue)) && from < cap - 1e-9) {
            ({q, el} = step(from, cap));
            const after = Math.max(0, from + q - slot.draw - lost);
            // A charge that reaches the top has reached its stop: the pump ends it there. Without
            // this a plan could hold a full tank "charging" for hours, topping up its standing
            // loss for öre, to skip the price of a new start (2026-11-15: a 17 h 45 min charge).
            const ends = from + q >= cap - STEP_KWH;
            heat = el * (effective(slot, kw).price + (slot.adder ?? 0)) + (c === 0 ? START_KR : 0)
                + unready(slot, warm, c === 1) + below(k, from + q, slot.draw) * shortPrice + overrunCost(k, from + q) + value(v, ends ? 0 : 1, after);
        }
        // A run started here lasts until it has added `minRun` or reached the top: `startNow`
        // starts no smaller run, so the plan must not count on one. Counted on, a small top-up
        // looked cheapest and then slid a slot at every round (2026-12-11: 13:00 plus 2.7 kWh at
        // 18:30 planned against one run at 18:00; replayed, Balanced ran short on 2 of 12 days).
        let m = 1;
        if (c === 0 && heat < INF) ({cost: heat, m} = run(k, from, cap, lost, warm));
        // A running charge stops only at its target, which is at least the lowest allowed one.
        const mayStop = c === 0 || from >= minRunHeat - 1e-9 || heat === INF;
        return {idle: mayStop ? idle : INF, heat, q, el, from, m};
    };
    /** A run started at slot k with `from` stored, slot by slot until it has added `minRun` or
     *  reaches `cap` (or the horizon ends): its cost including what follows, and its length.
     *  `lost0`: the first slot's standing loss, as `choices` reckons it (before hidden heat);
     *  `before`: the heat a draw could use as it starts. */
    function run(k: number, from: number, cap: number, lost0: number, before: number): {cost: number; m: number} {
        let kwh = from, cost = 0, added = 0;
        for (let j = k; j < n; j++) {
            const slot = slots[j], lost = j === k ? lost0 : lossAt(loss, kwh) * SLOT_H;
            const {q, el} = step(kwh, cap);
            cost += el * (effective(slot, kw).price + (slot.adder ?? 0)) + (j === k ? START_KR : 0)
                + (j === k ? unready(slot, before, false) : unready(slot, kwh, true)) + below(j, kwh + q, slot.draw) * shortPrice + overrunCost(j, kwh + q);
            added += q;
            const ends = kwh + q >= cap - STEP_KWH;
            kwh = Math.max(0, kwh + q - slot.draw - lost);
            if (ends) {
                return added >= MIN_FULL_RUN_KWH - 1e-9 ? {cost: cost + value(values[j + 1], 0, kwh), m: j + 1 - k}
                    : {cost: INF, m: 1};
            }
            if (added >= minRun - 1e-9) return {cost: cost + value(values[j + 1], 1, kwh), m: j + 1 - k};
        }
        return {cost: cost + value(values[n], 0, kwh), m: n - k};
    }
    for (let k = n - 1; k >= 0; k--) {
        const now = values[k] = new Float64Array(LAYERS * levels);
        for (let layer = 0; layer < LAYERS; layer++) for (let s = 0; s < levels; s++) {
            if (layer === 2 && !early) { now[2 * levels + s] = now[s]; continue; }
            const {idle, heat} = choices(k, layer === 1 ? 1 : 0, s * STEP_KWH, top, layer === 2);
            now[layer * levels + s] = Math.min(idle, heat);
        }
    }

    // Forward: follow the decisions from the real state.
    const stored: number[] = [];
    const charges: PlannedCharge[] = [];
    let kwh = Math.max(0, input.charging ? Math.max(input.stored, input.heat ?? 0) : held);
    let c = input.charging ? 1 : 0, cost = 0, shortfall = 0, h = early;
    let open: PlannedCharge | undefined, forced = 0;
    const full = new Set<PlannedCharge>();
    // A charge already running ends at the Large stop in force, whatever the plan would prefer.
    let runningTop = input.charging && input.runningTargetC !== undefined ? heatAt(tank, input.runningTargetC) : undefined;
    for (let k = 0; k < n; k++) {
        stored.push(usable(k, kwh, h));
        const slot = slots[k];
        const lost = lossAt(loss, kwh) * SLOT_H;
        const choice = choices(k, c, kwh, runningTop ?? top, h);
        const heat = choice.heat < INF
            && (forced > 0 || runningTop !== undefined || (k === 0 && rescue) || choice.heat <= choice.idle);
        // A start commits to the whole run the plan priced (see `run`).
        if (heat && c === 0) forced = choice.m;
        forced = Math.max(0, forced - 1);
        if (heat) {
            const {q, el} = choice;
            const {price, surplus} = effective(slot, kw);
            if (!open) {
                open = {start: k, end: k + 1, targetC: 0, heat: 0, electricity: 0, cost: 0, surplusShare: 0};
                charges.push(open);
            }
            open.end = k + 1;
            open.heat += q;
            open.surplusShare = (open.surplusShare * open.electricity + surplus * el) / (open.electricity + el);
            open.electricity += el;
            open.cost += el * price;
            cost += el * price + (c === 0 ? START_KR : 0);
            kwh = choice.from + q;
            h = false;
            open.targetC = tempOf(tank, kwh);
            c = 1;
            // The pump ends a running charge at its stop; it does not hold the tank there, topping
            // up each draw. Anything after that is a new charge, priced and started as one.
            if (kwh >= (runningTop ?? top) - STEP_KWH) {
                full.add(open);
                c = 0;
                forced = 0;
                open = undefined;
                runningTop = undefined;
            }
        } else {
            c = 0;
            open = undefined;
            runningTop = undefined;
        }
        kwh = Math.max(0, kwh - slot.draw - lost);
        shortfall += Math.max(0, floorAt(k) - usable(k + 1, kwh, h));
    }
    stored.push(usable(n, kwh, h));
    for (const ch of charges) ch.targetC = Math.min(input.maxC, Math.max(input.minC, Math.round(ch.targetC)));
    const first = charges[0];
    // A due charge started early still has to heat the tank as it is now: its target was set for
    // the tank after the draws before it, and a tank already above that target would get a start
    // the lever drops as "tank hot enough" (2026-11-15 13:15: due at 14:15 to 47 °C after a
    // forecast draw, started at 13:15 with the tank at 55 °C).
    const dueNow = input.due === true && first !== undefined && first.start <= DUE_SLOTS
        && heatAt(tank, first.targetC) > Math.max(input.stored, input.heat ?? 0) + STEP_KWH;
    // A top-up smaller than this waits for the next round, which plans a proper charge: replanning
    // every slot otherwise turns forecast error into many short, mostly expensive, charges.
    const startNow = !input.charging && first !== undefined
        && (first.start === 0 || dueNow)
        && (first.heat >= minRun - 1e-9 || full.has(first) || (rescue && first.start === 0));
    // A charge planned for now but too small to start is not a plan: kept, it slid a slot each
    // round while the status said it was heating (2026-12-06 and 12-07, 18:15: 3.9, 2.7, 2.4 kWh).
    // Planned again without this slot, the heat goes where it can really start.
    if (!input.charging && first?.start === 0 && !startNow && !slots[0].reserved)
        return plan({...input, slots: [{...slots[0], reserved: true}, ...slots.slice(1)]});
    return {charges, stored, cost, shortfall, startNow, rescue};

}

/** The "always keep at least" default, litres of 40 °C water: about one shower. On by default,
 *  because a household wants the hot water guaranteed more than the last few öre (2026-11-08). */
export const DEFAULT_RESERVE_LITRES = 40;

/** Litres of 40 °C water → kWh, for the reserve setting. */
export const reserveKwh = (litres: number) => litres * KWH_PER_LITRE;
