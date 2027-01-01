/** Autopilot heating's first weeks, shown to the owner, in four steps. Pure.
 *
 *  1. Learning: the house model learns (collector.ts `readyAt`). The base offset already holds the house.
 *  2. Settling: the base offset brings the house to the thermostat (below).
 *  3. Calibrating: the heat curve advice (curve-advice.ts) changes the offset or asks the owner to,
 *     then `CHECK_DAYS` in a row holding the thermostat end it. A curve that already fits ends it
 *     at once. The advice reads the base offset, not the house, and the base offset steadies days before the
 *     house reaches the thermostat, so a change can come while settling: the settled days after
 *     it are the check (`checkedWhileSettling`), and calibrating can end the day settling does.
 *  4. Done: the house holds the thermostat and the curve is checked.
 *
 *  Price shifting is not a step: the feed shifts from its first plan, alongside settling and
 *  calibrating. `liveAt` (set when the model is ready, device.ts `checkSettling`) dates heating's
 *  savings.
 *
 *  Settling. When Autopilot heating starts, room-sensor control is off and the owner's heat curve holds the
 *  house alone, often some way from the thermostat. The base offset (base-offset.ts) closes that gap
 *  at the house's own pace: a day or two for a light house, more than a week for a heavy one
 *  (the S1155's 115 h, 2026-11-22). Until then indoor can sit up to about 1 °C off, which reads as
 *  "Autopilot is getting it wrong" unless the owner can see it moving the right way.
 *
 *  So just after midnight the day before is scored: its indoor mean against the thermostat in force
 *  over it, time-weighted (the mean of target − indoor over its read slots), so a schedule's day is
 *  scored like any other. The Getting started widget draws the days, and a timeline message says it
 *  from 07:00. Two days in a row within `SETTLED_K` is settled. A day with Away in it, or the day
 *  the home target changed (base-offset.ts `retarget`), is skipped: the house is between two levels. A
 *  new thermostat does not start it over: each day is scored against its own, and the planner
 *  reaches a new one within a day. After `MAX_DAYS` it stops and calibrating starts: a curve that
 *  far off is what the curve advice is for. */

/** A day's mean this close to the setpoint counts as holding it, K. */
export const SETTLED_K = 0.2;
/** Days in a row that settle it. */
export const SETTLED_DAYS = 2;
/** Days scored before it stops on its own. */
export const MAX_DAYS = 21;
/** A day needs this share of its quarter-hours read to be scored. */
export const MIN_COVERAGE = 0.75;
/** A setpoint that moved more than this within the day, or from the day before, dates the last
 *  target move (`targetAt`), K. */
export const SETPOINT_MOVED_K = 0.2;
/** Days in a row holding the thermostat after a curve change that end calibrating: the same as
 *  settling's, since the base offset gives back what the offset adds (curve-advice.ts `trimShiftFor`)
 *  and the house barely moves (a simulation of the trim era, 2026-11-23). */
export const CHECK_DAYS = SETTLED_DAYS;
/** Days the owner has to change the curve offset they were asked to before Autopilot goes on
 *  without it: the base offset covers the difference meanwhile. */
export const ASK_WAIT_DAYS = 3;
/** Days calibrating waits for a verdict, or after a curve change for its check, before it ends on
 *  its own. On 200 simulated houses (trim era, 2026-11-23) 7 ended it
 *  unchecked on about twice as many as 10, for Done 0–3 days sooner at the median; 14 cost up to
 *  a week on houses whose weather kept the base offset from steadying. */
export const CALIBRATE_MAX_DAYS = 10;

export type Step = 'learning' | 'settling' | 'calibrating' | 'done';

export interface SettleDay {
    /** Local date. */
    date: string;
    /** Indoor mean, °C, one decimal. */
    mean: number;
    /** The thermostat that day, time-weighted over its read slots, °C. */
    setpoint: number;
    /** An expensive day (`DayReading.low`). */
    low?: true;
}

export interface SettleState {
    /** The local date Autopilot heating started; the first scored day is the next one. */
    start: string;
    days: SettleDay[];
    /** The last date scored or skipped, so each day is looked at once. */
    checked?: string;
    /** Set when it ended: settled on that date, or stopped after MAX_DAYS. */
    settled?: string;
    stopped?: string;
    /** Step 3, from the date settling ended. `days` are the days scored since a curve change. */
    calibrating?: Calibrating;
    /** Step 4, Done: the date it came, and whether the curve already fit. */
    live?: string;
    fits?: boolean;
    /** When the feed started shifting (ms): the first day in the comfort range, or Done.
     *  Heating's savings count from here. */
    liveAt?: number;
    /** The last local date the target moved (during the day, or from the last day scored): the
     *  widget's "stuck" counts from here, not from the start. */
    targetAt?: string;
    /** The home target (base-offset.ts `homeTarget`) when the last day was looked at: a day it changed
     *  is skipped. */
    home?: number;
}

export interface Calibrating {
    start: string;
    days: CheckDay[];
    checked?: string;
}

export interface CheckDay extends SettleDay {
    ok: boolean;
}

/** What the heat curve advice says, as local dates. */
export interface CurveView {
    /** The latest verdict is that the curve fits. */
    fits: boolean;
    /** The date the offset last changed, by anyone. */
    changed?: string;
    /** The date the owner was asked to change it. */
    asked?: string;
}

/** A day's readings as the collector gives them. */
export interface DayReading {
    date: string;
    mean?: number;
    /** Quarter-hours with an indoor reading, of 96 (92 or 100 on a clock change). */
    slots: number;
    setMin?: number;
    setMax?: number;
    /** The setpoint's mean over the slots `mean` counts: with it, `target − mean` is the day's
     *  time-weighted distance from the thermostat. */
    target?: number;
    /** Away was on in some of the day. */
    away?: boolean;
    /** An expensive day's lower target was in force (expensive-days.ts): scored against it, and no move
     *  of the thermostat. */
    low?: true;
    /** The home target (base-offset.ts `homeTarget`) as the day ends. */
    home?: number;
}

export type SettleEvent =
    | {kind: 'progress'; day: SettleDay; previous?: SettleDay}
    | {kind: 'settled'; day: SettleDay}
    | {kind: 'stopped'; day: SettleDay};

export type LiveReason = 'fits' | 'steady' | 'asked' | 'timeout';

/** A day's mean within `SETTLED_K` of its thermostat. */
export const onTarget = (d: SettleDay) => Math.abs(d.mean - d.setpoint) <= SETTLED_K + 1e-9;

/** Days in a row on target at the end of settling's days: how far to `SETTLED_DAYS`. */
export const settleRun = (days: SettleDay[]) => streak(days.map((d) => ({...d, ok: onTarget(d)})));

export function settleDone(state: SettleState | undefined): boolean {
    return !!state && (state.settled !== undefined || state.stopped !== undefined);
}

/** The day as scored (`scoreDay`): its indoor mean against its time-weighted setpoint. Undefined
 *  when it is skipped: too few readings, no setpoint, Away in it, or the home target changed
 *  (`home`: the home target when the day before was looked at). */
export function scoredDay(reading: DayReading, home?: number): SettleDay | undefined {
    // Without the setpoint's mean, only a day it held still can be scored.
    const still = reading.setMin !== undefined && reading.setMax !== undefined && reading.setMax - reading.setMin <= SETPOINT_MOVED_K;
    const target = reading.target ?? (still ? reading.setMax : undefined);
    if (reading.mean === undefined || !Number.isFinite(reading.mean) || reading.slots < 96 * MIN_COVERAGE) return undefined;
    if (target === undefined || !Number.isFinite(target) || reading.away) return undefined;
    if (home !== undefined && reading.home !== undefined && reading.home !== home) return undefined;
    return {date: reading.date, mean: round1(reading.mean), setpoint: round1(target), ...reading.low ? {low: true} : {}};
}

/** Score one finished day. Returns the new state and what to tell, or no event when the day is
 *  skipped (before the start, `scoredDay`) or it has already ended. */
export function scoreDay(state: SettleState, reading: DayReading): {state: SettleState; event?: SettleEvent} {
    if (settleDone(state) || reading.date <= state.start || (state.checked && reading.date <= state.checked))
        return {state};
    const within = reading.setMin !== undefined && reading.setMax !== undefined && reading.setMax - reading.setMin > SETPOINT_MOVED_K;
    const previous: SettleDay | undefined = state.days[state.days.length - 1];
    const since = reading.setMax !== undefined && previous !== undefined && Math.abs(reading.setMax - previous.setpoint) > SETPOINT_MOVED_K
        && !reading.low && !previous.low;
    const checked = {...state, checked: reading.date, ...within || since ? {targetAt: reading.date} : {},
        ...reading.home !== undefined ? {home: reading.home} : {}};
    const day = scoredDay(reading, state.home);
    if (!day) return {state: checked};
    const days = [...state.days, day];
    const recent = days.slice(-SETTLED_DAYS);
    if (recent.length === SETTLED_DAYS && recent.every(onTarget))
        return {state: {...checked, days, settled: day.date, calibrating: {start: day.date, days: []}}, event: {kind: 'settled', day}};
    // The base offset could not close it: a curve far off is calibrating's to fix.
    if (days.length >= MAX_DAYS) {
        return {state: {...checked, days, stopped: day.date, calibrating: {start: day.date, days: []}}, event: {kind: 'stopped', day}};
    }
    return {state: {...checked, days}, event: {kind: 'progress', day, ...previous ? {previous} : {}}};
}

/** Where the owner is. `ready`: the house model has met its readiness test. */
export function stepOf(state: SettleState | undefined, ready: boolean): Step {
    if (state?.live) return 'done';
    // A stored state is made only once the model was ready: learning is behind it. The model
    // loads a minute or two after a start, and the card must not fall back to step 1 meanwhile.
    if (!ready && !state) return 'learning';
    return settleDone(state) ? 'calibrating' : 'settling';
}

/** Days in a row holding the thermostat at the end of the check. */
export function streak(days: CheckDay[]): number {
    let n = 0;
    for (let k = days.length - 1; k >= 0 && days[k].ok; k--) n++;
    return n;
}

/** Step 3, one finished day: a curve that fits ends it; after a change, `CHECK_DAYS` in a row
 *  holding the thermostat do; an owner who has not changed the offset within `ASK_WAIT_DAYS`, or
 *  no verdict within `CALIBRATE_MAX_DAYS`, end it too. */
export function calibrateDay(state: SettleState, reading: DayReading, curve: CurveView):
    {state: SettleState; event?: {kind: 'live'; reason: LiveReason}} {
    const end = settleDone(state) ? state.settled ?? state.stopped! : undefined;
    if (end === undefined || state.live || reading.date <= end) return {state};
    const cal: Calibrating = state.calibrating ?? {start: end, days: []};
    if (cal.checked && reading.date <= cal.checked) return {state};
    const home = state.home;
    if (reading.home !== undefined) state = {...state, home: reading.home};
    const next: Calibrating = {...cal, checked: reading.date};
    const live = (reason: LiveReason, c = next) =>
        ({state: {...state, calibrating: c, live: reading.date, ...reason === 'fits' ? {fits: true} : {}}, event: {kind: 'live' as const, reason}});
    // Only a change since Autopilot heating started is calibrating's: an older one is the curve it learned on.
    const changed = changedSince(state, curve);
    if (!changed && curve.fits) return live('fits');
    if (changed) {
        // A change made while settling: the settled days after it are the check's first days.
        if (!cal.checked && !cal.days.length) next.days = daysAfter(state.days, changed);
        const keep = {state: {...state, calibrating: next}};
        if (reading.date <= changed) return keep;
        const day = scoredDay(reading, home);
        if (day) {
            const days = [...next.days, {...day, ok: onTarget(day)}];
            next.days = days;
            if (streak(days) >= CHECK_DAYS) return live('steady', next);
        }
        return daysBetween(changed, reading.date) >= CALIBRATE_MAX_DAYS ? live('timeout') : {state: {...state, calibrating: next}};
    }
    if (curve.asked && daysBetween(curve.asked, reading.date) >= ASK_WAIT_DAYS) return live('asked');
    if (daysBetween(cal.start, reading.date) >= CALIBRATE_MAX_DAYS) return live('timeout');
    return {state: {...state, calibrating: next}};
}

/** Settled, with a curve change made while settling that the settled days since have already
 *  checked: calibrating has nothing left to wait for. */
export function checkedWhileSettling(state: SettleState, curve: CurveView): boolean {
    const changed = changedSince(state, curve);
    return state.settled !== undefined && changed !== undefined && streak(daysAfter(state.days, changed)) >= CHECK_DAYS;
}

/** The curve change that is calibrating's: one since Autopilot heating started, its first day
 *  included, since Heating setup writes its curve on the day it starts (2026-12-01: a start
 *  dated the day of setup's +6 → +7 left that change out, and Setup waited for a verdict instead
 *  of checking it). An older one is the curve it learned on. */
export function changedSince(state: SettleState, curve: CurveView): string | undefined {
    return curve.changed !== undefined && curve.changed >= state.start ? curve.changed : undefined;
}

/** Settle days after a curve change, as check days. */
export function daysAfter(days: SettleDay[], changed: string): CheckDay[] {
    return days.filter((d) => d.date > changed).map((d) => ({...d, ok: onTarget(d)}));
}

/** Whole days from one local date to another. */
export function daysBetween(from: string, to: string): number {
    return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

/** The stored state, or undefined when there is none worth keeping. */
export function readSettle(raw: unknown): SettleState | undefined {
    const r = raw as Partial<SettleState> | null | undefined;
    if (!r || typeof r.start !== 'string') return undefined;
    const days = Array.isArray(r.days) ? r.days.filter((d) => d && typeof d.date === 'string'
        && Number.isFinite(d.mean) && Number.isFinite(d.setpoint)) : [];
    const cal = r.calibrating;
    const calibrating = cal && typeof cal.start === 'string' ? {start: cal.start,
        days: Array.isArray(cal.days) ? cal.days.filter((d) => d && typeof d.date === 'string' && Number.isFinite(d.mean)
            && Number.isFinite(d.setpoint)).map((d) => ({...d, ok: !!d.ok})) : [],
        ...typeof cal.checked === 'string' ? {checked: cal.checked} : {}} : undefined;
    const text = (k: 'checked' | 'settled' | 'stopped' | 'live') => (typeof r[k] === 'string' ? {[k]: r[k]} : {});
    return {start: r.start, days, ...text('checked'), ...text('settled'), ...text('stopped'),
        ...calibrating ? {calibrating} : {}, ...text('live'), ...r.fits === true ? {fits: true} : {},
        ...Number.isFinite(r.liveAt) ? {liveAt: r.liveAt} : {}, ...typeof r.targetAt === 'string' ? {targetAt: r.targetAt} : {},
        ...Number.isFinite(r.home) ? {home: r.home} : {}};
}

/** The change from the day before, one decimal, and its direction. */
export function change(day: SettleDay, previous?: SettleDay): {delta: number; dir: 'up' | 'down' | 'same'} | undefined {
    if (!previous) return undefined;
    const delta = round1(day.mean - previous.mean);
    return {delta: Math.abs(delta), dir: delta > 0 ? 'up' : delta < 0 ? 'down' : 'same'};
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** How many recent days set the pace of the projection. */
const PACE_DAYS = 4;
/** A pace under this (K a day) is standing still: no projection. */
const MIN_PACE_K = 0.02;

/** Settling's projection (the Getting started widget): the average daily step over the last
 *  `PACE_DAYS` days on the current thermostat, carried on day by day until the mean is within
 *  `SETTLED_K` of it. Undefined with fewer than two days, a pace under `MIN_PACE_K`, one moving
 *  away from the thermostat, one already within the band, or one that would not get there before
 *  `MAX_DAYS`. Pure. */
export function projectSettle(days: SettleDay[]): number[] | undefined {
    const last = days[days.length - 1];
    if (!last) return undefined;
    const same = days.slice(-PACE_DAYS).filter((d) => d.setpoint === last.setpoint);
    if (same.length < 2) return undefined;
    const pace = (last.mean - same[0].mean) / (same.length - 1);
    const gap = last.setpoint - last.mean;
    if (Math.abs(gap) <= SETTLED_K + 1e-9 || Math.abs(pace) < MIN_PACE_K || Math.sign(pace) !== Math.sign(gap)) return undefined;
    const out: number[] = [];
    let mean = last.mean;
    while (Math.abs(last.setpoint - mean) > SETTLED_K + 1e-9) {
        if (days.length + out.length >= MAX_DAYS) return undefined;
        mean = Math.round((mean + pace) * 100) / 100;
        out.push(mean);
    }
    return out;
}

/** Settling's progress (the Getting started widget): the days in a row within the band that
 *  count, and how many days after the last scored one the `SETTLED_DAYS`th is expected. After a
 *  curve change while settling, only days after the change count, since those also check it
 *  (`checkedWhileSettling`). The estimate is the run so far when the last days hold, else the
 *  projection's first day in the band. Pure. */
export function settleProgress(days: SettleDay[], ahead?: number[], changed?: string): {have: number; eta?: number} {
    const last = days[days.length - 1];
    if (!last) return {have: 0};
    const run = settleRun(days);
    const have = changed === undefined ? run : Math.min(run, days.filter((d) => d.date > changed).length);
    if (have > 0) return {have, eta: SETTLED_DAYS - have};
    const reach = ahead?.length ? ahead.length + SETTLED_DAYS - 1 : undefined;
    // The first day that can count after a change is the day after it.
    const first = changed === undefined ? 0 : daysBetween(last.date, changed) + SETTLED_DAYS;
    return {have, ...reach === undefined ? {} : {eta: Math.max(reach, first)}};
}
