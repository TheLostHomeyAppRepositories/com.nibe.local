/** The orchestrator's shadow: v3 (docs/orchestrator.md) run beside today's plan round, logging what
 *  it would have done. It writes nothing to the pump, publishes nothing to the controllers and
 *  changes no value they read.
 *
 *  v3 in one pass, on the two functions there are today:
 *  - heating's request is what each slot is worth to it: the heat its plan delivers there, bought
 *    back later at its buy-back rate, less the electricity it saves (`heatingValues`);
 *  - hot water's request is its own: the minimum by its deadlines (the planner's shortfall cost),
 *    the start budget (`noStartBefore`) and the rescue, exactly as the live planner holds them;
 *  - the allocation is hot water's planner over the horizon with heating's value on top of each
 *    slot's price (in place of today's `preheatAdders`), so a charge goes where the two together
 *    cost least, deadlines first since a shortfall costs more than any price;
 *  - both allocations, today's and the shadow's, are then scored the same way: heating replanned
 *    around each one's charges (its fair cost, planner.ts) plus hot water's electricity. The shadow
 *    keeps the cheaper, so a first-order value that misleads costs a log line, not a worse pick.
 *
 *  Pure, apart from the `OrchestratorShadow` holder at the end. */

import {ForecastSlot, Plan as HeatingPlanResult, buyBackCop, marginals} from './planner';
import {Limits} from './presets';
import {ShiftInput, livePump, planLive, withHotwater} from './live';
import {ChargeFacts, ShadowStepInput, hotwaterShadowStep} from './hotwater-shadow';
import {SLOT_MS} from './prices';
import {KWH_PER_LITRE} from './hotwater-learner';
import {START_KR} from './hotwater-planner';
import {deliveryFree} from './orchestrator';

const SLOT_H = 0.25;

/** Heating's plan call as the live feed made it this slot (live.ts `HeatingFeed.replan`). */
export interface HeatingCall {
    slot: number;
    input: ShiftInput;
    limits: Limits;
    trust: number;
}

/** Hot water's step input this slot, the charges it published (on a trial B day, B's) and its own
 *  plan as the live step made it (absent in a test: then it is made again from `input`). */
export interface HotwaterCall {
    slot: number;
    input: ShadowStepInput;
    charges: ChargeFacts[];
    own?: {charges: ChargeFacts[]; stored: number[]};
}

/** The forecast with no slot busy: what heating would plan with the compressor to itself. */
function free(forecast: ForecastSlot[]): ForecastSlot[] {
    return forecast.map(({busy: _busy, ...s}) => s);
}

/** Per slot from `call.slot`, kr heating loses if hot water takes the compressor there: the heat
 *  its free plan delivers in the slot, bought back at the plan's buy-back rate (heat-weighted
 *  marginal COP at the horizon's mean price, as `fairCost` prices owed heat), less what that heat
 *  would have cost in the slot. Negative where the slot is dearer than the buy-back: heating gains
 *  from giving it up. Pure. */
export function heatingValues(call: HeatingCall): number[] {
    const forecast = free(call.input.forecast);
    const plan = planLive({...call.input, forecast}, call.limits, call.trust);
    const pump = livePump(call.input);
    const marginal = marginals(pump, plan.plan, forecast);
    const cop = buyBackCop(plan.plan, marginal);
    const meanPrice = forecast.reduce((a, s) => a + s.price, 0) / Math.max(1, forecast.length);
    return plan.plan.heat.map((q, k) => q * (meanPrice / cop - marginal[k] * forecast[k].price));
}

/** kWh electricity a charge draws per slot: the learned draw, else its heat rate over its COP. */
export function chargeKwhPerSlot(charge: {kw?: number; heatPerHour: number; cop: number}): number {
    const kw = charge.kw && charge.kw > 0 ? charge.kw : charge.heatPerHour / Math.max(1, charge.cop);
    return kw * SLOT_H;
}

/** Heating's value of each hot water slot as a price on top of each kWh charged there (the hot
 *  water planner's `adder`), never below minus the slot's price: a charge is never paid to run. */
export function valueAdders(values: number[], prices: number[], kwhPerSlot: number): number[] {
    return prices.map((p, k) => Math.max(-p, (values[k] ?? 0) / Math.max(0.01, kwhPerSlot)));
}

/** An allocation, scored. Costs in kr over the common horizon. */
export interface Scored {
    charges: {at: number; minutes: number; targetC: number; reason: string}[];
    /** Hot water's electricity for the charges starting in the horizon, at their own prices. */
    hotwaterKr: number;
    /** Heating's fair cost with the compressor taken in those charges' slots (planner.ts). */
    heatingKr: number;
    /** Both, the end credit and `START_KR` per start: what the pick compares. */
    totalKr: number;
    starts: number;
    /** Litres (40 °C) in the tank at the horizon's end, where known: heat left there is credited
     *  at the horizon's mean price over the charge COP, so charging less never reads as cheaper. */
    endLitres?: number;
}

/** Heating's plan and hot water's cost with `charges` holding the compressor. Pure. */
export function score(heating: HeatingCall, charges: ChargeFacts[], n: number): Scored & {plan: HeatingPlanResult} {
    const from = heating.slot, end = (from + n) * SLOT_MS;
    const forecast = free(heating.input.forecast).slice(0, n);
    const busy = deliveryFree(charges, from, n);
    const plan = planLive({...heating.input, forecast: withHotwater(forecast, busy),
        previous: heating.input.previous?.slice(0, n)}, heating.limits, heating.trust);
    const inside = charges.filter((c) => c.at < end && c.at + c.minutes * 60_000 > from * SLOT_MS);
    const hotwaterKr = inside.reduce((a, c) => a + c.cost, 0);
    const starts = inside.filter((c) => c.reason !== 'running').length;
    // Each start at the hot water planner's own price of one (`START_KR`), as its plan weighed it.
    return {plan, charges: inside.map((c) => ({at: c.at, minutes: c.minutes, targetC: c.targetC, reason: c.reason})),
        hotwaterKr, heatingKr: plan.fairCost, totalKr: hotwaterKr + plan.fairCost + starts * START_KR, starts};
}

/** One slot of the shadow: what today's round did, what v3 would do, and which it keeps. */
export interface ShadowRound {
    slot: number;
    at: string;
    today: Scored;
    shadow: Scored;
    /** The one the shadow keeps: v3's allocation when it scores lower, else today's. The score is
     *  one horizon's: on 27–29 Nov it predicted about 2 kr per kept round that the closed-loop
     *  replay (dev/joint-replay.mts) did not realize, so the totals rank, they are not savings. */
    pick: 'today' | 'shadow';
    /** Heating's value (kr) of the slot each one's next charge starts in: why they differ. */
    value?: {today?: number; shadow?: number};
    /** Both totals carry the end-of-horizon credit (`Scored.endLitres`). */
    credited?: boolean;
    /** How long the round took, ms. */
    ms?: number;
    /** Where today's and v3's next charge differ, and why, in a line for the log. */
    why?: string;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** The shadow's round for one slot, or why there is none. Pure. */
export function orchestrate(heating: HeatingCall, hotwater: HotwaterCall, time: (ms: number) => string): ShadowRound | {skip: string} {
    if (heating.slot !== hotwater.slot) return {skip: 'stale'};
    const charge = hotwater.input.model?.charge;
    if (!charge) return {skip: 'no hot water model'};
    const slot = heating.slot;
    const values = heatingValues(heating);
    const priced: number[] = [];
    for (let k = slot; hotwater.input.prices.has(k); k++) priced.push(hotwater.input.prices.get(k)!.price);
    const n = Math.min(values.length, priced.length);
    if (n < 4) return {skip: 'no horizon'};
    const adders = valueAdders(values.slice(0, n), priced.slice(0, n), chargeKwhPerSlot(charge));
    const planned = hotwaterShadowStep({...hotwater.input, preheat: undefined, adders});
    if ('skip' in planned) return planned;
    const today = score(heating, hotwater.charges, n);
    const shadow = score(heating, planned.charges, n);
    const strip = ({plan: _plan, ...s}: Scored & {plan: unknown}): Scored =>
        ({...s, hotwaterKr: r2(s.hotwaterKr), heatingKr: r2(s.heatingKr), totalKr: r2(s.totalKr)});
    // Heat left at the horizon's end, credited alike to both: today's is known when its charges are
    // hot water's own plan (A), not on a trial B day; then neither gets the credit.
    const own = hotwater.own ?? hotwaterShadowStep(hotwater.input);
    const same = !('skip' in own) && JSON.stringify(own.charges.map((c) => c.at)) === JSON.stringify(hotwater.charges.map((c) => c.at));
    if (same) {
        // Per kWh of heat: the mean price and heating's mean value of the slot, as the shadow's
        // planner values it (hotwater-planner.ts `endAdder`), less its 10 %.
        const credit = 0.9 * (priced.slice(0, n).reduce((x, y) => x + y, 0) + adders.reduce((x, y) => x + y, 0)) / n
            / Math.max(1, charge.cop);
        for (const [s, stored] of [[today, own.stored[n]], [shadow, planned.stored[n]]] as const) {
            s.endLitres = Math.round(stored / KWH_PER_LITRE);
            s.totalKr -= stored * credit;
        }
    }
    const pick = shadow.totalKr < today.totalKr - 1e-6 ? 'shadow' : 'today';
    const next = (s: Scored) => s.charges.find((c) => c.reason !== 'running');
    const valueAt = (c?: {at: number}) => {
        const k = c ? Math.floor(c.at / SLOT_MS) - slot : -1;
        return k >= 0 && k < n ? r2(values[k]) : undefined;
    };
    const a = next(today), b = next(shadow);
    const differ = a?.at !== b?.at;
    const name = (c?: {at: number}) => (c ? time(c.at) : 'none');
    return {slot, at: new Date(slot * SLOT_MS).toISOString(), today: strip(today), shadow: strip(shadow), pick,
        value: differ ? {today: valueAt(a), shadow: valueAt(b)} : undefined,
        credited: same || undefined,
        why: differ ? `next hot water ${name(a)} → ${name(b)}: heating loses ${valueAt(a) ?? '-'} kr there vs ${valueAt(b) ?? '-'} kr; `
            + `total ${r2(today.totalKr)} → ${r2(shadow.totalKr)} kr` : undefined};
}

/** App setting: false turns the shadow off without a release; anything else leaves it on. */
export const ORCHESTRATOR_SHADOW_SETTING = 'autopilotOrchestratorShadow';
/** The round waits this long after heating's first plan in a slot: hot water's replan around it lands first. */
export const SHADOW_DELAY_MS = 60_000;
/** Log lines kept: two weeks of slots. */
export const SHADOW_KEEP = 14 * 96;

/** The shadow's log, in /userdata beside the others. */
export function orchestratorShadowLogName(host: string): string {
    return `orchestrator-shadow-${host.replace(/[^\w.-]/g, '_')}.jsonl`;
}

/** How long one round may take before it counts as over budget, ms. */
export const SHADOW_BUDGET_MS = 300;

/** The shadow per pump: the latest call of each controller, and one round per slot. Holds no
 *  model of its own; every round runs under a guard, so a throw is a log line and a skipped slot. */
export class OrchestratorShadow {
    private static shadows = new Map<string, OrchestratorShadow>();

    static for(host: string): OrchestratorShadow {
        let s = OrchestratorShadow.shadows.get(host);
        if (!s) OrchestratorShadow.shadows.set(host, s = new OrchestratorShadow());
        return s;
    }

    private heating?: HeatingCall;
    private hotwater?: HotwaterCall;
    private ranSlot?: number;
    /** Rounds over the time budget, and failed, since the start. */
    overBudget = 0;
    failed = 0;

    noteHeating(call: HeatingCall) { this.heating = call; }
    noteHotwater(call: HotwaterCall) { this.hotwater = call; }

    /** The round for the latest calls, once per slot; undefined when it already ran or lacks a
     *  call. `now` reads the clock, for the time budget. Never throws. */
    run(time: (ms: number) => string, now: () => number): ShadowRound | {skip: string} | undefined {
        const h = this.heating, w = this.hotwater;
        if (!h || !w || h.slot === this.ranSlot) return undefined;
        this.ranSlot = h.slot;
        if (h.slot !== w.slot) return {skip: `stale: heating's slot ${h.slot}, hot water's ${w.slot}`};
        const t0 = now();
        try {
            const out = orchestrate(h, w, time);
            const ms = now() - t0;
            if (ms > SHADOW_BUDGET_MS) this.overBudget++;
            return 'skip' in out ? out : {...out, ms};
        } catch (error) {
            this.failed++;
            return {skip: `failed: ${(error as Error)?.message ?? error}`};
        }
    }
}
