/** The companion API's `insights` route: how the heat pump ran over the last 7 days, the last 30, this heating
 *  season, or a range inside them that the owner zooms into, for the companion app's Insights screen.
 *
 *  Two sources. Autopilot heating's 15-minute history (history.ts) holds the last 28 days in full:
 *  temperatures, power by priority, meters, prices, degree minutes, compressor Hz. Homey Insights
 *  holds months, at coarser steps, of what the devices log; the caller reads those logs and passes
 *  them in as `older`. A day's electricity comes from the function devices' meters when they are
 *  logged (the same kWh Homey Energy shows), else from the history's power split by priority.
 *  Prices, degree minutes and compressor Hz exist only in the history. Pure. */
import {Field, outdoorSource} from './autopilot/history';
import {SOURCE_CODE} from './autopilot/outdoor';
import {SLOT_MS} from './autopilot/prices';
import {CompanionError} from './companion';

export type InsightsPeriod = '7d' | '30d' | 'season';
const DAY_MS = 86_400_000;
const PERIOD_DAYS: Record<Exclude<InsightsPeriod, 'season'>, number> = {'7d': 7, '30d': 30};
/** The shortest range worth showing. */
export const MIN_RANGE_MS = 60 * 60_000;
/** Minutes per point of the temperature series, by the range's length: the history's own 15
 *  minutes up to two days, hourly up to a week, every 3 hours up to a month, daily beyond. */
export function stepMinutesFor(spanMs: number): number {
    return spanMs <= 2 * DAY_MS ? 15 : spanMs <= 7 * DAY_MS ? 60 : spanMs <= 31 * DAY_MS ? 180 : 1440;
}
/** Degree minutes are shown for the range's last 48 hours at most, at 15 minutes. */
export const DM_SLOTS = 48 * 4;
/** Compressor frequency bins, Hz. */
export const HZ_BIN = 10;
/** Below this much electricity a day's COP says nothing (a mild day's few kWh, a gap). */
export const MIN_COP_KWH = 0.5;
const COP_RANGE = [1, 8] as const;
/** A day the history covers at least this much of is built from the history. */
const FULL_DAY = 0.9;
/** Many indoor sensors log only when the value changes: a reading stands until this much later. */
const SENSOR_HOLD_MS = 6 * 3_600_000;

type Slot = Record<Field, number>;
export type Point = {t: number; v: number};
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const orNull = (xs: number[], d = 1) => (xs.length ? round(mean(xs), d) : null);

export interface DailyCounters {
    /** Local date → compressor starts that day. */
    starts?: Map<string, number>;
    /** Local date → compressor run hours that day. */
    runHours?: Map<string, number>;
}

export interface SensorSeries {
    name: string;
    /** Readings in time order, ms and °C. */
    points: Point[];
}

/** Insights logs, for what the history doesn't reach and for the function meters. */
export type OlderLogs = Partial<Record<'outdoor' | 'sent' | 'indoor' | 'supply' | 'calcSupply'
    | 'qmeter' | 'pmeter' | 'meterHeating' | 'meterHotwater', Point[]>>;

/** The range shown: a `period`, or null for a range the owner chose. Slot-aligned. */
export interface InsightsWindow { from: number; until: number; period: InsightsPeriod | null }

export interface InsightsInput {
    window: InsightsWindow;
    get: (slot: number) => Slot | undefined;
    localDate: (ms: number) => string;
    counters?: DailyCounters;
    sensors?: SensorSeries[];
    older?: OlderLogs;
    /** The pump's degree minute settings: compressor start (97) and the difference to the
     *  immersion heater's start (679). */
    dmStart?: number;
    dmAdditionDiff?: number;
}

/** A day's COP, or null when too little electricity or outside a plausible range. */
function cop(produced: number, used: number): number | null {
    if (!(used >= MIN_COP_KWH) || !(produced > 0)) return null;
    const c = produced / used;
    return c >= COP_RANGE[0] && c <= COP_RANGE[1] ? round(c, 2) : null;
}

/** A counter's rise over a day's slots: its last reading minus the previous day's last (`before`),
 *  or the day's own first when there is none. Null with too few readings, or when it went
 *  backwards (a reset, a swapped meter). */
function rise(values: number[], before: number | undefined): number | null {
    const f = values.filter(finite);
    const start = before ?? f[0];
    if (!f.length || start === undefined || (before === undefined && f.length < 2)) return null;
    const d = f[f.length - 1] - start;
    return d >= 0 ? d : null;
}
const lastFinite = (values: number[]) => values.filter(finite).at(-1);

/** Which source most slots took the real outdoor temperature from. */
function outdoorKind(slots: Slot[]): 'sensor' | 'wired' | 'forecast' | null {
    const count = {sensor: 0, wired: 0, forecast: 0};
    for (const v of slots) {
        const c = outdoorSource(v);
        if (c === SOURCE_CODE.wired) count.wired++;
        else if (c === SOURCE_CODE.forecast) count.forecast++;
        else if (finite(c)) count.sensor++;
    }
    const best = (Object.entries(count) as Array<[keyof typeof count, number]>).sort((a, b) => b[1] - a[1])[0];
    return best[1] > 0 ? best[0] : null;
}

/** The mean of a log's readings in [from, to), or, where the log is coarser than that, its last
 *  reading within `hold` before `from`. */
function bucket(points: Point[] | undefined, from: number, to: number, hold: number, d = 1): number | null {
    if (!points?.length) return null;
    const inside = points.filter((p) => p.t >= from && p.t < to && finite(p.v)).map((p) => p.v);
    if (inside.length) return orNull(inside, d);
    const before = points.filter((p) => p.t < from && p.t >= from - hold && finite(p.v)).at(-1);
    return before ? round(before.v, d) : null;
}

export function insightsPayload(input: InsightsInput) {
    const {window, get, localDate} = input;
    const older = input.older ?? {};
    const first = Math.floor(window.from / SLOT_MS);
    const last = Math.ceil(window.until / SLOT_MS) - 1;
    const slots: Array<{slot: number; v: Slot}> = [];
    for (let s = first; s <= last; s++) { const v = get(s); if (v) slots.push({slot: s, v}); }
    const historyFrom = slots.length ? slots[0].slot * SLOT_MS : null;

    // ---- Per local day: every day of the range, from the history where it covers the day ----
    const days = new Map<string, {from: number; until: number; total: number; vs: Slot[]}>();
    for (let s = first; s <= last; s++) {
        const d = localDate(s * SLOT_MS);
        const e = days.get(d);
        if (e) { e.until = (s + 1) * SLOT_MS; e.total++; } else days.set(d, {from: s * SLOT_MS, until: (s + 1) * SLOT_MS, total: 1, vs: []});
    }
    for (const {slot, v} of slots) days.get(localDate(slot * SLOT_MS))!.vs.push(v);
    const perDayOf = (points: Point[] | undefined) => (points?.length ? perDay(points, localDate) : undefined);
    const meterH = perDayOf(older.meterHeating), meterW = perDayOf(older.meterHotwater);
    const qOlder = perDayOf(older.qmeter), pOlder = perDayOf(older.pmeter);

    const before = get(first - 1);
    let prevP = finite(before?.pmeter) ? before!.pmeter : undefined, prevQ = finite(before?.qmeter) ? before!.qmeter : undefined;
    const daily = [...days].map(([date, {from, until, total, vs}]) => {
        const full = vs.length / total >= FULL_DAY;
        const kwh = (v: Slot) => (finite(v.pw) ? v.pw * 0.25 / 1000 : 0);
        // Electricity: the function meters when logged (what Homey Energy shows), else the
        // history's power split by priority.
        const metered = meterH?.has(date) || meterW?.has(date);
        const kwhHeating = metered ? meterH?.get(date) ?? 0 : vs.reduce((a, v) => a + kwh(v) * (finite(v.heat) ? v.heat : 0), 0);
        const kwhHotwater = metered ? meterW?.get(date) ?? 0 : vs.reduce((a, v) => a + kwh(v) * (finite(v.dhw) ? v.dhw : 0), 0);
        // Heat produced: the history's meters on a day it covers, else the logged ones.
        const hp = rise(vs.map((v) => v.pmeter), prevP), hq = rise(vs.map((v) => v.qmeter), prevQ);
        prevP = lastFinite(vs.map((v) => v.pmeter)) ?? prevP;
        prevQ = lastFinite(vs.map((v) => v.qmeter)) ?? prevQ;
        const produced = full && hp !== null ? hp : pOlder?.get(date) ?? hp;
        const producedHeating = full && hq !== null ? hq : qOlder?.get(date) ?? hq;
        const producedHotwater = produced !== null && producedHeating !== null ? Math.max(0, produced - producedHeating) : null;
        // Price: what each kWh cost, and how the day's kWh fell across its cheapest, middle and
        // most expensive thirds of slots. The history only.
        const priced = vs.filter((v) => finite(v.price));
        const used = priced.reduce((a, v) => a + kwh(v), 0);
        const paid = full && used > 0 ? priced.reduce((a, v) => a + kwh(v) * v.price, 0) / used : null;
        const ranked = [...priced].sort((a, b) => a.price - b.price);
        const third = ranked.length / 3;
        const share = (a: number, b: number) => (paid !== null ? round(ranked.slice(Math.round(a), Math.round(b)).reduce((s, v) => s + kwh(v), 0) / used, 3) : null);
        const te = vs.map((v) => v.te).filter(finite);
        return {
            date,
            // The part of the day inside the range, so a chart can place the day on a time axis.
            from, until,
            outdoor: te.length >= total / 2 ? orNull(te) : bucket(older.outdoor, from, until, DAY_MS) ?? orNull(te),
            copHeating: producedHeating === null ? null : cop(producedHeating, kwhHeating),
            copHotwater: producedHotwater === null ? null : cop(producedHotwater, kwhHotwater),
            producedKwh: produced === null ? null : round(produced, 1),
            kwhHeating: round(kwhHeating, 2),
            kwhHotwater: round(kwhHotwater, 2),
            immersionHours: full ? round(vs.reduce((a, v) => a + (finite(v.aux) ? v.aux * 0.25 : 0), 0), 2) : null,
            paid: paid === null ? null : round(paid, 3),
            avgPrice: full && priced.length ? round(mean(priced.map((v) => v.price)), 3) : null,
            cheap: share(0, third),
            dear: share(2 * third, ranked.length),
            starts: input.counters?.starts?.get(date) ?? null,
            runHours: input.counters?.runHours?.has(date) ? round(input.counters.runHours.get(date)!, 2) : null,
        };
    });

    // ---- Temperatures, on one time axis: the history where it has the point, else the logs ----
    const stepMin = stepMinutesFor((last - first + 1) * SLOT_MS);
    const stepMs = stepMin * 60_000;
    const per = stepMin / 15;
    const firstPoint = Math.floor(first / per) * per;
    const hold = Math.max(stepMs, 3 * 3_600_000);
    const series: Array<{at: number; outdoor: number | null; sent: number | null; indoor: number | null; supply: number | null; calcSupply: number | null}> = [];
    for (let s = firstPoint; s <= last; s += per) {
        const at = s * SLOT_MS;
        const vs: Slot[] = [];
        for (let k = s; k < s + per; k++) { const v = get(k); if (v) vs.push(v); }
        const of = (f: Field, d = 1) => { const xs = vs.map((v) => v[f]).filter(finite); return xs.length ? orNull(xs, d) : null; };
        const or = (h: number | null, key: keyof OlderLogs, d = 1) => (h !== null ? h : bucket(older[key], at, at + stepMs, hold, d));
        series.push({at, outdoor: or(of('te'), 'outdoor'), sent: or(of('bt1'), 'sent'), indoor: or(of('ti', 2), 'indoor', 2),
            supply: or(of('tsup'), 'supply'), calcSupply: or(of('tcalc'), 'calcSupply')});
    }
    const sensors = (input.sensors ?? []).map(({name, points}) => ({name, values: series.map(({at}) => bucket(points, at, at + stepMs, Math.max(stepMs, SENSOR_HOLD_MS), 2))}));

    // ---- Degree minutes, the range's last 48 h ----
    const dmFrom = Math.max(first, last - DM_SLOTS + 1);
    const dm: Array<number | null> = [];
    for (let s = dmFrom; s <= last; s++) { const v = get(s)?.dm; dm.push(finite(v) ? Math.round(v) : null); }
    const addition = finite(input.dmStart) && finite(input.dmAdditionDiff) ? input.dmStart - input.dmAdditionDiff : null;

    // ---- Compressor frequency: share of running time per bin ----
    const running = slots.map(({v}) => v.hz).filter((hz) => finite(hz) && hz > 0);
    const bins = new Map<number, number>();
    for (const hz of running) { const b = Math.floor(hz / HZ_BIN) * HZ_BIN; bins.set(b, (bins.get(b) ?? 0) + 1); }
    const hz = [...bins].sort((a, b) => a[0] - b[0]).map(([from, n]) => ({from, to: from + HZ_BIN, share: round(n / running.length, 3)}));

    // ---- Period totals ----
    type Day = typeof daily[number];
    const sum = (f: (d: Day) => number | null) => daily.reduce((a, d) => a + (f(d) ?? 0), 0);
    const copOver = (p: (d: Day) => number | null, e: (d: Day) => number) => {
        const ds = daily.filter((d) => p(d) !== null);
        return cop(ds.reduce((a, d) => a + p(d)!, 0), ds.reduce((a, d) => a + e(d), 0));
    };
    const pricedDays = daily.filter((d) => d.paid !== null);
    const pricedKwh = pricedDays.reduce((a, d) => a + d.kwhHeating + d.kwhHotwater, 0);
    const startDays = daily.filter((d) => d.starts !== null), runDays = daily.filter((d) => d.runHours !== null);

    return {
        period: window.period,
        from: first * SLOT_MS,
        until: (last + 1) * SLOT_MS,
        /** Where the 15-minute history starts inside the range: prices, degree minutes and Hz begin here. */
        historyFrom,
        totals: {
            copHeating: copOver((d) => (d.copHeating === null ? null : d.copHeating * d.kwhHeating), (d) => d.kwhHeating),
            copHotwater: copOver((d) => (d.copHotwater === null ? null : d.copHotwater * d.kwhHotwater), (d) => d.kwhHotwater),
            producedKwh: round(sum((d) => d.producedKwh), 0),
            usedKwh: round(sum((d) => d.kwhHeating + d.kwhHotwater), 0),
            paid: pricedKwh > 0 ? round(pricedDays.reduce((a, d) => a + d.paid! * (d.kwhHeating + d.kwhHotwater), 0) / pricedKwh, 3) : null,
            avgPrice: pricedDays.length ? round(mean(pricedDays.map((d) => d.avgPrice!)), 3) : null,
            startsPerDay: startDays.length ? round(sum((d) => d.starts) / startDays.length, 1) : null,
            runHoursPerDay: runDays.length ? round(sum((d) => d.runHours) / runDays.length, 1) : null,
            immersionHours: round(sum((d) => d.immersionHours), 1),
        },
        daily,
        outdoorSource: outdoorKind(slots.map(({v}) => v)),
        stepMinutes: stepMin,
        series,
        sensors,
        degreeMinutes: {from: dmFrom * SLOT_MS, slotMinutes: 15, values: dm, compressorStart: finite(input.dmStart) ? input.dmStart : null, additionStart: addition},
        hz,
    };
}

/** A counter log's rise per local day: the last reading of each day minus the last of the day
 *  before (the first day: its own first reading). A fall (reset) counts as nothing that day. */
export function perDay(points: Point[], localDate: (ms: number) => string): Map<string, number> {
    const lastOf = new Map<string, {first: number; last: number}>();
    for (const p of [...points].filter((q) => finite(q.v)).sort((a, b) => a.t - b.t)) {
        const d = localDate(p.t);
        const e = lastOf.get(d);
        if (e) e.last = p.v; else lastOf.set(d, {first: p.v, last: p.v});
    }
    const out = new Map<string, number>();
    let prev: number | undefined;
    for (const [d, {first, last}] of lastOf) {
        const r = last - (prev ?? first);
        out.set(d, r >= 0 ? r : 0);
        prev = last;
    }
    return out;
}

/** This heating season's start: 1 September, or 1 March south of the equator; last year's when
 *  that date is still ahead. `localYearMonth` gives the local year and month (1–12) of a moment. */
export function seasonStart(now: number, southern: boolean, localYearMonth: (ms: number) => {y: number; m: number},
                            localMidnight: (y: number, m: number) => number): number {
    const {y, m} = localYearMonth(now);
    const month = southern ? 3 : 9;
    return localMidnight(m >= month ? y : y - 1, month);
}

/** The route's range: `from` and `until` (epoch ms) for a chosen range, else `period` (`7d`,
 *  `30d` or `season`, `7d` when left out). Nothing before `earliest` (the season's start, or 30
 *  days back when that is earlier). Rounded out to whole 15-minute slots. */
export function readInsightsWindow(query: {period?: unknown; from?: unknown; until?: unknown}, now: number, season: number): InsightsWindow {
    const end = Math.floor(now / SLOT_MS) * SLOT_MS;
    const earliest = Math.floor(Math.min(season, end - 30 * DAY_MS) / SLOT_MS) * SLOT_MS;
    if (query.from !== undefined || query.until !== undefined) {
        const from = Number(query.from), until = Number(query.until);
        if (!Number.isInteger(from) || !Number.isInteger(until)) throw new CompanionError('invalid', 'from and until in epoch ms', 'from');
        const f = Math.max(Math.floor(from / SLOT_MS) * SLOT_MS, earliest);
        const u = Math.min(Math.ceil(until / SLOT_MS) * SLOT_MS, end);
        if (u - f < MIN_RANGE_MS) throw new CompanionError('invalid', 'an hour or more inside this season', 'from');
        return {from: f, until: u, period: null};
    }
    const p = query.period === undefined || query.period === '' ? '7d' : query.period;
    if (p === 'season') return {from: Math.min(Math.floor(season / SLOT_MS) * SLOT_MS, end - 7 * DAY_MS), until: end, period: 'season'};
    if (p !== '7d' && p !== '30d') throw new CompanionError('invalid', '7d, 30d or season', 'period');
    return {from: end - PERIOD_DAYS[p] * DAY_MS, until: end, period: p};
}

// ---- Findings for the month on the companion app's Insights screen ----

/** What hot water cost per day over `slots` (one month's, in order): each slot's electricity while
 *  heating hot water at that slot's price, summed per local day, averaged over the days the
 *  history covers almost whole. Null when no day qualifies. */
export function hotwaterCostPerDay(slots: number[], get: (slot: number) => Slot | undefined, localDate: (ms: number) => string):
    {costPerDay: number; days: number} | null {
    const byDay = new Map<string, {total: number; seen: number; cost: number}>();
    for (const s of slots) {
        const d = localDate(s * SLOT_MS);
        const e = byDay.get(d) ?? {total: 0, seen: 0, cost: 0};
        e.total++;
        const v = get(s);
        if (v && finite(v.pw) && finite(v.price)) {
            e.seen++;
            e.cost += v.pw * 0.25 / 1000 * (finite(v.dhw) ? v.dhw : 0) * v.price;
        }
        byDay.set(d, e);
    }
    const days = [...byDay.values()].filter((e) => e.seen / e.total >= FULL_DAY);
    return days.length ? {costPerDay: round(mean(days.map((e) => e.cost)), 2), days: days.length} : null;
}

/** The lowest reading any indoor sensor logged in [from, until): which room, how cold, when. */
export function coolestRoom(sensors: SensorSeries[], from: number, until: number): {name: string; c: number; at: number} | null {
    let best: {name: string; c: number; at: number} | null = null;
    for (const {name, points} of sensors) {
        for (const p of points) {
            if (p.t < from || p.t >= until || !finite(p.v)) continue;
            if (!best || p.v < best.c) best = {name, c: round(p.v, 1), at: p.t};
        }
    }
    return best;
}
