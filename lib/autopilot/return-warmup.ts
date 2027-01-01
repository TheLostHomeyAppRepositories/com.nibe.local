/** Warming the house for the end of Away: when to start, and how hard. Pure.
 *
 *  One decision, taken again every slot: keep Away's plan and start later, or start now. Each choice
 *  is a start slot, a level of shift and how many of the most expensive hours to ease off in, run through the model in full (the ramp up from the shift
 *  in force, the heat pump off or flat out, hot water's hours). Of those that have the house at the
 *  home's temperature in time, with `WARMUP_MARGIN` to spare, the one that costs least wins. If none
 *  does, it starts now with everything the limits allow.
 *
 *  Until 2026-12-24 the return was a step in the setpoint the price search had to reach
 *  (planner.ts `planShift`). That search is linear around doing nothing. Eased off as far as Away
 *  goes, the heat pump is off and nothing is linear: it never found a warm-up, and fell back to no
 *  shift at all, 35 h before the return and just the same 6 h before it. */
import {CURVE_TAU_H, RAMP_K_PER_SLOT, curveInput} from './actuator';
import {ForecastSlot, Plan, PlanState, PumpCurve, Simulation, pumpHeat, simulate} from './planner';
import {HouseParams} from './model';
import {Limits} from './presets';

/** Slack on the warm-up, for a model that has it a little too fast. */
export const WARMUP_MARGIN = 1.15;
/** The house counts as warm this close to the home's temperature, K. */
export const WARM_K = 0.1;
/** Returns further off than this wait, slots: four days. */
export const MAX_WARMUP_SLOTS = 4 * 96;
/** A warm-up keeps its start, under way or still to come, unless another saves more than this share of
 *  the cost: prices or a forecast moving a little must not stop and start it, nor move the time the
 *  owner is told. Starts six hours apart cost within 10 % of each other. At 5 % the closed-loop test's slab house
 *  stopped and started again a slot later. */
export const KEEP_SHARE = 0.1;
/** Start slots tried after the next one, and the step between levels of shift, K. */
const START_STEP = 4;
const LEVEL_STEP = 10;
/** The shares of the most expensive slots a warm-up may ease off in, and by how much, K. Over 23
 *  warm-ups on the S1155's December prices this saved 4 % (up to 10 %); picking the level alone 0.6 %. */
const EASE_SHARES = [0, 0.1, 0.2, 0.3, 0.4];
const EASE_K = 20;
const SLOT_H = 0.25;

/** The forecast on to `slots`, each slot past its end as the same hour a day before. */
export function forecastTo(forecast: ForecastSlot[], slots: number): ForecastSlot[] {
    const out = forecast.slice(0, slots);
    while (out.length > 0 && out.length < slots) {
        // Under a day of forecast: from its start again.
        const {busy: _busy, ...day} = out[out.length >= 96 ? out.length - 96 : out.length % forecast.length];
        out.push(day);
    }
    return out;
}

export interface WarmUp {
    /** Slots until it starts; 0 is now. */
    start: number;
    /** The shift it warms at, K. */
    level: number;
    /** The shift per slot until the return: Away's plan, then the warm-up. */
    biases: number[];
    plan: Simulation;
    /** Whether the model has the house warm by the return. */
    inTime: boolean;
}

/** The shift that holds `setpoint` at outdoor `te`, for the wait past the end of Away's plan. */
function holdShift(house: HouseParams, setpoint: number, te: number, limits: Limits, pump: PumpCurve): number {
    const needed = Math.max(0, house.heatLoss * (setpoint - te) - house.gains) * SLOT_H;
    for (let b = -limits.maxCoastBias; b < limits.maxBias; b++)
        if (pumpHeat(house, setpoint, te, te - b, pump, setpoint) >= needed) return b;
    return limits.maxBias;
}

/** The warm-up for a return `left` slots away. `away` is Away's own plan (its shift per slot),
 *  `limits` the warm-up's (live.ts `returnLimits`), `planned` the start decided before, in slots from
 *  now: 0 when under way. Undefined when the return is past `MAX_WARMUP_SLOTS` or already here. */
export function returnWarmUp(house: HouseParams, setpoint: number, home: number, state: PlanState, known: ForecastSlot[],
                             left: number, away: number[], limits: Limits, pump: PumpCurve, planned?: number): WarmUp | undefined {
    if (!(left > 0) || left > MAX_WARMUP_SLOTS || !known.length || !Number.isFinite(home)) return undefined;
    const forecast = forecastTo(known, left);
    const wait = forecast.map((s, k) => away[k] ?? holdShift(house, setpoint, s.te, limits, pump));
    // The state each start begins from: Away's plan run once.
    const waited = simulate(house, home, state, forecast, wait, pump);
    const views: number[] = [];
    let curve = state.curve;
    forecast.forEach((s, k) => { views.push(curve); curve = curveInput(curve, s.te - wait[k], SLOT_H, CURVE_TAU_H); });
    const spent = [0];
    waited.heat.forEach((q, k) => spent.push(spent[k] + q / waited.cop[k] * forecast[k].price));

    const levels: number[] = [];
    for (let l = limits.maxBias; l > 0; l -= LEVEL_STEP) levels.push(l);
    const sorted = forecast.map((s) => s.price).sort((a, b) => b - a);
    const cuts = EASE_SHARES.map((share) => (share === 0 ? Infinity : sorted[Math.floor(share * (left - 1))]));
    const warmed = (s: number, level: number, cut: number) => {
        const from: PlanState = s === 0 ? state
            : {ti: waited.ti[s - 1], tm: waited.tm[s - 1], curve: views[s], bias: wait[s - 1]};
        let b = Math.round(from.bias);
        const biases = forecast.slice(s).map((f) => {
            const want = f.price > cut ? level - EASE_K : level;
            return (b = Math.max(b - RAMP_K_PER_SLOT, Math.min(b + RAMP_K_PER_SLOT, want)));
        });
        const sim = simulate(house, home, from, forecast.slice(s), biases, pump);
        const due = Math.ceil((left - s) / WARMUP_MARGIN) - 1;
        return {start: s, level, biases, sim, cost: spent[s] + sim.cost, ok: sim.ti[Math.max(0, due)] >= home - WARM_K};
    };
    type Choice = ReturnType<typeof warmed>;
    let best: Choice | undefined;
    let kept: Choice | undefined;
    const starts = new Set([0, 1, planned ?? 0]);
    for (let s = START_STEP; s < left; s += START_STEP) starts.add(s);
    for (const s of [...starts].filter((k) => k < left).sort((a, b) => a - b)) {
        let reached = false;
        for (const cut of cuts) {
            for (const level of levels) {
                const c = warmed(s, level, cut);
                // A lower level is slower: past the first that is late, so are the rest.
                if (!c.ok) break;
                reached = true;
                if (!best || c.cost <= best.cost) best = c;
                if (s === planned && (!kept || c.cost <= kept.cost)) kept = c;
            }
        }
        // A later start has less time: past the first that is late, so are the rest.
        if (!reached) break;
    }
    const pick = kept && best && kept.cost - best.cost <= KEEP_SHARE * Math.abs(best.cost) ? kept : best ?? warmed(0, limits.maxBias, Infinity);
    const biases = [...wait.slice(0, pick.start), ...pick.biases];
    const plan = simulate(house, home, state, forecast, biases, pump);
    return {start: pick.start, level: pick.level, biases, plan, inTime: pick.sim.ti[pick.sim.ti.length - 1] >= home - WARM_K};
}

/** Away's plan with the warm-up in it, then the home's own (`after`) from the return on, as far as
 *  the forecast goes. */
export function withWarmUp(plan: Plan, w: WarmUp, slots: number, after?: Plan): Plan {
    const join = (xs: number[], ys: number[] = []) => [...xs, ...ys].slice(0, slots);
    const biases = join(w.biases, after?.biases);
    // Past the forecast the plan shown is still Away's alone, with its own reason for doing nothing.
    const {reason, ...rest} = plan;
    return {...rest, ...w.start >= slots && reason ? {reason} : {}, biases, shift: biases,
        plan: {...w.plan, ti: join(w.plan.ti, after?.plan.ti), tm: join(w.plan.tm, after?.plan.tm), heat: join(w.plan.heat, after?.plan.heat),
            cop: join(w.plan.cop, after?.plan.cop), supply: join(w.plan.supply, after?.plan.supply)}};
}
