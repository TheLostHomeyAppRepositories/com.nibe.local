/** The Heat pump card (widgets/overview): the indoor temperature on a scale, today from 00 to 24 as one
 *  line per function over the price, and what comes next in words. Pure: positions are shares (0–1) of
 *  the line, so the page only draws. */
import type {ChargeReason} from './hotwater-plan';
import type {StatusEvent} from './orchestrator';
import {HeatSlot, StepKind, kindOf} from './plan-steps';
import {SLOT_MS} from './prices';

/** How far ahead the card looks for what comes next: 24 hours in quarters. */
export const CARD_SLOTS = 96;
/** A pause between two plans' steps shorter than this is not worth naming. */
const SHORT_HOLD = 4;
/** Quarters missing within a step or a run that do not end it. */
const SHORT_GAP = 2;
/** The share of the line the time now needs to itself, to either side. */
const NOW_ROOM = 0.17;
/** Hot water still expected after a run today, in litres, for the run to be for today's use. */
const TODAY_LITRES = 20;

/** The dial's tank is full with the litres a tank this warm gives, °C. */
export const HOT_TANK_C = 50;

/** 0 coasting, 1 maintaining, 2 boosting. */
export type Level = 0 | 1 | 2;
const LEVEL: Record<StepKind, Level> = {more: 2, warm: 2, hold: 1, less: 0, settle: 0};

export interface HeatRun {
    /** Slots from now, `from` up to `to`. */
    from: number;
    to: number;
    level: Level;
    /** The plan ends inside this run: when it ends is not known. */
    open?: true;
}

/** The plan's steps from now, as the plan card and the Heating device name them. Short pauses between
 *  steps are left out, so a step's `from` is when it really starts. */
export function heatRuns(slots: HeatSlot[]): HeatRun[] {
    const all: HeatRun[] = [];
    let known = 0;
    for (; known < slots.length; known++) {
        const kind = kindOf(slots[known]);
        if (!kind) break;
        const last = all[all.length - 1];
        if (last?.level === LEVEL[kind]) last.to++;
        else all.push({from: known, to: known + 1, level: LEVEL[kind]});
    }
    if (all.length) all[all.length - 1].open = true;
    const out: HeatRun[] = [];
    for (const r of all) {
        const last = out[out.length - 1];
        if (last && r.level === 1 && !r.open && r.to - r.from < SHORT_HOLD) continue;
        if (last?.level === r.level) Object.assign(last, {to: r.to, ...r.open ? {open: true} : {}});
        else out.push({...r});
    }
    return out;
}

/** The next two steps that boost or coast, for the Heating Autopilot card: the same steps, ending at the
 *  same times, as the Heat pump card's. */
export function stepEvents(runs: HeatRun[], slot: number): StatusEvent[] {
    return runs.flatMap((r, i): StatusEvent[] => r.level === 1 ? [] : [{kind: r.level ? 'preheat' : 'ease', at: (slot + r.from) * SLOT_MS,
        until: (slot + (runs[i + 1]?.from ?? r.to)) * SLOT_MS, ...r.open ? {open: true} : {}}]).slice(0, 2);
}

export interface Bar {from: number; to: number; level: Level}

/** Heating across the day of `n` slots: what it did in the `past` slots, then the plan's steps from now
 *  up to midnight. Bars meet: a short pause left out belongs to the step before it. Slots nothing is
 *  known of stay empty, but for a quarter or two, as a restart can leave: the step before went on. */
export function heatBars(past: HeatSlot[], ahead: HeatRun[], n: number): Bar[] {
    const bars: Bar[] = [];
    const add = (runs: HeatRun[], start: number) => runs.forEach((r, i) => {
        const from = start + r.from, to = Math.min(n, start + (runs[i + 1]?.from ?? r.to));
        if (from >= n) return;
        const last = bars[bars.length - 1];
        if (last?.to === from / n && last.level === r.level) last.to = to / n;
        else bars.push({from: from / n, to: to / n, level: r.level});
    });
    const known = past.slice();
    for (let k = 1; k < known.length; k++) {
        if (kindOf(known[k]) || !kindOf(known[k - 1])) continue;
        let end = k;
        while (end < known.length && !kindOf(known[end])) end++;
        if (end - k <= SHORT_GAP) known.fill(known[k - 1], k, end);
        k = end;
    }
    for (let k = 0; k < known.length;) {
        const runs = heatRuns(known.slice(k));
        add(runs, k);
        k += (runs[runs.length - 1]?.to ?? 0) + 1;
    }
    add(ahead, past.length);
    return bars;
}

/** Hot water runs across the day, from whether each slot heats. A quarter or two without heating is
 *  the same run, as on the plan card. */
export function waterBars(heats: boolean[]): {from: number; to: number}[] {
    const runs: {from: number; to: number}[] = [];
    heats.forEach((on, k) => {
        if (!on) return;
        const last = runs[runs.length - 1];
        if (last && k - last.to <= SHORT_GAP) last.to = k + 1;
        else runs.push({from: k, to: k + 1});
    });
    return runs.map((r) => ({from: r.from / heats.length, to: r.to / heats.length}));
}

/** The hours under the day: every sixth one and midnight, but for those the time now would cover. */
export function dayTicks(hours: string[], now: number): {at: number; text: string}[] {
    return [...hours.map((h, k) => ({at: k / hours.length, text: h.slice(0, 2)})).filter((h) => Number(h.text) % 6 === 0), {at: 1, text: '24'}]
        .filter((h) => Math.abs(h.at - now) >= NOW_ROOM);
}

/** What a step does to the indoor temperature, °C. Undefined where the forecast does not say, or moves
 *  against the step (colder outside than the extra heat covers). A slot's `indoor` is at its end. */
export function stepTemperatures(run: HeatRun, slots: HeatSlot[]): {from: number; to: number} | {around: number} | undefined {
    const from = slots[run.from - 1]?.indoor, to = slots[run.to - 1]?.indoor;
    if (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to)) return undefined;
    const a = Math.round(from * 10) / 10, b = Math.round(to * 10) / 10;
    if (run.level === 1 || a === b) {
        const inside = slots.slice(run.from, run.to).map((s) => s.indoor).filter((v): v is number => Number.isFinite(v));
        return {around: inside.reduce((sum, v) => sum + v, 0) / inside.length};
    }
    return b > a === (run.level === 2) ? {from: a, to: b} : undefined;
}

/** Litres still expected today from slot `now` of the day: the hour under way counts for what is left of it. */
export function expectedAhead(hourly: number[] = [], hours: number, now: number): number[] {
    return Array.from({length: hours}, (_, h) => (hourly[h] ?? 0) * Math.max(0, Math.min(1, h + 1 - now / 4)));
}

/** The one reason a hot water run shows: legionella, solar excess, today's use, else what the plan says. */
export function waterReason(reason: ChargeReason, litresAfterToday: number): ChargeReason | 'today' {
    if (reason === 'legionella' || reason === 'surplus' || reason === 'reserve' || reason === 'pump') return reason;
    return litresAfterToday >= TODAY_LITRES ? 'today' : reason;
}

export interface PriceBar {height: number; high?: true}

/** The day's prices, two quarters a bar, on a scale from zero. `high` marks the top third between the
 *  lowest and the highest; none when the prices are nearly even. Null where no price is known. */
export function priceBars(prices: (number | undefined)[]): (PriceBar | null)[] | undefined {
    const pairs = Array.from({length: Math.ceil(prices.length / 2)}, (_, i) => {
        const known = [prices[2 * i], prices[2 * i + 1]].filter((p): p is number => typeof p === 'number' && Number.isFinite(p));
        return known.length ? known.reduce((a, b) => a + b, 0) / known.length : undefined;
    });
    const known = pairs.filter((p): p is number => p !== undefined);
    if (known.length < 2) return undefined;
    const low = Math.min(...known), top = Math.max(...known), floor = Math.min(0, low);
    const even = top - low < 0.1 * Math.max(Math.abs(top), Math.abs(low));
    return pairs.map((p) => (p === undefined ? null : {height: top > floor ? (p - floor) / (top - floor) : 0,
        ...!even && p > low + (top - low) * 2 / 3 ? {high: true as const} : {}}));
}

export interface Scale {
    now: number;
    target?: number;
    low?: {at: number; label: number; value: number};
    high?: {at: number; label: number; value: number};
}

/** Where the average, the target and the coldest and warmest sensor sit: 2 °C either side of the
 *  target, wider when a sensor is further away. The two labels never meet nor leave the scale. */
export function indoorScale(now: number, target: number | undefined, sensors: number[]): Scale {
    const several = sensors.length > 1;
    const low = Math.min(...sensors), high = Math.max(...sensors);
    const middle = target ?? now;
    const reach = Math.max(2, ...[now, ...several ? [low, high] : []].map((v) => 1.15 * Math.abs(v - middle)));
    const at = (v: number) => 0.5 + (v - middle) / (2 * reach);
    if (!several) return {now: at(now), ...target === undefined ? {} : {target: at(target)}};
    const centre = Math.min(0.78, Math.max(0.22, (at(low) + at(high)) / 2));
    const apart = Math.max(0.13, (at(high) - at(low)) / 2);
    const label = (v: number) => Math.min(0.9, Math.max(0.1, v));
    return {now: at(now), ...target === undefined ? {} : {target: at(target)},
        low: {at: at(low), label: label(centre - apart), value: low}, high: {at: at(high), label: label(centre + apart), value: high}};
}
