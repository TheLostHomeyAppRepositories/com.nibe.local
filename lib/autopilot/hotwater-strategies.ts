/** Hot water strategies side by side on the same water use: the tank simulated slot by slot from a
 *  real day's draws and prices, with a policy deciding when to start a charge and to what. Pure,
 *  and used offline only (dev/trial-hot-water.ts): nothing here runs on the heat pump. The live
 *  planner stays hotwater-shadow.ts / hotwater-planner.ts.
 *
 *  B, "night heating plus top-ups" (roadmap hw-night-base): heat in the cheapest night block to
 *  what the morning needs, then one top-up in the cheapest slot before the tank would run under
 *  the minimum, sized to reach the next night. C, the owner's last Flow ("Hot water", v2, before
 *  15 Nov 2026): under 50 L and a cheap hour by its rules, More hot water to the pump's own stop.
 *  Both rescue under the minimum at once. */
import {ChargeModel, DayType, KWH_PER_LITRE, StandingLoss, copAt, chargeRate, lossAt} from './hotwater-learner';
import {MIN_CHARGE_KWH, TankSpec, heatAt, tempOf} from './hotwater-planner';
import {SLOT_MS} from './prices';

const SLOT_H = 0.25;

/** One 15-minute slot of a real day: its price, the heat drawn in it, its local clock and day type. */
export interface SimSlot {
    at: number;
    price: number;
    /** kWh of heat drawn from the tank in the slot. */
    draw: number;
    hour: number;
    date: string;
    dayType: DayType;
}

export interface SimTank {
    tank: TankSpec;
    charge: ChargeModel;
    loss: StandingLoss;
    /** The owner's minimum, litres. */
    reserveLitres: number;
    maxC: number;
}

/** What a policy sees each slot. `forecast(k)`: the draw it may expect in slot `k` (the planner's
 *  profile, never the real draw). `charging`: a charge is running, to `toKwh`. */
export interface PolicyView {
    k: number;
    slots: SimSlot[];
    stored: number;
    charging: boolean;
    sim: SimTank;
    forecast: (k: number) => number;
}

/** Start a charge now to `targetC`, or not. */
export type Policy = (v: PolicyView) => {targetC: number; rescue?: boolean} | undefined;

export interface DayResult {
    date: string;
    el: number;
    cost: number;
    starts: number;
    rescues: number;
    minLitres: number;
    /** Slots ending under the minimum. */
    slotsUnder: number;
    /** kWh of heat the day's draws wanted while the tank was empty: water not delivered. */
    unmet: number;
}

const litres = (kwh: number) => kwh / KWH_PER_LITRE;

/** Run `policy` over `slots` from `stored` kWh. A charge heats at the tank's learned rate until it
 *  holds `heatAt(targetC)`; electricity is that heat over the COP at its target. Losses and the
 *  real draws come off every slot. Per local day: electricity, cost, starts, the lowest litres. */
/** A charge the simulation started: its slot, target and how many slots it ran. */
export interface SimCharge {k: number; targetC: number; rescue: boolean; slots: number}

export function simulate(slots: SimSlot[], stored: number, sim: SimTank, policy: Policy,
    forecast: (k: number) => number, charges?: SimCharge[], runningToKwh?: number): DayResult[] {
    const days = new Map<string, DayResult>();
    let to: number | undefined = runningToKwh;
    let cop = runningToKwh !== undefined ? copAt(sim.charge, tempOf(sim.tank, runningToKwh)) : 1;
    let current: SimCharge | undefined;
    for (let k = 0; k < slots.length; k++) {
        const s = slots[k];
        const day = days.get(s.date) ?? {date: s.date, el: 0, cost: 0, starts: 0, rescues: 0, minLitres: Infinity, slotsUnder: 0, unmet: 0};
        days.set(s.date, day);
        if (to === undefined) {
            const d = policy({k, slots, stored, charging: false, sim, forecast});
            const target = d && Math.min(d.targetC, sim.maxC);
            if (d && target !== undefined && heatAt(sim.tank, target) > stored + 0.1) {
                to = heatAt(sim.tank, target);
                cop = copAt(sim.charge, target);
                day.starts++;
                if (d.rescue) day.rescues++;
                if (charges) charges.push(current = {k, targetC: target, rescue: d.rescue === true, slots: 0});
            }
        }
        if (to !== undefined) {
            const heat = Math.min(chargeRate(sim.charge, stored) * SLOT_H, to - stored);
            stored += heat;
            day.el += heat / cop;
            day.cost += heat / cop * s.price;
            if (current) current.slots++;
            if (stored >= to - 1e-6) { to = undefined; current = undefined; }
        }
        const after = stored - lossAt(sim.loss, stored) * SLOT_H - s.draw;
        if (after < 0) day.unmet += Math.min(s.draw, -after);
        stored = Math.max(0, after);
        const l = litres(stored);
        day.minLitres = Math.min(day.minLitres, l);
        if (l < sim.reserveLitres) day.slotsUnder++;
    }
    return [...days.values()];
}

/** The night window a slot's evening belongs to, as slot indices [from, to): working days 21–06,
 *  days off 22–06, as the owner's Flow. Undefined outside one. */
export function nightWindow(slots: SimSlot[], k: number): [number, number] | undefined {
    const inNight = (j: number) => {
        const s = slots[j];
        const opens = s.dayType === 'free' ? 22 : 21;
        return s.hour >= opens || s.hour < 6;
    };
    if (!inNight(k)) return undefined;
    let from = k, to = k;
    while (from > 0 && inNight(from - 1) && slots[from - 1].at === slots[from].at - SLOT_MS) from--;
    while (to < slots.length && inNight(to) && (to === k || slots[to].at === slots[to - 1].at + SLOT_MS)) to++;
    return [from, to];
}

/** Hours (as each slot's hourly mean price) of the slots [from, to), ranked cheapest first. */
function hourRanks(slots: SimSlot[], from: number, to: number): Map<string, number> {
    const hours = new Map<string, number[]>();
    for (let j = from; j < to; j++) {
        const key = `${slots[j].date} ${slots[j].hour}`;
        (hours.get(key) ?? hours.set(key, []).get(key)!).push(slots[j].price);
    }
    const mean = [...hours].map(([key, ps]) => [key, ps.reduce((a, b) => a + b, 0) / ps.length] as const);
    mean.sort((a, b) => a[1] - b[1]);
    return new Map(mean.map(([key], i) => [key, i]));
}

const hourKey = (s: SimSlot) => `${s.date} ${s.hour}`;

/** C: the owner's Flow. Under 50 L (and not already heating): working days, the cheapest hour of
 *  21–06 at night and one of the day's 3 cheapest hours from 06 to 21; days off, the cheapest hour
 *  of 22–06 and any hour 06–22 but the day's 3 dearest. More hot water heats to the pump's stop.
 *  The Flow had no rescue on working days; under the minimum it waits for its next cheap hour. */
export function flowPolicy(stopC: number, thresholdLitres = 50): Policy {
    return ({k, slots, stored}) => {
        if (litres(stored) >= thresholdLitres) return undefined;
        const s = slots[k];
        const night = nightWindow(slots, k);
        if (night) return hourRanks(slots, night[0], night[1]).get(hourKey(s)) === 0 ? {targetC: stopC} : undefined;
        const day0 = slots.findIndex((x) => x.date === s.date);
        let dayEnd = day0;
        while (dayEnd < slots.length && slots[dayEnd].date === s.date) dayEnd++;
        const rank = hourRanks(slots, day0, dayEnd).get(hourKey(s))!;
        const hours = new Set(slots.slice(day0, dayEnd).map(hourKey)).size;
        return s.dayType === 'free' ? (rank < hours - 3 ? {targetC: stopC} : undefined) : (rank < 3 ? {targetC: stopC} : undefined);
    };
}

/** B: night heating plus top-ups.
 *  - Night: heat to cover the minimum, the rest of the night and the morning (to 12:00) at the
 *    forecast, never more, starting in the cheapest block long enough to get there that still
 *    starts before the forecast takes the tank under the minimum.
 *  - Top-up: by day, if the forecast takes the tank under the minimum before the night window,
 *    start in the cheapest slot before that point, sized to last through that night (the night
 *    charge then has less to do), and at least `MIN_CHARGE_KWH`: a smaller need is heated to that
 *    much rather than skipped, so a small shortfall is never left to a rescue.
 *  - Rescue: under the minimum, heat now to what the night or the day needs, as above. */
export function nightTopUpPolicy(): Policy {
    return ({k, slots, stored, sim, forecast}) => {
        const reserve = sim.reserveLitres * KWH_PER_LITRE;
        const rate = chargeRate(sim.charge, stored) * SLOT_H;
        const tempFor = (kwh: number) => Math.min(sim.maxC, Math.max(tempOf(sim.tank, kwh), 40));
        const lossPerSlot = lossAt(sim.loss, stored) * SLOT_H;
        // Heat for slots [from, until): the minimum plus the forecast draws and losses.
        const need = (from: number, until: number) => {
            let kwh = reserve;
            for (let j = from; j < until && j < slots.length; j++) kwh += forecast(j) + lossPerSlot;
            return kwh;
        };
        // The first slot in [from, until) where the forecast takes the tank under the minimum, or -1.
        const under = (from: number, until: number) => {
            let level = stored;
            for (let j = from; j < until && j < slots.length; j++) {
                level -= forecast(j) + lossAt(sim.loss, level) * SLOT_H;
                if (level < reserve) return j;
            }
            return -1;
        };
        const night = nightWindow(slots, k);
        if (night) {
            const morningEnd = Math.min(slots.length, night[1] + 24);
            const target = need(k, morningEnd);
            if (litres(stored) < sim.reserveLitres) return {targetC: tempFor(target), rescue: true};
            if (stored + 0.1 >= target) return undefined;
            const len = Math.max(1, Math.ceil((target - stored) / Math.max(rate, 0.1)));
            const latest = under(k, night[1]);
            const lastStart = Math.min(night[1] - len, latest < 0 ? night[1] : latest);
            let best = -1, bestCost = Infinity;
            for (let a = k; a <= lastStart; a++) {
                let c = 0;
                for (let j = a; j < a + len && j < slots.length; j++) c += slots[j].price;
                if (c < bestCost) { bestCost = c; best = a; }
            }
            // No block left that fits: start now.
            return best === k || best < 0 ? {targetC: tempFor(target)} : undefined;
        }
        let until = slots.length;
        for (let j = k; j < slots.length; j++) if (nightWindow(slots, j)) { until = j; break; }
        // Through the next night window: its end, or the horizon.
        let nightEnd = until;
        while (nightEnd < slots.length && nightWindow(slots, nightEnd)) nightEnd++;
        if (litres(stored) < sim.reserveLitres) return {targetC: tempFor(need(k, nightEnd)), rescue: true};
        const at = under(k, until);
        if (at < 0) return undefined;
        const target = Math.max(need(k, nightEnd), stored + MIN_CHARGE_KWH);
        let best = k;
        for (let j = k; j <= at; j++) if (slots[j].price < slots[best].price) best = j;
        return best === k ? {targetC: tempFor(target)} : undefined;
    };
}
