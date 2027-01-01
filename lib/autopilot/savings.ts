// The daily ledger powers both reports. Legacy forecast helpers below remain for
// offline comparisons. User-facing results are produced only by report.ts.
import {numberFormat} from '../intl';
import {ShiftEffect, beforeAutopilotCost} from './shift-cost';

const HOUR = 3_600_000;

// A day with more gaps than this has too little information for even a provisional total.
export const MAX_MISSING_HOURS = 2;

/** One local day of one function. A positive missingHours marks a provisional total. */
export interface SavingsDay {
    missingHours?: number;
    comfort?: {slots: number; outside: number};
    /** Local date, 'YYYY-MM-DD'. */
    date: string;
    /** kWh used in the cheapest, middle and dearest third of the day's hours. */
    tiers: [number, number, number];
    /** What those kWh cost at each hour's price. */
    cost: number;
    /** The day's average price over its hours, unweighted: what a flat use would have paid. */
    mean: number;
    /** Share of the day's hours Autopilot ran live (0–1); missing where it is not known. */
    live?: number;
    /** Counted at a fixed price: a cost like any other, but nothing to compare, so `live` is missing and no
     *  baseline is made from it. */
    fixed?: true;
    /** Hot water: litres of 40 °C water drawn that day, when the tank model knows the whole day. */
    litres?: number;
    /** Hot water: the immersion heater ran that day (its hours counter, register 1069, rose): a
     *  legionella boost, the pump's own or Autopilot's. Such days are left out of the comparison on
     *  both sides, since the boost comes every interval either way (2026-11-21: two of the pump's
     *  boosts in the baseline and none yet under Autopilot made a shower look 22 % cheaper).
     *  Undefined: not known yet. */
    boost?: boolean;
    /** Hot water: each charge's place in the day's prices, 0 the cheapest hour and 1 the most
     *  expensive (the mean over its hours). */
    charges?: number[];
    /** Heating: what the day would have cost before Autopilot, from the house model (shift-cost.ts):
     *  the metered kWh less what Autopilot's shifts added, and the heat left in the house at the
     *  end. Recorded and logged beside the baseline's figure, not yet shown (2026-11-22: both are
     *  kept until the model's is judged over more owners' days). */
    old?: number;
    /** Heating: kWh the day would have used on top at the owner's own target, on an expensive day, while
     *  Away and while the house warms up after either (then negative). Calculated from the house model (lower-target.ts). */
    lower?: number;
    /** Stored heat owed at each midnight, already settled in lower until both days qualify. */
    lowerIn?: number;
    lowerOut?: number;
    /** Hot water: kWh a tank kept at NIBE's factory temperatures would have used on top (hotwater-without.ts). */
    warmer?: number;
    /** What a kWh would have cost that day without Autopilot, above `mean` (`overMean`). Added to `mean`, which
     *  is from the same prices as `cost`: it is often found later, when the owner may have changed the fees in
     *  Homey Energy. Kept as a price, 7.4 öre more in fees read as 45 kr saved over 17 days (2026-12-29).
     *  Missing until it is known. */
    overMean?: number;
    /** How much the day's prices varied: an hour's usual distance from `mean` (standard deviation), as a share of it. */
    spread?: number;
}

/** The outdoor temperature a home needs no heating from, °C: the limit degree days are counted to. */
export const NO_HEATING_C = 17;

/** How far the average price of a day's electricity, had the price been ignored, is above the day's plain
 *  average: each hour's price weighted by `need`, how much heating the weather asks for or how much hot water
 *  was used then. 0 for a day that needed nothing. Undefined with more than MAX_MISSING_HOURS unknown. */
export function overMean(hours: number[], prices: Map<number, number>, need: Map<number, number>): number | undefined {
    const known = hours.filter((at) => prices.has(at) && need.has(at));
    if (!known.length || known.length < hours.length - MAX_MISSING_HOURS) return undefined;
    const total = known.reduce((s, at) => s + need.get(at)!, 0);
    if (!(total > 0)) return 0;
    const priced = hours.filter((at) => prices.has(at));
    const mean = priced.reduce((s, at) => s + prices.get(at)!, 0) / priced.length;
    return round(known.reduce((s, at) => s + prices.get(at)! * need.get(at)! / total, 0) - mean);
}

/** Heating's kWh at the owner's own target: what was used, and what a lower one (an expensive day's, Away's) left out. */
export const heatingKwh = (d: SavingsDay) => Math.max(0, d.tiers[0] + d.tiers[1] + d.tiers[2] + (d.lower ?? 0));

/** What a day would have cost without Autopilot, at the price its use would have had with prices ignored
 *  (`overMean`, which must be known). The Energy costs card and analytics both count from this. */
export const withoutCost = (role: string, d: SavingsDay) =>
    (d.mean + d.overMean!) * (role === 'heating' ? heatingKwh(d) : Math.max(0, d.tiers[0] + d.tiers[1] + d.tiers[2] + (d.warmer ?? 0)));

/** kWh per hour (hour start, ms) from Insights' hourly points of a cumulative meter. Each point is
 *  the meter's mean over its hour, so two neighbours differ by the use from the middle of one hour
 *  to the middle of the next; that is credited to the later hour. A gap, a reset or a jump no
 *  heat pump makes in an hour is left out. */
export function hourlyUse(points: {t: string; v: number | null}[]): Map<number, number> {
    const out = new Map<number, number>();
    let prev: {at: number; v: number} | undefined;
    // The highest reading so far: a meter that steps back a little (restored from a backup older
    // than the meter, 2026-11-21: −8.7 kWh after a Homey migration) and later catches up must not
    // count the catch-up as one hour's use. Only a rise past the highest counts. A drop of more
    // than RESET_SHARE is a real reset (a new meter), and counting starts again from it.
    let high = -Infinity;
    for (const p of points) {
        const at = Date.parse(p.t);
        if (!Number.isFinite(at) || typeof p.v !== 'number' || !Number.isFinite(p.v)) { prev = undefined; continue; }
        if (p.v < high * (1 - RESET_SHARE)) high = -Infinity;
        if (prev && at - prev.at === HOUR) {
            const kwh = p.v - Math.max(prev.v, high);
            if (kwh >= 0 && kwh < 30) out.set(at, kwh);
        }
        high = Math.max(high, p.v);
        prev = {at, v: p.v};
    }
    return out;
}
/** A meter reading this far under the highest so far is a reset, not a step back. */
export const RESET_SHARE = 0.1;

/** Price per hour (hour start, ms): the mean of its 15-minute slots. */
export function hourlyPrices(slots: {slot: number; price: number}[], slotMs: number): Map<number, number> {
    const sums = new Map<number, {sum: number; n: number}>();
    for (const s of slots) {
        const at = Math.floor(s.slot * slotMs / HOUR) * HOUR;
        const e = sums.get(at) ?? {sum: 0, n: 0};
        e.sum += s.price; e.n += 1;
        sums.set(at, e);
    }
    return new Map([...sums].map(([at, e]) => [at, e.sum / e.n]));
}

/** Require every price. Total only known meter hours and flag any gaps for later repair. */
export function savingsDay(date: string, hours: number[], use: Map<number, number>, prices: Map<number, number>,
    live?: number, withCharges = false, shift?: ShiftEffect): SavingsDay | undefined {
    const priced = hours.filter((at) => prices.has(at));
    if (priced.length < hours.length || hours.length < 20) return undefined;
    const metered = priced.filter((at) => use.has(at));
    if (metered.length < hours.length - MAX_MISSING_HOURS) return undefined;
    const ranked = [...priced].sort((a, b) => prices.get(a)! - prices.get(b)! || a - b);
    const tiers: [number, number, number] = [0, 0, 0];
    let cost = 0;
    ranked.forEach((at, i) => {
        const kwh = use.get(at) ?? 0;
        tiers[Math.min(2, Math.floor(i * 3 / ranked.length))] += kwh;
        cost += kwh * prices.get(at)!;
    });
    const mean = priced.reduce((s, at) => s + prices.get(at)!, 0) / priced.length;
    const day: SavingsDay = {date, tiers: tiers.map(round) as [number, number, number], cost: round(cost), mean: round(mean), live};
    if (mean > 0) day.spread = round(Math.sqrt(priced.reduce((s, at) => s + (prices.get(at)! - mean) ** 2, 0) / priced.length) / mean);
    if (hours.length > metered.length) day.missingHours = hours.length - metered.length;
    if (shift) day.old = beforeAutopilotCost(shift, use, prices, hours, mean);
    if (withCharges) {
        const rank = new Map(ranked.map((at, i) => [at, ranked.length > 1 ? i / (ranked.length - 1) : 0]));
        day.charges = chargeRanks(hours, use, rank);
    }
    return day;
}

/** Today so far: the hours that have a reading, each placed in its third by today's whole price
 *  list, and the average over those hours only, so a morning of cheap hours is not compared with
 *  an evening it has not had. Undefined before the first reading or without today's prices. */
export function partialDay(date: string, hours: number[], use: Map<number, number>, prices: Map<number, number>,
    live?: number, withCharges = false, shift?: ShiftEffect): SavingsDay | undefined {
    const priced = hours.filter((at) => prices.has(at));
    if (priced.length < hours.length) return undefined;
    const sofar = priced.filter((at) => use.has(at));
    if (!sofar.length) return undefined;
    const ranked = [...priced].sort((a, b) => prices.get(a)! - prices.get(b)! || a - b);
    const tiers: [number, number, number] = [0, 0, 0];
    let cost = 0;
    ranked.forEach((at, i) => {
        const kwh = use.get(at) ?? 0;
        tiers[Math.min(2, Math.floor(i * 3 / ranked.length))] += kwh;
        cost += kwh * prices.get(at)!;
    });
    const mean = sofar.reduce((s, at) => s + prices.get(at)!, 0) / sofar.length;
    const day: SavingsDay = {date, tiers: tiers.map(round) as [number, number, number], cost: round(cost), mean: round(mean), live};
    if (shift) day.old = beforeAutopilotCost(shift, use, prices, hours, mean);
    if (withCharges) {
        const rank = new Map(ranked.map((at, i) => [at, ranked.length > 1 ? i / (ranked.length - 1) : 0]));
        day.charges = chargeRanks(sofar, use, rank);
    }
    return day;
}

/** kWh in an hour from which the tank counts as being charged: a compressor charge draws 1–2 kW,
 *  a tank standing still next to nothing. */
export const CHARGE_KWH = 0.4;

/** The charges in a day: runs of consecutive charging hours, each placed at the mean price rank
 *  of its hours. */
export function chargeRanks(hours: number[], use: Map<number, number>, rank: Map<number, number>): number[] {
    const out: number[] = [];
    let run: number[] = [];
    for (const at of [...hours, NaN]) {
        if ((use.get(at) ?? 0) >= CHARGE_KWH) { run.push(rank.get(at)!); continue; }
        if (run.length) out.push(round(run.reduce((a, b) => a + b, 0) / run.length));
        run = [];
    }
    return out;
}

/** Days kept: a year and a month, so "this year" adds up from the ledger. About 100 bytes a day. */
export const LEDGER_DAYS = 400;

/** The stored days with fresh ones merged in, one per date, oldest first. */
export function mergeDays(stored: SavingsDay[], fresh: SavingsDay[]): SavingsDay[] {
    const byDate = new Map(stored.map((d) => [d.date, d]));
    for (const d of fresh) byDate.set(d.date, d);
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-LEDGER_DAYS);
}

/** A day counts as Autopilot's when it ran live most of the day. */
export const isAutopilotDay = (d: SavingsDay) => d.live !== undefined && d.live >= 0.8;

/** A set of days in one figure: kWh, its most expensive third's share, and the price paid against
 *  the days' average (each day's average weighted by its kWh). */
export interface Totals {
    days: number;
    kwh: number;
    /** Share of kWh in the cheapest, middle and most expensive third. */
    shares: [number, number, number];
    dearShare: number;
    paid: number;
    mean: number;
}

export function totals(days: SavingsDay[]): Totals | undefined {
    const used = days.filter((d) => d.tiers[0] + d.tiers[1] + d.tiers[2] > 0);
    if (!used.length) return undefined;
    const kwh = used.reduce((s, d) => s + d.tiers[0] + d.tiers[1] + d.tiers[2], 0);
    const dear = used.reduce((s, d) => s + d.tiers[2], 0);
    const cost = used.reduce((s, d) => s + d.cost, 0);
    const flat = used.reduce((s, d) => s + (d.tiers[0] + d.tiers[1] + d.tiers[2]) * d.mean, 0);
    const third = (i: number) => used.reduce((s, d) => s + d.tiers[i], 0) / kwh;
    return {days: used.length, kwh, shares: [third(0), third(1), third(2)], dearShare: dear / kwh, paid: cost / kwh, mean: flat / kwh};
}

/** How the function used electricity before Autopilot first ran live. Frozen once found. */
export interface Baseline {
    /** Days it is made of; 0 when there were none, and the day's average stands in (ratio 1). */
    days: number;
    /** Share of kWh in the most expensive third of the hours. */
    dearShare?: number;
    /** Price paid against the day's average: above 1 when use leaned to the expensive hours. */
    ratio: number;
    /** Share of kWh in the cheapest, middle and most expensive third, and kWh a day. */
    shares?: [number, number, number];
    kwhPerDay?: number;
    /** Hot water: kWh of electricity per litre of 40 °C water drawn, before Autopilot. What the old
     *  way would have used for the same water, so heating hotter or the immersion heater show up as
     *  a cost (2026-11-21: the ratio alone, applied to Autopilot's own kWh, hid them). */
    kwhPerLitre?: number;
    /** `kwhPerLitre` was made without the immersion heater's boost days (since 2026-11-21). */
    perLitreNoBoost?: true;
    /** A separate, matched set for reporting water. Older ratios included boosts. */
    matchedWater?: Omit<Baseline, 'matchedWater'>;
}

/** Days before Autopilot first ran live that the baseline uses, at most. */
export const BASELINE_DAYS = 28;
/** Days a baseline needs, else none is made from them. */
export const BASELINE_MIN_DAYS = 3;

/** The baseline from the days before `firstLiveDate` (local date), or undefined with too few. */
export function baselineOf(days: SavingsDay[], firstLiveDate: string): Baseline | undefined {
    const before = days.filter((d) => d.date < firstLiveDate && !d.fixed && !d.boost && !d.missingHours && d.mean > 0).slice(-BASELINE_DAYS);
    const t = totals(before);
    if (!t || t.days < BASELINE_MIN_DAYS || !(t.mean > 0 && t.paid > 0)) return undefined;
    const perLitre = kwhPerLitreOf(before);
    return {days: t.days, dearShare: round(t.dearShare), ratio: round(t.paid / t.mean), shares: t.shares.map(round) as [number, number, number],
        kwhPerDay: round(t.kwh / t.days), ...perLitre !== undefined ? {kwhPerLitre: perLitre, perLitreNoBoost: true as const} : {}};
}

// Require known boost status and litres on BOTH sides of the comparison.
export function waterReference(days: SavingsDay[], firstLiveDate: string): Baseline | undefined {
    return baselineOf(days.filter(d => d.boost === false && Number.isFinite(d.litres) && d.litres! > 0), firstLiveDate);
}

/** kWh per litre over the days that know their litres; undefined with under BASELINE_MIN_DAYS. */
export function kwhPerLitreOf(days: SavingsDay[]): number | undefined {
    const known = days.filter((d) => (d.litres ?? 0) > 0 && d.tiers[0] + d.tiers[1] + d.tiers[2] > 0 && !d.boost && !d.missingHours);
    if (known.length < BASELINE_MIN_DAYS) return undefined;
    const kwh = known.reduce((s, d) => s + d.tiers[0] + d.tiers[1] + d.tiers[2], 0);
    return Math.round(kwh / known.reduce((s, d) => s + d.litres!, 0) * 1e5) / 1e5;
}

/** What a day saved against the baseline, in money: before Autopilot minus what the day cost.
 *  Negative when it cost more. Before Autopilot is the day's kWh at its own prices at the baseline's
 *  ratio to the day's average; heating's model figure (`old`) is logged beside it, not used.
 *  The before-Autopilot kWh: hot water with its litres known, those litres at the baseline's kWh per
 *  litre; otherwise the day's own kWh, with what an expensive day's lower target left out (`heatingKwh`).
 *  Hot water without a kWh per litre (no tank readings before Autopilot, or the ratio-1 fallback
 *  baseline) is priced from its own kWh too, which does not see a hotter tank: a known gap. */
export function daySaving(d: SavingsDay, base: Baseline): number {
    const kwh = (d.litres ?? 0) > 0 && base.kwhPerLitre ? d.litres! * base.kwhPerLitre : heatingKwh(d);
    return kwh * d.mean * base.ratio - d.cost;
}

/** Compare cooling and reheating at their own prices only if both days qualify. The rest
 *  keeps the standalone figure, which already settles any heat owed at midnight. Limit
 *  each transfer to what the next day can repay, and never mutate the stored ledger. */
export function linkLowerTargets(days: SavingsDay[]): SavingsDay[] {
    if (!days.some(d => d.lowerOut)) return days;
    const index = new Map(days.map(d => [d.date, d]));
    for (const date of [...index.keys()].sort()) {
        const d = index.get(date)!;
        if (!d.lowerOut || d.missingHours) continue;
        const back = index.get(shiftDate(date, 1));
        if (!back?.lowerIn || back.missingHours) continue;
        const moved = Math.min(d.lowerOut, back.lowerIn, heatingKwh(back));
        if (!(moved > 0)) continue;
        index.set(date, {...d, lower: (d.lower ?? 0) + moved});
        index.set(back.date, {...back, lower: (back.lower ?? 0) - moved});
    }
    return days.map(d => index.get(d.date)!);
}

/** Local date → whether the immersion heater ran, from its hours counter's points (Insights, any
 *  resolution): a day whose last reading is above the day before's by more than a few minutes.
 *  Only days with a reading and one the day before are known. */
export function boostDays(points: {t: string; v: number | null}[], localDateOf: (ms: number) => string): Map<string, boolean> {
    const last = new Map<string, number>();
    for (const p of points) {
        const at = Date.parse(p.t);
        if (typeof p.v !== 'number' || !Number.isFinite(p.v) || !Number.isFinite(at)) continue;
        last.set(localDateOf(at), p.v);
    }
    const dates = [...last.keys()].sort();
    const out = new Map<string, boolean>();
    for (let k = 1; k < dates.length; k++) out.set(dates[k], last.get(dates[k])! - last.get(dates[k - 1])! > 0.05);
    return out;
}

export type Translate = (key: string, tokens?: Record<string, string | number>) => string;

/** Days the comparison looks back over. */
export const RECENT_DAYS = 14;

export function shiftDate(date: string, days: number): string {
    const d = new Date(`${date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function round(v: number): number {
    return Math.round(v * 1000) / 1000;
}

/** The hour starts (ms) of local date `date`, by `localDateOf` (the owner's time zone): 23, 24 or
 *  25 of them. The search runs 36 h either side of UTC noon, so every UTC offset is covered. */
export function dayHours(date: string, localDateOf: (ms: number) => string): number[] {
    const noon = Date.parse(`${date}T12:00:00Z`);
    const out: number[] = [];
    for (let at = noon - 36 * HOUR; at <= noon + 36 * HOUR; at += HOUR) if (localDateOf(at) === date) out.push(at);
    return out;
}

/** A Smart mode change, as kept for this widget: when, and whether Autopilot then ran live. */
export interface ModeMark {
    at: number;
    live: boolean;
}

/** Whether Autopilot ran live in the hour starting `at`, from the marks (oldest first); undefined
 *  before the first. */
export function liveAt(marks: ModeMark[], at: number): boolean | undefined {
    let live: boolean | undefined;
    for (const m of marks) {
        if (m.at > at) break;
        live = m.live;
    }
    return live;
}

/** Share of `hours` Autopilot ran live, from what each hour says (undefined: not known). Known for
 *  fewer than three quarters of the hours: not known. */
export function liveShare(hours: number[], live: (at: number) => boolean | undefined): number | undefined {
    const known = hours.map(live).filter((v): v is boolean => v !== undefined);
    if (!hours.length || known.length < hours.length * 0.75) return undefined;
    // Unknown hours cannot count towards the 80% live threshold.
    return round(known.filter(Boolean).length / hours.length);
}

/** Whether an hour counts as Autopilot's for savings. `shiftsFrom`: when heating first shifted heat
 *  (the house model ready); before it, heating only held the thermostat temperature while it learned,
 *  and those hours are the starting point, never a saving. Hot water passes -Infinity. Then the Smart
 *  mode's mark, checked against what the pump showed (`fed`) where that is known. */
export function savingsLive(at: number, shiftsFrom: number, mark: boolean | undefined, fed: boolean | undefined): boolean | undefined {
    if (at < shiftsFrom) return false;
    return mark === undefined ? fed : mark && fed !== false;
}

/** When Autopilot first ran live, for a device that ran it before this was recorded: walk back
 *  from the first live mark while the hours say live, with gaps of up to two hours bridged. */
export function firstLiveFrom(markAt: number, live: (at: number) => boolean | undefined): number {
    let first = Math.floor(markAt / HOUR) * HOUR, at = first - HOUR, gap = 0;
    while (gap <= 2) {
        const v = live(at);
        if (v === true) { first = at; gap = 0; } else gap++;
        at -= HOUR;
        if (markAt - at > 400 * 24 * HOUR) break;
    }
    return first;
}

/** Money as the owner writes it: the language's digits, and a currency written as letters after the
 *  number ("2.79 kr", "2,79 kr."), whatever side the language's own format puts it. Symbols keep
 *  their place ("€2.79", "2,79 €"). An unknown code is written after the number as it is. */
export function moneyText(v: number, digits: number, language: string, currency: string): string {
    const plain = (n: number) => numberFormat(language, {minimumFractionDigits: digits, maximumFractionDigits: digits}).format(n);
    if (!/^[A-Z]{3}$/.test(currency)) return `${plain(v)} ${currency}`.trim();
    try {
        const parts = numberFormat(language, {style: 'currency', currency, currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: digits, maximumFractionDigits: digits}).formatToParts(v);
        const symbol = parts.find((p) => p.type === 'currency')?.value ?? currency;
        if (!/^[\p{L}.]+$/u.test(symbol)) return parts.map((p) => p.value).join('');
        return `${plain(v)} ${symbol}`;
    } catch {
        return `${plain(v)} ${currency}`;
    }
}
