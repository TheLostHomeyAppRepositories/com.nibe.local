/** What Autopilot delivered, for analytics: a week's result per mode, and how long each learning
 *  step took. Pure. Shares, buckets and small counts only, never an amount, a temperature or a
 *  date (docs/analytics.md, docs/analytics-taxonomy.md). */
import {ComfortDay} from './comfort-days';
import {ModeMark, SavingsDay, isAutopilotDay, liveAt, linkLowerTargets, shiftDate, withoutCost} from './savings';
import {daysBetween} from './settling';
import {kelvinBucket} from './analytics';

type Role = 'heating' | 'hotwater';
type Properties = Record<string, string | number | boolean | string[]>;

/** A change of Heating mode or Hot water mode: when, and the mode from then on. */
export interface ChoiceMark {
    at: number;
    mode: string;
}

/** Marks kept: about five weeks is read, and the one before them says what those began with. */
const MARK_KEEP_MS = 40 * 86_400_000;

/** The marks with the mode in force now; the same array back when it is no change. */
export function noteChoice(marks: ChoiceMark[], mode: string, now: number): ChoiceMark[] {
    if (marks[marks.length - 1]?.mode === mode) return marks;
    const from = marks.reduce((last, m, i) => (m.at < now - MARK_KEEP_MS ? i : last), 0);
    return [...marks.slice(from), {at: now, mode}];
}

/** The one mode in force from `from` to `to`; undefined when it changed between, or was not known. */
export function modeThrough(marks: ChoiceMark[], from: number, to: number): string | undefined {
    const first = marks.filter((m) => m.at <= from).pop();
    return first && !marks.some((m) => m.at > from && m.at < to) ? first.mode : undefined;
}

/** One day of the tank against the promise, kept a fortnight on the Hot water device. */
export interface WaterDay {
    date: string;
    low: boolean;
    cold: boolean;
    autopilot: number;
    device: number;
}
export const WATER_DAYS_KEPT = 16;
/** Quarter-hours a day must have been watched in to say how it went: 20 h. */
export const WATCHED_SLOTS = 80;

/** Days with a cost and what it would have been without Autopilot. The Energy costs card shows its
 *  comparison from as many (widget-data.ts). */
const COMPARED_MIN_DAYS = 3;
/** Days that make the first saving: single days swing too much to say. */
export const FIRST_SAVING_DAYS = 7;

const comparable = (d: SavingsDay) => !d.missingHours && isAutopilotDay(d) && Number.isFinite(d.overMean) && Number.isFinite(d.cost);

/** The days that can be compared, each with its cost and what it would have been without Autopilot:
 *  the Energy costs card's own sums, for one function. */
export function comparedDays(role: Role, days: SavingsDay[]): {date: string; cost: number; without: number; spread?: number}[] {
    const usable = days.filter(comparable);
    return (role === 'heating' ? linkLowerTargets(usable) : usable)
        .map((d) => ({date: d.date, cost: d.cost, without: withoutCost(role, d), spread: d.spread}));
}

/** How much prices varied: an hour's usual distance from the day's average price, as a share of it. */
export function spreadBucket(spread: number): string | undefined {
    if (!Number.isFinite(spread) || spread < 0) return undefined;
    return spread < 0.1 ? '<10%' : spread < 0.25 ? '10-25%' : spread <= 0.5 ? '25-50%' : '>50%';
}

/** The share of plans the search found but did not use. */
export const dropBucket = (share: number) => share <= 0 ? '0' : share < 0.1 ? '<10%' : share <= 0.25 ? '10-25%' : '>25%';

/** The Monday of `date`'s week. */
export const mondayOf = (date: string) => shiftDate(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));

/** The Monday of the week to report on `today`, or undefined when it was reported. A week waits
 *  until Wednesday: Sunday's cost and its comparison are often final only a day or two later. */
export function weekDue(today: string, reported?: string): string | undefined {
    const week = shiftDate(mondayOf(shiftDate(today, -2)), -7);
    return reported !== undefined && reported >= week ? undefined : week;
}

export interface WeekInput {
    role: Role;
    monday: string;
    /** When a local date starts and ends, ms. */
    span: (date: string) => {from: number; to: number};
    choices: ChoiceMark[];
    /** Smart mode on and off (savings.ts). */
    live: ModeMark[];
    savings: SavingsDay[];
    comfort?: ComfortDay[];
    water?: WaterDay[];
    learningStep: string;
    stillMissing?: string[];
}

/** `Scored Autopilot Week`: one per mode the function ran whole days in. A day the mode or the
 *  Smart mode changed belongs to none. */
export function weekScores(i: WeekInput): Properties[] {
    const dates = Array.from({length: 7}, (_, n) => shiftDate(i.monday, n));
    const byMode = new Map<string, Set<string>>();
    for (const date of dates) {
        const {from, to} = i.span(date);
        const mode = modeThrough(i.choices, from, to);
        if (mode === undefined || liveAt(i.live, from) !== true || i.live.some((m) => m.at > from && m.at < to)) continue;
        byMode.set(mode, (byMode.get(mode) ?? new Set()).add(date));
    }
    const all = comparedDays(i.role, i.savings);
    const sum = <T>(xs: T[], value: (x: T) => number) => xs.reduce((a, x) => a + value(x), 0);
    return [...byMode].map(([mode, own]) => {
        const out: Properties = {role: i.role, autopilot_mode: mode, days_run: own.size, learning_step: i.learningStep};
        if (i.stillMissing?.length) out.still_missing = i.stillMissing;
        const compared = all.filter((d) => own.has(d.date));
        out.days_compared = compared.length;
        const without = sum(compared, (d) => d.without);
        if (compared.length >= COMPARED_MIN_DAYS && without > 0) out.saved_percent = Math.round(100 * (without - sum(compared, (d) => d.cost)) / without) + 0;
        const spreads = compared.flatMap((d) => (d.spread === undefined ? [] : [d.spread]));
        const spread = spreads.length ? spreadBucket(sum(spreads, (s) => s) / spreads.length) : undefined;
        if (spread) out.price_spread = spread;
        const comfort = (i.comfort ?? []).filter((d) => own.has(d.date) && d.slots >= WATCHED_SLOTS);
        if (comfort.length) {
            const slots = sum(comfort, (d) => d.slots);
            out.days_watched = comfort.length;
            out.time_in_range_percent = Math.round(100 * (1 - sum(comfort, (d) => d.outside) / slots));
            out.indoor_off_target = kelvinBucket(sum(comfort, (d) => d.offSum) / slots)!;
            const missed = sum(comfort, (d) => d.missed ?? 0), plans = sum(comfort, (d) => d.plans ?? 0);
            if (missed) out.forecast_error = kelvinBucket(sum(comfort, (d) => d.missSum ?? 0) / missed)!;
            if (plans) {
                const costsMore = sum(comfort, (d) => d.drops?.costs_more ?? 0), outside = sum(comfort, (d) => d.drops?.outside_range ?? 0);
                out.plans_dropped = dropBucket((costsMore + outside) / plans);
                if (costsMore + outside) out.drop_reason = outside > costsMore ? 'outside_range' : 'costs_more';
            }
        }
        const water = (i.water ?? []).filter((d) => own.has(d.date));
        if (water.length) {
            out.days_watched = water.length;
            out.days_below_net = water.filter((d) => d.low).length;
            out.days_ran_cold = water.filter((d) => d.cold).length;
            out.charges_autopilot = sum(water, (d) => d.autopilot);
            out.charges_device = sum(water, (d) => d.device);
        }
        return out;
    });
}

export type Milestone = 'learned' | 'settled' | 'settling_stopped' | 'setup_done' | 'first_saving';

/** Since when a function runs Autopilot, and which milestones were told. No `on`: it ran before this
 *  was kept, so how long its steps took is not known. */
export interface Started {
    /** ms. */
    on?: number;
    told: Milestone[];
}

/** The day the first `FIRST_SAVING_DAYS` compared days in a row (days that can't be compared
 *  skipped) saved something together. */
export function firstSaving(role: Role, days: SavingsDay[], on: string): string | undefined {
    const own = comparedDays(role, days).filter((d) => d.date >= on);
    for (let end = FIRST_SAVING_DAYS; end <= own.length; end++)
        if (own.slice(end - FIRST_SAVING_DAYS, end).reduce((s, d) => s + d.without - d.cost, 0) > 0) return own[end - 1].date;
    return undefined;
}

/** `Reached Autopilot Milestone` for each date reached and not told yet, counted from the local date `on`, and what is told after them. */
export function newMilestones(role: Role, on: string, told: Milestone[], reached: Partial<Record<Milestone, string>>): {events: Properties[]; told: Milestone[]} {
    const fresh = (Object.entries(reached) as [Milestone, string | undefined][]).filter(([m, date]) => date !== undefined && !told.includes(m));
    return {events: fresh.map(([milestone, date]) => ({role, milestone, days_since_start: Math.max(0, daysBetween(on, date!))})),
        told: [...told, ...fresh.map(([m]) => m)]};
}
