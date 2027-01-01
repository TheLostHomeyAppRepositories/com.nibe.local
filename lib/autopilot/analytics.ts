/** Autopilot's analytics vocabulary: the bounded values its events carry, and the edge and daily
 *  bookkeeping behind them. Pure, so every bucket and every edge is a test. What is sent, and
 *  why: docs/analytics.md; the names are the cross-app contract in docs/analytics-taxonomy.md.
 *
 *  Never a reading, a setpoint, an amount or a time: a ratio against the home's own expectation,
 *  a bucket, a boolean or a small count. */
import type {ComfortDay} from './comfort-days';
import type {SmartMode} from './smart-mode';
import type {StopReason} from './live';

/** Smart mode as analytics names it: the internal `test` is "Simulation" to the owner. */
export type AnalyticsSmartMode = 'off' | 'spa' | 'simulation' | 'autopilot';
export function analyticsSmartMode(mode: SmartMode): AnalyticsSmartMode {
    return mode === 'test' ? 'simulation' : mode;
}

/** A ratio against the home's own expectation (1 = as expected). Undefined for no ratio. */
export function ratioBucket(ratio: number): string | undefined {
    if (!Number.isFinite(ratio) || ratio < 0) return undefined;
    return ratio < 0.5 ? '<0.5' : ratio < 0.8 ? '0.5-0.8' : ratio <= 1.25 ? '0.8-1.25' : ratio <= 2 ? '1.25-2' : '>2';
}

/** A mean absolute temperature difference, K. */
export function kelvinBucket(k: number): string | undefined {
    if (!Number.isFinite(k) || k < 0) return undefined;
    return k < 0.3 ? '<0.3' : k < 0.7 ? '0.3-0.7' : k <= 1.5 ? '0.7-1.5' : '>1.5';
}

/** The share of the day's charging that ran on solar surplus, 0..1. */
export function solarShareBucket(share: number): string | undefined {
    if (!Number.isFinite(share) || share < 0) return undefined;
    return share === 0 ? '0' : share < 0.5 ? '<50%' : '>=50%';
}

/** A heat curve offset change: which way and how many steps, never the offset itself. */
export function curveChange(from: number, to: number): {curve_direction: 'up' | 'down'; curve_steps: number} {
    return {curve_direction: to > from ? 'up' : 'down', curve_steps: Math.min(10, Math.abs(Math.round(to - from)))};
}

/** Why Autopilot could not act, for `Blocked Autopilot`. */
export type BlockedBy = 'spa_on' | 'hot_water_off' | 'smart_control' | 'daily_limit' | 'no_prices'
    | 'room_control' | 'immersion_only' | 'cooling' | 'no_outdoor' | 'feed_failed';

/** Hot water's lever skips (hotwater-lever.ts `LeverSkip`) that block a planned start. The others
 *  (tank hot enough, a register that did not read) are not a block worth counting. */
const LEVER_BLOCKS: Record<string, BlockedBy> = {
    'hot water off': 'hot_water_off', 'smart price adaption': 'spa_on', 'smart control': 'smart_control', 'daily limit': 'daily_limit',
    // A rescue the day's starts refused is the same block as the planned cap (taxonomy unchanged).
    'rescue limit': 'daily_limit',
};
export function leverBlock(skip: string): BlockedBy | undefined {
    return LEVER_BLOCKS[skip];
}

/** Heating's stop reasons (live.ts) that block the feed. `mode_off` is the owner's choice and
 *  `no_model` is learning (its own state): neither is a block. Nor is `no_pump`, the heat pump
 *  unreachable: the connection's own outage, not something stopping Autopilot (and not a
 *  `blocked_by` value in docs/analytics-taxonomy.md). */
export function heatingBlock(stopped: StopReason | undefined): BlockedBy | undefined {
    return stopped === 'mode_off' || stopped === 'no_model' || stopped === 'no_pump' ? undefined : stopped;
}

/** An edge trigger: `changed(v)` is true when `v` differs from the last value it saw, the first
 *  value included. Anything on a poll loop or a slot timer goes through one. */
export class Edge<T> {
    private seen = false;
    private last?: T;
    changed(value: T): boolean {
        if (this.seen && this.last === value) return false;
        this.seen = true;
        this.last = value;
        return true;
    }
    get value(): T | undefined {
        return this.last;
    }
}

/** The tank since the last morning message: its lowest volume and top, and whether it went under
 *  the safety net. Kept in the plan's store record, so a restart keeps the day. */
export interface TankDay {
    /** When the window started, ms: the last morning message, or the first slot seen. */
    from: number;
    minLitres?: number;
    minTop?: number;
    belowNet?: true;
    /** Rescues under the minimum that the day's starts refused (hotwater-lever.ts). */
    refusedRescues?: number;
}

/** The day after one slot's reading; the same object when nothing changed (no store write). */
export function tankDayUpdate(day: TankDay, now: {litres?: number; top?: number}, reserveLitres: number): TankDay {
    let next = day;
    const set = (patch: Partial<TankDay>) => { next = {...next, ...patch}; };
    if (Number.isFinite(now.litres) && !(now.litres! >= (day.minLitres ?? Infinity))) set({minLitres: Math.round(now.litres!)});
    if (Number.isFinite(now.top) && !(now.top! >= (day.minTop ?? Infinity))) set({minTop: Math.round(now.top! * 10) / 10});
    if (!day.belowNet && reserveLitres > 0 && Number.isFinite(now.litres) && now.litres! < reserveLitres) set({belowNet: true});
    return next;
}

/** A day is scored only when this much of it was watched: a first start or a long stop must not
 *  report part of a day as the whole. */
export const SCORED_MIN_HOURS = 20;
/** Below this tank top, °C, the day "ran cold": a shower then is lukewarm. */
export const COLD_TOP_C = 40;

/** A charge as the hot water day score reads it (hotwater-plan.ts `ChargeEvent`). */
export interface ScoredCharge {
    by: 'autopilot' | 'pump';
    /** Mean buy price over the run, per kWh; undefined when not known. */
    price?: number;
    surplusShare?: number;
}

export interface HotwaterDayInput {
    day: TankDay;
    now: number;
    charges: ScoredCharge[];
    /** Yesterday's learned draw and what the profile expected for its day type, kWh. */
    drawKwh?: number;
    expectedKwh?: number;
    /** Mean buy price over the window, per kWh. */
    dayMeanPrice?: number;
    simulation: boolean;
}

/** `Scored Autopilot Day` for hot water: ratios and counts only. Undefined when the window is too
 *  short to be a day. */
export function hotwaterDayScore(i: HotwaterDayInput): Record<string, string | number | boolean> | undefined {
    if (i.now - i.day.from < SCORED_MIN_HOURS * 3_600_000) return undefined;
    const out: Record<string, string | number | boolean> = {
        role: 'hotwater',
        fell_below_net: i.day.belowNet === true,
        ran_cold: i.day.minTop !== undefined && i.day.minTop < COLD_TOP_C,
        charges_autopilot: i.charges.filter((c) => c.by === 'autopilot').length,
        charges_device: i.charges.filter((c) => c.by === 'pump').length,
        simulation: i.simulation,
    };
    const use = i.drawKwh !== undefined && i.expectedKwh! > 0 ? ratioBucket(i.drawKwh / i.expectedKwh!) : undefined;
    if (use) out.use_vs_expected = use;
    const priced = i.charges.filter((c) => Number.isFinite(c.price));
    if (priced.length && i.dayMeanPrice! > 0) {
        const paid = ratioBucket(priced.reduce((sum, c) => sum + c.price!, 0) / priced.length / i.dayMeanPrice!);
        if (paid) out.price_vs_day_mean = paid;
    }
    if (i.charges.length) {
        const solar = solarShareBucket(i.charges.reduce((sum, c) => sum + (c.surplusShare ?? 0), 0) / i.charges.length);
        if (solar) out.solar_share = solar;
    }
    return out;
}

/** The slots ahead the forecast error is taken at: 6 h. */
export const FORECAST_SLOTS = 24;

/** What the plan expected indoors 6 h ahead, slot by slot. Kept in memory: after a restart the
 *  first 6 h have no forecast to compare with. */
export class IndoorForecast {
    private predicted = new Map<number, number>();

    /** The plan made at `slot` expects `indoor` at `slot + FORECAST_SLOTS`. */
    predict(slot: number, indoor: number) {
        if (Number.isFinite(indoor) && !this.predicted.has(slot + FORECAST_SLOTS)) this.predicted.set(slot + FORECAST_SLOTS, indoor);
    }

    /** How far the forecast made for `slot` missed, K; undefined when there was none. */
    miss(slot: number, ti: number): number | undefined {
        for (const s of this.predicted.keys()) if (s < slot) this.predicted.delete(s);
        const p = this.predicted.get(slot);
        return p === undefined || !Number.isFinite(ti) ? undefined : Math.abs(ti - p);
    }
}

/** Heating's finished day, from the saved log, so a restart does not lose it. Undefined when too
 *  little of it was watched. */
export function heatingDayScore(day: ComfortDay): Record<string, string | number | boolean> | undefined {
    if (day.slots < SCORED_MIN_HOURS * 4) return undefined;
    const error = day.missed ? kelvinBucket(day.missSum! / day.missed) : undefined;
    return {role: 'heating', indoor_off_target: kelvinBucket(day.offSum / day.slots)!,
        hours_outside_range: Math.round(day.outside / 4), simulation: day.simulation === true,
        ...error ? {forecast_error: error} : {}};
}

/** `Changed Day Type`'s source. */
export type DayTypeSource = 'flow' | 'device';
