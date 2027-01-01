/** Planner v1: price shifting and weather feed-forward through the outdoor bias. Pure.
 *
 *  One objective (`fairCost`): electricity bought, plus the comfort penalty at the mean price
 *  (`comfortPenalty`), which charges exactly three things:
 *  - `w` × H × each slot's squared distance from the setpoint × its hours (the profile's weight):
 *    steadiness, symmetric, what each profile trades against price;
 *  - H × each slot's distance below the setpoint × its hours, credited the same above it: warmth
 *    taken is bought back and warmth given is worth what it cost, so the linear part of the losses
 *    cancels and the cheapest plan centres on the setpoint rather than under it;
 *  - the stored heat the plan ends short of the setpoint's steady state, bought back (ending warm is
 *    not credited: the heat for it is already paid).
 *  The profile's band stays a hard bound.
 *
 *  Assumptions to replace with measurements:
 *  - Doing nothing holds `PumpCurve.heldAt` (shift-only: the target in force now, which the base
 *    offset holds, base-offset.ts) for the whole horizon, or the setpoint without it: the curve
 *    delivers `H·(heldAt − te) − gains` kW. Away's return is planned on top of
 *    this (return-warmup.ts). A bias moves that through the curve's 49 min lag: with a learned curve (curve.ts) by
 *    `heatPerSupplyK` kW per K of supply it changes there, which follows the curve's slope where the
 *    feed lands (0.44 to 0.77 K per K on the S1155); without one by `lever` kW per K of bias.
 *    A curve tuned to the house would make `lever = H`; on the S1155 it measured ~0.45·H.
 *  - Electricity = heat / COP. With a trusted COP model (cop.ts) and the learned curve, each slot's
 *    heat is priced at the COP of the supply its bias gives, so a pre-heat pays for the warmer
 *    supply it needs; without them, at the constant `COP`. */
import {HouseParams, stepHouse} from './model';
import {Limits} from './presets';
import {CURVE_TAU_H, RAMP_K_PER_SLOT, curveInput} from './actuator';
import {SupplyCurve, supplyAt} from './curve';
import {comfortBias} from './trim';
import {COP_FALLBACK, CopModel, copAt} from './cop';

/** The COP heat is priced at without a trusted model. */
export const COP = COP_FALLBACK;
/** The pump's heat ceiling as the outdoor temperature its curve is designed for. */
export const DESIGN_OUTDOOR = -20;
const SLOT_H = 0.25;
const STEP_K = 1;

export interface ForecastSlot {
    te: number;
    /** Irradiance on the south, east and west walls, W/m² (model.ts `Inputs`). */
    sun: number;
    sunE?: number;
    sunW?: number;
    /** Price per kWh of electricity. */
    price: number;
    /** What an exported kWh earns (spot), where known: the price of electricity the solar surplus
     *  covers (live.ts `surplusPrices`). */
    spot?: number;
    /** The compressor is planned on hot water: the house gets no heat from the pump this slot,
     *  whatever is fed (hot water always goes first). */
    busy?: boolean;
    /** The house's own extra heat this slot, kW (daily-profile.ts), once it has earned a place in
     *  plans. It warms the air (model.ts `Inputs.gains`) and the pump's heat stays what its curve
     *  gives: the curve does not see the household, so an evening's cooking warms the house above
     *  what doing nothing holds, and the plan coasts ahead of it instead of pre-heating. */
    gains?: number;
}

export interface PlanState {
    ti: number;
    tm: number;
    /** The curve's filtered view of what was fed. */
    curve: number;
    /** Bias applied last slot; the ramp starts here. */
    bias: number;
}

export interface Simulation {
    ti: number[];
    tm: number[];
    /** Heat delivered per slot, kWh. */
    heat: number[];
    /** The COP each slot's heat was priced at, and the supply it ran at (NaN without a curve). */
    cop: number[];
    supply: number[];
    cost: number;
    curveEnd: number;
}

export interface PumpCurve {
    /** kW of heat per K of bias, once the curve has caught up. Default: the house's heat loss. */
    lever?: number;
    /** The learned heat curve and kW of heat per K of supply; together they replace `lever`. */
    supply?: SupplyCurve;
    heatPerSupplyK?: number;
    /** Shift-only: the curve is taken to hold comfort at no bias, and a bias moves heat along the
     *  learned curve's real shape (steeper or flat where it is) rather than its local slope. No
     *  comfort bias (trim.ts). Live heating plans this way (live.ts). */
    shiftOnly?: boolean;
    /** The indoor the curve plus the base offset hold at no shift, for the whole horizon: the target in
     *  force now (base-offset.ts), so the plan makes up for where the house is and plans any future target
     *  step as shift. Only where the
     *  curve is taken to hold comfort (shift-only, the lever); without it, each slot's comfort. */
    heldAt?: number;
    /** While the target in force is not the home's (Away, a setback), with the learned curve: the
     *  indoor the curve holds at the home's base offset, and how much colder that base offset feeds
     *  than the one in force, K. The heat of every slot is then read from there, the last place
     *  the house was measured holding: along the curve to the supply it runs at, and by how much
     *  more a colder room takes from the same water. In place of `heldAt`: Away's base offset is an
     *  extrapolation, and taken as holding Away's setpoint the plan saw 3.2 kW where the S1155 gave
     *  4.4, and a warm-up twice as long as it is. */
    home?: {ti: number; offset: number};
    /** Where the target changes inside the horizon (an expensive day, expensive-days.ts): how much the
     *  base offset fed will move at each slot from the one in force now, K. It is moved with the target
     *  (live.ts), so a slot's shift counts from the base offset of that slot. */
    lift?: number[];
    /** The learned COP (cop.ts); used only when trusted and with the learned curve, which gives
     *  the supply a slot runs at. */
    cop?: CopModel;
}

/** Whether heat is priced by the learned COP rather than the constant. */
export function pricesByCop(pump: PumpCurve): boolean {
    return pump.cop?.trusted === true && pump.supply !== undefined;
}

/** The COP and supply of a slot whose curve sees `curve`. */
export function slotCop(pump: PumpCurve, curve: number, te: number): {cop: number; supply: number} {
    if (!pricesByCop(pump)) return {cop: COP, supply: pump.supply ? supplyAt(pump.supply, curve) : NaN};
    const supply = supplyAt(pump.supply!, curve);
    return {cop: copAt(pump.cop!, supply, te), supply};
}

/** kWh of electricity per extra kWh of heat in a slot that delivers `heat` kWh at `cop` and
 *  `supply`. More heat needs a warmer supply, which lowers the COP of all of the slot's heat, not
 *  only the extra: that is the price of a pre-heat the constant COP hid. At least 1/COP. */
export function marginalElectricity(pump: PumpCurve, heat: number, cop: number, supply: number, te: number): number {
    if (!pricesByCop(pump) || !(pump.heatPerSupplyK! > 0) || !Number.isFinite(supply)) return 1 / cop;
    const dCop = copAt(pump.cop!, supply + 0.5, te) - copAt(pump.cop!, supply - 0.5, te);
    // K of supply per extra kWh in the slot.
    const supplyPerKwh = 1 / (pump.heatPerSupplyK! * SLOT_H);
    return Math.max(1 / cop, 1 / cop - heat / cop ** 2 * dCop * supplyPerKwh);
}

/** Heat this slot, kWh, between off and the pump's design output.
 *
 *  With a learned curve and emission, and indoor `ti` known: what the pump really delivers,
 *  `heatPerSupplyK × (supply − ti)` at the supply its curve gives for what it has seen (`curve`).
 *  That does not hold comfort by itself; the comfort bias (trim.ts) is what makes it.
 *
 *  Otherwise: what holds comfort at `te`, moved by the bias the curve has seen so far
 *  (`te − curve`). That assumes the curve holds comfort, which only a room loop makes true. */
export function pumpHeat(house: HouseParams, comfort: number, te: number, curve: number, pump: PumpCurve = {}, ti?: number): number {
    const max = house.heatLoss * (comfort - DESIGN_OUTDOOR);
    let P: number;
    if (pump.supply && pump.heatPerSupplyK !== undefined && ti !== undefined && !pump.shiftOnly) {
        P = pump.heatPerSupplyK * (supplyAt(pump.supply, curve) - ti);
    } else if (pump.supply && pump.heatPerSupplyK !== undefined && ti !== undefined && pump.home) {
        const {ti: held, offset} = pump.home;
        P = house.heatLoss * (held - te) - house.gains
            + pump.heatPerSupplyK * (supplyAt(pump.supply, curve) - supplyAt(pump.supply, te - offset) + held - ti);
    } else {
        const moved = pump.supply && pump.heatPerSupplyK !== undefined
            ? pump.heatPerSupplyK * (supplyAt(pump.supply, curve) - supplyAt(pump.supply, te))
            : (pump.lever ?? house.heatLoss) * (te - curve);
        P = house.heatLoss * ((pump.heldAt ?? comfort) - te) - house.gains + moved;
    }
    return Math.min(max, Math.max(0, P)) * SLOT_H;
}

/** The target per slot: one for the whole horizon, or one each (an expensive day inside it). */
export type Comfort = number | number[];
const comfortAt = (comfort: Comfort, k: number) => (typeof comfort === 'number' ? comfort : comfort[Math.min(k, comfort.length - 1)]);

export function simulate(house: HouseParams, comfort: Comfort, state: PlanState, forecast: ForecastSlot[],
                         biases: number[], pump: PumpCurve = {}): Simulation {
    let {ti, tm, curve} = state;
    const out: Simulation = {ti: [], tm: [], heat: [], cop: [], supply: [], cost: 0, curveEnd: curve};
    // While hot water has the compressor the house gets nothing, and the pump does not make it up
    // afterwards: it delivers what its curve asks for, no more. On the S1155 its degree minutes
    // held still through all 44 hot water runs since 2026-10-31, and the 2 h after each brought
    // back 2 % of the heat missed (with Autopilot's shift steady). Until 2026-11-27 the plan
    // assumed it all came back, so it expected the house warmer than it got and planned nothing
    // to cover a run. Making it up is the plan's job, through the same lever as any shift: a
    // pre-heat before the run, or warmth owed bought back after, whatever the pump does itself.
    // Measured indoor starts every replan, so a pump that does catch up shows it, and the plan
    // buys less.
    forecast.forEach((slot, k) => {
        curve = curveInput(curve, slot.te - biases[k] - (pump.lift?.[k] ?? 0), SLOT_H, CURVE_TAU_H);
        const heat = slot.busy ? 0 : pumpHeat(house, comfortAt(comfort, k), slot.te, curve, pump, ti);
        [ti, tm] = stepHouse(house, ti, tm, {te: slot.te, q: heat, sun: slot.sun, sunE: slot.sunE, sunW: slot.sunW, gains: slot.gains});
        out.ti.push(ti);
        out.tm.push(tm);
        out.heat.push(heat);
        const priced = slotCop(pump, curve, slot.te);
        out.cop.push(priced.cop);
        out.supply.push(priced.supply);
        out.cost += heat / priced.cop * slot.price;
    });
    out.curveEnd = curve;
    return out;
}

/** Air and mass when comfort has been held at outdoor `te` for long, and the curve's view and
 *  bias that held it: the comfort bias, with a pump that needs one (trim.ts). */
export function steadyState(house: HouseParams, comfort: number, te: number, pump?: PumpCurve): PlanState {
    const P = pumpHeat(house, comfort, te, te) / SLOT_H;
    const bias = comfortBias(house, pump, comfort, te);
    return {ti: comfort, tm: comfort + house.f * P * house.rim, curve: te - bias, bias};
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export interface Plan {
    /** What to feed, as bias on the real outdoor temperature: `comfort + shift`, slot by slot. */
    biases: number[];
    /** The bias that holds comfort (trim.ts), 0 where the pump is assumed to hold it itself. */
    comfort: number[];
    /** The price and weather shift the search chose on top of it. */
    shift: number[];
    plan: Simulation;
    baseline: Simulation;
    /** Cost at equal comfort of the plan and of doing nothing (see `planShift`). */
    fairCost: number;
    baselineFairCost: number;
    /** Why nothing moved, when nothing did. */
    reason?: 'spread_below_margin' | 'no_gain' | 'no_room';
    /** The plan the search found and `planShift` threw away, for the log: with a plan beside it, the
     *  one carried on from the last plan, before the search started over. */
    dropped?: DroppedPlan;
}

/** Why a plan the search found was not used: it cost no less than no shift (both `fairCost`), or indoor
 *  left the range `at` slots ahead. */
export type DroppedPlan = {shift: number[]} & (
    {why: 'costs_more'; cost: number; flat: number} | {why: 'outside_range'; at: number; indoor: number; low: number; high: number});

/** What comfort means to the planner: air at the setpoint every slot, and at the end the mass
 *  the curve would hold there in steady state (no sun) at the last day's mean outdoor. It is the setpoint, not a simulation of
 *  doing nothing: that one counted the sun's overshoot as comfort, so easing off ahead of sun
 *  looked like making the house colder. It is not "from now" either: a reference starting at the
 *  current state ratcheted, each replan's bar rising with the last pre-heat. */
export type Reference = Pick<Simulation, 'ti' | 'tm'>;

export function comfortReference(house: HouseParams, comfort: Comfort, forecast: ForecastSlot[]): Reference {
    const n = forecast.length;
    // The mass follows the day's mean outdoor, not the hour's: at the last slot's own, a horizon
    // ending in the afternoon asked for less stored heat than one ending at night, and with only
    // the shortfall charged a slab plan sat 0.2–0.3 K under the setpoint (closed-loop test).
    const day = forecast.slice(Math.max(0, n - 96));
    const end = steadyState(house, comfortAt(comfort, n - 1), day.reduce((a, f) => a + f.te, 0) / day.length);
    return {ti: forecast.map((_, k) => comfortAt(comfort, k)), tm: forecast.map(() => end.tm)};
}

/** The objective: electricity bought, plus the comfort penalty (`comfortPenalty`, kWh of heat)
 *  at the horizon's mean price. */
export function fairCost(house: HouseParams, sim: Simulation, reference: Reference, meanPrice: number,
                         weight = 1, cop = COP): number {
    return sim.cost + comfortPenalty(house, sim, reference, weight) / cop * meanPrice;
}

/** Electricity per extra kWh of heat in each slot of a simulation (`marginalElectricity`). */
export function marginals(pump: PumpCurve, sim: Simulation, forecast: ForecastSlot[]): number[] {
    return sim.heat.map((q, k) => marginalElectricity(pump, q, sim.cop[k], sim.supply[k], forecast[k].te));
}

/** The COP the comfort penalty's heat is priced at: the heat-weighted mean of the marginal rates,
 *  so heat saved and heat owed are valued alike. At the average COP instead, every coast looked like a
 *  saving at a flat price, since the heat it saves costs the marginal rate. The constant `COP`
 *  without a trusted model. */
export function buyBackCop(sim: Simulation, marginal: number[]): number {
    const heat = sim.heat.reduce((a, b) => a + b, 0);
    const electricity = sim.heat.reduce((a, q, k) => a + q * marginal[k], 0);
    return heat > 0 && electricity > 0 ? heat / electricity : COP;
}

/** The comfort penalty, kWh of heat (the header's three terms):
 *  - `w` (per K) × H × each slot's squared distance from the setpoint × its hours;
 *  - H × each slot's degrees below the setpoint × its hours, less the same above it: linear and
 *    symmetric, so warmth above is credited as cold below is bought back;
 *  - the stored heat short of the reference at the end, bought back (`max(0, short)`). */
export function comfortPenalty(house: HouseParams, sim: Reference, reference: Reference, weight = 1): number {
    const n = sim.ti.length;
    let p = Math.max(0, house.ci * (reference.ti[n - 1] - sim.ti[n - 1]) + house.cm * (reference.tm[n - 1] - sim.tm[n - 1]));
    for (let k = 0; k < n; k++) {
        const off = sim.ti[k] - reference.ti[k];
        p += house.heatLoss * SLOT_H * (weight * off * off - off);
    }
    return p;
}

/** Shift heat between slots through the bias, minimising `fairCost`.
 *
 *  While the pump's output is between zero and its ceiling, the house and curve are linear in
 *  the bias, so one impulse response gives every slot's effect on that cost and on indoor. A
 *  greedy search then moves the bias 1 K at a time where it pays most, inside the band, the
 *  bias limit, the ramp and the coast cap. The result is re-simulated in full, clamps included,
 *  and dropped if it leaves the band.
 *
 *  A spread below the margin doesn't stop the search, it only stops price shifting: each move
 *  must still beat half the margin on the heat it moves, which a pure arbitrage on a thin spread
 *  can't, while easing off ahead of sun saves outright and passes.
 *
 *  `comfort` may be a target per slot (an expensive day). The band's ceiling before a higher target
 *  is that one's, or warming up for it would be outside the band. */
export function planShift(house: HouseParams, comfort: Comfort, state: PlanState, forecast: ForecastSlot[],
                          limits: Limits, pump: PumpCurve = {}, previous?: number[], maxMoves = 2000): Plan {
    const n = forecast.length;
    const zero = new Array(n).fill(0);
    const target = forecast.map((_, k) => comfortAt(comfort, k));
    // The highest target from each slot on.
    const ahead = [...target];
    for (let k = n - 2; k >= 0; k--) ahead[k] = Math.max(target[k], ahead[k + 1]);
    // "Doing nothing" is holding comfort: the comfort bias every slot. The search works on the
    // shift on top of it, which is what the profile's limits, ramp and coast cap govern.
    const held = forecast.map((s, k) => comfortBias(house, pump, target[k], s.te));
    const total = (shift: number[]) => shift.map((b, k) => b + held[k]);
    const baseline = simulate(house, comfort, state, forecast, held, pump);
    const prices = forecast.map((s) => s.price);
    const meanPrice = mean(prices);
    const reference = comfortReference(house, comfort, forecast);
    // Electricity per extra kWh of heat in each slot, at doing nothing's supply: with a learned COP
    // a warmer supply costs more than its own heat (`marginalElectricity`). Owed heat is bought
    // back at the same rate, so plan and baseline are scored alike.
    const marginal = marginals(pump, baseline, forecast);
    const cop = buyBackCop(baseline, marginal);
    const baselineFair = fairCost(house, baseline, reference, meanPrice, limits.weight, cop);
    const lo = Math.min(...prices);
    const hi = Math.max(...prices);
    const thin = !(hi > lo * (1 + limits.margin)) || hi <= 0;
    const nothing = (reason: Plan['reason'], dropped?: DroppedPlan): Plan => ({...dropped ? {dropped} : {}, biases: held, comfort: held, shift: zero, plan: baseline, baseline,
        fairCost: baselineFair, baselineFairCost: baselineFair, reason: reason === 'no_gain' && thin ? 'spread_below_margin' : reason});
    if (limits.maxBias === 0) return nothing('no_room');

    // Unit-bias responses: indoor, mass and heat m slots after a step at j. Hot water's hours are
    // absolute, so a step whose response reaches one gets its own response with those slots busy:
    // a pre-heat into a charge delivers nothing there (simulate), and a linear picture that
    // credited it overshot the real plan out of its band (2026-11-27). Steps clear of every
    // charge share the plain one.
    const unit = [1, ...new Array(n - 1).fill(0)];
    const flatHeld = new Array(n).fill(held[0]);
    const responseWith = (busyAt: (m: number) => boolean) => {
        const flat = forecast.map((f, m) => ({...f, te: forecast[0].te, busy: busyAt(m)}));
        const still = {...pump, lift: undefined};
        const r0 = simulate(house, target[0], state, flat, flatHeld, still);
        const r1 = simulate(house, target[0], state, flat, unit.map((u) => u + held[0]), still);
        return {ti: r1.ti.map((v, m) => v - r0.ti[m]), tm: r1.tm.map((v, m) => v - r0.tm[m]), q: r1.heat.map((v, m) => v - r0.heat[m])};
    };
    const plain = responseWith(() => false);
    const rq = plain.q;
    // A bias moves heat for a few hours (the curve's lag, then the house's pull on emission):
    // past that the response is noise, and pricing it would only cost time.
    const peak = Math.max(...rq.map(Math.abs));
    let reach = n;
    while (reach > 1 && Math.abs(rq[reach - 1]) < 1e-3 * peak) reach--;
    const responses = new Map<number, typeof plain>();
    const R = (j: number) => {
        let r = responses.get(j);
        if (!r) responses.set(j, r = forecast.slice(j, j + reach).some((f) => f.busy) ? responseWith((m) => forecast[j + m]?.busy === true) : plain);
        return r;
    };
    const moved = rq.reduce((a, b) => a + Math.abs(b), 0);
    // Per unit bias at j: electricity cost; the comfort penalty's change is `penaltyChange`.
    const costGrad = prices.map((_, j) => {
        let g = 0;
        const q = R(j).q;
        for (let k = j; k < n; k++) g += prices[k] * marginal[k] * q[k - j];
        return g;
    });
    // With a learned COP a slot's electricity is convex in its heat: each K of supply a pre-heat
    // adds lowers the COP of all of the slot's heat. A fixed rate per slot misses that (with flat
    // weather every slot's rate is the same and the penalty cancels), so each move is priced by
    // the exact change at the heat the plan has reached so far. Supply moves with heat along the
    // emission (`heatPerSupplyK`); without a trusted COP the fixed gradient is exact.
    const convex = pricesByCop(pump) && pump.heatPerSupplyK! > 0;
    const heatNow = [...baseline.heat];
    const electricityAt = (k: number, heat: number) => {
        const q = Math.max(0, heat);
        if (q === 0) return 0;
        const supply = baseline.supply[k] + (q - baseline.heat[k]) / (pump.heatPerSupplyK! * SLOT_H);
        return q / copAt(pump.cop!, supply, forecast[k].te);
    };
    const electricityChange = (j: number, step: number) => {
        if (!convex) return step * costGrad[j];
        let d = 0;
        const q = R(j).q;
        for (let k = j; k < Math.min(n, j + reach); k++) {
            if (q[k - j] === 0) continue;
            d += prices[k] * (electricityAt(k, heatNow[k] + step * q[k - j]) - electricityAt(k, heatNow[k]));
        }
        return d;
    };
    const penaltyValue = meanPrice / cop;
    // A move must win at least half the margin on the heat it moves, so a thin spread isn't chased.
    const threshold = (Number.isFinite(limits.margin) ? limits.margin : 1) / 2 * meanPrice / cop * moved;

    const floor = baseline.ti.map((t, k) => Math.min(t, target[k] - limits.lower));
    const ceiling = baseline.ti.map((t, k) => Math.max(t, ahead[k] + limits.upper));
    const maxCoast = Math.round(limits.maxCoastH / SLOT_H);
    // Start where the pump is: the previous plan, shifted by the slots since, else a ramp from the
    // bias in force back to zero. Starting from zero everywhere looks free but isn't: the ramp
    // forces each replan to climb back, so a closed loop never got a coast deeper than −6 K.
    // The ramp and warm start are on the shift: the bias in force and the previous plan, less
    // the comfort bias under them. The shift in force is taken on the plan's 1 K grid: a tenth off
    // it (the base offset's rounding, the outdoor moving while a restart read the held value back) would
    // otherwise move the whole ramp by a step (the actuator ramps the rest, `fedValue`).
    const shiftNow = Math.round(state.bias - held[0]);
    const biases = startingPoint(shiftNow, n, limits, previous?.map((b, k) => b - (held[k] ?? held[n - 1])));
    const ti = [...baseline.ti];
    const tm = [...baseline.tm];
    biases.forEach((b, j) => {
        if (!b) return;
        const r = R(j);
        for (let k = j; k < n; k++) { ti[k] += b * r.ti[k - j]; tm[k] += b * r.tm[k - j]; }
    });
    // A house over the ceiling with a pre-heat in force: the way down from that pre-heat is not the
    // plan's choice, so it is inside the band. Held to the baseline there, every single step was still
    // over it and refused, and Away on a warm house kept heating at no shift (2026-12-24).
    if (shiftNow > 0) {
        const down = startingPoint(shiftNow, n, limits);
        const real = simulate(house, comfort, state, forecast, total(down), pump).ti;
        const linear = [...baseline.ti];
        down.forEach((b, j) => {
            if (b) for (let k = j; k < n; k++) linear[k] += b * R(j).ti[k - j];
        });
        for (let k = 0; k < n; k++) ceiling[k] = Math.max(ceiling[k], real[k], linear[k]);
    }
    /** Change in the comfort penalty (`comfortPenalty`) if the bias at j moves by `step`. */
    const penaltyChange = (j: number, step: number) => {
        const {ti: rti, tm: rtm} = R(j);
        const end = house.ci * (reference.ti[n - 1] - ti[n - 1]) + house.cm * (reference.tm[n - 1] - tm[n - 1]);
        let d = Math.max(0, end - step * (house.ci * rti[n - 1 - j] + house.cm * rtm[n - 1 - j])) - Math.max(0, end);
        for (let k = j; k < n; k++) {
            const off = ti[k] - reference.ti[k];
            const dt = step * rti[k - j];
            d += house.heatLoss * SLOT_H * (limits.weight * dt * (2 * off + dt) - dt);
        }
        return d;
    };

    const shapeOk = (j: number, value: number) => {
        if (value > limits.maxBias + 1e-9 || value < -limits.maxCoastBias - 1e-9) return false;
        const before = j === 0 ? shiftNow : biases[j - 1];
        if (Math.abs(value - before) > RAMP_K_PER_SLOT + 1e-9) return false;
        if (j + 1 < n && Math.abs(biases[j + 1] - value) > RAMP_K_PER_SLOT + 1e-9) return false;
        // The coast cap limits living on stored heat, so only slots below comfort count: easing
        // off while sun holds the house above it draws on nothing.
        if (value < 0 && ti[j] < target[j]) {
            const drawing = (k: number) => biases[k] < 0 && ti[k] < target[k];
            let run = 1;
            for (let k = j - 1; k >= 0 && drawing(k); k--) run++;
            for (let k = j + 1; k < n && drawing(k); k++) run++;
            if (run > maxCoast) return false;
        }
        return true;
    };
    const bandOk = (j: number, step: number) => {
        const rti = R(j).ti;
        for (let k = j; k < n; k++) {
            const t = ti[k] + step * rti[k - j];
            if (t < floor[k] - 1e-6 || t > ceiling[k] + 1e-6) return false;
        }
        return true;
    };

    for (let move = 0; move < maxMoves; move++) {
        let best: {j: number; step: number; gain: number} | undefined;
        for (let j = 0; j < n; j++) {
            for (const step of [-STEP_K, STEP_K]) {
                const gain = -(electricityChange(j, step) + penaltyValue * penaltyChange(j, step));
                if (gain <= threshold || (best && gain <= best.gain)) continue;
                if (!shapeOk(j, biases[j] + step) || !bandOk(j, step)) continue;
                best = {j, step, gain};
            }
        }
        if (!best) break;
        biases[best.j] += best.step;
        const r = R(best.j);
        for (let k = best.j; k < n; k++) heatNow[k] += best.step * r.q[k - best.j];
        for (let k = best.j; k < n; k++) { ti[k] += best.step * r.ti[k - best.j]; tm[k] += best.step * r.tm[k - best.j]; }
    }

    // Carrying on from the last plan can end where no single step is worth it and the whole is worse than no
    // shift. Search from the shift in force before giving up: December 2026 lost its plan about five
    // times a day this way, for a quarter-hour each, and the shift fell from +15 to 0 and back.
    const giveUp = (dropped?: DroppedPlan): Plan => {
        if (!previous || thin) return nothing('no_gain', dropped);
        const fresh = planShift(house, comfort, state, forecast, limits, pump, undefined, maxMoves);
        return fresh.reason || !dropped ? fresh : {...fresh, dropped};
    };
    if (biases.every((b) => b === 0)) return giveUp();
    // From a warm start the search can end still holding a bias; an unchanged start is still a plan.

    const plan = simulate(house, comfort, state, forecast, total(biases), pump);
    // Clamps (pump at zero or flat out) break the linear picture; keep the band regardless.
    const out = plan.ti.findIndex((t, k) => t < floor[k] - 0.1 || t > ceiling[k] + 0.1);
    const shift = biases.slice(0, 8);
    if (out >= 0) return giveUp({why: 'outside_range', at: out, indoor: plan.ti[out], low: floor[out], high: ceiling[out], shift});
    const fair = fairCost(house, plan, reference, meanPrice, limits.weight, cop);
    if (fair >= baselineFair) return giveUp({why: 'costs_more', cost: fair, flat: baselineFair, shift});
    return {biases: total(biases), comfort: held, shift: biases, plan, baseline, fairCost: fair, baselineFairCost: baselineFair};
}

/** The lever from history: hours of steady space heating (no hot water), heat against the
 *  calculated supply above indoor (1017 − ti), times the supply gain per K of fed outdoor.
 *  Undefined with fewer than `minHours` usable hours. */
export function estimateLever(hours: {heatKw: number; tcalc: number; ti: number}[], supplyGain: number,
                              minHours = 12): number | undefined {
    const usable = hours.filter((h) => [h.heatKw, h.tcalc, h.ti].every(Number.isFinite) && h.tcalc - h.ti > 3);
    if (usable.length < minHours) return undefined;
    const sxx = usable.reduce((a, h) => a + (h.tcalc - h.ti) ** 2, 0);
    const sxy = usable.reduce((a, h) => a + (h.tcalc - h.ti) * h.heatKw, 0);
    return sxy / sxx * supplyGain;
}

/** A feasible schedule to search from: `previous` clipped to the limits and repaired to respect
 *  the ramp from `bias`, or a ramp from `bias` to zero. */
export function startingPoint(bias: number, n: number, limits: Limits, previous?: number[]): number[] {
    const out = new Array(n).fill(0);
    let last = bias;
    const maxCoast = Math.round(limits.maxCoastH / SLOT_H);
    let run = 0;
    for (let k = 0; k < n; k++) {
        let want = Math.max(-limits.maxCoastBias, Math.min(limits.maxBias, previous?.[k] ?? 0));
        want = Math.max(last - RAMP_K_PER_SLOT, Math.min(last + RAMP_K_PER_SLOT, want));
        if (want < 0 && run >= maxCoast) want = Math.min(0, last + RAMP_K_PER_SLOT);
        run = want < 0 ? run + 1 : 0;
        out[k] = Math.round(want);
        last = out[k];
    }
    return out;
}
