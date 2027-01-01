/** What Prioritize savings would have done over the last days at a price limit, for Heating setup. Pure.
 *
 *  Plan Balanced once per day. For the lower target count only reduced heat loss at the
 *  estimated indoor temperature. The timing value of cooling and reheating needs a full replay. */
import {stepHouse} from './model';
import {COP, DESIGN_OUTDOOR, ForecastSlot, pricesByCop, pumpHeat, simulate, steadyState} from './planner';
import {biasPerK} from './base-offset';
import {copAt} from './cop';
import {supplyAt} from './curve';
import {ShiftInput, liveLimits, livePump, planLive} from './live';
import {Limits} from './presets';

export interface PreviewDay {
    date: string;
    average: number;
    slots: ForecastSlot[];
}

export interface PreviewHouse extends Pick<ShiftInput, 'house' | 'lever' | 'supply' | 'heatPerSupplyK' | 'cop'> {}

interface Held {
    ti: number[];
    cost: number;
}

/** The cost of a slot's heat, at the supply the heat curve has there, moved by how much more or less heat
 *  than its own (`held`, what the thermostat takes) the slot gets, as planner.ts prices a shift. */
function priced(h: PreviewHouse, heat: number, home: number, slot: ForecastSlot): number {
    if (heat <= 0) return 0;
    const pump = livePump({...h, mean: home} as ShiftInput);
    if (!pricesByCop(pump) || !(pump.heatPerSupplyK! > 0)) return heat / COP * slot.price;
    const held = pumpHeat(h.house, home, slot.te, slot.te, pump, home);
    return heat / copAt(pump.cop!, supplyAt(pump.supply!, slot.te) + (heat - held) / 0.25 / pump.heatPerSupplyK!, slot.te) * slot.price;
}

/** The house held at `target` per day: each slot the heat that ends it there, within the pump's reach. */
export function hold(h: PreviewHouse, days: PreviewDay[], home: number, target: (day: PreviewDay) => number): Held {
    const {house} = h;
    const first = days[0];
    let {ti, tm} = steadyState(house, target(first), first.slots.reduce((a, s) => a + s.te, 0) / first.slots.length);
    const out: number[] = [];
    let cost = 0;
    for (const day of days) {
        const c = target(day);
        for (const slot of day.slots) {
            const at = (q: number) => stepHouse(house, ti, tm, {te: slot.te, q, sun: slot.sun, sunE: slot.sunE, sunW: slot.sunW, gains: slot.gains});
            const none = at(0)[0], some = at(1)[0] - none;
            const q = Math.min(house.heatLoss * (c - DESIGN_OUTDOOR) * 0.25, Math.max(0, (c - none) / some));
            cost += priced(h, q, home, slot);
            [ti, tm] = at(q);
            out.push(ti);
        }
    }
    return {ti: out, cost};
}

/** What Balanced saves over a day, planned from the house at its thermostat. */
export function balancedSaving(h: PreviewHouse, day: PreviewDay, home: number, limits: Limits): number {
    const te = day.slots.reduce((a, s) => a + s.te, 0) / day.slots.length;
    const start = steadyState(h.house, home, te);
    const plan = planLive({...h, ti: start.ti, tm: start.tm, mean: home, curve: te, bias: 0, forecast: day.slots}, limits);
    return Math.max(0, plan.baselineFairCost - plan.fairCost);
}

export interface Preview {
    /** The indoor temperature per slot over the days, °C, and its mean. */
    ti: number[];
    mean: number;
    /** What the lower target saves on top of Balanced, and what holding the thermostat costs. */
    lower: number;
    cost: number;
}

/** The days at the lower target (`low`) on those `expensive`, the thermostat's on the rest. */
export function previewLower(h: PreviewHouse, days: PreviewDay[], home: number, low: number, expensive: (day: PreviewDay) => boolean): Preview {
    const steady = hold(h, days, home, () => home);
    const lowered = hold(h, days, home, (d) => (expensive(d) ? Math.min(home, low) : home));
    // The thermal mass can give back heat that must be bought later. Even a very slow
    // house pays for that heat eventually. Only count loss through the envelope here.
    let lower = 0, k = 0;
    for (const day of days) for (const slot of day.slots) {
        const gap = Math.max(0, steady.ti[k] - lowered.ti[k]);
        const cop = h.cop && h.supply ? copAt(h.cop, supplyAt(h.supply, slot.te), slot.te) : COP;
        lower += gap * h.house.heatLoss * 0.25 * slot.price / cop;
        k++;
    }
    return {ti: lowered.ti, mean: lowered.ti.reduce((a, v) => a + v, 0) / lowered.ti.length, lower: Math.min(lower, Math.max(0, steady.cost)), cost: steady.cost};
}

/** The slot of the day the next day's prices are known from: 13:00. */
const PRICES_KNOWN = 13 * 4;
/** Planned again every hour: planned twice a day, the house cooled into an expensive day 6 h later than
 *  heating's own replay had it. */
const REPLAN = 4;

/** The indoor temperature per slot over `days` as heating plans them, each time over the prices known
 *  then. From the house at its first target. On SE3 and SE4 prices of November and December 2026 it stayed
 *  0.14 to 0.34 °C (rms) from heating's own replay. Slow, so it gives way between plans and stops, throwing, once not `wanted`. */
export async function plannedIndoor(h: PreviewHouse, days: PreviewDay[], home: number, low: number, expensive: (day: PreviewDay) => boolean,
    limits: Limits, wanted: () => boolean = () => true): Promise<number[]> {
    const targets = days.map((d) => (expensive(d) ? Math.min(home, low) : home));
    const slots = days.flatMap((d, k) => d.slots.map((slot) => ({slot, target: targets[k]})));
    const gain = biasPerK({biasPerK: h.house.heatLoss / h.lever});
    const start = steadyState(h.house, targets[0], days[0].slots.reduce((a, s) => a + s.te, 0) / days[0].slots.length);
    let state = {...start, curve: slots[0].slot.te, bias: 0}, mean = targets[0], previous: number[] | undefined;
    const out: number[] = [];
    let from = 0;
    for (let d = 0; d < days.length; d++) {
        const midnight = from, end = midnight + days[d].slots.length;
        const next = end + (days[d + 1]?.slots.length ?? 0);
        for (let at = midnight; at < end; at += REPLAN) {
            const until = Math.min(end, at + REPLAN), known = at - midnight >= PRICES_KNOWN ? next : end;
            const ahead = slots.slice(at, known), forecast = ahead.map((s) => s.slot), path = ahead.map((s) => s.target);
            // The base offset has moved with the target: the curve's view is counted from the new one.
            state.curve += (path[0] - mean) * gain;
            mean = path[0];
            // Off the thermostat the heat curve is read where it is really fed, as in live.ts.
            const fed = (mean - home) * gain;
            const input: ShiftInput = {...h, ...state, mean, forecast, previous, targets: path, lift: path.map((t) => (t - mean) * gain),
                ...fed && h.supply ? {supply: {...h.supply, knots: h.supply.knots.map((k) => k + fed)}, base: {fed, home: 0, target: home}} : {}};
            const plan = planLive(input, liveLimits(limits, input)), n = until - at;
            const run = simulate(h.house, path.slice(0, n), state, forecast.slice(0, n), plan.biases.slice(0, n), livePump(input));
            out.push(...run.ti);
            state = {ti: run.ti[n - 1], tm: run.tm[n - 1], curve: run.curveEnd, bias: plan.biases[n - 1]};
            previous = plan.biases.slice(n);
            await new Promise((resolve) => { setImmediate(resolve); });
            if (!wanted()) throw new Error('Superseded by a newer choice.');
        }
        from = end;
    }
    return out;
}
