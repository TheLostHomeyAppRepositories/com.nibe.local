/** Legionella while hot water Autopilot runs live: the pump's own periodic boost is off
 *  (hotwater-takeover.ts), so Autopilot heats the tank to the owner's legionella temperature itself,
 *  every `days` on average. It raises a run the plan starts anyway, when the extra heat costs little:
 *  what it uses now, less what it saves the next run (`extraCost`). The longer since last time, the
 *  more it may cost (`raises`). A run of its own (`legionellaStep`) only when none is planned before
 *  it is due. Any charge that gets there starts the count again. Pure. */
import {SLOT_MS} from './prices';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const RECOMMENDED_C = 65;
export const MIN_C = 55;
export const MAX_C = 70;
/** The top counts as there half a degree under the target: the sensor's own step. */
export const REACHED_K = 0.5;
/** The run: 8 slots, two hours, the cheapest that fits. */
export const WINDOW_SLOTS = 8;
/** A run is planned only this close to when it is due: the prices known then cover it. */
export const LOOKAHEAD_MS = 48 * HOUR;
/** Not reached this long after it was due: the pump's own periodic boost comes back. */
export const OVERDUE_MS = 24 * HOUR;
/** A run to the legionella temperature is an ordinary More hot water of 2 h, which the pump starts
 *  at once. (Asked for 6 h, the S1155 waited for its Large start: 2026-12-16, 2 h 49 min.) The
 *  immersion heater takes over only after the compressor stops near 58 °C, so 2 h can run out first:
 *  a run still heating after `EXTEND_AFTER_MS` gets `EXTEND_HOURS` more, once. */
export const EXTEND_AFTER_MS = 90 * 60_000;
export const EXTEND_HOURS = 3;
/** The longest such a run can last: what the extension leaves. */
export const RUN_MS = 5 * HOUR;
/** Runs that fell short before Autopilot stops trying: the pump's own boost follows when it is due. */
export const MAX_TRIES = 3;
/** A try is not repeated sooner than this. */
export const RETRY_MS = 12 * HOUR;
/** The most the extra heat may cost by the due date, in kWh at the average known price. */
export const ALLOWANCE_KWH = 1;
/** Share of the extra heat still in the tank for the next run. */
export const KEPT = 0.85;
/** The compressor's COP on the last degrees, against the plan's. */
export const HOT_COP = 0.88;
/** The next run is taken as after the due date when it starts this close to it. */
const LEAD_MS = 3 * HOUR;
/** The longest one interval gets past the average the owner chose, and the shortest share of it. */
export const LONGER_MS = 7 * DAY;
const SHORTEST = 0.5;
/** The top there again this soon is the same heating, not a new interval. */
const SAME_MS = DAY;
/** With no run planned and it due this soon, this run counts as the last one before it. */
const UNKNOWN_MS = 36 * HOUR;
/** Whether Autopilot runs legionella for an owner whose own periodic boost was off before it
 *  took over. Yes, one rule for everyone (decided 2026-11-20); an owner who wants less sets the
 *  temperature to 55 °C in Hot water setup. */
export const LEGIONELLA_WHEN_PERIODIC_OFF = true;
/** Store writes for a reached top at most this often. */
export const NOTE_EVERY_MS = HOUR;

/** The owner's choice in setup: how hot, and the days between on average. */
export interface LegionellaSetting {
    c: number;
    days: number;
}
export const DAYS = [7, 14, 21, 28];
export const DEFAULT_SETTING: LegionellaSetting = {c: RECOMMENDED_C, days: 14};

/** What the store keeps: when the top last got there, and when Autopilot first took over (the
 *  start of the first interval). `runAt`: the last legionella run started, and `tries`: how many
 *  since the top last got there. `fallbackAt`: they did not get there in time and the pump's own
 *  boost is back on, until a reached top resets it. `days`: the interval in force, and `daysAt`: since when.
 *  Kept across a stop and a new takeover, so going Simulated and back does not restart the interval. */
export interface LegionellaState {
    lastReachedAt?: number;
    /** When it was due the last time it got there: the next interval counts from here, so one that
     *  came early leaves the next longer, and they average the owner's days. */
    wasDueAt?: number;
    since: number;
    runAt?: number;
    tries?: number;
    fallbackAt?: number;
    days?: number;
    daysAt?: number;
}

const inRange = (c: number) => Number.isFinite(c) && c >= MIN_C && c <= MAX_C;

/** A valid setting from what setup sent, or undefined. Without days, the recommended ones. */
export function validSetting(raw: any): LegionellaSetting | undefined {
    const c = Number(raw?.c), days = raw?.days === undefined ? DEFAULT_SETTING.days : Number(raw.days);
    return inRange(c) && DAYS.includes(days) ? {c: Math.round(c * 10) / 10, days} : undefined;
}

/** The stored setting, or the recommended one. */
export function readSetting(raw: unknown): LegionellaSetting {
    return validSetting(raw) ?? DEFAULT_SETTING;
}

export function readState(raw: unknown): LegionellaState | undefined {
    const s = raw as LegionellaState | undefined;
    return s && typeof s === 'object' && Number.isFinite(s.since) ? s : undefined;
}

/** The temperature that counts as reached. While the safety net is on, the pump's own boost
 *  heats only to its own stop (61), so that counts too: otherwise a 55 °C periodic boost could
 *  never end a fallback to a 65 °C target. */
export function reachedC(state: LegionellaState, targetC: number, pumpC?: number): number {
    return (state.fallbackAt !== undefined && pumpC !== undefined ? Math.min(targetC, pumpC) : targetC) - REACHED_K;
}

/** The state after a tank top reading: at or above the target (`reachedC`), it got there now,
 *  and a fallback in force ends. The same object when nothing changed. */
export function noteTop(state: LegionellaState, topC: number | undefined, now: number, targetC: number, intervalDays: number, pumpC?: number): LegionellaState {
    if (topC === undefined || !Number.isFinite(topC) || topC < reachedC(state, targetC, pumpC)) return state;
    const next: LegionellaState = {...state, lastReachedAt: now};
    delete next.fallbackAt;
    delete next.tries;
    // The first interval starts with the first time there; nothing before it is known.
    if (state.lastReachedAt === undefined) next.wasDueAt = now;
    else if (now - state.lastReachedAt >= SAME_MS) next.wasDueAt = dueAt(state, intervalDays);
    return next;
}

/** When the next legionella charge is due: an interval after the last one was due, so they come
 *  that often on average, but at most a week longer than the interval after the top last got there,
 *  and at least half of it. Before the first, an interval after Autopilot took over. */
export function dueAt(state: LegionellaState, intervalDays: number): number {
    const last = state.lastReachedAt, days = intervalDays * DAY;
    if (last === undefined) return state.since + days;
    return Math.min(last + days + LONGER_MS, Math.max(last + days * SHORTEST, (state.wasDueAt ?? last) + days));
}

/** A run started in this interval (since the top last got there). */
export function ranThisInterval(state: LegionellaState): boolean {
    return state.runAt !== undefined && state.runAt >= (state.lastReachedAt ?? state.since);
}

/** The state with the owner's interval noted; the same object when it is the one in force. */
export function noteDays(state: LegionellaState, days: number, now: number): LegionellaState {
    return state.days === days ? state : {...state, days, daysAt: now};
}

/** What heating on from `fromC` to `targetC` costs beyond a run that starts now: the electricity it
 *  uses at this run's price, less what the heat still there saves the next run. Up to `ceilingC` the
 *  compressor heats, above it the immersion heater. Without a next run in sight, at this one's
 *  price. In the owner's currency; under 0 it saves. */
export function extraCost(o: {fromC: number; targetC: number; ceilingC: number; kwhPerK: number; cop: number;
    price: number; nextPrice?: number}): number {
    const k = Math.max(0, o.targetC - o.fromC);
    const byCompressor = Math.max(0, Math.min(o.targetC, o.ceilingC) - o.fromC);
    const used = byCompressor * o.kwhPerK / Math.max(1, o.cop * HOT_COP) + (k - byCompressor) * o.kwhPerK;
    return used * o.price - k * o.kwhPerK * KEPT / Math.max(1, o.cop) * (o.nextPrice ?? o.price);
}

/** A try is allowed: the safety net is off, fewer than `MAX_TRIES` fell short, the last not just now. */
function mayTry(state: LegionellaState, now: number): boolean {
    return state.fallbackAt === undefined && (!ranThisInterval(state)
        || (state.tries ?? 1) < MAX_TRIES && now - state.runAt! >= RETRY_MS);
}

/** Whether the run starting now goes on to the legionella temperature: its extra cost is within what
 *  the time since last allows (never in the first half of the interval, up to `ALLOWANCE_KWH` when due), or it is the last
 *  run before it is due. `nextAt`: the plan's next run, if any. */
export function raises(o: {state: LegionellaState; now: number; days: number; extra: number; meanPrice: number;
    nextAt?: number}): 'cheap' | 'due' | undefined {
    if (!mayTry(o.state, o.now)) return undefined;
    const due = dueAt(o.state, o.days);
    if (o.nextAt !== undefined ? o.nextAt > due - LEAD_MS : due - o.now < UNKNOWN_MS) return 'due';
    const share = Math.min(1, Math.max(0, 1 - (due - o.now) / (due - (o.state.lastReachedAt ?? o.state.since))));
    return share >= SHORTEST && o.extra <= share * share * ALLOWANCE_KWH * Math.max(0, o.meanPrice) ? 'cheap' : undefined;
}

/** The safety net (the pump's own boost) takes over: past due, not reached, and either a run
 *  already fell short or a day has gone by without one: a day since the interval was chosen, too,
 *  so a shorter one leaves Autopilot time to heat first. */
export function overdue(state: LegionellaState, now: number, intervalDays: number): boolean {
    if (state.fallbackAt !== undefined) return false;
    const due = dueAt(state, intervalDays);
    // A run still going on the due date may get there yet.
    return ranThisInterval(state) ? now > Math.max(due, state.runAt! + RUN_MS) : now > Math.max(due, state.daysAt ?? 0) + OVERDUE_MS;
}

/** The cheapest two hours that start at or after `now` and end by `due`, among the known prices
 *  (slot start, ms → price); only from 48 h before it is due. The earliest of equal ones. */
export function pickWindow(prices: Map<number, number>, now: number, due: number):
    {start: number; end: number; price: number} | undefined {
    if (now < due - LOOKAHEAD_MS) return undefined;
    let best: {start: number; end: number; price: number} | undefined;
    for (const start of [...prices.keys()].sort((a, b) => a - b)) {
        const end = start + WINDOW_SLOTS * SLOT_MS;
        if (start < now || end > due) continue;
        let sum = 0, known = true;
        for (let k = 0; k < WINDOW_SLOTS && known; k++) {
            const p = prices.get(start + k * SLOT_MS);
            if (p === undefined) known = false; else sum += p;
        }
        if (!known) continue;
        const price = sum / WINDOW_SLOTS;
        if (!best || price < best.price - 1e-9) best = {start, end, price};
    }
    return best;
}

/** What this slot does for legionella on its own: turn the pump's own boost back on (overdue), start
 *  a run (no run is `planned` before it is due, and this slot is the cheapest window's start), or
 *  nothing. */
export function legionellaStep(input: {state: LegionellaState; now: number; slotStart: number; intervalDays: number;
    targetC: number; topC?: number; busy: boolean; planned?: boolean; prices: Map<number, number>}):
    {action: 'fallback'} | {action: 'start'; window: {start: number; end: number; price: number}} | {action: 'wait'; why: string} {
    const {state, now, intervalDays} = input;
    if (state.fallbackAt !== undefined) return {action: 'wait', why: 'fallback'};
    if (overdue(state, now, intervalDays)) return {action: 'fallback'};
    if (input.topC !== undefined && input.topC >= input.targetC - REACHED_K) return {action: 'wait', why: 'reached'};
    if (!mayTry(state, now)) return {action: 'wait', why: 'ran'};
    if (input.planned) return {action: 'wait', why: 'planned'};
    const window = pickWindow(input.prices, input.slotStart, dueAt(state, intervalDays));
    if (!window) return {action: 'wait', why: 'no window'};
    if (window.start !== input.slotStart) return {action: 'wait', why: 'later'};
    if (input.busy) return {action: 'wait', why: 'charging'};
    return {action: 'start', window};
}
