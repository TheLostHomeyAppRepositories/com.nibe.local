/** Heating's comfort promise, day by day: how long indoor stayed within the range around the
 *  thermostat, how far it strayed, and the day's weather (outdoor swing and sun), so a windy or
 *  sunny day can be judged afterwards. Kept 14 days on the Heating device. Pure. */

import type {DroppedPlan} from './planner';

export interface ComfortDay {
    /** Local date. */
    date: string;
    /** Quarter-hour slots counted, and those outside [comfort − lower, comfort + upper]. */
    slots: number;
    outside: number;
    /** Sum of |indoor − comfort| over the slots, K, for the mean. */
    offSum: number;
    /** Furthest below and above comfort, K (positive numbers). */
    maxBelow: number;
    maxAbove: number;
    /** The range the day was planned in (the last slot's), K. */
    lower: number;
    upper: number;
    /** Outdoor at its lowest and highest, °C, and the sun summed over the slots (W/m² × slots). */
    teMin?: number;
    teMax?: number;
    sun: number;
    /** Sum of how far the 6 h indoor forecast missed, K, and the slots it was read in. */
    missSum?: number;
    missed?: number;
    /** Plans made, and those the search found but did not use, by why (planner.ts `DroppedPlan`). */
    plans?: number;
    drops?: Partial<Record<DroppedPlan['why'], number>>;
    /** The last slot counted: one counts once, also across a restart. */
    last?: number;
    /** Some of the day was Simulated. */
    simulation?: boolean;
}

export const COMFORT_DAYS_KEPT = 14;

export interface ComfortSlot {
    slot: number;
    date: string;
    ti: number;
    comfort: number;
    lower: number;
    upper: number;
    te?: number;
    sun?: number;
    /** How far the forecast made 6 h before missed, K. */
    miss?: number;
    simulation?: boolean;
}

/** The log with one slot added: to today's day, or a new day when the date moves on. */
export function addComfortSlot(days: ComfortDay[], s: ComfortSlot, keep = COMFORT_DAYS_KEPT): ComfortDay[] {
    if (!Number.isFinite(s.ti) || !Number.isFinite(s.comfort)) return days;
    const last = days[days.length - 1];
    if (last?.last === s.slot) return days;
    const day: ComfortDay = last?.date === s.date ? {...last}
        : {date: s.date, slots: 0, outside: 0, offSum: 0, maxBelow: 0, maxAbove: 0, lower: s.lower, upper: s.upper, sun: 0};
    const off = s.ti - s.comfort;
    day.slots += 1;
    day.last = s.slot;
    if (s.simulation) day.simulation = true;
    if (s.ti < s.comfort - s.lower - 1e-9 || s.ti > s.comfort + s.upper + 1e-9) day.outside += 1;
    day.offSum += Math.abs(off);
    day.maxBelow = Math.max(day.maxBelow, -off);
    day.maxAbove = Math.max(day.maxAbove, off);
    day.lower = s.lower;
    day.upper = s.upper;
    if (Number.isFinite(s.te)) {
        day.teMin = day.teMin === undefined ? s.te : Math.min(day.teMin, s.te!);
        day.teMax = day.teMax === undefined ? s.te : Math.max(day.teMax, s.te!);
    }
    if (Number.isFinite(s.sun) && s.sun! > 0) day.sun += s.sun!;
    if (Number.isFinite(s.miss)) {
        day.missSum = (day.missSum ?? 0) + s.miss!;
        day.missed = (day.missed ?? 0) + 1;
    }
    const rest = last?.date === s.date ? days.slice(0, -1) : days;
    return [...rest, day].slice(-keep);
}

/** The log with one plan counted on `date`; the same array back before that day has a slot. */
export function addPlan(days: ComfortDay[], date: string, dropped?: DroppedPlan['why']): ComfortDay[] {
    const last = days[days.length - 1];
    if (last?.date !== date) return days;
    return [...days.slice(0, -1), {...last, plans: (last.plans ?? 0) + 1,
        ...dropped ? {drops: {...last.drops, [dropped]: (last.drops?.[dropped] ?? 0) + 1}} : {}}];
}

/** A stored log, keeping only well-formed days. */
export function readComfortDays(stored: unknown): ComfortDay[] {
    if (!Array.isArray(stored)) return [];
    return stored.filter((d) => d && typeof d.date === 'string' && Number.isFinite(d.slots) && Number.isFinite(d.outside))
        .slice(-COMFORT_DAYS_KEPT);
}
