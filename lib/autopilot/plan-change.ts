// What changed between two plans, and what the planner had to go on each time: one dev syslog record
// per change (`ap.plan` for heating, `hw.plan` for hot water). Read only: nothing here steers.
//
// A record stays under the 900 bytes `structured` (dev-syslog.ts) sends as readable text, so `text` holds the
// inputs and only the numbers a query needs stand beside it.
//
// Why: on 2026-12-30 the log said a heating plan was gone (`no_gain`) and that the next hot water run
// had moved, but not what either was up against, so the causes had to be rebuilt offline.
import type {DroppedPlan} from './planner';

/** Shifts this far apart in the hours ahead are a change worth a line, K: under it, a step or two of the search. */
export const SHIFT_CHANGE_K = 3;
/** The hours ahead compared, slots: what the heat pump gets before the next few plans. */
export const COMPARE_SLOTS = 8;
/** Litres off what the plan expected that are told. */
export const LITRES_OFF = 10;

const fixed = (v: number | undefined, d: number) => v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d);
const round = (v: number) => Math.round(v * 100) / 100;
const inHours = (slots: number) => slots <= 0 ? 'now' : `in ${slots / 4} h`;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

/** Pairs of the same clock slot in two lists, the first starting `gap` slots before the second. */
function pairs<T>(was: T[], now: T[], gap: number, most = Infinity): [T, T][] {
    return now.slice(0, Math.max(0, Math.min(most, was.length - gap))).map((v, k) => [was[k + gap], v]);
}

/** The prices known in both that are not the same, in words. */
function pricesSaid(was: number[], now: number[], gap: number): string | undefined {
    const both = pairs(was, now, gap), moved = both.filter(([a, b]) => Math.abs(a - b) > 0.005);
    return moved.length ? `prices: ${moved.length} of ${both.length} quarters, mean ${mean(both.map(([a]) => a)).toFixed(2)} to ${mean(both.map(([, b]) => b)).toFixed(2)}` : undefined;
}

/** A heating plan with what it was made on. */
export interface HeatingPlanFacts {
    slot: number;
    biases: number[];
    reason?: string;
    dropped?: DroppedPlan;
    /** Cost at equal comfort of the plan and of no shift (planner.ts `fairCost`). */
    cost: number;
    flat: number;
    /** The indoor temperature the plan expects at the end of each slot. */
    expected?: number[];
    ti: number;
    target: number;
    /** The shift in force when it was made. */
    held: number;
    baseOffset: number;
    /** How long the house model holds heat (h), and what it loses (W/°C). */
    tau: number;
    heatLoss: number;
    prices: number[];
    te: number[];
    busy: boolean[];
}

export interface PlanChange {
    text: string;
    [fact: string]: unknown;
}

function droppedSaid(d: DroppedPlan): string {
    return d.why === 'costs_more' ? `the plan found cost ${d.cost.toFixed(2)}, no shift ${d.flat.toFixed(2)}`
        : `the plan found reached ${d.indoor.toFixed(2)} °C ${inHours(d.at)}, outside ${d.low.toFixed(1)} to ${d.high.toFixed(1)}`;
}

/** The change from one heating plan to the next, or undefined when they are alike. Pure. */
export function heatingChange(was: HeatingPlanFacts | undefined, now: HeatingPlanFacts): PlanChange | undefined {
    const gap = was ? now.slot - was.slot : 0;
    // A plan beside a dropped one: the search started over (planner.ts `giveUp`).
    const dropped = !now.dropped ? '' : `${now.reason ? '' : 'searched again, '}${droppedSaid(now.dropped)}`;
    const facts = {slot: now.slot, ...now.reason ? {reason: now.reason} : {}, ...now.dropped ? {dropped: now.dropped.why} : {},
        cost: round(now.cost), flat: round(now.flat), tau: round(now.tau), held: round(now.held)};
    if (!was || gap < 0 || gap >= was.biases.length)
        return {text: `first plan: ${now.reason ?? 'shifting'}${dropped ? ` (${dropped})` : ''}`, ...facts};
    const ahead = pairs(was.biases, now.biases, gap, COMPARE_SLOTS);
    const most = Math.max(0, ...ahead.map(([a, b]) => Math.abs(a - b)));
    if (most < SHIFT_CHANGE_K && was.reason === now.reason) return undefined;

    const inputs: string[] = [];
    const say = (differs: boolean, text: string) => { if (differs) inputs.push(text); };
    say(Math.abs(now.tau / was.tau - 1) > 0.02 || Math.abs(now.heatLoss / was.heatLoss - 1) > 0.02,
        `house model: holds heat ${fixed(was.tau, 0)} to ${fixed(now.tau, 0)} h, loses ${fixed(was.heatLoss, 0)} to ${fixed(now.heatLoss, 0)} W/°C`);
    const prices = pricesSaid(was.prices, now.prices, gap);
    if (prices) inputs.push(prices);
    const outdoor = pairs(was.te, now.te, gap).map(([a, b]) => b - a).reduce((m, d) => Math.abs(d) > Math.abs(m) ? d : m, 0);
    say(Math.abs(outdoor) >= 0.5, `outdoor forecast: up to ${outdoor > 0 ? '+' : ''}${outdoor.toFixed(1)} °C`);
    const water = pairs(was.busy, now.busy, gap).filter(([a, b]) => a !== b).length;
    say(water > 0, `hot water: ${water} quarters moved`);
    say(was.target !== now.target, `target: ${fixed(was.target, 1)} to ${fixed(now.target, 1)} °C`);
    say(Math.abs(now.baseOffset - was.baseOffset) >= 0.1, `base offset: ${fixed(was.baseOffset, 1)} to ${fixed(now.baseOffset, 1)} K`);
    const expected = gap > 0 ? was.expected?.[gap - 1] : undefined;
    say(expected !== undefined && Math.abs(now.ti - expected) >= 0.05, `indoor: ${fixed(now.ti, 2)} °C, expected ${fixed(expected, 2)}`);
    const list = (xs: number[]) => xs.map((x) => Math.round(x * 10) / 10).join(' ');
    return {
        text: `${was.reason ?? 'shifting'} to ${now.reason ?? 'shifting'}${dropped ? `: ${dropped}` : ''}`
            + `; next 2 h ${list(ahead.map(([a]) => a))} to ${list(ahead.map(([, b]) => b))} K`
            + `; ${inputs.length ? `changed since: ${inputs.join('; ')}` : 'no input moved much: the search gave another plan'}`,
        ...facts,
    };
}

/** A hot water plan with what it was made on. */
export interface HotwaterPlanFacts {
    /** The slot it was made in, and its time, ms. */
    slot: number;
    at: number;
    runs: {at: number; targetC: number}[];
    /** A run is on now: one that was due has started. */
    running?: boolean;
    litres?: number;
    /** Litres the plan expects from `slot` on. */
    expected?: number[];
    dayType?: string;
    mode?: string;
    maxC?: number;
    noStartBefore?: number;
    /** Which learning the plan used: a new one is another object. */
    model?: object;
    prices: number[];
    preheat: number[];
    /** The earlier plan's runs under the inputs of this one (hotwater-layers.ts `Plan.before`). */
    before?: {costsMore?: number};
    /** The first run was put off (hotwater-planner.ts `Plan.waits`). */
    waits?: {now?: true; use?: true};
}

/** The change in the next hot water run, or undefined when it stands or has started. Pure. */
export function hotwaterChange(was: HotwaterPlanFacts | undefined, now: HotwaterPlanFacts, time: (ms: number) => string): PlanChange | undefined {
    const said = (r?: {at: number; targetC: number}) => r ? `${time(r.at)} to ${r.targetC} °C` : 'none';
    const to = now.runs[0], facts = {slot: now.slot, next: to, litres: now.litres};
    const gap = was ? now.slot - was.slot : 0;
    if (!was || gap < 0 || gap >= was.prices.length) return {text: `first plan: next run ${said(to)}`, ...facts};
    // A run that was due since and is not on did not start: it is the one that moved.
    const from = was.runs.find((r) => r.at >= (now.running ? now.at : was.at));
    if (from?.at === to?.at && from?.targetC === to?.targetC) return undefined;

    const inputs: string[] = [];
    const say = (differs: boolean, text: string) => { if (differs) inputs.push(text); };
    const prices = pricesSaid(was.prices, now.prices, gap);
    if (prices) inputs.push(prices);
    say(now.prices.length > was.prices.length, `prices known ${was.prices.length / 4} to ${now.prices.length / 4} h ahead`);
    const expected = was.expected?.[gap];
    say(expected !== undefined && now.litres !== undefined && Math.abs(now.litres - expected) >= LITRES_OFF,
        `hot water: ${fixed(now.litres, 0)} L, expected ${fixed(expected, 0)}`);
    say(was.dayType !== now.dayType, `day type: ${was.dayType ?? '-'} to ${now.dayType ?? '-'}`);
    say(was.mode !== now.mode, `mode: ${was.mode ?? '-'} to ${now.mode ?? '-'}`);
    say(was.maxC !== now.maxC, `highest target: ${fixed(was.maxC, 0)} to ${fixed(now.maxC, 0)} °C`);
    say(was.noStartBefore !== now.noStartBefore, 'starts allowed from another time');
    say(was.model !== now.model, 'learned use updated');
    say(now.waits?.now === true && !was.waits?.now, 'put off while electricity is expensive');
    const heat = new Set(now.preheat), moved = was.preheat.filter((k) => k >= now.slot && !heat.has(k)).length
        + now.preheat.filter((k) => k < was.slot + was.prices.length && !was.preheat.includes(k)).length;
    say(moved > 0, `heating's pre-heat: ${moved} quarters moved`);
    // Scored from the runs still ahead: a run that was due and did not start is not in it.
    const scored = from && from.at >= now.at ? now.before : undefined;
    const missed = from && from.at < now.at ? ' (did not start)' : '';
    const kept = !scored ? '' : scored.costsMore === undefined ? '; the old run would now be refused'
        : `; the old run would now cost ${Math.abs(scored.costsMore).toFixed(2)} ${scored.costsMore < 0 ? 'less' : 'more'}`;
    return {
        text: `next run ${said(from)}${missed}, now ${said(to)}${kept}; ${inputs.length ? `changed since: ${inputs.join('; ')}` : 'no input moved much: the search gave another plan'}`,
        ...facts, ...from ? {was: from} : {}, ...from && scored ? {before: scored} : {},
    };
}
