/** Prioritize savings' expensive days: on a day whose average price reaches the owner's price limit,
 *  heating holds a lower target temperature. Every other day it is Balanced. Pure.
 *
 *  A day is the home's calendar day, its average the price with the owner's fees and tax (spot alone
 *  where Homey has none, `costs`). A few expensive hours do not make an expensive day: moving heat past
 *  those is the plan's own job (planner.ts). The lower temperature is a target with Balanced's range
 *  around it, and a thermostat already set lower stays (`targetAt`). docs/decisions.md, 2026-12-26. */
import {SLOT_MS, localDate} from './prices';

export interface ExpensiveSettings {
    /** The day's average price from which it is expensive, in the home's currency per kWh. */
    limit: number;
    /** The target temperature that day, °C. */
    target: number;
}

export const EXPENSIVE_TARGETS = [21, 20, 19] as const;
export const EXPENSIVE_TARGET_DEFAULT = 20;
export const LIMIT_RANGE = [0.01, 99] as const;
/** Where the price limit starts: this share of the known days reaches it. */
const DEFAULT_SHARE = 0.2;
/** The known days a price limit can be suggested from. */
export const DEFAULT_DAYS = 7;
/** Slots a day's average needs: 20 h. The clock change has 23 h, and a home in another time zone than
 *  its prices lacks an hour until the next day's arrive. */
const MIN_SLOTS = 80;

/** Stored settings, or undefined when they are not. */
export function readExpensive(raw: unknown): ExpensiveSettings | undefined {
    const r = raw as Partial<ExpensiveSettings> | null | undefined;
    if (!r || typeof r.limit !== 'number' || !(r.limit >= LIMIT_RANGE[0] && r.limit <= LIMIT_RANGE[1])) return undefined;
    return (EXPENSIVE_TARGETS as readonly unknown[]).includes(r.target) ? {limit: r.limit, target: r.target!} : undefined;
}

export interface PriceDay {
    date: string;
    average: number;
    /** The owner's fees and tax are in it. */
    costs: boolean;
}

/** Each local day's average price, oldest first, from prices per slot; days short of `MIN_SLOTS` left out. */
export function priceDays(prices: Iterable<{slot: number; price: number; costs: boolean}>, timeZone: string): PriceDay[] {
    const days = new Map<string, {sum: number; n: number; costs: boolean}>();
    const dates = new Map<number, string>();
    for (const {slot, price, costs} of prices) {
        if (!Number.isFinite(price)) continue;
        const hour = Math.floor(slot / 4);
        let date = dates.get(hour);
        if (date === undefined) dates.set(hour, date = localDate(slot * SLOT_MS, timeZone));
        const d = days.get(date) ?? {sum: 0, n: 0, costs: true};
        d.sum += price; d.n++; d.costs &&= costs;
        days.set(date, d);
    }
    return [...days].filter(([, d]) => d.n >= MIN_SLOTS).sort(([a], [b]) => a.localeCompare(b))
        .map(([date, d]) => ({date, average: d.sum / d.n, costs: d.costs}));
}

/** The average as the owner reads it, to two decimals: a day shown at the limit is at the limit. */
export const shownAverage = (average: number) => Math.round(average * 100 + 1e-6) / 100;
export const isExpensive = (average: number | undefined, limit: number) => average !== undefined && shownAverage(average) >= limit - 1e-9;

/** The price limit's step: 0.10 where a kWh costs about a unit of the currency, 0.01 where it costs cents. */
export function limitStep(averages: number[]): number {
    const sorted = averages.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length && sorted[Math.floor(sorted.length / 2)] < 0.6 ? 0.01 : 0.1;
}

/** Where the price limit starts, from the home's own days: the most expensive fifth reaches it.
 *  Undefined with fewer than `DEFAULT_DAYS`. */
export function defaultLimit(averages: number[]): number | undefined {
    const sorted = averages.filter(Number.isFinite).sort((a, b) => b - a);
    if (sorted.length < DEFAULT_DAYS) return undefined;
    const step = limitStep(sorted);
    const at = sorted[Math.max(0, Math.round(sorted.length * DEFAULT_SHARE) - 1)];
    const limit = Math.round(Math.floor(at / step + 1e-6) * step * 100) / 100;
    return Math.min(LIMIT_RANGE[1], Math.max(step, limit));
}

/** The target on a day: the lower of the thermostat and an expensive day's. */
export function targetAt(home: number, settings: ExpensiveSettings | undefined, average: number | undefined): number {
    return settings && isExpensive(average, settings.limit) ? Math.min(home, settings.target) : home;
}
